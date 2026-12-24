import { formatIssueReferences, markForAgent } from '../domain/messages'
import { describeReadFailure } from '../domain/read-direction'
import { readRecordFile } from '../lib/json'
import { matchRead } from '../lib/read'
import type { ReadFailure } from '../lib/read'
import { fail, formatErrorLine, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { logFailure } from './best-effort'
import type { EnginePort } from './engine-port'
import type { HeldLock } from './host-lock'
import { UnansweredRenameError } from './host-lock'
import { atomicReplace } from './delegation-store'
import { delegationMemory } from './delegation-memory'
import { readCommonDir, readRecordsCommonDir } from './delegation-records'
import { denyUnreadableState, isLeftToAgent } from './unit-records-gate'
import { LostFenceError } from './record-paths-pure'
import { withSpawnLock } from './spawn-record'
import { parseProgress, progressPath, readSpawnRecord } from './spawn-record'
import type { Progress } from './spawn-record'

/**
 * What a rebind established for one of the carried unit's issues: its record now names this session; it names no session or does not
 * exist, so it was left alone; it names a third session, so it was left alone and this session is not the unit's; it named the previous
 * session and was not changed; whether it names this one is unknown; or a retirement marks it.
 */
export type IssueRebind = { issue: number; path: string } & ({ kind: 'rebound' } | { kind: 'unrelated' | 'unchanged'; reason: string } | { kind: 'foreign'; session: string }
  | { kind: 'unknown'; failure: ReadFailure } | { kind: 'retiring'; stamp: string })

/**
 * What the rebind of this session's carried unit left: nothing carried or nothing failed; a failure, worded; a record naming a third
 * session, worded, which is reported but denies nothing; or a retirement, worded.
 */
export type CarriedRebind = { kind: 'none' } | { kind: 'failed' | 'foreign' | 'retiring'; text: string }

/** Who asks for a rebind's outcome: the guard, which a third session's record never denies, the log or the intake, each told it once. */
type RebindReader = 'guard' | 'log' | 'intake'

/** A spawn record as read: its raw keys, kept on rewrite, and its parsed fields. */
interface RawProgress { raw: Record<string, unknown>; progress: Progress }

/**
 * Rebinds this session's carried unit, idempotently: reads through op 1 the session its unit was carried from, and gives every spawn
 * record that names that session, and is not being retired, this session instead, under the spawn lock, which it takes only then; a
 * record that names neither session is left alone. It reads no delegation scope. A carry-over this load saw rebound, or left only to third
 * sessions' records, is not read again.
 * @param port - The engine calls.
 * @param reader - Who asks: a third session's record is told the log and the intake once each.
 * @returns Nothing carried or nothing failed; else the failure, the third sessions' records or the retirement, worded; never throws.
 */
export async function rebindCarried(port: EnginePort, reader: RebindReader = 'guard'): Promise<CarriedRebind> {
  try {
    const from = (await port.readFlow({ form: 'session', fields: ['carriedFrom'] })).carriedFrom
    if (from?.kind === 'unreadable') return { kind: 'failed', text: `whether this session carries a handed-off unit is unknown (${from.why})` }
    if (from?.kind !== 'found') return { kind: 'none' }
    const current = await port.readSessionId()
    const key = `${current}:${from.value}`
    if (delegationMemory.rebound === key) return { kind: 'none' }
    if (delegationMemory.foreign?.key === key) return tellForeign(reader)
    // why: outside every repository no spawn record can be read or rewritten, so the rebind has nothing to judge; the records gate after it denies naming that, the first real cause.
    if ((await readCommonDir(port)).kind === 'absent') return { kind: 'none' }
    // why: the declaration names the carried issues without judging the unit's succession, which a carry-over onto a broken one must not need.
    const unit = (await port.readFlow({ form: 'session', fields: ['unit.declaration'] }))['unit.declaration']
    if (unit?.kind !== 'found') return unit?.kind === 'unreadable' ? { kind: 'failed', text: `the carried unit is unknown: its declaration cannot be read (${unit.why})` } : { kind: 'none' }
    const issues = unit.value.identity.issues
    const outcomes = await rebindIssues(port, issues, from.value, current)
    const failed = outcomes.filter(entry => entry.kind === 'unchanged' || entry.kind === 'unknown' || entry.kind === 'retiring')
    // why: a record a third session holds is not this session's to take, so it denies nothing, but running as the unit unaware of it would be silent wrong state.
    const foreign = outcomes.filter(entry => entry.kind === 'foreign')
    const text = [`this session carries ${formatIssueReferences(issues, ', ')} from session ${from.value}`, ...[...failed, ...foreign].map(entry => describeIssue(entry, current))].join('; ')
    if (failed.length) return { kind: failed.some(entry => entry.kind === 'retiring') ? 'retiring' : 'failed', text }
    if (!foreign.length) {
      delegationMemory.rebound = key
      return { kind: 'none' }
    }
    // why: a carry-over left only to third sessions' records has nothing more to rebind, so it is not read again, and its records are said once, at the next intake, and logged once.
    delegationMemory.foreign = { key, text, said: [] }
    return tellForeign(reader)
  } catch (error) {
    return { kind: 'failed', text: `the rebind of this session's carried unit did not finish (${formatErrorLine(error)})` }
  }
}

/**
 * Rebinds this session's carried unit where nothing shows the outcome, a Stop, a turn end or a tick: a rebind that did not bind this
 * session is logged, and the next guarded call or intake shows it.
 * @param port - The engine calls.
 */
export async function rebindLogged(port: EnginePort): Promise<void> {
  const rebound = await rebindCarried(port, 'log')
  if (rebound.kind !== 'none') logFailure(port, 'carried rebind', fail(rebound.text))
}

/**
 * Tells a reader the third sessions' records this load's carry-over was left to, once for the log and once for the intake.
 * @param reader - Who asks.
 * @returns The records, worded, or nothing when that reader was told already.
 */
function tellForeign(reader: RebindReader): CarriedRebind {
  const foreign = delegationMemory.foreign
  if (!foreign) return { kind: 'none' }
  if (reader === 'guard') return { kind: 'foreign', text: foreign.text }
  if (foreign.said.includes(reader)) return { kind: 'none' }
  delegationMemory.foreign = { ...foreign, said: [...foreign.said, reader] }
  return { kind: 'foreign', text: foreign.text }
}

/**
 * Denies every tool but send, and a subagent's handback, to a session whose carried unit's rebind failed, is unknown or meets a
 * retirement, naming the spawn record and why; it rebinds first, so a call after a carry-over runs bound to this session. A failure
 * while this session's own state is unreadable is denied in the records gate's words, on that read.
 * @param port - The engine calls.
 * @param tool - The tool called.
 * @param agentId - The subagent making the call, if any.
 * @returns The deny's text, or undefined when the call goes on.
 */
export async function denyUnrebound(port: EnginePort, tool: string, agentId: string | undefined): Promise<string | undefined> {
  if (isLeftToAgent(tool, agentId)) return undefined
  const rebound = await rebindCarried(port)
  if (rebound.kind === 'none' || rebound.kind === 'foreign') return undefined
  // why: an unreadable state is the first real cause, which the rebind's words would hide by telling a session that may carry nothing to wait for a rebind; the deny is made on the read checked here, so a state that seeds again before the records gate reads it never passes the call un-rebound.
  const unreadable = rebound.kind === 'failed' ? await denyUnreadableState(port) : undefined
  return unreadable ?? describeUnrebound(rebound)
}

/**
 * Words a rebind that did not bind this session as the guard denies it and the intake shows it; a retirement's words are also the
 * blocked prompt's, which the person reads.
 * @param rebound - The failure, the third session's record or the retirement.
 * @returns The text, marked as the working agreement's.
 */
export function describeUnrebound(rebound: Exclude<CarriedRebind, { kind: 'none' }>): string {
  if (rebound.kind === 'retiring') return markForAgent(`This session takes no more work of its carried unit, which is being retired: ${rebound.text}. Its prompts are blocked and every tool but send is denied while that retirement stands.`)
  if (rebound.kind === 'foreign') return markForAgent(`This session is not its carried unit's delegated session: ${rebound.text}.`)
  return markForAgent(`This session is not yet its carried unit's delegated session: ${rebound.text}. Every tool but send is denied until the rebind succeeds; tell your coordinator with send.`)
}

/**
 * Reads each issue's spawn record without the lock, then rebinds, under it, only those that name the previous session and are not
 * being retired.
 * @param port - The engine calls.
 * @param issues - The carried unit's issues.
 * @param previous - The session the unit was carried from.
 * @param current - This session.
 * @returns Each issue's outcome.
 */
export async function rebindIssues(port: EnginePort, issues: number[], previous: string, current: string): Promise<IssueRebind[]> {
  const read = await readRecordsCommonDir(port)
  if (read.kind !== 'found') {
    const failure = read.kind === 'unreadable' ? read.failure : { what: 'the git common directory', error: 'this session is in no repository', check: '`git rev-parse --git-common-dir`' }
    return issues.map(issue => ({ issue, path: `spawn/${issue}.json under working-agreement in git rev-parse --git-common-dir`, kind: 'unknown', failure }))
  }
  const common = read.value
  const outcomes = await Promise.all(issues.map(async (issue): Promise<IssueRebind> => {
    const path = progressPath(common, issue)
    const record = await readSpawnRecord(port, common, issue)
    if (record.kind === 'unreadable') return { issue, path, kind: 'unknown', failure: record.failure }
    if (record.kind === 'absent') return { issue, path, kind: 'unrelated', reason: 'the file does not exist' }
    if (record.value.retiring) return { issue, path, kind: 'retiring', stamp: record.value.retiring }
    const session = record.value.sessionId ?? null
    if (session === current) return { issue, path, kind: 'rebound' }
    if (session && session !== previous) return { issue, path, kind: 'foreign', session }
    return { issue, path, kind: 'unrelated', reason: session === previous ? 'due' : 'it names no session' }
  }))
  const due = outcomes.filter(entry => entry.kind === 'unrelated' && entry.reason === 'due').map(entry => entry.issue)
  if (!due.length) return outcomes
  const locked = await withSpawnLock(port, async (_common, _root, lock) => {
    const rebound: IssueRebind[] = []
    for (const issue of due) rebound.push(await rebindIssue(port, common, issue, previous, current, lock))
    return succeed(rebound)
  }).catch((error: unknown) => ({ isOk: false as const, error: formatErrorLine(error) }))
  const done = locked.isOk ? locked.value : due.map((issue): IssueRebind => {
    const path = progressPath(common, issue)
    return { issue, path, kind: 'unknown', failure: { what: `whether ${path} names session ${current}`, error: locked.error, check: path } }
  })
  return outcomes.map(entry => done.find(each => each.issue === entry.issue) ?? entry)
}

/**
 * Rebinds one issue's spawn record under the spawn lock, read again whole there.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The issue.
 * @param previous - The session the unit was carried from.
 * @param current - This session.
 * @param lock - The held spawn lock.
 * @returns What was established for the issue.
 */
async function rebindIssue(port: EnginePort, common: string, issue: number, previous: string, current: string, lock: HeldLock): Promise<IssueRebind> {
  const path = progressPath(common, issue)
  // read site: rebind.rebindIssue
  // why: the raw record is rewritten, so a field this load does not know survives the rebind.
  const read = await readRecordFile(port.files, path, 'spawn record', (value): Result<RawProgress> => {
    const parsed = parseProgress(value)
    if (!parsed.isOk) return parsed
    // why: parseProgress accepts only an object, so a parsed record is one.
    return succeed({ raw: value as Record<string, unknown>, progress: parsed.value })
  })
  return matchRead<RawProgress, Promise<IssueRebind>>(read, {
    found: ({ raw, progress }) => rewriteRecord(port, common, issue, { raw, progress }, previous, current, lock),
    absent: () => Promise.resolve({ issue, path, kind: 'unrelated', reason: 'the file does not exist' }),
    unreadable: failure => Promise.resolve({ issue, path, kind: 'unknown', failure }),
  })
}

/**
 * Words one issue's failed rebind.
 * @param entry - The issue's outcome.
 * @param current - This session.
 * @returns The clause.
 */
function describeIssue(entry: IssueRebind, current: string): string {
  const record = `#${entry.issue}'s spawn record ${entry.path}`
  if (entry.kind === 'unknown') return `${describeReadFailure(entry.failure)} (this session is ${current})`
  if (entry.kind === 'retiring') return `${record} was not changed: #${entry.issue}'s unit is being retired (retirement ${entry.stamp} is unfinished)`
  if (entry.kind === 'foreign') return `${record} names session ${entry.session}, so this session is not #${entry.issue}'s delegated unit; check that file`
  return `${record} was not changed (${entry.kind === 'unchanged' ? entry.reason : 'unknown'}); check that file`
}

/**
 * Rewrites one issue's spawn record, read whole, to name the session that continues the unit, when it names the previous one.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The issue.
 * @param record - The record as read, raw and parsed.
 * @param previous - The session the handoff cleared.
 * @param current - The session that continues the unit.
 * @param lock - The held spawn lock.
 * @returns What was established for the issue.
 */
async function rewriteRecord(port: EnginePort, common: string, issue: number, record: RawProgress, previous: string, current: string, lock: HeldLock): Promise<IssueRebind> {
  const path = progressPath(common, issue)
  const { raw, progress } = record
  // why: a unit a retirement marks is its retirement's to finish, so no session becomes it and its record is left as the retirement wrote it.
  if (progress.retiring) return { issue, path, kind: 'retiring', stamp: progress.retiring }
  const session = progress.sessionId ?? null
  if (session === current) return { issue, path, kind: 'rebound' }
  if (session && session !== previous) return { issue, path, kind: 'foreign', session }
  if (session !== previous) return { issue, path, kind: 'unrelated', reason: 'it names no session' }
  const predecessors = [...new Set([...progress.predecessors ?? [], previous])]
  // why: the fenced rename lands only while this process holds the lock, so a rebind that lost it never renames a stale copy over a newer owner's record.
  const written = await atomicReplace(port, path, JSON.stringify({ ...raw, sessionId: current, predecessors }), undefined, lock).then(() => null, (error: unknown) => error)
  if (written === null) return { issue, path, kind: 'rebound' }
  if (written instanceof LostFenceError) return { issue, path, kind: 'unchanged', reason: 'this process lost the spawn lock before the write' }
  const unverified = `whether ${path} names session ${current}`
  if (written instanceof UnansweredRenameError) {
    return { issue, path, kind: 'unknown', failure: { what: unverified, error: `its rename was never answered, so the write is unverified (${written.message})`, check: path } }
  }
  // why: the holder answered the rename as failed, so the record was not replaced; it is read back to say what it names now.
  const failed = formatErrorLine(written)
  // read site: rebind.rewriteRecord
  return matchRead<Progress, Promise<IssueRebind>>(await readSpawnRecord(port, common, issue), {
    found: async each => describeReadBack(issue, path, failed, each.sessionId ?? null, previous, current),
    absent: () => Promise.resolve(describeReadBack(issue, path, failed, null, previous, current)),
    unreadable: failure => Promise.resolve({ issue, path, kind: 'unknown', failure: { what: unverified, error: `its write failed (${failed}), and reading it back failed: ${failure.error}`, check: path } }),
  })
}

/**
 * Words a failed rebind write by what its record names when read back.
 * @param issue - The issue.
 * @param path - The record.
 * @param failed - Why the write failed.
 * @param after - The session the record names now, null for none.
 * @param previous - The session the handoff cleared.
 * @param current - The session that continues the unit.
 * @returns Rebound when it names the current session after all, else unchanged with why.
 */
function describeReadBack(issue: number, path: string, failed: string, after: string | null, previous: string, current: string): IssueRebind {
  if (after === current) return { issue, path, kind: 'rebound' }
  return { issue, path, kind: 'unchanged', reason: `its write failed: ${failed}${after === previous ? '' : `, and it now names ${after ? `session ${after}` : 'no session'}`}` }
}
