import type { ProcessHost } from '../../types'
import type { SessionLiveness } from '../domain/process-host'
import { parseHost } from '../domain/process-host'
import { removeFile } from '../lib/files'
import { isRecord } from '../lib/guards'
import { readJson, readRecordFile } from '../lib/json'
import type { Read } from '../lib/read'
import { fail, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { hasExitedZero } from '../lib/process'
import { logFailure } from './best-effort'
import type { EnginePort } from './engine-port'
import { judgeSession, stampHost } from './host'
import { atomicReplace, sweepBucket } from './record-store'
import { readCommonDir, readRecordsCommonDir, recordsPath } from './record-paths'

// why: A session's mirror is written only on its first record change and names no process, so whether another session still runs is read from this bucket, which every session refreshes on its tick, a resume changing its process.
const bucket = 'host'

/**
 * Records this session's process, when it changed since the last record; where the host exposes no full identity, removes the record a
 * previous process of this session left, so it is judged unknown rather than gone by a process that ended.
 * @param port - The engine calls.
 * @returns Once the record names this process, or none is left.
 */
export async function refreshSessionHost(port: EnginePort): Promise<void> {
  const read = await readCommonDir(port)
  const session = await port.readSessionId()
  const host = await stampHost(port, session)
  // read site: session-host.refreshSessionHost
  if (read.kind !== 'found') return
  const path = recordsPath(read.value, bucket, `${session}.json`)
  if (!host) {
    // why: an existence check that fails cannot prove the record gone, so the removal runs.
    const present = await settle(port.files.exists(path))
    if (!present.isOk || present.value) logFailure(port, 'stale session host delete', hasExitedZero(await removeFile(port.processes, path)))
    return
  }
  const text = JSON.stringify(host)
  if (await port.files.read(path).catch(() => '') !== text) await atomicReplace(port, path, text)
}

/**
 * Judges whether another session still runs, from the process it last recorded.
 * @param port - The engine calls.
 * @param sessionId - The session.
 * @returns `live` for this session or a running recorded process, `gone` once it ended, and `unknown` without a readable record.
 */
export async function readSessionLiveness(port: EnginePort, sessionId: string): Promise<SessionLiveness> {
  // read site: session-host.readSessionLiveness
  // why: a record that cannot be read names no process, which liveness judges unknown, never gone, as an absent one is.
  return judgeSession(port, sessionId, async () => recordedHost(await readHostRecord(port, sessionId)))
}

/**
 * Reads the process a session last recorded.
 * @param port - The engine calls.
 * @param sessionId - The session.
 * @returns The process; absent when the session recorded none; unreadable when the record or the git common directory cannot be read or
 * the record names no valid process.
 */
export async function readHostRecord(port: EnginePort, sessionId: string): Promise<Read<ProcessHost>> {
  const read = await readRecordsCommonDir(port)
  if (read.kind === 'unreadable') return read
  const parse = (value: unknown): Result<ProcessHost> => {
    const host = parseHost(value)
    return host ? succeed(host) : fail('it names no valid process')
  }
  return readRecordFile(port.files, recordsPath(read.value, bucket, `${sessionId}.json`), 'host record', parse)
}

/**
 * Takes the process a host read found, for a judgement that reads an absent and an unreadable record alike as no process.
 * @param read - The host read.
 * @returns The process, or undefined.
 */
export function recordedHost(read: Read<ProcessHost>): ProcessHost | undefined {
  return read.kind === 'found' ? read.value : undefined
}

/**
 * Tells whether two sessions last recorded the same process, as a session a handoff cleared and the one that went on in its process do.
 * @param port - The engine calls.
 * @param first - One session.
 * @param second - The other session.
 * @returns Whether both records are readable and name the same process.
 */
export async function isSameProcess(port: EnginePort, first: string, second: string): Promise<boolean> {
  const [one, other] = (await Promise.all([readHostRecord(port, first), readHostRecord(port, second)])).map(recordedHost)
  return !!one && !!other && isSameHost(one, other)
}

/**
 * Tells whether two recorded processes are the same one.
 * @param one - One process.
 * @param other - The other process.
 * @returns Whether every field that identifies a process matches.
 */
export function isSameHost(one: ProcessHost, other: ProcessHost): boolean {
  return one.pid === other.pid && one.pidStart === other.pidStart && one.pidns === other.pidns && one.bootId === other.bootId
}

/**
 * Removes the process record and the Stop record of every session whose recorded process ended, but for a session a spawn record still
 * names; the Stop records go first, since a session's liveness is judged from its process record.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @returns Once every record was judged.
 */
export async function pruneSessionHosts(port: EnginePort, common: string): Promise<void> {
  // why: a coordinator's tick tells a dead unit from one it cannot judge by this record, so a spawned session's outlives its process.
  const spawned = await readSpawnedSessions(port, common)
  // why: a coordinator's idle judgement anchors on a spawned unit's Stop record, so it outlives the unit's process as its process record does.
  await sweepBucket(port, common, 'turn-end', async name => {
    const session = name.match(/^([^.][^/\\]*)\.json$/)?.[1]
    if (session && !spawned.has(session) && await readSessionLiveness(port, session) === 'gone') {
      logFailure(port, 'Stop record delete', hasExitedZero(await removeFile(port.processes, recordsPath(common, 'turn-end', name))))
    }
  })
  await sweepBucket(port, common, bucket, async name => {
    const session = name.match(/^([^.][^/\\]*)\.json$/)?.[1]
    if (session && !spawned.has(session) && await readSessionLiveness(port, session) === 'gone') {
      logFailure(port, 'session host delete', hasExitedZero(await removeFile(port.processes, recordsPath(common, bucket, name))))
    }
  })
}

/**
 * Lists the sessions the spawn records name.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @returns The session ids; an unreadable record names none.
 */
async function readSpawnedSessions(port: EnginePort, common: string): Promise<Set<string>> {
  const names = (await port.files.list(recordsPath(common, 'spawn')).catch(() => [])).map(entry => entry.name).filter(name => /^\d+\.json$/.test(name))
  // why: a spawn record that cannot be read names no session, which is then judged by its process alone, as any other session is.
  const records = await Promise.all(names.map(name => readJson(port.files, recordsPath(common, 'spawn', name)).catch(() => undefined)))
  return new Set(records.flatMap(record => isRecord(record) && typeof record.sessionId === 'string' ? [record.sessionId] : []))
}
