import { isRecord } from '../lib/guards'
import { readJson, readRecordFile } from '../lib/json'
import { fail, formatErrorLine, succeed } from '../lib/result'
import type { Read } from '../lib/read'
import { describeReadFailure } from '../domain/read-direction'
import type { EnginePort } from './engine-port'
import { isConfirmedAbsent } from './record-store'
import { readCommonDir, readRecordsCommonDir, recordsPath } from './record-paths'

/**
 * What a retirement kept: the ref holding the branch tip, the checkout moved aside, the command that resumes the work, and the command
 * that reclaims the checkout's disk, which only the user runs.
 */
export interface Archive { v: 1; issue: number; branch: string; ref: string; checkout: string | null; restore: string; reclaim: string | null }

// why: Beside the other records, under the common directory every worktree shares, so a coordinator's report reads them.
export const retiredBucket = 'retired'

/**
 * Reads, strictly, the restore branches an issue's retirements name, `<branch>-retired-<stamp>`, which a unit-branch lookup never adopts.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @returns The restore branch names; unreadable when the archive directory or one of the issue's archives cannot be read or is not valid.
 */
export async function readRestoreBranches(port: EnginePort, issue: number): Promise<Read<Set<string>>> {
  const common = await readRecordsCommonDir(port)
  if (common.kind === 'unreadable') return common
  const directory = recordsPath(common.value, retiredBucket)
  const failure = (error: string, path = directory): Read<Set<string>> => ({ kind: 'unreadable', failure: { what: `#${issue}'s retirement archives`, isPlural: true, error, check: `\`ls ${path}\`` } })
  // read site: retire-archives.readRestoreBranches
  const listed = await port.files.list(directory).then(succeed, (error: unknown) => fail(formatErrorLine(error)))
  if (!listed.isOk) return await isConfirmedAbsent(port, directory) ? { kind: 'found', value: new Set() } : failure(`the listing failed (${listed.error})`)
  const names = listed.value.map(entry => entry.name).filter(name => new RegExp(`^${issue}-\\d{8}T\\d{6}Z\\.json$`).test(name))
  const branches = new Set<string>()
  for (const name of names) {
    const read = await readRecordFile(port.files, `${directory}/${name}`, 'retirement archive', value => {
      const archive = parseArchive(value)
      return archive?.issue === issue ? succeed(archive) : fail('it holds no valid archive of this issue')
    })
    if (read.kind === 'unreadable') return { kind: 'unreadable', failure: { ...read.failure, check: `\`jq . ${directory}/${name}\`` } }
    if (read.kind === 'found') branches.add(`${read.value.branch}-retired-${read.value.ref.split('/').at(-1) ?? ''}`)
  }
  return { kind: 'found', value: branches }
}

/**
 * Validates an archive record read from disk.
 * @param value - The decoded JSON.
 * @returns The archive, or null.
 */
function parseArchive(value: unknown): Archive | null {
  const isNullableText = (field: unknown): field is string | null => field === null || typeof field === 'string'
  if (!isRecord(value) || value.v !== 1 || typeof value.issue !== 'number' || typeof value.branch !== 'string' || typeof value.ref !== 'string'
    || typeof value.restore !== 'string' || !isNullableText(value.checkout) || !isNullableText(value.reclaim)) return null
  return { v: 1, issue: value.issue, branch: value.branch, ref: value.ref, checkout: value.checkout, restore: value.restore, reclaim: value.reclaim }
}

/**
 * Names the directory a retirement archives the unit's mailbox in, beside its archive record.
 * @param common - The git common directory.
 * @param archive - The retirement's archive.
 * @returns The path.
 */
export function mailArchivePath(common: string, archive: Archive): string {
  return recordsPath(common, retiredBucket, `${archive.issue}-${archive.ref.split('/').at(-1) ?? ''}-mail`)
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
  const directory = recordsPath(common.value, retiredBucket)
  const names = (await port.files.list(directory).catch(() => [])).map(entry => entry.name).filter(name => name.startsWith(`${issue}-`) && name.endsWith('.json')).sort()
  // why: an archive that cannot be read is left out, so one bad file never hides the issue's other retirements.
  const archives = await Promise.all(names.map(async name => parseArchive(await readJson(port.files, `${directory}/${name}`).catch(() => null))))
  return archives.filter((archive): archive is Archive => archive?.issue === issue)
}
