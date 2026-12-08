import type { DelegationScope, IssueRebind, RebindOutcome } from '../domain/delegation'
import { readRecordFile } from '../lib/json'
import { matchRead } from '../lib/read'
import type { Read } from '../lib/read'
import { formatErrorLine, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { readCoveringScope, recordedParents } from './delegation-coverage'
import type { EnginePort } from './engine-port'
import type { HeldLock } from './host-lock'
import { UnansweredRenameError } from './host-lock'
import { atomicReplace } from './record-store'
import { LostFenceError, readRecordsCommonDir } from './record-paths'
import { withSpawnLock } from './spawn-record'
import { parseProgress, progressPath, readSpawnRecord } from './spawn-record'
import type { Progress } from './spawn-record'

/** A spawn record as read: its raw keys, kept on rewrite, and its parsed fields. */
interface RawProgress { raw: Record<string, unknown>; progress: Progress }

/**
 * Rebinds a unit's spawn records from the session a handoff cleared to the one that continues it, under the spawn lock, so no spawn,
 * escalation or retirement reads or writes a record halfway: each record that names the previous session gets the new one and records
 * the previous one as superseded, every other field kept. Only the local records decide which are rebound; the scopes, with a fresh
 * read of a parent the issue sync has not recorded, tell a unit no scope covers from a delegated one when no record named the previous
 * session. They are read before the lock, never under it, since that parent read may wait on GitHub.
 * @param port - The engine calls.
 * @param issues - The unit's issues.
 * @param previous - The session the handoff cleared.
 * @param current - The session that continues the unit.
 * @returns What was established; never throws, a failure being an unknown outcome of each issue it left unread.
 */
export async function rebindUnitSession(port: EnginePort, issues: number[], previous: string, current: string): Promise<RebindOutcome> {
  const read = await readRecordsCommonDir(port)
  if (read.kind === 'unreadable') {
    return { kind: 'checked', issues: issues.map(issue => ({ issue, path: `spawn/${issue}.json under working-agreement in git rev-parse --git-common-dir`,
      kind: 'unknown', failure: { ...read.failure, what: `${read.failure.what}, which holds #${issue}'s spawn record,` } })) }
  }
  const common = read.value
  const unknownAll = (error: string): RebindOutcome => ({ kind: 'checked', issues: issues.map(issue => {
    const path = progressPath(common, issue)
    return { issue, path, kind: 'unknown', failure: { what: `whether ${path} names session ${current}`, error, check: path } }
  }) })
  // read site: rebind.rebindUnitSession
  const covered = await readCoveringScope(port, issues, recordedParents('read')).catch((error: unknown): Read<DelegationScope> =>
    ({ kind: 'unreadable', failure: { what: 'the delegation scopes', isPlural: true, error: formatErrorLine(error), check: '/flow status' } }))
  const held = await withSpawnLock(port, async (_common, _root, lock) => succeed(await rebindLocked(port, common, issues, previous, current, lock, covered)))
    .catch((error: unknown) => ({ isOk: false as const, error: formatErrorLine(error) }))
  return held.isOk ? held.value : unknownAll(held.error)
}

/**
 * Runs the rebind while this process holds the spawn lock.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issues - The unit's issues.
 * @param previous - The session the handoff cleared.
 * @param current - The session that continues the unit.
 * @param lock - The held spawn lock, whose rename lands each write only while the lock is held.
 * @param covered - The scope that covers the unit, read before the lock.
 * @returns What was established.
 */
async function rebindLocked(port: EnginePort, common: string, issues: number[], previous: string, current: string, lock: HeldLock,
  covered: Read<DelegationScope>): Promise<RebindOutcome> {
  const outcomes: IssueRebind[] = []
  for (const issue of issues) outcomes.push(await rebindIssue(port, common, issue, previous, current, lock))
  if (outcomes.some(entry => entry.kind !== 'unrelated')) return { kind: 'checked', issues: outcomes }
  return matchRead<DelegationScope, RebindOutcome>(covered, { found: () => ({ kind: 'checked', issues: outcomes }), absent: () => ({ kind: 'undelegated' }),
    unreadable: failure => ({ kind: 'checked', issues: outcomes, scopeError: failure }) })
}

/**
 * Rebinds one issue's spawn record.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The issue.
 * @param previous - The session the handoff cleared.
 * @param current - The session that continues the unit.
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
  if (session !== previous) return { issue, path, kind: 'unrelated', reason: session ? `it names session ${session}` : 'it names no session' }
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
