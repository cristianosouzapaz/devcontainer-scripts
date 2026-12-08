import { readJson, readRecordFile } from '../lib/json'
import { fail, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { removeFile } from '../lib/files'
import { parseUnitRecord } from '../domain/records'
import type { Identity, UnitRecord } from '../domain/records'
import type { EnginePort } from './engine-port'
import { matchRead } from '../lib/read'
import { describeReadFailure } from '../domain/read-direction'
import { readCommonDir, unitPath, recordsPath } from './record-paths'
import { atomicReplace, listRecordNames } from './record-store'

/** A declaration with the file it is read from. */
export interface DeclarationFile { path: string; record: UnitRecord }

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
 * @returns Every declaration, or none when no declaration was ever written.
 * @throws When the declarations cannot be listed, or a listed one cannot be read or parsed: a pruning sweep must not
 * judge a unit without its declaration.
 */
export async function readDeclarations(port: EnginePort): Promise<UnitRecord[]> {
  return (await readDeclarationFiles(port)).map(({ record }) => record)
}

/**
 * Reads every declaration on disk with its file, so a reader that finds two for one issue can name both files.
 * @param port - The engine calls.
 * @returns Every declaration with its path, or none when no declaration was ever written.
 * @throws When the declarations cannot be listed, or a listed one cannot be read or parsed, naming its file.
 */
export async function readDeclarationFiles(port: EnginePort): Promise<DeclarationFile[]> {
  const read = await readCommonDir(port)
  // read site: record-declarations.readDeclarations
  if (read.kind === 'unreadable') throw new Error(describeReadFailure(read.failure))
  if (read.kind === 'absent') return []
  const common = read.value
  const names = await listRecordNames(port, recordsPath(common, 'u'))
  return Promise.all(names.filter(name => /^[0-9a-f]+\.json$/.test(name)).map(async name => {
    const path = recordsPath(common, 'u', name)
    // why: a declaration that cannot be read or parsed is named below by its file, which fails the whole read.
    const record = parseUnitRecord(await readJson(port.files, path).catch(() => null))
    if (!record) throw new Error(`the declaration ${path} is unreadable: it holds no valid declaration`)
    return { path, record }
  }))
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
