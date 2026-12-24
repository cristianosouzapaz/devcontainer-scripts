import { isRecord } from '../lib/guards'
import { readJson } from '../lib/json'
import { describeReadFailure } from '../domain/read-direction'
import type { EnginePort } from './engine-port'
import { readCommonDir, layerPath } from './delegation-records'

/**
 * What a retirement kept: the ref holding the branch tip, the checkout moved aside, the command that resumes the work, and the command
 * that reclaims the checkout's disk, which only the user runs.
 */
export interface Archive { v: 1; issue: number; branch: string; ref: string; checkout: string | null; restore: string; reclaim: string | null; released?: string[] }

// why: Beside the other records, under the common directory every worktree shares, so a coordinator's report reads them.
export const retiredBucket = 'retired'

/**
 * Validates an archive record read from disk.
 * @param value - The decoded JSON.
 * @returns The archive, or null.
 */
function parseArchive(value: unknown): Archive | null {
  const isNullableText = (field: unknown): field is string | null => field === null || typeof field === 'string'
  if (!isRecord(value) || value.v !== 1 || typeof value.issue !== 'number' || typeof value.branch !== 'string' || typeof value.ref !== 'string'
    || typeof value.restore !== 'string' || !isNullableText(value.checkout) || !isNullableText(value.reclaim)) return null
  const released = Array.isArray(value.released) && value.released.every(each => typeof each === 'string') ? { released: value.released as string[] } : {}
  return { v: 1, issue: value.issue, branch: value.branch, ref: value.ref, checkout: value.checkout, restore: value.restore, reclaim: value.reclaim, ...released }
}

/**
 * Names the directory a retirement archives the unit's mailbox in, beside its archive record.
 * @param common - The git common directory.
 * @param archive - The retirement's archive.
 * @returns The path.
 */
export function mailArchivePath(common: string, archive: Archive): string {
  return layerPath(common, retiredBucket, `${archive.issue}-${archive.ref.split('/').at(-1) ?? ''}-mail`)
}

/**
 * Reads when a retirement was made, from the compact UTC stamp its ref ends in, such as 20261104T093000Z.
 * @param archive - The retirement's archive, if any.
 * @returns The time in epoch ms, 0 with no archive or a stamp that does not parse.
 */
export function readArchiveTime(archive: Archive | undefined): number {
  const stamp = archive?.ref.split('/').at(-1)?.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z')
  const at = stamp ? Date.parse(stamp) : NaN
  return Number.isFinite(at) ? at : 0
}

/**
 * Reads every archive the retirements of an issue's units left, oldest first.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @returns The archives; none when nothing was ever retired or this session is outside a repository.
 * @throws When the git common directory cannot be read, naming the read.
 */
export async function readArchives(port: EnginePort, issue: number): Promise<Archive[]> {
  const common = await readCommonDir(port)
  // read site: retire-archives.readArchives
  if (common.kind === 'absent') return []
  if (common.kind === 'unreadable') throw new Error(describeReadFailure(common.failure))
  const directory = layerPath(common.value, retiredBucket)
  const names = (await port.files.list(directory).catch(() => [])).map(entry => entry.name).filter(name => name.startsWith(`${issue}-`) && name.endsWith('.json')).sort()
  // why: an archive that cannot be read is left out, so one bad file never hides the issue's other retirements.
  const archives = await Promise.all(names.map(async name => parseArchive(await readJson(port.files, `${directory}/${name}`).catch(() => null))))
  return archives.filter((archive): archive is Archive => archive?.issue === issue)
}
