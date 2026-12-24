import { readJson, readRecordFile } from '../lib/json'
import { fail, formatErrorLine, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { createQueue } from '../lib/queue'
import { createEmptySession, sameIdentity, parseSession, parseUnitRecord } from '../domain/records'
import type { Session, SessionRecord } from '../domain/records'
import type { EnginePort } from './engine-port'
import { sessionMemory } from './session-memory'
import { holdError } from './record-io'
import { transactProcess } from './process-state'
import { publishFenced } from './session-publish'
import { isFiniteNumber, isRecord } from '../lib/guards'
import { readFault } from './fault-registry'
import { moduleState } from '../lib/module-state'
import { matchRead } from '../lib/read'
import type { Read } from '../lib/read'
import { describeReadFailure } from '../domain/read-direction'
import { readCommonDir, readRecordsCommonDir, unitPath, mirrorRevisionPath, recordsPath } from './record-paths'
import { commonDirCheck } from './record-paths-pure'
import { atomicReplace, isConfirmedAbsent } from './record-store'

/** The process a session mirror was written in and the `$.state` version it was written from. */
interface MirrorRevision { v: 1; generation: string; version: number }

/** A session's mirror file, as read with its path and modification time. */
export interface SessionMirror { path: string; session: SessionRecord; mtimeMs: number | null }

/**
 * A session with the version of the authoritative value it was read from; marked unseeded when it is the empty record an unseeded
 * session reads outside every repository, which nothing may write.
 */
export interface VersionedSession { session: Session; version: number; isUnseeded?: true }

/** This chat's raw engine state, or why it cannot be known; marked unseeded when it is the empty record of an unseeded session outside every repository. */
export type SeededState = ({ kind: 'found'; value: SessionRecord; isUnseeded?: true }) | Extract<Read<SessionRecord>, { kind: 'unreadable' }>

/** A session write that landed: mirrored, or unmirrored with why, which readers in other sessions then lag behind until the tick publishes it. */
export type SessionWrite = (VersionedSession & { kind: 'written' }) | (VersionedSession & { kind: 'unmirrored'; error: string })

/** Maps the fresh session to the next one, or to null for no write; it may run more than once, so it has no side effects. */
type SessionChange = (session: Session) => Session | null | Promise<Session | null>

// why: a miss means another dispatch wrote in between; this many in a row means a writer that never settles.
const sessionWriteAttempts = 5

const mirrorQueue = moduleState(() => ({ run: createQueue() }))

/**
 * Seeds authoritative state from this chat's mirror while it is unseeded; only a mirror confirmed missing seeds an empty record. Outside
 * every repository nothing is seeded: the mirror, if any, lives in a repository the session is not in, and an empty seed there would
 * later overwrite it.
 * @param port - The engine calls.
 * @throws When the mirror cannot be read, is no valid record or names another session, naming the file: an empty seed would overwrite the
 * record it holds, so nothing is written.
 */
export async function initializeSession(port: EnginePort): Promise<void> {
  const held = await port.readSessionState()
  if (held.value !== undefined) return
  // why: a sharing port keeps the session id it first read but reads the state live, so after a /clear during its call the kept id would seed the cleared chat with the previous chat's record.
  const live = port.unshared ?? port
  const sid = await live.readSessionId()
  const read = await readCommonDir(port)
  // read site: session-records.initializeSession.common
  if (read.kind === 'unreadable') throw new Error(describeReadFailure(read.failure))
  if (read.kind === 'absent') return
  const path = recordsPath(read.value, 's', `${sid}.json`)
  const parse = (value: unknown): Result<SessionRecord> => {
    const record = parseSession(value)
    if (!record) return fail('it holds no valid session record')
    return record.sessionId === sid ? succeed(record) : fail(`it names session ${record.sessionId}, not ${sid}`)
  }
  // read site: session-records.initializeSession
  const saved = matchRead(await readRecordFile(port.files, path, 'session mirror', parse), { found: record => record, absent: () => stripSession(createEmptySession(sid)),
    unreadable: failure => { throw new Error(describeReadFailure({ ...failure, check: `\`jq . ${path}\`` })) } })
  // why: never fenced by a spawn-lock hold: the seed copies this chat's own mirror into its own engine state, guarded by the engine's compare-and-set, which passes between two unseeded chats; so the id is read again, and only a /clear within the one host round trip before the write is missed.
  if (await live.readSessionId() !== sid || !await port.writeSessionState(saved, held.version)) await initializeSession(port)
}

/**
 * Reads this chat's raw engine state without the declaration file: an unseeded state is seeded once from the session mirror and read
 * again; a state still unseeded outside every repository is the empty record, marked unseeded, and any other still unseeded, or a read
 * that failed, is unreadable, never an empty record.
 * @param port - The engine calls.
 * @returns The raw record, or why it cannot be known.
 */
export async function readSeededState(port: EnginePort): Promise<SeededState> {
  const what = "this session's engine state"
  try {
    const first = await port.readSessionState()
    if (first.value !== undefined) return { kind: 'found', value: first.value }
    const seed = await settle(initializeSession(port))
    // read site: session-records.readSeededState
    const second = await port.readSessionState()
    if (second.value !== undefined) return { kind: 'found', value: second.value }
    if (seed.isOk && (await readCommonDir(port)).kind === 'absent') return { kind: 'found', value: stripSession(createEmptySession(await port.readSessionId())), isUnseeded: true }
    return { kind: 'unreadable', failure: { what, error: `it is unseeded, and its seed from the session mirror failed (${seed.isOk ? 'the seed wrote nothing' : seed.error})`,
      check: `${commonDirCheck} and the session mirror under it` } }
  } catch (error) {
    return { kind: 'unreadable', failure: { what, error: formatErrorLine(error), check: 'the session state, by asking the user to restart the session' } }
  }
}

/**
 * Reads this chat's authoritative state and derives its flow solely from the shared declaration.
 * @param port - The engine calls.
 * @returns The session with its current flow and issue set.
 */
export async function readSession(port: EnginePort): Promise<Session> {
  return (await readVersionedSession(port)).session
}

/**
 * Reads this chat's authoritative state with its version, deriving its flow solely from the shared declaration.
 *
 * Within one dispatch the value is the dispatch's moment: only its own writes and a missed compare-and-set move it on.
 * @param port - The engine calls.
 * @returns The session with its current flow and issue set, and the version it was read at.
 */
export async function readVersionedSession(port: EnginePort): Promise<VersionedSession> {
  // why: A seed that failed at startup is retried by every read until it lands, never replaced by an empty record.
  const first = await port.readSessionState()
  if (first.value === undefined) await initializeSession(port)
  const held = first.value === undefined ? await port.readSessionState() : first
  const saved = held.value ?? stripSession(createEmptySession(await port.readSessionId()))
  const declaration = saved.unit ? parseUnitRecord(await readJson(port.files, await unitPath(port, saved.unit))) : null
  const flow = declaration && saved.unit && sameIdentity(declaration.identity, saved.unit) ? declaration.flow : null
  return { session: { ...saved, flow, issues: saved.unit?.issues ?? [] }, version: held.version, ...held.value === undefined ? { isUnseeded: true as const } : {} }
}

/**
 * Separates persisted session facts from derived flow and issue fields.
 * @param session - The session with its derived fields.
 * @returns A detached session record suitable for persistence.
 */
function stripSession(session: Session): SessionRecord {
  const { flow, issues, ...record } = session
  return JSON.parse(JSON.stringify(record)) as SessionRecord
}

/**
 * Applies a change to the fresh session with compare-and-set and mirrors the resulting whole value.
 *
 * A missed write re-reads, which the engine answers with the current value, and applies the change again,
 * so a record is never built from a read older than the one it replaces.
 * @param port - The engine calls.
 * @param change - Builds the next session from the fresh one.
 * @param attempt - The attempt this call makes.
 * @returns The written session with its version, as written, or as unmirrored with why when the write landed and only its mirror failed,
 * which readers in other sessions then lag behind until the tick publishes it; null when the change wrote nothing.
 * @throws When the write itself failed.
 */
export function updateSession(port: EnginePort, change: (session: Session) => Session | Promise<Session>, attempt?: number): Promise<SessionWrite>

/**
 * Applies a change that may write nothing to the fresh session with compare-and-set.
 * @param port - The engine calls.
 * @param change - Builds the next session from the fresh one, or null to write nothing.
 * @param attempt - The attempt this call makes.
 * @returns The written session with its version, or null when the change wrote nothing.
 * @throws When the write itself failed.
 */
export function updateSession(port: EnginePort, change: SessionChange, attempt?: number): Promise<SessionWrite | null>

/**
 * Implements both forms of updateSession: a change that returns null writes nothing.
 * @param port - The engine calls.
 * @param change - Builds the next session from the fresh one.
 * @param attempt - The attempt this call makes.
 * @returns The write, or null when the change wrote nothing.
 * @throws When the write itself failed.
 */
export async function updateSession(port: EnginePort, change: SessionChange, attempt = 1): Promise<SessionWrite | null> {
  const held = await readVersionedSession(port)
  // why: an unseeded session outside every repository is seeded only at its first governed observation, so an empty seed never overwrites its mirror.
  if (held.isUnseeded) throw new Error(`nothing was written: ${await port.readCwd()} is not in a git repository`)
  const next = await change(held.session)
  if (!next) return null
  if (await port.writeSessionState(stripSession(next), held.version)) {
    const written = { session: next, version: held.version + 1 }
    return mirrorSession(port, false).then((): SessionWrite => ({ kind: 'written', ...written }),
      (error: unknown): SessionWrite => ({ kind: 'unmirrored', ...written, error: error instanceof Error ? error.message : String(error) }))
  }
  if (attempt < sessionWriteAttempts) return updateSession(port, change, attempt + 1)
  const error = `session record: ${attempt} writes in a row lost to newer ones`
  sessionMemory.recordError = holdError(sessionMemory.recordError, error, await port.now())
  throw new Error(error)
}

/**
 * Serializes this chat's mirror writes from authoritative state, never landing a snapshot older than the mirror already written. Two
 * module loads of one session are live together after a reload, and readers in other sessions, as /flow report and merge_child, take
 * issue facts from this mirror. So the mirror is written under the session's publish lock, from the session read under it,
 * and only when the revision beside it, the process and the `$.state` version it was written from, is not newer; a revision or process
 * state that cannot be read writes nothing. The revision is
 * written before the mirror, so a failure between the two renames leaves the fence ahead of the mirror, never behind: the mirror's own
 * format has no room for it, as every reader of it refuses unknown keys. A mirror of another process is never older, since that
 * process ended before this one began. A publish that cannot take the lock writes nothing and is shown on the pane; the tick tries again.
 * @param port - The engine calls.
 * @param check - Whether a tick checks the mirror first; record writes replace it without reading.
 * @throws When the publish wrote no mirror, with the failed write's error or why the lock was not held.
 */
export async function mirrorSession(port: EnginePort, check = true): Promise<void> {
  return mirrorQueue.run(async () => {
    const read = await readCommonDir(port)
    const sessionId = await port.readSessionId()
    // read site: session-records.mirrorSession.common
    if (read.kind === 'unreadable') throw new Error(`no mirror was written: ${describeReadFailure(read.failure)}`)
    if (read.kind === 'absent') return
    const common = read.value
    const path = recordsPath(common, 's', `${sessionId}.json`)
    const revisionPath = mirrorRevisionPath(common, sessionId)
    // why: the first write seeds the generation inside the host's compare-and-set, so two first writes racing end with one generation, and the loser fences on the winner's.
    const generation = await settle(transactProcess(port, held => ({ state: held, result: held.generation })))
    const published = await publishFenced(port, path, async lock => {
      // why: a fence that cannot be read is never taken for none, or an older mirror could replace a newer one; the publish writes nothing and the tick tries again.
      if (!generation.isOk || !generation.value) throw new Error(`the process state ${generation.isOk ? 'holds no generation' : `could not be read or written (${generation.error})`}, so the mirror fence is unknown`)
      const held = await port.readSessionState()
      const saved = held.value
      if (!saved) return
      const text = JSON.stringify(saved)
      // read site: session-records.mirrorSession
      // why: a revision that cannot be read or is no valid record is never taken for none, or an older mirror could replace a newer one.
      const written = matchRead(await readRecordFile(port.files, revisionPath, 'mirror revision', parseMirrorRevision), { found: revision => revision, absent: () => null,
        unreadable: failure => { throw new Error(`${describeReadFailure(failure)}, so the mirror fence is unknown and nothing was published`) } })
      if (written?.generation === generation.value && written.version > held.version) return
      if (check) {
        // why: the mirror may not exist yet.
        try { if (await port.files.read(path) === text) return } catch {}
      }
      await atomicReplace(port, revisionPath, JSON.stringify({ v: 1, generation: generation.value, version: held.version } satisfies MirrorRevision), undefined, lock)
      await atomicReplace(port, path, text, undefined, lock)
    })
    const fault = readFault(`publish:${path}`)
    // why: a record write tells its caller the mirror was not updated, as a run's answer does, while the pane keeps the fault for the tick.
    if (published !== 'confirmed' && fault) throw new Error(fault)
  })
}

/**
 * Validates a mirror's revision record.
 * @param value - The decoded JSON.
 * @returns The revision, or why it is none.
 */
const parseMirrorRevision = (value: unknown): Result<MirrorRevision> => isRecord(value) && value.v === 1 && typeof value.generation === 'string'
  && isFiniteNumber(value.version) ? succeed({ v: 1, generation: value.generation, version: value.version }) : fail('it holds no valid revision')

/**
 * Reads this chat's authoritative record and every other session's mirror, whole: a listing not confirmed absent, or one mirror that is not
 * JSON or no valid record, leaves the whole read unreadable, naming that file, since skipping it would drop the units it holds.
 * @param port - The engine calls.
 * @returns Whole session records with their paths and listed modification times, this chat's first with none; or the read that failed.
 */
export async function readMirrors(port: EnginePort): Promise<Read<SessionMirror[]>> {
  return listMirrors(port, await readSession(port))
}

/**
 * Reads the mirrors as readMirrors does, but takes this chat's record from its raw engine state, so a chat with none is never seeded.
 * @param port - The engine calls.
 * @returns As readMirrors; this chat's record is the empty one when its state holds none.
 */
export async function readMirrorsUnseeded(port: EnginePort): Promise<Read<SessionMirror[]>> {
  return listMirrors(port, (await port.readSessionState()).value ?? stripSession(createEmptySession(await port.readSessionId())))
}

/**
 * Lists every other session's mirror beside this chat's record, as readMirrors describes.
 * @param port - The engine calls.
 * @param session - This chat's record.
 * @returns As readMirrors.
 */
async function listMirrors(port: EnginePort, session: SessionRecord): Promise<Read<SessionMirror[]>> {
  const read = await readRecordsCommonDir(port)
  if (read.kind === 'unreadable') return read
  const common = read.value
  const directory = recordsPath(common, 's')
  // why: the bucket is created by its first mirror, so only a confirmed absence reads as no other session.
  const entries = await port.files.list(directory).then(succeed, async (error: unknown) => await isConfirmedAbsent(port, directory) ? succeed([]) : fail(formatErrorLine(error)))
  if (!entries.isOk) {
    return { kind: 'unreadable', failure: { what: `the session mirrors in ${directory}`, isPlural: true, error: `the listing failed (${entries.error})`, check: `\`ls ${directory}\`` } }
  }
  const others = await Promise.all(entries.value.filter(({ name }) => name.endsWith('.json') && name !== `${session.sessionId}.json`)
    .sort((a, b) => a.name.localeCompare(b.name)).map(async ({ name, mtimeMs }) => {
      const path = recordsPath(common, 's', name)
      const decode = (): Promise<Read<SessionRecord>> => readRecordFile(port.files, path, 'session mirror', parseMirror)
      return { path, mtimeMs, read: await (port.readDecoded ? port.readDecoded(path, 'session mirror', decode) : decode()) }
    }))
  const unread = others.find(other => other.read.kind === 'unreadable')
  if (unread?.read.kind === 'unreadable') return { kind: 'unreadable', failure: { ...unread.read.failure, check: `\`jq . ${unread.path}\`` } }
  // why: a mirror listed then confirmed missing was removed in between, so it holds no unit any more.
  return { kind: 'found', value: [{ path: recordsPath(common, 's', `${session.sessionId}.json`), session, mtimeMs: null },
    ...others.flatMap(other => other.read.kind === 'found' ? [{ path: other.path, session: other.read.value, mtimeMs: other.mtimeMs }] : [])] }
}

/**
 * Validates another session's mirror.
 * @param value - The decoded JSON.
 * @returns The session record, or why it is none.
 */
function parseMirror(value: unknown): Result<SessionRecord> {
  const record = parseSession(value)
  return record ? succeed(record) : fail('it holds no valid session record')
}
