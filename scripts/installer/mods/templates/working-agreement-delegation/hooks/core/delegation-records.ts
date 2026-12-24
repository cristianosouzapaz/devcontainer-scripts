import type { Read } from '../lib/read'
import { moduleState } from '../lib/module-state'
import type { EnginePort } from './engine-port'
import { resolveCommonDir, resolveRecordsCommonDir } from './record-paths-pure'
import type { CommonDirMemo, RecordsCommonDir } from './record-paths-pure'

/** A bucket the delegation layer writes. */
export type LayerBucket = typeof layerBuckets[number]

/**
 * The buckets the delegation layer writes under the records directory, which its tick sweeps and the core's pruning never touches but
 * `locks`, where each plugin keeps its host locks under names of its own. `dhost` holds each session's process, `dstop` each session's
 * last main-loop turn edge, `dlog` each unit's layer events, `sign` the signing scripts. `owed` keeps a step's done the mod could not send, one `<step id>.json` each
 * holding the step id, the reply's id, the recipient, the issue, the mod's outcome line, and the count and last error of its failed
 * resends, and whether a prompt named it as stuck, until a resend lands. `merge-gates` keeps one `<parent>.json` per parent whose merge
 * gate is pending or whose outcome waits for the next merge_child, and the `.settled` claim of each gate whose outcome was settled;
 * pruning never removes either.
 */
export const layerBuckets = ['delegation', 'delegated', 'spawn', 'notices', 'retired', 'comments', 'deadletters', 'dd', 'stalls', 'owed', 'rung',
  'merge-gates', 'mail', 'dhost', 'dstop', 'dlog', 'sign', 'locks'] as const

// why: the layer keeps a memo of its own, one per observation, as the core's lives in the core's module; a failed read is never kept.
const memo = moduleState(() => ({ commonDirs: new WeakMap() as CommonDirMemo }))

/**
 * Reads the shared git metadata directory the layer's records live under, linked worktrees included.
 * @param port - The engine calls.
 * @returns The absolute common directory; absent when the discovery walk proved no repository around the session's directory; unreadable otherwise.
 */
export async function readCommonDir(port: EnginePort): Promise<Read<string>> {
  const read = await resolveCommonDir(port, memo.commonDirs)
  return read.kind === 'absent' ? { kind: 'absent' } : read
}

/**
 * Reads the common directory a layer record lives under, for a reader whose own record cannot be proven absent from the session's
 * directory: outside a repository its records are unknown, never absent.
 * @param port - The engine calls.
 * @returns The common directory, or unreadable naming git's failure or the directory no repository owns.
 */
export function readRecordsCommonDir(port: EnginePort): Promise<RecordsCommonDir> {
  return resolveRecordsCommonDir(port, memo.commonDirs)
}

/**
 * Names the records directory under the repository's shared metadata.
 * @param common - The git common directory.
 * @returns The path.
 */
export const recordsDirectory = (common: string): string => `${common}/working-agreement`

/**
 * Names a layer record bucket, or a file in one, under the repository's shared metadata.
 * @param common - The git common directory.
 * @param bucket - The bucket.
 * @param name - The optional filename within the bucket.
 * @returns The path.
 */
export function layerPath(common: string, bucket: LayerBucket, name?: string): string {
  return `${recordsDirectory(common)}/${bucket}${name === undefined ? '' : `/${name}`}`
}

/**
 * Names the record of the stall last reported for a unit.
 * @param common - The git common directory.
 * @param issue - The unit's issue.
 * @returns The file path.
 */
export const stallPath = (common: string, issue: number): string => layerPath(common, 'stalls', `${issue}.json`)

/**
 * Names a unit branch's notice record, beside the other records under the common directory, so the coordinator's `/flow report` reads
 * every unit's notices.
 * @param common - The git common directory.
 * @param branch - The unit branch.
 * @returns The file path.
 */
export const noticePath = (common: string, branch: string): string => layerPath(common, 'notices', `${encodeURIComponent(branch)}.json`)

/**
 * Names the spawn lock's permanent lock file, which is created once and never moved or removed.
 * @param common - The git common directory.
 * @returns The lock file's path.
 */
export const spawnLockPath = (common: string): string => layerPath(common, 'locks', 'spawn')
