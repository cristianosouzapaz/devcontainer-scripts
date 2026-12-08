import { settle } from '../lib/result'
import { canonicalIdentity } from '../domain/records'
import type { Identity } from '../domain/records'
import { discoverRepository, runGit, hashObject } from '../lib/git'
import type { EnginePort } from './engine-port'
import { moduleState } from '../lib/module-state'
import type { Read, ReadFailure } from '../lib/read'
import { describeReadFailure } from '../domain/read-direction'
import type { mailBoxes } from '../domain/mail'

/** A common-directory read, keeping the discovery walk's stop when it proved no repository. */
type CommonDirRead = Exclude<Read<string>, { kind: 'absent' }> | Undiscovered

/** A common directory read, or the failure that leaves the records under it unknown. */
export type RecordsCommonDir = Exclude<Read<string>, { kind: 'absent' }>

/** No repository around the session's directory, with where the discovery walk stopped. */
interface Undiscovered { kind: 'absent'; stop: string }

/** Holds where a unit's records live: the common directory and the hash its files are named by. */
interface IdentityHash { common: string; hash: string }

/** A record bucket: a swept one, or one whose temporary files, if any, live in subdirectories the sweep does not reach. */
export type RecordBucket = typeof recordBuckets[number] | 'sign' | 'log' | 'end' | 'verify' | 'mail'

/**
 * Every bucket atomicReplace writes to: pruneFiles sweeps each one's leftover temporary files. `owed` keeps a step's done the mod
 * could not send, one `<step id>.json` each holding the step id, the reply's id, the recipient, the issue, the mod's outcome line, and
 * the count and last error of its failed resends, and whether a prompt named it as stuck, until a resend lands. `merge-gates` keeps
 * one `<parent>.json` per parent whose merge gate is pending or whose outcome waits for the next merge_child, and the `.settled` claim
 * of each gate whose outcome was settled; pruning never removes either.
 */
export const recordBuckets = ['s', 'u', 'd', 'ok', 'runs', 'delegation', 'delegated', 'spawn', 'host', 'notices', 'retired', 'v', 'forwards', 'comments', 'deadletters', 'dd', 'stalls', 'locks', 'owed', 'rung', 'merge-gates', 'turn-end', 'progress'] as const

/** The check that verifies a common-directory read. */
export const commonDirCheck = '`git rev-parse --git-common-dir`'

/** What joins git's error to the discovery walk's answer in a failed common-directory read. */
const walkSeparator = '; the discovery walk answered: '

// why: caches live with the port's readCwd, one per observation (an engine event, or one tick of the session.start port's loop); a failed common-directory read is never cached.
const memos = moduleState(() => ({ commonDirs: new WeakMap<EnginePort['readCwd'], Map<string, CommonDirRead>>(), identityHashes: new WeakMap<EnginePort['readCwd'], Map<string, string>>() }))

// why: Beside the other records under the common directory, so the coordinator's /flow report reads every unit's notices.
export const noticeBucket = 'notices'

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
 * Words the Repository row of a failed common-directory read: git's own first line, which the row's act checks.
 * @param failure - The failed read.
 * @returns The row's value.
 */
export function describeRepositoryRow(failure: ReadFailure): string {
  return `unreadable: ${failure.error.split(walkSeparator)[0]}`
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
 * @returns The directory; absent with the walk's stop when it proved no repository; unreadable otherwise.
 */
async function resolveCommonDir(port: EnginePort): Promise<CommonDirRead> {
  const key = JSON.stringify([await port.readSessionId(), await port.readCwd()])
  const memo = memos.commonDirs.get(port.readCwd) ?? new Map<string, CommonDirRead>()
  memos.commonDirs.set(port.readCwd, memo)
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
 * Reads the shared git metadata directory, including linked worktrees.
 * @param port - The engine calls.
 * @returns The absolute common directory; absent when the discovery walk proved no repository around the session's directory; unreadable otherwise.
 */
export async function readCommonDir(port: EnginePort): Promise<Read<string>> {
  const read = await resolveCommonDir(port)
  return read.kind === 'absent' ? { kind: 'absent' } : read
}

/**
 * Reads the common directory a record lives under, for a reader whose own record cannot be proven absent from the session's
 * directory: outside a repository its records are unknown, never absent.
 * @param port - The engine calls.
 * @returns The common directory, or unreadable naming git's failure or the directory no repository owns.
 */
export async function readRecordsCommonDir(port: EnginePort): Promise<RecordsCommonDir> {
  const read = await resolveCommonDir(port)
  if (read.kind !== 'absent') return read
  return { kind: 'unreadable', failure: { what: 'the git common directory',
    error: `the session's directory ${await port.readCwd()} is in no repository (discovery: absent ${read.stop})`, check: commonDirCheck } }
}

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
 * Names a unit's file in a record bucket by its identity's hash.
 * @param port - The engine calls.
 * @param identity - The branch and sorted issue set.
 * @param bucket - The record bucket holding the unit's file.
 * @param extension - The file's extension.
 * @returns The unit's file in that bucket.
 */
export async function unitPath(port: EnginePort, identity: Identity, bucket: RecordBucket = 'u', extension = 'json'): Promise<string> {
  const { common, hash } = await readIdentityHash(port, identity)
  return recordsPath(common, bucket, `${hash}.${extension}`)
}

/**
 * Hashes the canonical identity using the repository's object format, once per session, common dir and identity.
 * @param port - The engine calls.
 * @param identity - The branch and sorted issue set.
 * @returns The common directory and the identity's hash.
 */
async function readIdentityHash(port: EnginePort, identity: Identity): Promise<IdentityHash> {
  const read = await readCommonDir(port)
  // read site: record-paths.readIdentityHash
  if (read.kind === 'unreadable') throw new Error(describeReadFailure(read.failure))
  if (read.kind === 'absent') throw new Error('check out a branch first')
  const common = read.value
  const text = canonicalIdentity(identity)
  const key = JSON.stringify([await port.readSessionId(), common, text])
  const memo = memos.identityHashes.get(port.readCwd) ?? new Map<string, string>()
  memos.identityHashes.set(port.readCwd, memo)
  const cached = memo.get(key)
  if (cached !== undefined) return { common, hash: cached }
  const run = await hashObject(port.processes, text)
  if (run.exitCode !== 0 || !run.stdout.trim()) throw new Error(run.stderr || 'cannot hash unit identity')
  const hash = run.stdout.trim()
  memo.set(key, hash)
  return { common, hash }
}

/**
 * Names the directory of a unit's observed slice ends, which shares its declaration's hash and holds one file per writing session.
 * @param port - The engine calls.
 * @param identity - The unit identity.
 * @returns The directory path.
 */
export async function observedEndDirectory(port: EnginePort, identity: Identity): Promise<string> {
  const { common, hash } = await readIdentityHash(port, identity)
  return recordsPath(common, 'end', hash)
}

/**
 * Names this session's observed slice end file of a unit.
 * @param port - The engine calls.
 * @param identity - The unit identity.
 * @returns The file path.
 */
export async function observedEndPath(port: EnginePort, identity: Identity): Promise<string> {
  return `${await observedEndDirectory(port, identity)}/${await port.readSessionId()}.json`
}

/**
 * Names a unit's transition log, which shares its declaration's hash.
 * @param port - The engine calls.
 * @param identity - The unit identity.
 * @returns The log path.
 */
export const unitLogPath = (port: EnginePort, identity: Identity): Promise<string> => unitPath(port, identity, 'log', 'jsonl')

/**
 * Names the revision record beside a session mirror.
 * @param common - The git common directory.
 * @param sessionId - The session.
 * @returns The file path.
 */
export const mirrorRevisionPath = (common: string, sessionId: string): string => recordsPath(common, 's', `${sessionId}.rev`)

/**
 * Names the records a unit identity owns apart from its transition log: its declaration and its observed slice end directory.
 * @param port - The engine calls.
 * @param identity - The unit identity.
 * @returns The paths, whether or not they exist.
 */
export async function listIdentityRecords(port: EnginePort, identity: Identity): Promise<string[]> {
  const { common, hash } = await readIdentityHash(port, identity)
  return [recordsPath(common, 'u', `${hash}.json`), recordsPath(common, 'end', hash)]
}

/**
 * Builds a record bucket or file path under the repository's shared metadata.
 * @param common - The common directory.
 * @param bucket - The optional record bucket.
 * @param name - The optional filename within the bucket.
 * @returns The unchanged record location.
 */
export function recordsPath(common: string, bucket?: RecordBucket, name?: string): string {
  return `${common}/working-agreement${bucket === undefined ? '' : `/${bucket}`}${name === undefined ? '' : `/${name}`}`
}

/**
 * Names a mailbox, or one of its directories.
 * @param common - The git common directory.
 * @param address - The participant.
 * @param box - The directory, or none for the mailbox itself.
 * @returns The path.
 */
export const mailPath = (common: string, address: string, box?: typeof mailBoxes[number]): string =>
  `${recordsPath(common, 'mail')}/${address}${box ? `/${box}` : ''}`

/**
 * Names the record of the stall last reported for a unit.
 * @param common - The git common directory.
 * @param issue - The unit's issue.
 * @returns The file path.
 */
export const stallPath = (common: string, issue: number): string => recordsPath(common, 'stalls', `${issue}.json`)

/**
 * Names a unit branch's notice record.
 * @param common - The git common directory.
 * @param branch - The unit branch.
 * @returns The file path.
 */
export const noticePath = (common: string, branch: string): string => recordsPath(common, noticeBucket, `${encodeURIComponent(branch)}.json`)
