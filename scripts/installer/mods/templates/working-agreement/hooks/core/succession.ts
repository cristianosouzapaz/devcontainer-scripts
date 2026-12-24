import { formatIdentity, sameIdentity } from '../domain/records'
import type { Identity } from '../domain/records'
import type { EnginePort } from './engine-port'
import { readDeclaration, readDeclarationFiles } from './record-declarations'
import type { SessionMirror } from './session-records'
import type { UnitSession } from '../../types'
export type { UnitSession } from '../../types'

/** A unit's lifetime: its identity and the generation its declaration is at, absent for a declaration that records none. */
export interface Lifetime { identity: Identity; generation?: string }

/**
 * The sessions that continue one unit's lifetime, each a mirror holding the unit's entry at its active generation: none; one path whose
 * last member, the head, still declares the unit; or a named reason no head is authoritative. Members are null only when the lifetime itself
 * is unknown, so no session can be proven outside it.
 */
export type Succession =
  | { kind: 'empty'; members: SessionMirror[] }
  | { kind: 'valid'; head: SessionMirror; members: SessionMirror[] }
  | { kind: 'invalid'; reason: string; members: SessionMirror[] | null }

/** A member with the session its entry links to. */
interface Member { mirror: SessionMirror; id: string; link?: string }

/**
 * Reads an issue's unit succession: the lifetime of its spawned session's unit, or of the one declaration on its branch that holds the
 * issue, judged over every session mirror.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @param unit - The unit's branch with the session its spawn record names, null when it names none; or null with no unit branch.
 * @param unit.branch - The unit branch.
 * @param unit.session - The spawned session, when its spawn record names one that declares the unit.
 * @param unit.isSpawned - Whether the unit has a spawn record.
 * @param mirrors - Every session mirror.
 * @returns The succession; empty when no declaration holds the unit; invalid, membership unknown, when two declarations on the branch hold the issue.
 * @throws When a declaration cannot be read or parsed, naming its file, so an unreadable lifetime is never read as an empty one.
 */
export async function readUnitSuccession(port: EnginePort, issue: number, unit: { branch: string; session: UnitSession | null; isSpawned: boolean },
  mirrors: SessionMirror[]): Promise<Succession> {
  if (unit.isSpawned || unit.session) {
    if (!unit.session) return { kind: 'empty', members: [] }
    const declaration = await readDeclaration(port, unit.session.unit)
    return declaration ? judgeSuccession({ identity: declaration.identity, generation: declaration.generation }, mirrors) : { kind: 'empty', members: [] }
  }
  const declared = (await readDeclarationFiles(port, { branch: unit.branch })).filter(({ record }) => record.identity.branch === unit.branch && record.identity.issues.includes(issue))
    .sort((a, b) => issueOrder(a.record.identity.issues) < issueOrder(b.record.identity.issues) ? -1 : 1)
  const [only] = declared
  if (!only) return { kind: 'empty', members: [] }
  if (declared.length > 1) {
    const named = `${unit.branch} holds ${declared.length} declarations of #${issue}: ${declared.map(({ record }) => formatIdentity(record.identity)).join(', ')}`
    return { kind: 'invalid', reason: withRecovery(named, declared.map(({ path }) => path)), members: null }
  }
  return judgeSuccession({ identity: only.record.identity, generation: only.record.generation }, mirrors)
}

/**
 * Judges a lifetime's succession over the mirrors: valid only as one path from a single root, its head still declaring the unit.
 * @param lifetime - The unit's identity and active generation.
 * @param mirrors - Every session mirror the judgement may count.
 * @returns The succession, a fork, a disconnected chain, a cycle or a head that declares another unit named with the records to inspect.
 */
export function judgeSuccession(lifetime: Lifetime, mirrors: SessionMirror[]): Succession {
  const members: Member[] = mirrors.flatMap(mirror => {
    const entry = mirror.session.units.find(each => sameIdentity(each.identity, lifetime.identity) && each.generation === lifetime.generation)
    return entry ? [{ mirror, id: mirror.session.sessionId, ...entry.carriedFrom === undefined ? {} : { link: entry.carriedFrom } }] : []
  }).sort((a, b) => compareIds(a.id, b.id))
  const all = members.map(member => member.mirror)
  if (!members.length) return { kind: 'empty', members: all }
  const byId = new Map(members.map(member => [member.id, member]))
  const successors = (id: string): Member[] => members.filter(member => member.link === id)
  const invalid = (named: string, involved: string[]): Succession => ({ kind: 'invalid', members: all, reason: withRecovery(named, involved) })
  const forked = members.find(member => successors(member.id).length > 1)
  if (forked) {
    const next = successors(forked.id)
    return invalid(`fork: ${forked.id} has ${next.length} successors, ${joinNames(next.map(member => member.id))}`, [forked, ...next].map(member => member.mirror.path))
  }
  const roots = members.filter(member => member.link === undefined || !byId.has(member.link))
  if (roots.length > 1) {
    const targets = roots.flatMap(root => mirrors.filter(mirror => mirror.session.sessionId === root.link).map(mirror => mirror.path))
    return invalid(`disconnected: ${roots.length} roots, ${joinNames(roots.map(root => describeRoot(root, lifetime, mirrors)))}`,
      [...roots.map(root => root.mirror.path), ...targets])
  }
  const path = walk(roots[0], member => successors(member.id)[0])
  const unreached = members.filter(member => !path.includes(member))
  const [first] = unreached
  if (first) {
    const cycle = traceCycle(first, byId)
    return invalid(`cycle: ${[...cycle, cycle[0]!].map(member => member.id).join(' → ')}`, cycle.map(member => member.mirror.path))
  }
  const head = path.at(-1)!
  const declared = head.mirror.session.unit
  if (!declared || !sameIdentity(declared, lifetime.identity)) {
    const what = declared ? `declares ${formatIdentity(declared)}, not ${formatIdentity(lifetime.identity)}` : 'has no current unit'
    return invalid(`its head session ${head.id} ${what}`, all.map(mirror => mirror.path))
  }
  return { kind: 'valid', head: head.mirror, members: all }
}

/**
 * Lists the sessions outside a unit's lifetime: those whose current unit names the issue but that are no member of its succession.
 * @param mirrors - Every session mirror.
 * @param issue - The unit's issue.
 * @param members - The succession's members.
 * @returns The outside sessions' mirrors, in session-id order.
 */
export function listOutside(mirrors: SessionMirror[], issue: number, members: SessionMirror[]): SessionMirror[] {
  return mirrors.filter(mirror => mirror.session.unit?.issues.includes(issue) && !members.includes(mirror))
    .sort((a, b) => compareIds(a.session.sessionId, b.session.sessionId))
}

/**
 * Follows the links from a member no root reaches until one repeats, which every such member leads to since each has a member's link.
 * @param start - A member no path from the root reaches.
 * @param byId - The members by session id.
 * @returns The cycle in succession order, from its smallest session id.
 */
function traceCycle(start: Member, byId: Map<string, Member>): Member[] {
  const walked = walk(start, member => member.link === undefined ? undefined : byId.get(member.link))
  const last = walked.at(-1)!
  const back = last.link === undefined ? undefined : byId.get(last.link)
  // why: links point back to a predecessor, so the cycle is reversed into succession order before it is rotated to start at its smallest id.
  const cycle = walked.slice(back ? walked.indexOf(back) : 0).reverse()
  const smallest = cycle.reduce((best, member) => compareIds(member.id, best.id) < 0 ? member : best)
  const at = cycle.indexOf(smallest)
  return [...cycle.slice(at), ...cycle.slice(0, at)]
}

/**
 * Walks from a member to the next until there is none or one repeats.
 * @param start - The first member, if any.
 * @param next - Gives the member after one.
 * @returns The members walked, in order, each once.
 */
function walk(start: Member | undefined, next: (member: Member) => Member | undefined): Member[] {
  const walked: Member[] = []
  const step = (member: Member | undefined): void => {
    if (!member || walked.includes(member)) return
    walked.push(member)
    step(next(member))
  }
  step(start)
  return walked
}

/**
 * Words a root of a disconnected succession by its link: none, one naming a session with no mirror, or one naming a mirror that holds no
 * entry of the lifetime.
 * @param root - The root.
 * @param lifetime - The unit's identity and active generation.
 * @param mirrors - Every session mirror.
 * @returns The root's phrase.
 */
function describeRoot(root: Member, lifetime: Lifetime, mirrors: SessionMirror[]): string {
  if (root.link === undefined) return `${root.id} (no link)`
  if (!mirrors.some(mirror => mirror.session.sessionId === root.link)) return `${root.id} (its link names ${root.link}, which has no mirror)`
  const generation = lifetime.generation === undefined ? '' : ` at generation ${lifetime.generation}`
  return `${root.id} (its link names ${root.link}, whose mirror has no entry for ${formatIdentity(lifetime.identity)}${generation})`
}

/**
 * Ends a named unknown with the records to inspect and the recovery direction.
 * @param named - What makes the succession unknown.
 * @param paths - The records it involves.
 * @returns The reason.
 */
function withRecovery(named: string, paths: string[]): string {
  return `${named}; inspect ${[...new Set(paths)].sort().join(', ')} and report the conflict to the user; no authoritative head was selected`
}

/**
 * Joins names as a list, the last after "and".
 * @param names - The names, at least one.
 * @returns The list.
 */
function joinNames(names: string[]): string {
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0] ?? ''
}

/**
 * Orders session ids by code unit, the same on every machine.
 * @param a - One id.
 * @param b - The other.
 * @returns Negative, zero or positive.
 */
function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Keys a declaration's issues so a string comparison orders them numerically.
 * @param issues - The declared issues.
 * @returns Each issue zero-padded to one width, joined.
 */
function issueOrder(issues: number[]): string {
  return issues.map(issue => String(issue).padStart(10, '0')).join()
}
