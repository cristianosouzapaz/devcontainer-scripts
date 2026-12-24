import { settle } from '../lib/result'
import { canonicalIdentity } from '../domain/records'
import type { Identity } from '../domain/records'
import { hashObject } from '../lib/git'
import type { EnginePort } from './engine-port'
import { resolveCommonDir, resolveRecordsCommonDir, walkSeparator } from './record-paths-pure'
import type { CommonDirMemo, RecordsCommonDir } from './record-paths-pure'
import { moduleState } from '../lib/module-state'
import type { Read, ReadFailure } from '../lib/read'
import { describeReadFailure } from '../domain/read-direction'

/**
 * Whether a session is inert in an observation: its directory proven in no repository while its engine state holds no unit; governed
 * otherwise; unknown when the directory or the state could not be read.
 */
export type InertRead = { kind: 'inert'; directory: string } | { kind: 'governed' } | { kind: 'unknown' }

/** Holds where a unit's records live: the common directory and the hash its files are named by. */
interface IdentityHash { common: string; hash: string }

/**
 * A record bucket of the core's: one the sweep covers, or one whose temporary files, if any, live in subdirectories it does not reach.
 */
export type RecordBucket = typeof recordBuckets[number] | 'log' | 'end'

/**
 * Every bucket of the core's that atomicReplace writes to: pruneFiles sweeps each one's leftover temporary files. `gates` keeps the
 * core's `<runId>.json` per gate run, which the core's tick prunes a day after its settle. `turn-end`, the Stop records the core no
 * longer writes, is left on disk untouched.
 */
export const recordBuckets = ['s', 'u', 'd', 'ok', 'runs', 'host', 'v', 'locks', 'gates', 'progress', 'reported'] as const

// why: caches live with the port's readCwd, one per observation (an engine event, or one tick of the session.start port's loop); a failed common-directory read is never cached.
const memos = moduleState(() => ({ commonDirs: new WeakMap() as CommonDirMemo, identityHashes: new WeakMap<EnginePort['readCwd'], Map<string, string>>() }))

/**
 * Words the Repository row of a failed common-directory read: git's own first line, which the row's act checks.
 * @param failure - The failed read.
 * @returns The row's value.
 */
export function describeRepositoryRow(failure: ReadFailure): string {
  return `unreadable: ${failure.error.split(walkSeparator)[0]}`
}

/**
 * Reads the shared git metadata directory, including linked worktrees.
 * @param port - The engine calls.
 * @returns The absolute common directory; absent when the discovery walk proved no repository around the session's directory; unreadable otherwise.
 */
export async function readCommonDir(port: EnginePort): Promise<Read<string>> {
  const read = await resolveCommonDir(port, memos.commonDirs)
  return read.kind === 'absent' ? { kind: 'absent' } : read
}

/**
 * Judges whether the session is inert: the discovery walk proved its directory in no repository, and its engine state holds no unit,
 * so it has no records anywhere it could owe. A session holding one stays governed outside its repository, where its records are
 * unknown; a coordinator runs in its repository's main checkout. A directory or state that cannot be read leaves it unknown, never inert.
 * @param port - The engine calls of this observation.
 * @returns Inert naming the session's directory, governed, or unknown.
 */
export async function judgeInert(port: EnginePort): Promise<InertRead> {
  const read = await settle(resolveCommonDir(port, memos.commonDirs))
  if (!read.isOk || read.value.kind === 'unreadable') return { kind: 'unknown' }
  if (read.value.kind === 'found') return { kind: 'governed' }
  const held = await settle(port.readSessionState())
  if (!held.isOk) return { kind: 'unknown' }
  const state = held.value.value
  if (state && (state.unit || state.units.length)) return { kind: 'governed' }
  return { kind: 'inert', directory: await port.readCwd() }
}

/**
 * Reads the common directory a record lives under, for a reader whose own record cannot be proven absent from the session's
 * directory: outside a repository its records are unknown, never absent.
 * @param port - The engine calls.
 * @returns The common directory, or unreadable naming git's failure or the directory no repository owns.
 */
export function readRecordsCommonDir(port: EnginePort): Promise<RecordsCommonDir> {
  return resolveRecordsCommonDir(port, memos.commonDirs)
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
 * Names the core's list of the handoff notices op 4 settled on a unit branch, which a later carry-over reads as reported.
 * @param common - The git common directory.
 * @param branch - The unit branch.
 * @returns The file path.
 */
export const reportedPath = (common: string, branch: string): string => recordsPath(common, 'reported', `${encodeURIComponent(branch)}.json`)

/**
 * Names a host lock's permanent lock file in the mod's records directory, which is created once and never moved or removed.
 * @param common - The git common directory.
 * @param name - The lock's name.
 * @returns The lock file's path.
 */
export function hostLockPath(common: string, name: string): string {
  return recordsPath(common, 'locks', name)
}
