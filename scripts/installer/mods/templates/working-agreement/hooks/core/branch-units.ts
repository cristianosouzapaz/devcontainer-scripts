import { settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { sameIdentity, createEmptyUnit, mergeCreated, mergeUnique, retainRuns, settleClaim } from '../domain/records'
import type { Identity, Session, Unit, UnitEntry, UnitRecord } from '../domain/records'
import { isAncestor, readGitOutput } from '../lib/git'
import type { EnginePort } from './engine-port'
import { matchRead } from '../lib/read'
import { describeReadFailure } from '../domain/read-direction'
import { updateSession, readMirrors } from './session-records'
import { readDeclaration } from './record-declarations'

/**
 * Reads the union of a unit's evidence across every session mirror, preferring this chat.
 * @param port - The engine calls.
 * @param identity - The unit identity.
 * @returns The merged evidence.
 * @throws When a mirror or declaration cannot be read, naming it.
 */
export async function readUnit(port: EnginePort, identity: Identity): Promise<Unit> {
  return mergeUnits(port, await readEntries(port, entry => sameIdentity(entry.identity, identity)))
}

/**
 * Combines shared unit evidence while preferring a base still inherited by the branch.
 * @param port - The engine calls.
 * @param units - The active entries for the same unit.
 * @returns The merged unit with deduplicated evidence.
 */
async function mergeUnits(port: EnginePort, units: UnitEntry[]): Promise<Unit> {
  const evidence = units.reduce<Unit>((merged, unit) => ({
    ...unit, ...merged, skills: mergeUnique(merged.skills, unit.skills), verifyRuns: [...merged.verifyRuns, ...unit.verifyRuns].sort((a, b) => b.at - a.at)
      .filter((run, index, runs) => runs.findIndex(other => other.tree === run.tree && other.base === run.base) === index),
    base: merged.base ?? unit.base, baseBranch: merged.base ? merged.baseBranch : unit.baseBranch, skips: [...(merged.skips ?? []), ...(unit.skips ?? [])]
      .filter((skip, index, skips) => skips.findIndex(other => other.step === skip.step && other.reason === skip.reason) === index),
    ...(merged.steps || unit.steps ? { steps: mergeUnique(merged.steps ?? [], unit.steps ?? []) } : {}),
    ...(merged.created || unit.created ? { created: mergeCreated(merged.created ?? [], unit.created ?? []) } : {}),
    // why: A pin judges only the approval it was stored with, so both come from the same entry.
    ...(merged.approval ? { approval: merged.approval, approvedRed: merged.approvedRed } : { approval: unit.approval, approvedRed: unit.approvedRed }),
  }), createEmptyUnit())
  // why: each session counts only its own Verify calls, so the session that ran the newest one holds the current count.
  const newest = units.reduce<UnitEntry | undefined>((best, unit) => (unit.verifyRuns[0]?.at ?? -Infinity) > (best?.verifyRuns[0]?.at ?? -Infinity) ? unit : best, undefined)
  // why: each chat's claim is settled against every chat's releases before one is kept, so a claim released elsewhere never hides the one that replaced it.
  const claim = units.map(unit => settleClaim({ claim: unit.claim, created: evidence.created }).claim).find(settled => settled !== undefined)
  // why: a link is its own entry's, so the merged unit never carries one session's link into another's write.
  const { redVerifies, claim: unsettled, carriedFrom, ...rest } = evidence as Unit & { carriedFrom?: string }
  const merged = { ...rest, ...claim ? { claim } : {}, ...newest?.redVerifies === undefined ? {} : { redVerifies: newest.redVerifies }, runs: retainRuns(units.flatMap(unit => unit.runs)) }
  const bases = [...new Set(units.flatMap(unit => unit.base ? [unit.base] : []))]
  if (bases.length < 2) return merged
  const branch = units[0]?.identity.branch
  const tip = await readGitOutput(port.processes, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
  if (!tip) return merged
  // read site: branch-units.mergeUnits
  // why: isAncestor throws when git cannot answer, so an unread base is never taken for one the tip lost.
  const inherited = await Promise.all(bases.map(async base => await isAncestor(port.processes, base, tip) ? base : null))
  const base = inherited.find(base => base !== null) ?? merged.base
  return { ...merged, base, baseBranch: units.find(unit => unit.base === base)?.baseBranch }
}

/**
 * Reads the unit entries of every chat that belong to active declarations, refusing to read any record as absent.
 * @param port - The engine calls.
 * @param isWanted - Picks the entries to read, given every entry, before any declaration is read, so an unwanted entry's damaged declaration fails nothing.
 * @returns The wanted active entries.
 * @throws When the mirrors cannot be listed, or a mirror or a wanted entry's declaration cannot be read or parsed, naming it.
 */
async function readEntries(port: EnginePort, isWanted: (entry: UnitEntry, all: UnitEntry[]) => boolean): Promise<UnitEntry[]> {
  const mirrors = matchRead(await readMirrors(port), { found: value => value, absent: () => [],
    unreadable: failure => { throw new Error(describeReadFailure(failure)) } })
  const entries = mirrors.flatMap(mirror => mirror.session.units).filter((entry, _index, all) => isWanted(entry, all))
  const active = await Promise.all(entries.map(async entry => isActiveEntry(entry, await readDeclaration(port, entry.identity))))
  return entries.filter((_, index) => active[index])
}

/**
 * Tells whether a unit entry belongs to its identity's active declaration: an entry without a declaration counts only when it has no generation.
 * @param entry - The unit entry.
 * @param declaration - Its identity's declaration, if any.
 * @returns Whether the entry is evidence of the active lifetime.
 */
export function isActiveEntry(entry: UnitEntry, declaration: UnitRecord | null | undefined): boolean {
  return declaration ? declaration.generation === entry.generation : entry.generation === undefined
}

/**
 * Reads each distinct unit on a branch across all chats.
 * @param port - The engine calls.
 * @param branch - The units' branch.
 * @returns The identities with their merged evidence.
 * @throws When a record cannot be read, naming it: a record read as absent would drop a unit.
 */
export async function readBranchUnits(port: EnginePort, branch: string): Promise<UnitEntry[]> {
  return mergeEntries(port, await readEntries(port, entry => entry.identity.branch === branch))
}

/**
 * Reads each distinct unit across all chats whose merged evidence caches the given branch as its base branch, except
 * a Close out, which is never a child unit.
 * @param port - The engine calls.
 * @param baseBranch - The branch the units were cut from.
 * @returns The identities with their merged evidence, or the failure of a record read: a record read as absent would drop a unit.
 */
export async function readBaseBranchUnits(port: EnginePort, baseBranch: string): Promise<Result<UnitEntry[]>> {
  // why: only the identities some entry names this base for can count, so another unit's damaged declaration fails nothing here.
  const read: Result<UnitEntry[]> = await settle(readEntries(port, (entry, all) => all.some(other => other.baseBranch === baseBranch && sameIdentity(other.identity, entry.identity))))
  if (!read.isOk) return read
  const entries = read.value
  // why: A unit's base branch is decided across all its entries, so an entry naming another base can still be the one that counts.
  const named = entries.filter(entry => entry.baseBranch === baseBranch)
  const units = await mergeEntries(port, entries.filter(entry => named.some(other => sameIdentity(entry.identity, other.identity))))
  const cut = units.filter(unit => unit.baseBranch === baseBranch)
  const declarations = await settle(Promise.all(cut.map(unit => readDeclaration(port, unit.identity))))
  if (!declarations.isOk) return declarations
  return succeed(cut.filter((_, index) => declarations.value[index]?.flow !== 'close-out'))
}

/**
 * Merges entries into one unit per distinct identity.
 * @param port - The engine calls.
 * @param entries - The active entries.
 * @returns The identities with their merged evidence, in first-seen order.
 */
async function mergeEntries(port: EnginePort, entries: UnitEntry[]): Promise<UnitEntry[]> {
  return Promise.all(entries.filter((entry, index) => entries.findIndex(other => sameIdentity(entry.identity, other.identity)) === index)
    .map(async entry => ({ ...await mergeUnits(port, entries.filter(other => sameIdentity(entry.identity, other.identity))), identity: entry.identity })))
}

/**
 * Updates this chat's contribution to its current unit without changing other chats' records.
 * @param port - The engine calls.
 * @param session - The chat whose unit is changed.
 * @param change - Builds the new evidence.
 */
export async function updateUnits(port: EnginePort, session: Session, change: (unit: Unit) => Unit): Promise<void> {
  if (!session.unit) return
  const identity = session.unit
  await updateSession(port, async current => replaceUnitEntry(current, identity, { ...change(await readUnit(port, identity)), identity }))
}

/**
 * Replaces one identity's contribution while retaining every other unit in order, and the replaced entry's link of the same generation unless
 * the replacement names its own, so a write of evidence never drops or moves the session's place in the unit's succession, nor carries an
 * older lifetime's link into a new one.
 * @param session - The session to copy.
 * @param identity - The entry identity to replace.
 * @param entry - The replacement contribution.
 * @returns The session with the replacement appended.
 */
export function replaceUnitEntry(session: Session, identity: Identity, entry: UnitEntry): Session {
  const kept = session.units.find(unit => sameIdentity(unit.identity, identity) && unit.generation === entry.generation)?.carriedFrom
  const { carriedFrom, ...evidence } = entry
  const link = Object.hasOwn(entry, 'carriedFrom') ? carriedFrom : kept
  return { ...session, units: [...session.units.filter(unit => !sameIdentity(unit.identity, identity)), { ...evidence, ...link === undefined ? {} : { carriedFrom: link } }] }
}
