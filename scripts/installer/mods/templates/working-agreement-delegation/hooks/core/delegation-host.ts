import type { ProcessHost } from '../../types'
import type { SessionLiveness } from '../domain/process-host'
import { isSameHost, parseHost } from '../domain/process-host'
import { isAbsent, removeFile } from '../lib/files'
import { isRecord } from '../lib/guards'
import { readJsonFile, readRecordFile } from '../lib/json'
import { hasExitedZero } from '../lib/process'
import type { Read } from '../lib/read'
import { fail, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { logFailure } from './best-effort'
import { readScopes } from './delegation'
import { delegationMemory } from './delegation-memory'
import { readRecordsCommonDir, layerPath } from './delegation-records'
import type { EnginePort } from './engine-port'
import { judgeSession, readHostIdentity } from './host-judge'
import { atomicReplace } from './delegation-store'

/**
 * Names a session's host record.
 * @param common - The git common directory.
 * @param session - The session.
 * @returns The file path.
 */
export const layerHostPath = (common: string, session: string): string => layerPath(common, 'dhost', `${session}.json`)

/**
 * Records this session's process in the layer's host record whenever the record's content differs from it, so a tick refreshes a record
 * another writer changed, and writes nothing when they are equal; where the host exposes no full
 * identity, removes the record a previous process of this session left, so it is judged unknown rather than gone by a process that ended.
 * @param port - The engine calls.
 * @returns Once the record names this process, or none is left; outside a repository nothing is written.
 */
export async function stampLayerHost(port: EnginePort): Promise<void> {
  const read = await readRecordsCommonDir(port)
  if (read.kind !== 'found') return
  const path = layerHostPath(read.value, await port.readSessionId())
  const host = await readLayerIdentity(port)
  if (!host) {
    // why: an existence check that fails cannot prove the record gone, so the removal runs.
    const present = await settle(port.files.exists(path))
    if (!present.isOk || present.value) logFailure(port, 'stale layer host delete', hasExitedZero(await removeFile(port.processes, path)))
    return
  }
  const text = JSON.stringify(host)
  const held = await settle(port.files.read(path))
  // read site: delegation-host.stampLayerHost
  // why: a record that cannot be read is written again, which is harmless: the write is the same whatever it held.
  if (!held.isOk || held.value !== text) await atomicReplace(port, path, text)
}

/**
 * Reads this process's full identity for the layer's records, once a load: a process never changes it, so a later failed read keeps it.
 * @param port - The engine calls.
 * @returns The identity, or null where the host does not expose all of it.
 */
export async function readLayerIdentity(port: EnginePort): Promise<ProcessHost | null> {
  delegationMemory.host ??= (await readHostIdentity(port)).host
  return delegationMemory.host
}

/**
 * Records this session's process at the first layer hook of a load, which a reload with no session start reaches first.
 * @param port - The engine calls.
 * @returns Once stamped, or at once when this load already stamped it.
 */
export async function ensureLayerHost(port: EnginePort): Promise<void> {
  if (delegationMemory.isHostStamped) return
  // why: set before the stamp, so a session outside a repository, or one whose stamp fails, leaves it to the tick rather than retrying at every hook.
  delegationMemory.isHostStamped = true
  await stampLayerHost(port)
}

/**
 * Reads the process a session last recorded in the layer's host record.
 * @param port - The engine calls.
 * @param sessionId - The session.
 * @returns The process; absent when the session recorded none; unreadable when the record or the common directory cannot be read, or
 * the record names no valid process.
 */
export async function readLayerHostRecord(port: EnginePort, sessionId: string): Promise<Read<ProcessHost>> {
  const read = await readRecordsCommonDir(port)
  if (read.kind !== 'found') return read
  const parse = (value: unknown): Result<ProcessHost> => {
    const host = parseHost(value)
    return host ? succeed(host) : fail('it names no valid process')
  }
  return readRecordFile(port.files, layerHostPath(read.value, sessionId), 'host record', parse)
}

/**
 * Takes the process a host read found, for a judgement that reads an absent and an unreadable record alike as no process.
 * @param read - The host read.
 * @returns The process, or undefined.
 */
export function recordedLayerHost(read: Read<ProcessHost>): ProcessHost | undefined {
  return read.kind === 'found' ? read.value : undefined
}

/**
 * Judges whether a session still runs, from the process its layer host record names.
 * @param port - The engine calls.
 * @param sessionId - The session.
 * @returns `live` for this session or a running recorded process, `gone` once it ended, and `unknown` without a readable record.
 */
export async function readLayerLiveness(port: EnginePort, sessionId: string): Promise<SessionLiveness> {
  // why: a record that cannot be read names no process, which liveness judges unknown, never gone, as an absent one is.
  return judgeSession(port, sessionId, async () => recordedLayerHost(await readLayerHostRecord(port, sessionId)))
}

/**
 * Tells whether two sessions last recorded the same process, as a session a handoff cleared and the one that went on in its process do.
 * @param port - The engine calls.
 * @param first - One session.
 * @param second - The other session.
 * @returns Whether both records are readable and name the same process.
 */
export async function isSameLayerProcess(port: EnginePort, first: string, second: string): Promise<boolean> {
  const [one, other] = (await Promise.all([readLayerHostRecord(port, first), readLayerHostRecord(port, second)])).map(recordedLayerHost)
  return !!one && !!other && isSameHost(one, other)
}

/**
 * Removes the Stop record, then the host record, of every session whose recorded process ended, but for a session a spawn record names,
 * whose mirror declares a unit, or that a scope file names; the Stop records go first, since a session's liveness is judged from its host record.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @returns Once every record was judged; with the declaring sessions or any scope file unreadable, nothing is removed.
 */
export async function pruneLayerHosts(port: EnginePort, common: string): Promise<void> {
  // why: retiring a unit judges whether each session that declares it ended, so its record outlives its process, as a spawned session's does for the coordinator's tick.
  const declarers = (await port.readFlow({ form: 'session', fields: ['declarers'] })).declarers
  if (declarers?.kind !== 'found') return
  // why: a unit's mail retry judges its coordinator gone by this record, so it outlives the process while a scope names the session; a scope that cannot be read may name any session.
  const scopes = await readScopes(port)
  if (scopes.kind !== 'listed' || scopes.failures.length > 0) return
  const spawned = await readSpawnedSessions(port, common)
  if (!spawned) return
  for (const { id } of declarers.value) spawned.add(id)
  for (const { sessionId } of scopes.scopes) spawned.add(sessionId)
  for (const bucket of ['dstop', 'dhost'] as const) {
    const listed = await settle(port.files.list(layerPath(common, bucket)))
    // read site: delegation-host.pruneLayerHosts
    // why: the bucket may not exist yet, and a listing that fails removes nothing.
    if (!listed.isOk) continue
    for (const { name } of listed.value) {
      const session = /^([^.][^/\\]*)\.json$/.exec(name)?.[1]
      if (session && !spawned.has(session) && await readLayerLiveness(port, session) === 'gone') {
        logFailure(port, `layer ${bucket} delete`, hasExitedZero(await removeFile(port.processes, layerPath(common, bucket, name))))
      }
    }
  }
}

/**
 * Lists the sessions the spawn records name: each unit's session and the sessions it succeeded.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @returns The session ids, none when no unit was ever spawned; null when the bucket or a record in it cannot be read, since it may name any session.
 */
async function readSpawnedSessions(port: EnginePort, common: string): Promise<Set<string> | null> {
  const listed = await settle(port.files.list(layerPath(common, 'spawn')))
  // read site: delegation-host.readSpawnedSessions.listing
  // why: a spawn bucket that cannot be listed may name any session, so nothing is pruned; one proven absent names none.
  if (!listed.isOk) return await isAbsent(port.files, layerPath(common, 'spawn')) ? new Set() : null
  const names = listed.value.map(entry => entry.name).filter(name => /^\d+\.json$/.test(name))
  const reads = await Promise.all(names.map(name => readJsonFile(port.files, layerPath(common, 'spawn', name))))
  // read site: delegation-host.readSpawnedSessions.record
  // why: a spawn record that cannot be read may name any session, so nothing is pruned; one removed since the listing names none.
  if (reads.some(read => read.kind === 'unreadable')) return null
  const named = reads.flatMap((read): unknown[] => read.kind === 'found' && isRecord(read.value)
    ? [read.value.sessionId, ...Array.isArray(read.value.predecessors) ? read.value.predecessors as unknown[] : []] : [])
  return new Set(named.filter((session): session is string => typeof session === 'string'))
}
