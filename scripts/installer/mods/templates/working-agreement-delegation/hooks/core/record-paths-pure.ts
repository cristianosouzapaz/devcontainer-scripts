import { discoverRepository, runGit } from '../lib/git'
import type { Read, ReadFailure } from '../lib/read'
import { settle } from '../lib/result'
import type { EnginePort } from './engine-port'

/** A common-directory read, keeping the discovery walk's stop when it proved no repository. */
type CommonDirRead = Exclude<Read<string>, { kind: 'absent' }> | Undiscovered

/** A common directory read, or the failure that leaves the records under it unknown. */
export type RecordsCommonDir = Exclude<Read<string>, { kind: 'absent' }>

/** No repository around the session's directory, with where the discovery walk stopped. */
interface Undiscovered { kind: 'absent'; stop: string }

/** The common-directory reads of each observation, by its port's readCwd, then by session and directory. */
export type CommonDirMemo = WeakMap<EnginePort['readCwd'], Map<string, CommonDirRead>>

/** The check that verifies a common-directory read. */
export const commonDirCheck = '`git rev-parse --git-common-dir`'

/** What joins git's error to the discovery walk's answer in a failed common-directory read. */
export const walkSeparator = '; the discovery walk answered: '

/** An unfenced record replace that left the record as it was: its temporary file was never written, or every rename exited non-zero. */
export class UnwrittenError extends Error {}

/** A write whose lock was lost before its holder renamed or linked it, which therefore never ran under a lock it no longer held: an unwritten record. */
export class LostFenceError extends UnwrittenError {
  /**
   * Names the record left unwritten.
   * @param path - The record.
   */
  constructor(path: string) {
    super(`the lock over ${path} was lost before its rename, so it was not written`)
  }
}

/**
 * Names a failed common-directory read, which leaves every record under it unread.
 * @param gitError - git's first stderr line, or its exit.
 * @param walkReason - What the discovery walk answered instead of proving no repository.
 * @returns The failure, with the check that verifies it.
 */
export function commonDirFailure(gitError: string, walkReason: string): ReadFailure {
  return { what: 'the git common directory', error: `${gitError}${walkSeparator}${walkReason}`, check: commonDirCheck }
}

/**
 * Starts a new observation on a long-lived port, so the reads it memoizes are read again: a tick sees the repository as it is now.
 * @param port - The engine calls.
 * @returns The same calls, with a memo of their own.
 */
export function startObservation(port: EnginePort): EnginePort {
  return { ...port, readCwd: () => port.readCwd() }
}

/**
 * Resolves the shared git metadata directory through git, including linked worktrees, keeping the discovery walk's stop.
 * @param port - The engine calls.
 * @param memos - The caller's own memo, where a failed read is never kept.
 * @returns The directory; absent with the walk's stop when it proved no repository; unreadable otherwise.
 */
export async function resolveCommonDir(port: EnginePort, memos: CommonDirMemo): Promise<CommonDirRead> {
  const key = JSON.stringify([await port.readSessionId(), await port.readCwd()])
  const memo = memos.get(port.readCwd) ?? new Map<string, CommonDirRead>()
  memos.set(port.readCwd, memo)
  const cached = memo.get(key)
  if (cached !== undefined) return cached
  const settled = await settle(runGit(port.processes, ['rev-parse', '--path-format=absolute', '--git-common-dir']))
  // why: a git that never answered proves nothing about the directory, so the walk is not asked to classify it.
  if (!settled.isOk) return { kind: 'unreadable', failure: commonDirFailure(`git could not run: ${settled.error}`, 'not run, since git gave no answer') }
  const run = settled.value
  if (run.exitCode === 0 && run.stdout.trim()) {
    const found: CommonDirRead = { kind: 'found', value: run.stdout.trim() }
    memo.set(key, found)
    return found
  }
  const discovery = await discoverRepository(port.processes, await port.readPluginRoot(), run)
  if (discovery.kind === 'failed') return { kind: 'unreadable', failure: commonDirFailure(discovery.gitError, discovery.reason) }
  const absent: CommonDirRead = { kind: 'absent', stop: discovery.stop }
  memo.set(key, absent)
  return absent
}

/**
 * Resolves the common directory a record lives under, for a reader whose own record cannot be proven absent from the session's
 * directory: outside a repository its records are unknown, never absent.
 * @param port - The engine calls.
 * @param memos - The caller's own memo.
 * @returns The common directory, or unreadable naming git's failure or the directory no repository owns.
 */
export async function resolveRecordsCommonDir(port: EnginePort, memos: CommonDirMemo): Promise<RecordsCommonDir> {
  const read = await resolveCommonDir(port, memos)
  if (read.kind !== 'absent') return read
  return { kind: 'unreadable', failure: { what: 'the git common directory',
    error: `the session's directory ${await port.readCwd()} is in no repository (discovery: absent ${read.stop})`, check: commonDirCheck } }
}
