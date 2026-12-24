import type { ProcessHost } from '../../types'
import type { SessionLiveness } from '../domain/process-host'
import { parseHost } from '../domain/process-host'
import { removeFile } from '../lib/files'
import { readRecordFile } from '../lib/json'
import type { Read } from '../lib/read'
import { fail, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { hasExitedZero } from '../lib/process'
import { logFailure } from './best-effort'
import type { EnginePort } from './engine-port'
import { stampHost } from './host'
import { judgeSession } from './host-judge'
import { atomicReplace, sweepBucket } from './record-store'
import { readCommonDir, readRecordsCommonDir, recordsPath } from './record-paths'
import { readMirrors } from './session-records'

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
 * Removes the process record of every session whose recorded process ended, but for a session whose own mirror still declares a unit.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @returns Once every record was judged.
 */
export async function pruneSessionHosts(port: EnginePort, common: string): Promise<void> {
  const declaring = await readDeclaringSessions(port)
  await sweepBucket(port, common, bucket, async name => {
    const session = name.match(/^([^.][^/\\]*)\.json$/)?.[1]
    if (session && !declaring.has(session) && await readSessionLiveness(port, session) === 'gone') {
      logFailure(port, 'session host delete', hasExitedZero(await removeFile(port.processes, recordsPath(common, bucket, name))))
    }
  })
}

/**
 * Lists the sessions whose mirror declares a unit.
 * @param port - The engine calls.
 * @returns The session ids; with the mirrors unreadable, none.
 */
async function readDeclaringSessions(port: EnginePort): Promise<Set<string>> {
  // why: a retirement proves a unit's declaring sessions ended from their records, so a session whose mirror still declares a unit keeps its record.
  const mirrors = await readMirrors(port)
  return new Set(mirrors.kind === 'found' ? mirrors.value.flatMap(({ session }) => session.unit ? [session.sessionId] : []) : [])
}
