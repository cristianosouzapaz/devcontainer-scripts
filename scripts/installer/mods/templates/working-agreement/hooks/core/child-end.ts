import { parseObservedEnd } from '../domain/records'
import type { Identity, Unit } from '../domain/records'
import { isChildUnit } from '../domain/step-states'
import type { SliceFailure, SliceRead, UnitSlice, UnknownEndCause } from '../domain/step-states'
import { describeReadFailure } from '../domain/read-direction'
import { readJson } from '../lib/json'
import { judgeAncestry, judgeRefPresence, readLocalBranchTips, readLocalBranches } from '../lib/git'
import { matchRead } from '../lib/read'
import type { Judgement, Read, ReadFailure } from '../lib/read'
import type { GitState } from '../lib/git'
import { createQueue } from '../lib/queue'
import { bestEffort } from './best-effort'
import type { EnginePort } from './engine-port'
import { originalPort } from './read-port'
import { readObservedEnds, writeObservedEnd } from './observed-ends'
import { observedEndPath } from './record-paths'
import { moduleState } from '../lib/module-state'
import { settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'

/** Holds a child's slice end as its readable branch shows it; null when no end is deliverable. */
interface LiveEnd { state: 'live'; end: string | null }

/** Holds a child's slice end as the sessions observed it before its branch was deleted. */
interface ObservedEnd { state: 'observed'; end: string }

/** Holds a child whose branch is gone and whose observed slice end is missing, contradictory or unread. */
interface UnknownEnd { state: 'unknown'; cause: UnknownEndCause }

/** Holds where the slice end a child unit is judged on comes from. */
export type ChildEnd = LiveEnd | ObservedEnd | UnknownEnd

// why: Each observation reads this session's file, compares and replaces it, so two judgements of one session take turns.
const observedEndQueue = moduleState(() => ({ run: createQueue() }))

/**
 * Selects the slice end a child unit's integration and conclusion are judged on: only an unrewritten slice with a commit has one.
 * @param slice - The unit's slice.
 * @returns The slice end, or null.
 */
const deliverableEnd = (slice: UnitSlice): string | null => !slice.isRewritten && slice.commits > 0 ? slice.end : null

/**
 * Selects the slice end a child's judgement can use; a child end that could not be read never reaches it, so a failed read never
 * passes for an end that can no longer be read.
 * @param end - The child's end.
 * @returns The live or observed end, or null when there is none.
 */
export const knownEnd = (end: ChildEnd): string | null => 'end' in end ? end.end : null

/**
 * Judges whether a commit is reachable from a parent branch's local tip or its origin copy; a copy that does not exist reaches nothing.
 * @param port - The engine calls.
 * @param parent - The parent branch.
 * @param sha - The commit.
 * @returns yes when either copy reaches it; unreadable when neither does and a read failed, which never passes for a no.
 */
export async function judgeReachableFromParent(port: EnginePort, parent: string, sha: string): Promise<Judgement> {
  // read site: child-end.judgeReachableFromParent
  const failures: ReadFailure[] = []
  // why: The mod never fetches, so the origin copy counts only as far as the user's own fetch moved it.
  for (const ref of [`refs/heads/${parent}`, `refs/remotes/origin/${parent}`]) {
    const present = await judgeRefPresence(port.processes, ref)
    if (present.kind === 'no') continue
    const reached = present.kind === 'yes' ? await judgeAncestry(port.processes, sha, ref) : present
    if (reached.kind === 'yes') return reached
    if (reached.kind === 'unreadable') failures.push(reached.failure)
  }
  return failures[0] ? { kind: 'unreadable', failure: failures[0] } : { kind: 'no' }
}

/**
 * Caches a child unit's deliverable slice end in this session's own file, best-effort and one write at a time, once the
 * slice read that saw it is over. The stored end moves only forward: it is replaced when the new end does not precede
 * it, when the branch's live tip no longer reaches it after a rewrite, or when the unit's lifetime changed.
 * @param shared - The engine calls; a sharing port is read through its unshared port.
 * @param identity - The unit identity.
 * @param unit - The unit's merged evidence, which holds its lifetime.
 * @param git - The checkout's repository and default branch.
 * @param slice - The slice just read.
 * @param isCloseOut - Whether the unit is declared as a Close out, which is never a child unit.
 * @returns Once the write is settled; a judgement never waits for it.
 */
export function recordObservedEnd(shared: EnginePort, identity: Identity, unit: Unit, git: GitState, slice: UnitSlice, isCloseOut: boolean): Promise<void> {
  // why: the guard compares the stored end against the branch as it is now, so it never reads through a port that reuses reads.
  const port = originalPort(shared)
  const end = deliverableEnd(slice)
  const { generation } = unit
  if (!end || !generation || !isChildUnit(unit, git.base, isCloseOut)) return Promise.resolve()
  return bestEffort(port, 'observed end write', () => observedEndQueue.run(async () => {
    // why: The file is this session's own, so one it cannot read is replaced rather than left to block every later write.
    const stored = parseObservedEnd(await readJson(port.files, await observedEndPath(port, identity)).catch(() => undefined))
    if (stored?.generation === generation && (stored.end === end || await isStoredEndKept(port, identity.branch, end, stored.end))) return
    await writeObservedEnd(port, { v: 1, identity, generation, end })
  }), undefined)
}

/**
 * Reads the slice end a child unit is judged on: the live one while its branch is readable, else the one the sessions
 * observed for its lifetime, merged by ancestry alone: the end every other one precedes, else the one that every other
 * end the parent branch reaches precedes. Time never breaks a tie.
 * @param port - The engine calls.
 * @param identity - The unit identity.
 * @param unit - The unit's merged evidence, which holds its lifetime and parent branch.
 * @param slice - The unit's slice read.
 * @param branches - The local branches, read once for every child a caller judges; read here when omitted, null when the listing failed.
 * @returns The end, or the read that failed, each naming its read, so a retry may succeed.
 */
export async function readChildEnd(port: EnginePort, identity: Identity, unit: Unit, slice: SliceRead,
  branches?: Set<string> | null): Promise<Result<ChildEnd>> {
  if (!slice.isOk) return slice
  if (slice.value) return succeed({ state: 'live', end: deliverableEnd(slice.value) })
  // why: Only a listing that succeeded and lacks the branch is definite; a failed listing may succeed on the next judgement.
  const local = branches === undefined ? await readLocalBranches(port.processes) : branches
  if (!local) return failTip({ what: 'the local branches', isPlural: true, error: 'git could not list them', check: 'git for-each-ref refs/heads' })
  // why: A branch the listing names whose tip does not resolve is a corrupt ref, never a deleted branch.
  if (local.has(identity.branch)) {
    return failTip({ what: `the tip of ${identity.branch}`, error: 'the branch is listed but does not resolve', check: `git rev-parse --verify refs/heads/${identity.branch}` })
  }
  const read = await settle(readObservedEnds(port, identity))
  if (!read.isOk) return read
  if (!read.value.isOk) return read.value
  const ends = [...new Set(read.value.value.filter(record => record.generation === unit.generation).map(record => record.end))]
  if (!ends.length) return succeed({ state: 'unknown', cause: { kind: 'never-observed' } })
  const newest = await findNewest(port, ends)
  if (newest.kind !== 'absent') return succeed(toChildEnd(newest))
  const parent = unit.baseBranch
  // read site: child-end.readChildEnd
  const reaches = parent ? await Promise.all(ends.map(async end => ({ end, reach: await judgeReachableFromParent(port, parent, end) }))) : []
  for (const { reach } of reaches) if (reach.kind === 'unreadable') return succeed({ state: 'unknown', cause: reach })
  const reached = reaches.filter(each => each.reach.kind === 'yes').map(each => each.end)
  return succeed(toChildEnd(reached.length ? await findNewest(port, reached) : { kind: 'absent' }))
}

/**
 * Fails a child's end over a git read of its branch, as the slice read it stands in for would.
 * @param failure - The failed read.
 * @returns The failure, named as the slice's tip read.
 */
function failTip(failure: ReadFailure): SliceFailure {
  return { isOk: false, read: 'tip', error: describeReadFailure(failure), failure }
}

/**
 * Turns the newest observed end into the child's end: an unproven newest end is ambiguous, an unread one unreadable.
 * @param newest - The newest end as read.
 * @returns The observed end, or why it is unknown.
 */
function toChildEnd(newest: Read<string>): ChildEnd {
  return matchRead<string, ChildEnd>(newest, {
    found: end => ({ state: 'observed', end }),
    absent: () => ({ state: 'unknown', cause: { kind: 'ambiguous' } }),
    unreadable: failure => ({ state: 'unknown', cause: { kind: 'unreadable', failure } }),
  })
}

/**
 * Tells whether a stored end stands against a different new one: the new end precedes it and the branch's live tip
 * still reaches it. The tip is read at write time, since the branch may have moved since the slice was read.
 * @param port - The engine calls.
 * @param branch - The child's branch.
 * @param end - The newly observed end.
 * @param stored - The end this session's file holds for the same lifetime.
 * @returns True when the stored end is kept, including when the live tip or either ancestry cannot be read.
 */
async function isStoredEndKept(port: EnginePort, branch: string, end: string, stored: string): Promise<boolean> {
  // why: A read port caches `rev-parse` for its whole observation, while the ref listing is always read as it is now.
  const tip = (await readLocalBranchTips(port.processes))?.get(branch)
  // why: Without the live tip, no rewrite can be told from a slower observation, so the stored end stands.
  if (!tip) return true
  // read site: child-end.isStoredEndKept
  const precedes = await judgeAncestry(port.processes, end, stored)
  if (precedes.kind !== 'yes') return precedes.kind === 'unreadable'
  return (await judgeAncestry(port.processes, stored, tip)).kind !== 'no'
}

/**
 * Finds the end that every other end precedes.
 * @param port - The engine calls.
 * @param ends - Distinct commits.
 * @returns That end; absent when the ends diverge; unreadable when no end is proven newest and an ancestry read failed, which never
 * passes for diverging ends.
 */
async function findNewest(port: EnginePort, ends: string[]): Promise<Read<string>> {
  // read site: child-end.findNewest
  const failures: ReadFailure[] = []
  for (const end of ends) {
    const preceding = await Promise.all(ends.filter(other => other !== end).map(other => judgeAncestry(port.processes, other, end)))
    if (preceding.every(judged => judged.kind === 'yes')) return { kind: 'found', value: end }
    for (const judged of preceding) if (judged.kind === 'unreadable') failures.push(judged.failure)
  }
  return failures[0] ? { kind: 'unreadable', failure: failures[0] } : { kind: 'absent' }
}
