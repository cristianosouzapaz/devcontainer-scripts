import { parseJson, readRecordFile, readTextFile } from '../lib/json'
import { fail, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { removeFile } from '../lib/files'
import { parseUnitRecord } from '../domain/records'
import type { Identity, UnitRecord } from '../domain/records'
import type { EnginePort } from './engine-port'
import { matchRead } from '../lib/read'
import { isRecord } from '../lib/guards'
import { describeReadFailure } from '../domain/read-direction'
import { readCommonDir, unitPath, recordsPath } from './record-paths'
import { atomicReplace, listRecordNames } from './record-store'

/** A declaration with the file it is read from. */
export interface DeclarationFile { path: string; record: UnitRecord }

/** The declarations a sweep over every unit may judge by, and the branches a damaged one names, whose units it must leave alone. */
export interface SoundDeclarations { records: UnitRecord[]; damaged: Set<string> }

/**
 * What a reader judges: a branch, whose own damaged declarations fail the read; an issue, whose possible damaged declarations do; or every
 * unit, hearing the branch each damaged one names, where only one that names none fails the read.
 */
export type Judged = { branch: string } | { issue: number } | { onDamaged: (branch: string) => void }

/**
 * Writes the shared flow declaration at declaration time only.
 * @param port - The engine calls.
 * @param record - The versioned declaration.
 */
export async function writeDeclaration(port: EnginePort, record: UnitRecord): Promise<void> {
  await atomicReplace(port, await unitPath(port, record.identity), JSON.stringify(record))
}

/**
 * Reads a declaration's current generation without accepting retired flows.
 * @param port - The engine calls.
 * @param identity - The unit identity.
 * @returns The declaration, or null when its file is confirmed missing.
 * @throws When the file cannot be read, is not JSON or holds no valid record, naming it: a declaration read as absent would drop its unit.
 */
export async function readDeclaration(port: EnginePort, identity: Identity): Promise<UnitRecord | null> {
  const parse = (value: unknown): Result<UnitRecord> => {
    const record = parseUnitRecord(value)
    return record ? succeed(record) : fail('it holds no valid declaration')
  }
  return matchRead(await readRecordFile(port.files, await unitPath(port, identity), 'declaration', parse), { found: record => record, absent: () => null,
    unreadable: failure => { throw new Error(describeReadFailure(failure)) } })
}

/**
 * Reads every declaration on disk, including those no session entry names any more.
 * @param port - The engine calls.
 * @param judged - The branch or issue being judged, when only a damaged declaration that may be its own fails the read.
 * @returns Every declaration, or none when no declaration was ever written.
 * @throws When the declarations cannot be listed, or a listed one cannot be read or parsed: a pruning sweep must not
 * judge a unit without its declaration.
 */
export async function readDeclarations(port: EnginePort, judged?: Judged): Promise<UnitRecord[]> {
  return (await readDeclarationFiles(port, judged)).map(({ record }) => record)
}

/**
 * Reads every declaration on disk for a sweep over all units, setting a damaged one aside by the branch its JSON names, so it fails only
 * the units on that branch.
 * @param port - The engine calls.
 * @returns The valid declarations and the damaged ones' branches.
 * @throws When the declarations cannot be listed or one cannot be read, or a damaged one names no branch, so whose it is is unknown.
 */
export async function readSoundDeclarations(port: EnginePort): Promise<SoundDeclarations> {
  const damaged = new Set<string>()
  const files = await readDeclarationFiles(port, { onDamaged: branch => { damaged.add(branch) } })
  return { records: files.map(({ record }) => record), damaged }
}

/**
 * Reads every declaration on disk with its file, so a reader that finds two for one issue can name both files.
 * @param port - The engine calls.
 * @param judged - The branch or issue being judged: a declaration that cannot be parsed but whose JSON provably names another branch, or
 * issues without the judged one, is left out, so a damaged record that is not the judged one's never fails its judgement.
 * @returns Every declaration with its path, or none when no declaration was ever written.
 * @throws When the declarations cannot be listed, or a listed one cannot be read or parsed, naming its file, unless it provably
 * belongs to another branch or issues than the one judged.
 */
export async function readDeclarationFiles(port: EnginePort, judged?: Judged): Promise<DeclarationFile[]> {
  const read = await readCommonDir(port)
  // read site: record-declarations.readDeclarations
  if (read.kind === 'unreadable') throw new Error(describeReadFailure(read.failure))
  if (read.kind === 'absent') return []
  const common = read.value
  const names = await listRecordNames(port, recordsPath(common, 'u'))
  const files = await Promise.all(names.filter(name => /^[0-9a-f]+\.json$/.test(name)).map(async name => {
    const path = recordsPath(common, 'u', name)
    // why: a read that failed is named by its failure; only text that was read fails as holding no valid declaration, unless its JSON still shows it is not the judged branch's or issue's.
    const text = await readTextFile(port.files, path)
    if (text.kind === 'unreadable') throw new Error(describeReadFailure({ ...text.failure, what: `the declaration ${path}` }))
    // why: a declaration removed since the listing is no declaration, never an invalid one.
    if (text.kind === 'absent') return null
    const parsed = parseJson(text.value)
    const raw: unknown = parsed.isOk ? parsed.value : null
    const record = parseUnitRecord(raw)
    if (record) return { path, record }
    if (judged && isOtherDeclaration(raw, judged)) return null
    throw new Error(describeReadFailure({ what: `the declaration ${path}`, error: 'it holds no valid declaration', check: path }))
  }))
  return files.filter((file): file is DeclarationFile => file !== null)
}

/**
 * Tells whether a damaged declaration's JSON provably names another branch, or issues without the judged one; a reader of every unit hears
 * the branch it names.
 * @param raw - The file's parsed JSON, null when it is not JSON.
 * @param judged - The branch or issue being judged.
 * @returns Whether it is provably another's.
 */
function isOtherDeclaration(raw: unknown, judged: Judged): boolean {
  const identity = isRecord(raw) && isRecord(raw.identity) ? raw.identity : null
  if ('onDamaged' in judged) {
    if (typeof identity?.branch === 'string') judged.onDamaged(identity.branch)
    return typeof identity?.branch === 'string'
  }
  if ('branch' in judged) return typeof identity?.branch === 'string' && identity.branch !== judged.branch
  const issues = identity?.issues
  return Array.isArray(issues) && issues.every(each => typeof each === 'number') && !issues.includes(judged.issue)
}

/**
 * Deletes a concluded identity's declaration through the process boundary.
 * @param port - The engine calls.
 * @param identity - The concluded identity with no live contribution.
 */
export async function deleteDeclaration(port: EnginePort, identity: Identity): Promise<void> {
  const removed = await removeFile(port.processes, await unitPath(port, identity))
  if (!removed.isOk) throw removed.cause
}
