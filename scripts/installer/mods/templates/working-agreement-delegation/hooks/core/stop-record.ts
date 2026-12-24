import { hasOnlyKeys, isFiniteNumber, isRecord } from '../lib/guards'
import { readRecordFile } from '../lib/json'
import type { Read } from '../lib/read'
import { fail, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'
import { atomicReplace } from './delegation-store'
import { readRecordsCommonDir, layerPath } from './delegation-records'
import { isMonitorTask } from '../domain/wake'

/** One background task or session cron a Stop listed, copied whole from the event. */
type StopListEntry = Readonly<Record<string, unknown>>

/**
 * A session's last main-loop turn edge, as its mod recorded it: running from a turn start, or stopped at a Stop's time with the
 * background tasks and session crons that Stop listed, null for a list the event omitted, which is unknown, never empty; with the turn
 * it belongs to, null when the layer could not name it (a record written before the field has none).
 */
export interface StopRecord { v: 1; state: 'running' | 'stopped'; at: number; tasks: StopListEntry[] | null; crons: StopListEntry[] | null; turn?: string | null }

/**
 * Names a session's Stop record.
 * @param common - The git common directory.
 * @param session - The session.
 * @returns The file path.
 */
const stopRecordPath = (common: string, session: string): string => layerPath(common, 'dstop', `${session}.json`)

/**
 * Records this session's main-loop turn start: running from now, its lists unknown until the Stop.
 * @param port - The engine calls.
 * @param turn - The turn that starts.
 * @returns Once written; outside a repository nothing is written.
 */
export function recordTurnStart(port: EnginePort, turn: string): Promise<void> {
  return writeStopRecord(port, async () => ({ v: 1, state: 'running', at: await port.now(), tasks: null, crons: null, turn }))
}

/**
 * Records this session's main-loop Stop: stopped now, with each list the event carried copied whole, and an omitted list as unknown.
 * @param port - The engine calls.
 * @param tasks - The event's background tasks, if it carried them.
 * @param crons - The event's session crons, if it carried them.
 * @param turn - The turn the Stop ends, null when the layer cannot name it.
 * @returns Once written; outside a repository nothing is written.
 */
export function recordStop(port: EnginePort, tasks: readonly object[] | undefined, crons: readonly object[] | undefined, turn: string | null): Promise<void> {
  return writeStopRecord(port, async () => ({ v: 1, state: 'stopped', at: await port.now(), tasks: tasks ? tasks.map(copyEntry) : null, crons: crons ? crons.map(copyEntry) : null, turn }))
}

/**
 * Tells whether this session's last Stop ended a turn quietly: a Stop recorded for that turn whose lists were both given, with no
 * session cron and no background task but the layer's own monitor.
 * @param port - The engine calls.
 * @param turn - The turn that ended.
 * @returns Null when it did, else why not.
 */
export async function findStopNoise(port: EnginePort, turn: string): Promise<string | null> {
  const common = await readRecordsCommonDir(port)
  if (common.kind !== 'found') return 'no Stop record: this session is in no repository the layer can read'
  const read = await readStopRecord(port, common.value, await port.readSessionId())
  if (read.kind !== 'found') return read.kind === 'absent' ? 'no Stop for this turn' : `Stop record unreadable (${read.failure.error})`
  const stop = read.value
  if (stop.state !== 'stopped' || stop.turn !== turn) return 'no Stop for this turn'
  const others = stop.tasks?.filter(task => !isMonitorTask(task)) ?? []
  if (stop.tasks && stop.crons && !others.length && !stop.crons.length) return null
  return `Stop not quiet (${[...stop.tasks ? [] : ['no task list'], ...others.map(task => `${String(task.type)}:${String(task.description ?? '')}`), stop.crons ? `crons ${stop.crons.length}` : 'no cron list'].join(', ')})`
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
  const read = await readRecordsCommonDir(port)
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
  if (!isRecord(value) || !hasOnlyKeys(value, ['v', 'state', 'at', 'tasks', 'crons', 'turn']) || value.v !== 1) return fail('it is not a v1 record of state, at, tasks, crons and turn')
  if (value.state !== 'running' && value.state !== 'stopped') return fail('its state is neither running nor stopped')
  if (!isFiniteNumber(value.at)) return fail('its at is not a time')
  const list = (field: unknown): StopListEntry[] | null | undefined => field === null ? null : Array.isArray(field) && field.every(isRecord) ? field : undefined
  const tasks = list(value.tasks)
  const crons = list(value.crons)
  if (tasks === undefined || crons === undefined) return fail('its tasks or crons is neither a list of objects nor null')
  if (value.turn !== undefined && value.turn !== null && typeof value.turn !== 'string') return fail('its turn is neither a string nor null')
  return succeed({ v: 1, state: value.state, at: value.at, tasks, crons, ...value.turn === undefined ? {} : { turn: value.turn } })
}
