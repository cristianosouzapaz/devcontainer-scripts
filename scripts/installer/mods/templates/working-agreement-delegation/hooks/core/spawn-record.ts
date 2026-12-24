import { readRoot } from '../lib/git'
import { isNonEmptyString, isRecord } from '../lib/guards'
import { readRecordFile } from '../lib/json'
import { moduleState } from '../lib/module-state'
import { createQueue } from '../lib/queue'
import { matchRead } from '../lib/read'
import type { Read, ReadFailure } from '../lib/read'
import { fail, formatErrorLine, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { unitAddress } from '../domain/mail'
import { describeReadFailure } from '../domain/read-direction'
import { formatIdentity } from '../domain/records'
import type { SessionRecord } from '../domain/records'
import type { EnginePort } from './engine-port'
import { explainSession, judgeSession, readHostIdentity } from './host-judge'
import { withHostLock } from './host-lock'
import { readCommonDir, readRecordsCommonDir, layerPath, spawnLockPath } from './delegation-records'
import type { HeldLock } from './host-lock'
import { atomicReplace } from './delegation-store'
import { readOwnRecord } from './core-read'
import { readLayerHostRecord, recordedLayerHost } from './delegation-host'
import { delegationMemory } from './delegation-memory'
import { createHoldLedger, recordHold } from './spawn-effects'
import type { UnitSession } from '../../types'

export type { UnitSession } from '../../types'

/** The model and effort a unit runs on, and why; both absent, the user's own defaults. */
export interface UnitLevel { model?: string; effort?: Effort; reason?: string }

/**
 * How a caller reads a unit's session: `live` when it acts on the unit, which then must still run; `isAnyUnit` when it needs the session
 * whatever unit it declares, a broken binding included.
 */
interface UnitSessionOptions { live?: boolean; isAnyUnit?: boolean }

/**
 * What the session an issue's spawn record names is, as every reader of a spawned unit's session classifies it: found; not started, when the
 * record names none; no record yet, when the session has written none or declared nothing; or declaring another unit, a broken binding.
 */
export type SpawnedSession = { kind: 'found'; session: UnitSession } | { kind: 'not-started' } | { kind: 'no-record'; sessionId: string }
  | { kind: 'other-unit'; sessionId: string; reason: string; session: UnitSession }

/**
 * What a unit's session has been through, so a re-run resumes it instead of starting it twice, the permission mode it last started in,
 * the level it runs on, the reason of an escalation the coordinator asked for while the unit worked, the session it runs as, the start
 * assignment sent to its mailbox and why it was closed without a done, and whether merge_child integrated it while it worked, so its
 * session is closed once that turn ends.
 */
export interface Progress extends UnitLevel {
  isStarted: boolean; isPrompted: boolean; assignId?: string; assignClosed?: string; mode?: string; escalation?: string; isClosing?: boolean
  /**
   * The session the unit runs as, its one recorded identity: delegation, its mailboxes, retire and the declaring check read it, a resume
   * and an escalation resume it, and a handoff rewrites it to the session that continues the unit. The derived id only names the first
   * session of a fresh spawn; a started record always holds it.
   */
  sessionId?: string
  /**
   * The sessions handoffs superseded, oldest first: each was cleared in the process that went on as the next one, so its mirror still
   * declares the unit and its process still runs, and the declaring check must not take it for another session.
   */
  predecessors?: string[]
  /**
   * The coordinator's instructions given with the spawn that wrote the unit's start assignment, verbatim: each handoff's continuation
   * prompt carries them, and a later spawn leaves them as they are.
   */
  instructions?: string
  /** The last escalation failure the coordinator's tick told it of, so a failure that repeats each tick is told once. */
  escalationFailure?: string
  /** An escalation failure notice the coordinator's tick has not yet delivered, written before its send and cleared after it. */
  escalationUndelivered?: string
  /** The unit's checkout, written by every start or resume, by which the unit host's listing is read back to its issue. */
  path?: string
  /** When spawn first started the unit's session, ISO 8601: a delegated decision older than it belongs to an earlier unit of the issue. */
  startedAt?: string
  /** The branch spawn cut the unit branch from, written only when spawn created that branch, so it is never guessed afterwards. */
  base?: string
  /**
   * The stamp of a retirement under way, written before its first change and removed with the record, last: every operational path
   * refuses a unit that carries it, since a retirement may stop part-way and leave the rest for the user to finish by hand.
   */
  retiring?: string
  /** The unit branch the retirement under way retires, as the branch may be deleted before the retirement ends. */
  retiringBranch?: string
  /**
   * The unit's mail epoch, which its address `<n>_<epoch>` carries: written by spawn alone, before any box or envelope of the unit, and
   * never changed, so the record a completed retirement removes takes the lifetime's address with it.
   */
  mailEpoch?: string
  /**
   * A workspace close dispatched under the spawn lock whose workspace was not yet seen gone: only the close module, the settling pass and
   * spawn's own clear remove it, and every other whole-record write carries it unchanged.
   */
  closeDispatched?: CloseDispatched
}

/** Which call dispatched a workspace close, so its recovery is that call's own tool. */
export type CloseOrigin = typeof closeOrigins[number]

/**
 * A workspace close dispatched and not yet confirmed: when it was first written, ISO 8601, which a retry keeps; the workspace it closes;
 * and the call that dispatched it.
 */
export interface CloseDispatched { since: string; handle: string; origin: CloseOrigin }

/** A unit's current mail address, as one strict read of its spawn record gives it: none without an epoch, and none while a retirement marks it. */
export type UnitAddressRead = { kind: 'found'; value: string } | { kind: 'retiring'; stamp: string } | { kind: 'absent' } | { kind: 'unreadable'; failure: ReadFailure }

/** An effort a unit's level may hold: one a coordinator may give it, or xhigh or max, which only the user's escalation effort row asks for. */
type Effort = typeof levelEfforts[number]

/** The base a unit's spawn record holds: where spawn cut its branch, none recorded, or unknown because the record cannot be read. */
export type RecordedBase = { kind: 'cut'; base: string } | { kind: 'none' } | { kind: 'unknown'; failure: ReadFailure }

// why: The RFC 4122 URL namespace, so the same repository and issue always give the same session id.
const namespace = '6ba7b8119dad11d180b400c04fd430c8'

/** The efforts a coordinator may pick for a unit. */
export const efforts = ['low', 'medium', 'high'] as const

/** The efforts a unit's level may hold, lowest first: a coordinator's pick, or the escalation target's effort. */
export const levelEfforts = [...efforts, 'xhigh', 'max'] as const

/** The calls that dispatch a workspace close. */
const closeOrigins = ['merge', 'retire', 'escalate', 'spawn'] as const

/** The record of a unit spawn never started, which a proven-missing spawn record stands for. */
export const neverStarted: Progress = { isStarted: false, isPrompted: false }

/** The spawn record's boolean keys. */
const progressFlags = ['isStarted', 'isPrompted', 'isClosing'] as const

/** The spawn record's string keys, an empty string reading as missing. */
const progressTexts = ['assignId', 'assignClosed', 'mode', 'model', 'reason', 'escalation', 'escalationFailure', 'escalationUndelivered', 'sessionId', 'startedAt', 'base', 'retiring',
  'retiringBranch', 'mailEpoch', 'instructions', 'path'] as const

/** The string keys every started spawn record holds. */
const startedTexts = ['sessionId', 'mode', 'model'] as const
const lockWaitMs = 30000
const spawnQueue = moduleState(() => ({ run: createQueue() }))

/**
 * Reads the session spawn started for an issue's unit, which keeps its id across a resume.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @returns The session id; absent when spawn never named a session for the issue or retired it; unreadable when its spawn record or the git
 * common directory could not be read.
 */
export async function readSpawnedSessionId(port: EnginePort, issue: number): Promise<Read<string>> {
  const read = await readRecordsCommonDir(port)
  if (read.kind === 'unreadable') return read
  const common = read.value
  return matchRead<Progress, Promise<Read<string>>>(await readSpawnRecord(port, common, issue), {
    found: async progress => {
      const session = progress.sessionId ?? null
      return session ? { kind: 'found', value: session } : { kind: 'absent' }
    },
    absent: () => Promise.resolve({ kind: 'absent' }),
    unreadable: failure => Promise.resolve({ kind: 'unreadable', failure }),
  })
}

/**
 * Tells whether a unit whose session the host lists waits for its restore: the process of the session its spawn record names has ended, or
 * ran in another pid namespace or boot.
 * @param port - The engine calls.
 * @param issue - The unit's issue, whose session the host lists.
 * @returns Whether it waits; false when its process runs, or when a record or this host's own identity that cannot be read leaves that unknown.
 */
export async function isAwaitingRestore(port: EnginePort, issue: number): Promise<boolean> {
  const session = await readSpawnedSessionId(port, issue)
  if (session.kind !== 'found') return false
  const recorded = recordedLayerHost(await readLayerHostRecord(port, session.value))
  const liveness = await judgeSession(port, session.value, () => Promise.resolve(recorded))
  if (liveness !== 'unknown' || !recorded) return liveness === 'gone'
  // why: a pane this host lists now cannot hold a process of an earlier container or boot, so that session is still to be restored.
  const { host } = await readHostIdentity(port)
  return host !== null && (recorded.pidns !== host.pidns || recorded.bootId !== host.bootId)
}

/**
 * Resolves a unit's current mail address by one strict read of its spawn record.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @returns The address; retiring when a retirement marks the unit; absent with no record or no epoch; unreadable when the record or the git
 * common directory cannot be read.
 */
export async function resolveUnitAddress(port: EnginePort, issue: number): Promise<UnitAddressRead> {
  const common = await readRecordsCommonDir(port)
  if (common.kind === 'unreadable') return common
  return matchRead<Progress, UnitAddressRead>(await readSpawnRecord(port, common.value, issue), {
    found: progress => progress.retiring ? { kind: 'retiring', stamp: progress.retiring }
      : progress.mailEpoch ? { kind: 'found', value: unitAddress(issue, progress.mailEpoch) } : { kind: 'absent' },
    absent: () => ({ kind: 'absent' }),
    unreadable: failure => ({ kind: 'unreadable', failure }),
  })
}

/**
 * Words why a unit has no mail address to send to.
 * @param issue - The issue.
 * @param read - The address read that found none.
 * @returns The clause.
 */
export function describeNoAddress(issue: number, read: Exclude<UnitAddressRead, { kind: 'found' }>): string {
  if (read.kind === 'retiring') return `#${issue}'s unit is being retired (retirement ${read.stamp} is unfinished; spawn ${issue} lists what is left to finish by hand), so it takes no mail`
  if (read.kind === 'absent') return `#${issue} has no unit mailbox: no spawn of it recorded one, so spawn it first`
  return `#${issue}'s mail address is unknown: ${describeReadFailure(read.failure)}`
}

/**
 * Reads the unit session of an issue: the session its spawn record names, read from that session's own record, never another session that named the issue.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @param options - How the caller reads it.
 * @returns The session's record, or why there is none to use.
 * @throws When the spawn record, the git common directory or the session's record cannot be read or is not valid, naming the read, so none is
 * taken for absent.
 */
export async function readUnitSession(port: EnginePort, issue: number, options: UnitSessionOptions = {}): Promise<Result<UnitSession>> {
  // read site: spawn-record.readUnitSession
  const named = matchRead<string, Result<string>>(await readSpawnedSessionId(port, issue), { found: succeed,
    absent: () => fail(`#${issue} has no spawned unit: spawn it first`), unreadable: failure => { throw new Error(describeReadFailure(failure)) } })
  if (!named.isOk) return named
  const sessionId = named.value
  const resolved = await classifySession(port, issue, sessionId)
  if (resolved.kind === 'no-record' || resolved.kind === 'not-started') return fail(`#${issue}'s spawned unit session ${sessionId} has no unit record yet`)
  if (resolved.kind === 'other-unit' && !options.isAnyUnit) return fail(resolved.reason)
  const record = resolved.session
  const judged = options.live ? await explainSession(port, sessionId, async () => recordedLayerHost(await readLayerHostRecord(port, sessionId))) : null
  if (judged?.liveness === 'unknown') return fail(`#${issue}'s spawned unit session ${sessionId} cannot be judged live: ${judged.why}`)
  if (judged?.liveness === 'gone') return fail(`#${issue}'s spawned unit session ${sessionId} is not live: resume it with spawn`)
  return succeed(record)
}

/**
 * Resolves the session an issue's spawn record names, the one rule every reader of a spawned unit's session applies.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @param progress - The issue's spawn record.
 * @param expected - The unit branch the caller's own read established, when it has one, so a session on another branch is named against it.
 * @returns The session, or which kind of absence it is.
 * @throws When the session's record cannot be read or is not valid, naming the file, so an unreadable session is never taken for an absent one.
 */
export async function resolveUnitSession(port: EnginePort, issue: number, progress: Progress, expected?: string): Promise<SpawnedSession> {
  const sessionId = progress.sessionId ?? null
  return sessionId ? classifySession(port, issue, sessionId, expected) : { kind: 'not-started' }
}

/**
 * Classifies a spawned unit's session by its own record.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @param sessionId - The session the spawn record names.
 * @param expected - The unit branch the caller's own read established, if any.
 * @returns The session, no record yet, or another unit it declares, named.
 * @throws When the session's record cannot be read or is not valid.
 */
async function classifySession(port: EnginePort, issue: number, sessionId: string, expected?: string): Promise<SpawnedSession> {
  const record = await readSessionRecord(port, sessionId)
  if (!record?.unit) return { kind: 'no-record', sessionId }
  const unit = record.unit
  const differs = [...unit.issues.includes(issue) ? [] : [`does not include requested issue #${issue}`],
    ...expected === undefined || unit.branch === expected ? [] : [`branch ${unit.branch} differs from expected branch ${expected}`]]
  if (differs.length) return { kind: 'other-unit', sessionId, reason: `#${issue}'s spawned unit session ${sessionId} declares ${formatIdentity(unit)}: ${differs.join(', and ')}`,
    session: { ...record, unit } }
  return { kind: 'found', session: { ...record, unit } }
}

/**
 * Reads one session's record by its id through op 1: this session's authoritative record, or another session's mirror.
 * @param port - The engine calls.
 * @param sessionId - The session.
 * @returns The record, or null when the session has written none or this session is outside a repository.
 * @throws When either record cannot be read or is not a valid session record, naming why.
 */
async function readSessionRecord(port: EnginePort, sessionId: string): Promise<SessionRecord | null> {
  if (sessionId === await port.readSessionId()) return readOwnRecord(port)
  const { mirror } = await port.readFlow({ form: 'mirror', session: sessionId })
  // read site: spawn-record.readSessionRecord
  if (mirror?.kind === 'found') return mirror.value
  if (mirror?.kind === 'absent') return null
  throw new Error(mirror?.why ?? `the core gave no answer for session ${sessionId}'s record`)
}

/**
 * Names an issue's spawn progress record.
 * @param common - The git common directory.
 * @param issue - The issue number.
 * @returns The file path.
 */
export function progressPath(common: string, issue: number): string {
  return layerPath(common, 'spawn', `${issue}.json`)
}

/**
 * Reads an issue's spawn record: absent stands for a unit never started.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The issue number.
 * @returns The record, absent when the file is proven missing, or unreadable when it cannot be read, is not JSON or is no valid spawn record.
 */
export async function readSpawnRecord(port: EnginePort, common: string, issue: number): Promise<Read<Progress>> {
  return readRecordFile(port.files, progressPath(common, issue), 'spawn record', parseProgress)
}

/**
 * Reads an issue's spawn record for a caller that refuses on a record it cannot read.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The issue number.
 * @returns The record, or a unit never started when the file is proven missing.
 * @throws When the record is unreadable, naming it.
 */
export async function readProgressFile(port: EnginePort, common: string, issue: number): Promise<Progress> {
  return matchRead(await readSpawnRecord(port, common, issue), {
    found: progress => progress,
    absent: () => neverStarted,
    unreadable: failure => { throw new Error(describeReadFailure(failure)) },
  })
}

/**
 * Replaces an issue's spawn progress record.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The issue number.
 * @param progress - The whole record.
 * @param held - The held spawn lock, whose rename lands the record only while the lock is still held, recorded in its hold's ledger.
 * @param what - What the write records, as the hold's ledger names it after "wrote".
 * @returns Once the record is written.
 */
export function writeProgress(port: EnginePort, common: string, issue: number, progress: Progress, held: HeldLock, what = `#${issue}'s spawn record`): Promise<void> {
  const path = progressPath(common, issue)
  return atomicReplace(port, path, JSON.stringify(progress), undefined, held, `${what} ${path}`)
}

/**
 * Parses a spawn record: every known key must hold its type, an empty string or list reading as missing; unknown keys are ignored.
 * @param value - The decoded record.
 * @returns The progress, or the record's first defect.
 */
export function parseProgress(value: unknown): Result<Progress> {
  if (!isRecord(value)) return fail(`it is ${describeJsonType(value)}, not an object`)
  const defect = progressFlags.find(key => value[key] !== undefined && typeof value[key] !== 'boolean')
    ?? progressTexts.find(key => value[key] !== undefined && typeof value[key] !== 'string')
  if (defect) return fail(`\`${defect}\` is ${describeJsonType(value[defect])}`)
  const effort = value.effort === undefined ? undefined : levelEfforts.find(each => each === value.effort)
  if (value.effort !== undefined && !effort) return fail(`\`effort\` is ${describeJsonType(value.effort)}, not one of ${levelEfforts.join(', ')}`)
  const { predecessors } = value
  if (predecessors !== undefined && !(Array.isArray(predecessors) && predecessors.every(isNonEmptyString))) {
    return fail(`\`predecessors\` is ${describeJsonType(predecessors)}, not a list of session ids`)
  }
  const closing = value.closeDispatched === undefined ? undefined : parseCloseDispatched(value.closeDispatched)
  if (closing && !closing.isOk) return fail(`\`closeDispatched\` ${closing.error}`)
  // why: every start writes the session, mode and model it ran on, so a started record without one is of an older shape, never guessed.
  const unnamed = value.isStarted === true ? startedTexts.find(key => !value[key]) : undefined
  if (unnamed) return fail(`it is started but names no \`${unnamed}\``)
  const texts =Object.fromEntries(progressTexts.flatMap(key => value[key] ? [[key, value[key]]] : [])) as Partial<Record<typeof progressTexts[number], string>>
  return succeed({ ...texts, isStarted: value.isStarted === true, isPrompted: value.isPrompted === true, ...effort ? { effort } : {},
    ...value.isClosing === true ? { isClosing: true } : {}, ...predecessors?.length ? { predecessors } : {},
    ...closing ? { closeDispatched: closing.value } : {} })
}

/**
 * Parses a dispatched close strictly: a malformed one makes the whole record unreadable, as no reader may guess an outstanding close.
 * @param value - The decoded field.
 * @returns The close, or its first defect.
 */
function parseCloseDispatched(value: unknown): Result<CloseDispatched> {
  if (!isRecord(value)) return fail(`is ${describeJsonType(value)}, not an object`)
  const { since, handle, origin } = value
  if (typeof since !== 'string' || Number.isNaN(Date.parse(since)) || new Date(Date.parse(since)).toISOString() !== since) {
    return fail(`has \`since\` ${describeJsonType(since)}, not an ISO 8601 time`)
  }
  if (!isNonEmptyString(handle)) return fail(`has \`handle\` ${describeJsonType(handle)}, not a host handle`)
  const known = closeOrigins.find(each => each === origin)
  if (!known) return fail(`has \`origin\` ${describeJsonType(origin)}, not one of ${closeOrigins.join(', ')}`)
  return succeed({ since, handle, origin: known })
}

/**
 * Names a JSON value's type for a record's defect.
 * @param value - The value.
 * @returns Such as `a number`, `null` or `an array`.
 */
function describeJsonType(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'an array'
  return typeof value === 'object' ? 'an object' : `a ${typeof value} (${JSON.stringify(value)})`
}

/**
 * Reads an effort a coordinator may give a unit.
 * @param value - The effort as given or recorded.
 * @returns The effort, or undefined when it is not one of efforts.
 */
export function parseEffort(value: unknown): typeof efforts[number] | undefined {
  return efforts.find(each => each === value)
}

/**
 * Derives the unit's session id as a UUIDv5 of the repository and the issue, so a restart resumes the same session.
 * @param common - The git common directory.
 * @param issue - The issue number.
 * @returns The session id.
 */
export async function deriveSessionId(common: string, issue: number): Promise<string> {
  const name = new TextEncoder().encode(`${common}#${issue}`)
  const bytes = new Uint8Array(16 + name.length)
  bytes.set(namespace.match(/../g)?.map(pair => parseInt(pair, 16)) ?? [])
  bytes.set(name, 16)
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-1', bytes)).slice(0, 16)
  hash[6] = ((hash[6] ?? 0) & 0x0f) | 0x50
  hash[8] = ((hash[8] ?? 0) & 0x3f) | 0x80
  const hex = [...hash].map(byte => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * Runs work that creates or removes units while this process holds the repository's spawn lock, so it never races a spawn.
 * @param port - The engine calls.
 * @param work - What runs under the lock, given the git common directory, this session's checkout and the held lock, whose rename
 * lands a record only while the lock is still held.
 * @param tail - What a caller adds to a refusal made before the lock, such as that nothing changed.
 * @returns What the work returns, or why it did not run.
 */
export async function withSpawnLock<R extends Result<unknown>>(port: EnginePort, work: (common: string, root: string, held: HeldLock) => Promise<R>,
  tail = ''): Promise<R | Result<never>> {
  // why: these reads come before the hold, so a throw from any of them changed nothing.
  const reads = await settle((async () => {
    const common = await readCommonDir(port)
    const checkout = await readRoot(port.processes, await port.readPluginRoot())
    return { common, checkout, holder: await port.readSessionId() }
  })())
  if (!reads.isOk) return fail(`reading the repository before the spawn lock failed (${reads.error})${tail}`)
  const { common: read, checkout: root, holder } = reads.value
  // why: a root git could not be asked for is unknown, never a sign that this session is outside a repository.
  if (!root.isOk) return fail(`the repository root could not be read: ${root.error}${tail}`)
  // read site: spawn-record.withSpawnLock
  if (read.kind === 'unreadable') return fail(`${describeReadFailure(read.failure)}${tail}`)
  if (read.kind === 'absent' || !root.value) return fail(`this session is not in a git repository${tail}`)
  const common = read.value
  const checkout = root.value
  return spawnQueue.run(() => holdLock(port, common, holder, held => work(common, checkout, held), tail))
}

/**
 * Names the spawn lock's lifecycle token: a random value every hold replaces before its work, so a reader that sees it unchanged across its
 * reads knows no spawn, close, retirement or escalation began in between.
 * @param common - The git common directory.
 * @returns The file path.
 */
const lifecyclePath = (common: string): string => layerPath(common, 'locks', 'spawn.token')

/**
 * Reads the spawn lock's lifecycle token.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @returns The token, absent before any hold wrote one, or unreadable with why.
 */
export function readLifecycleToken(port: EnginePort, common: string): Promise<Read<string>> {
  return readRecordFile(port.files, lifecyclePath(common), 'lifecycle token', value =>
    isRecord(value) && value.v === 1 && isNonEmptyString(value.token) ? succeed(value.token) : fail('it is not a v1 record of a token'))
}

/**
 * Holds the repository's spawn lock, a host lock held for exactly as long as one piece of work runs, so it dies with its holder. The
 * hold keeps one ledger, which the work's held lock records every fenced write and bracketed host effect in, so a throw of the work is
 * worded by what the hold changed: refused only when nothing is done and nothing is unresolved.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param holder - Who holds the lock, as its queue lists it: the session id.
 * @param work - What runs under the lock.
 * @param tail - What a refusal before any change adds, such as that nothing changed.
 * @returns What the work returns, its throw as the ledger classifies it, or the failure to take the lock in time.
 */
async function holdLock<R extends Result<unknown>>(port: EnginePort, common: string, holder: string, work: (held: HeldLock) => Promise<R>, tail: string): Promise<R | Result<never>> {
  const deadline = await settle(port.now())
  if (!deadline.isOk) return fail(`reading the clock before the spawn lock failed (${deadline.error})${tail}`)
  const ledger = createHoldLedger()
  const held = await settle(withHostLock(port, spawnLockPath(common), holder, async lock => {
    // why: the stall watchdog compares this token around its reads; kept out of the ledger, since a new token changes no unit.
    const bumped = await settle(atomicReplace(port, lifecyclePath(common), JSON.stringify({ v: 1, token: crypto.randomUUID() }), undefined, lock))
    if (!bumped.isOk) return fail(`the spawn lock's lifecycle token could not be written (${bumped.error})${tail}`)
    const recording = recordHold(lock, ledger)
    delegationMemory.spawnLockLost = lock.lost
    delegationMemory.spawnLockHeld = recording
    try {
      return await work(recording)
    } catch (error) { return ledger.classify({ error: formatErrorLine(error), refusal: `${formatErrorLine(error)}${tail}` }) } finally {
      delegationMemory.spawnLockLost = null
      delegationMemory.spawnLockHeld = null
    }
  }, { deadline: deadline.value + lockWaitMs, renames: true }))
  // why: a throw of the lock itself, as its teardown's, may follow the work's effects, so the hold's ledger words it too.
  if (!held.isOk) return ledger.classify({ error: `the spawn lock failed: ${held.error}`, refusal: `the spawn lock failed: ${held.error}${tail}` })
  if (held.value.kind === 'done') return held.value.value
  if (held.value.kind === 'failed') return fail(`the spawn lock could not be taken: ${held.value.error}`)
  return fail('another spawn holds the lock; retry once it ends')
}

/**
 * Reads the base an issue's spawn record holds.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @returns The recorded base, null when spawn never started a unit for the issue, or unknown when its record or the git common
 * directory cannot be read.
 */
export async function readRecordedBase(port: EnginePort, issue: number): Promise<RecordedBase | null> {
  const common = await readRecordsCommonDir(port)
  if (common.kind === 'unreadable') return { kind: 'unknown', failure: common.failure }
  // read site: spawn-record.readRecordedBase
  return matchRead<Progress, RecordedBase | null>(await readSpawnRecord(port, common.value, issue), {
    found: progress => !progress.isStarted ? null : progress.base ? { kind: 'cut', base: progress.base } : { kind: 'none' },
    absent: () => null,
    unreadable: failure => ({ kind: 'unknown', failure }),
  })
}

/**
 * Words the branch a unit was cut from, as its spawn record holds it; a missing or unreadable base points at the branch's reflog,
 * whose first entry names it until it expires.
 * @param recorded - The recorded base.
 * @param branch - The unit branch, if known.
 * @returns The phrase.
 */
export function describeBase(recorded: RecordedBase, branch: string | undefined): string {
  if (recorded.kind === 'cut') return `cut from ${recorded.base}`
  const check = `check with \`git reflog show ${branch ?? '<unit branch>'} | tail -1\` (the entry may have expired)`
  return recorded.kind === 'none' ? `base not recorded: ${check}` : `base unknown (${describeReadFailure(recorded.failure)}): ${check}`
}
