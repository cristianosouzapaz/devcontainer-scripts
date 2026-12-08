import { hasOnlyKeys, isFiniteNumber, isRecord } from '../lib/guards'
import { readRecordFile } from '../lib/json'
import type { Read } from '../lib/read'
import { fail, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'
import { atomicReplace } from './record-store'
import { readCommonDir, recordsPath } from './record-paths'

/** One background task or session cron a Stop listed, copied whole from the event. */
type StopListEntry = Readonly<Record<string, unknown>>

/**
 * A session's last main-loop turn edge, as its mod recorded it: running from a turn start, or stopped at a Stop's time with the
 * background tasks and session crons that Stop listed, null for a list the event omitted, which is unknown, never empty.
 */
export interface StopRecord { v: 1; state: 'running' | 'stopped'; at: number; tasks: StopListEntry[] | null; crons: StopListEntry[] | null }

/** The record bucket the Stop records live in. */
const bucket = 'turn-end'

/**
 * Names a session's Stop record.
 * @param common - The git common directory.
 * @param session - The session.
 * @returns The file path.
 */
const stopRecordPath = (common: string, session: string): string => recordsPath(common, bucket, `${session}.json`)

/**
 * Records this session's main-loop turn start: running from now, its lists unknown until the Stop.
 * @param port - The engine calls.
 * @returns Once written; outside a repository nothing is written.
 */
export function recordTurnStart(port: EnginePort): Promise<void> {
  return writeStopRecord(port, async () => ({ v: 1, state: 'running', at: await port.now(), tasks: null, crons: null }))
}

/**
 * Records this session's main-loop Stop: stopped now, with each list the event carried copied whole, and an omitted list as unknown.
 * @param port - The engine calls.
 * @param tasks - The event's background tasks, if it carried them.
 * @param crons - The event's session crons, if it carried them.
 * @returns Once written; outside a repository nothing is written.
 */
export function recordStop(port: EnginePort, tasks: readonly object[] | undefined, crons: readonly object[] | undefined): Promise<void> {
  return writeStopRecord(port, async () => ({ v: 1, state: 'stopped', at: await port.now(), tasks: tasks ? tasks.map(copyEntry) : null, crons: crons ? crons.map(copyEntry) : null }))
}

/**
 * Reads a session's Stop record.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param session - The session.
 * @returns The record, absent when none was written, or unreadable with why.
 */
export function readStopRecord(port: EnginePort, common: string, session: string): Promise<Read<StopRecord>> {
  return readRecordFile(port.files, stopRecordPath(common, session), 'Stop record', parseStopRecord)
}

/**
 * Writes this session's Stop record.
 * @param port - The engine calls.
 * @param build - Builds the record.
 * @returns Once written.
 */
async function writeStopRecord(port: EnginePort, build: () => Promise<StopRecord>): Promise<void> {
  const read = await readCommonDir(port)
  // read site: stop-record.writeStopRecord
  if (read.kind !== 'found') return
  await atomicReplace(port, stopRecordPath(read.value, await port.readSessionId()), JSON.stringify(await build()))
}

/**
 * Copies a listed entry, every field kept, as plain data.
 * @param entry - The entry.
 * @returns The copy.
 */
function copyEntry(entry: object): StopListEntry {
  return JSON.parse(JSON.stringify(entry)) as StopListEntry
}

/**
 * Validates a Stop record read from disk.
 * @param value - The decoded JSON.
 * @returns The record, or its defect.
 */
function parseStopRecord(value: unknown): Result<StopRecord> {
  if (!isRecord(value) || !hasOnlyKeys(value, ['v', 'state', 'at', 'tasks', 'crons']) || value.v !== 1) return fail('it is not a v1 record of state, at, tasks and crons')
  if (value.state !== 'running' && value.state !== 'stopped') return fail('its state is neither running nor stopped')
  if (!isFiniteNumber(value.at)) return fail('its at is not a time')
  const list = (field: unknown): StopListEntry[] | null | undefined => field === null ? null : Array.isArray(field) && field.every(isRecord) ? field : undefined
  const tasks = list(value.tasks)
  const crons = list(value.crons)
  if (tasks === undefined || crons === undefined) return fail('its tasks or crons is neither a list of objects nor null')
  return succeed({ v: 1, state: value.state, at: value.at, tasks, crons })
}
