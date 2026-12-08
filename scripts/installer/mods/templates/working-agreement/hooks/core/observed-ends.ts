import { readJson } from '../lib/json'
import { settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { removeFile } from '../lib/files'
import { runProcess } from '../lib/process'
import { sameIdentity, parseObservedEnd } from '../domain/records'
import type { Identity, ObservedEndRecord } from '../domain/records'
import type { EnginePort } from './engine-port'
import { observedEndDirectory, observedEndPath } from './record-paths'
import { atomicReplace, listRecordNames } from './record-store'

/**
 * Reads every session's observed slice end of a unit; a JSON file that is no valid observation counts as absent.
 * @param port - The engine calls.
 * @param identity - The unit identity.
 * @returns The records, or the failure of a listing or file read that must not read as no observation.
 */
export async function readObservedEnds(port: EnginePort, identity: Identity): Promise<Result<ObservedEndRecord[]>> {
  const directory = await observedEndDirectory(port, identity)
  const names = await settle(listRecordNames(port, directory))
  if (!names.isOk) return names
  const records = await settle(Promise.all(names.value.filter(name => name.endsWith('.json'))
    .map(async name => parseObservedEnd(await readJson(port.files, `${directory}/${name}`)))))
  if (!records.isOk) return records
  return succeed(records.value.filter((record): record is ObservedEndRecord => record !== null && sameIdentity(record.identity, identity)))
}

/**
 * Replaces this session's own observed slice end of a unit; no other session writes that file.
 * @param port - The engine calls.
 * @param record - The observation.
 */
export async function writeObservedEnd(port: EnginePort, record: ObservedEndRecord): Promise<void> {
  await atomicReplace(port, await observedEndPath(port, record.identity), JSON.stringify(record))
}

/**
 * Removes a unit's observed slice ends and then their directory, leaving a temporary file of a write in flight, and the directory holding it, in place.
 * @param port - The engine calls.
 * @param directory - The unit's observed end directory.
 * @throws When the directory cannot be listed or a record cannot be removed.
 */
export async function deleteObservedEnds(port: EnginePort, directory: string): Promise<void> {
  const records = (await listRecordNames(port, directory)).filter(name => name.endsWith('.json'))
  if (records.length) {
    const removed = await removeFile(port.processes, ...records.map(name => `${directory}/${name}`))
    if (!removed.isOk) throw removed.cause
  }
  // why: rmdir refuses a directory that still holds a temporary file, which may belong to a live session with no session file yet.
  await runProcess(port.processes, ['rmdir', '--', directory])
}
