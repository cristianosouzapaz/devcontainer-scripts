import type { SessionContextUsage } from 'claude-code'

import { composeInstruction } from '../domain/instruction'
import { isSameHost } from '../domain/process-host'
import type { SessionLiveness } from '../domain/process-host'
import { describeReadFailure } from '../domain/read-direction'
import { createEmptySession, createEmptyUnit, sameIdentity } from '../domain/records'
import { rowKinds } from '../domain/rows'
import type { Identity, Session, SessionRecord, UnitEntry } from '../domain/records'
import type { HandoffApiError, HandoffCarry, HandoffClaim, HandoffNoticePending, HandoffRunning, HandoffState, ProcessHost } from '../../types'
import { isUnitFinished } from '../domain/step-states'
import type { Position } from '../domain/step-states'
import { normalizePath, toRepoRelative } from '../lib/paths'
import { isFiniteNumber } from '../lib/guards'
import { fail, formatError, settle, unwrapOr } from '../lib/result'
import type { Read } from '../lib/read'
import { moduleState } from '../lib/module-state'
import { handoffResumeLead } from '../domain/messages'

export { handoffResumeLead }

/**
 * Where a running handoff's /handoff turn stands: its run queued, that turn under way, ended with no document yet so the run waits out
 * its grace period, or ended.
 */
type HandoffPhase = { kind: 'queued' } | { kind: 'turn'; turnId: string } | { kind: 'waiting' } | { kind: 'ended' }

/**
 * A running handoff as this load holds it: its key, whether the mod started it by itself, when it started, the document it expects,
 * the last temporary Markdown file a write of it was heard on, the bounded trail of events heard since it started, whether this load
 * adopted it after a reload, its phase, the idle ticks it waited, and how its turn ended.
 */
interface RunningHandoff {
  key: string
  isAutomatic: boolean
  startedAt: number
  document: string
  heard: string | null
  trail: string[]
  isAdopted: boolean
  phase: HandoffPhase
  idleTicks: number
  end: (reason: string) => void
}

/**
 * A handoff failure whose write threw, kept until a tick records it in the chat it was kept in, `chat`: the failure, with the trail its
 * first write had, while that chat's record names no newer handoff, or the takeover of that chat's record while it holds nothing but
 * this handoff's own shown failure or its own carry-over not yet submitted.
 */
interface UnrecordedFailure { key: string; chat: string; reason: string; isApiError: boolean; isClaimed: boolean; takeOver: { previous: SessionRecord; reason: string } | null }

/** A /handoff turn's document as its end judged it: the path taken, or the failure naming each path looked at. */
type DocumentJudgement = { kind: 'taken'; path: string } | { kind: 'failed'; reason: string }

/**
 * The handoff state kept for the life of one module load; a reload evaluates the module again, so it starts over, which releases the
 * mail freeze.
 */
interface HandoffRuntime {
  current: RunningHandoff | null
  isMailFrozen: boolean
  isCarrying: boolean
  /** The continuation's turn: its id once it started, null while its prompt entered and its turn has not started; absent before it entered. */
  continuation: { turnId: string | null } | null
  /** The latest main-agent prompt this load saw, with its prompt id when it carried one; null before any. */
  lastPrompt: { id: string | undefined } | null
  /** Whether the running handoff's /handoff turn started in this load, after which a StopFailure of its prompt is its own. */
  isTurnStarted: boolean
  /** The /handoff turn's end this load started, its carry-over included, while it runs; null once it settled. */
  ending: Promise<void> | null
  /** The failure whose write threw, which the record still shows as running until a tick records it; null for none. */
  unrecorded: UnrecordedFailure | null
  /** The time part of the last handoff key this load made, so the next one of its session is later; null before any. */
  lastKeyMs: number | null
  /** The carried handoff whose pending notice this load could not settle, which a tick in the chat holding that notice settles; null for none. */
  unsettled: UnsettledHandoff | null
}

/** A carried handoff, as its settle reads it: its key, whether the mod started it, and its document. */
interface CarriedHandoff { key: string; isAutomatic: boolean; document: string }

/** A carried handoff whose settle threw, with the chat whose record holds its pending notice. */
interface UnsettledHandoff extends CarriedHandoff { chat: string }

/** What a stat of the expected document found: its kind and modification time. */
interface FileSeen { kind: 'file' | 'dir' | 'other'; mtimeMs: number }

/** A failed /handoff turn's wording: its reason, and whether that reason says itself whether automatic handoffs go on. */
interface ApiFailureWording { reason: string; isOutcomeWorded: boolean }

/** How a turn end's automatic-handoff judgement came out: started, or held by a gate, with whether the session is long and has a flow. */
export type AutoHandoffOutcome = { kind: 'started' } | { kind: 'held'; gate: string; isWatched: boolean }

/** The engine and core calls the handoff feature makes, each a closure the entry file builds. */
export interface HandoffPort {
  readSession: () => Promise<Session>
  /** Applies a change to the fresh session; the change may run more than once, so it has no side effects. */
  updateSession: (change: (session: Session) => Session | null) => Promise<Session | null>
  /** Applies a change as updateSession does, telling whether the write reached the mirror other sessions read. */
  writeSession: (change: (session: Session) => Session | null) => Promise<{ session: Session; isMirrored: boolean } | null>
  /** This engine process's identity, null where it cannot be read whole. */
  readHost: () => Promise<ProcessHost | null>
  /** Judges whether a recorded process still runs; unknown without one, or outside this pid namespace and boot. */
  judgeHost: (host: ProcessHost | undefined) => Promise<SessionLiveness>
  /** This chat's record, then every other session's mirror, whole; unreadable when any of them is. */
  readMirrors: () => Promise<Read<SessionRecord[]>>
  /** The keys of the handoffs whose notice a unit's branch already sent; throws when its notice record cannot be read. */
  readReportedHandoffs: (branch: string) => Promise<string[]>
  /** Whether a unit's declaration is gone, so its lost claim is not taken over; false when its read fails. */
  isRetired: (unit: Identity) => Promise<boolean>
  locate: (session: Session) => Promise<Position | null>
  refresh: (isQuiet?: boolean) => Promise<void>
  readRoot: () => Promise<Read<string>>
  readCwd: () => Promise<string>
  readSessionId: () => Promise<string>
  readContext: () => Promise<SessionContextUsage>
  readNow: () => Promise<number>
  /** The directory for temporary files, where a handoff's document is expected. */
  readTempDir: () => Promise<string>
  /** Stats a path: what it found, that nothing is there, or why it cannot be read. */
  statFile: (path: string) => Promise<Read<FileSeen>>
  /** The claimed handoff whose carry-over has not finished in this process, which the host keeps across a reload. */
  readCarry: () => Promise<HandoffCarry | null>
  /** Changes that carry-over intent with a compare-and-set; the change may run more than once. Resolves to the intent written. */
  updateCarry: (change: (carry: HandoffCarry | null) => HandoffCarry | null) => Promise<HandoffCarry | null>
  runSlashCommand: (command: string, args?: string) => Promise<void>
  submitPrompt: (text: string) => Promise<void>
  defer: (work: () => void) => void
  openPane: () => void
  /** Runs a read-modify-write of the records under the store lock; the work must not refresh the pane, whose GitHub sync takes the lock too. */
  withLock: <T>(work: () => Promise<T>) => Promise<T>
  /** Writes a line to the debug log. */
  logDebug: (text: string) => void
}

/** What `/flow handoff` answers while a handoff already runs, having started nothing. */
export const handoffRunningRefusal = 'A handoff is already running — /flow handoff cancel resets it (nothing is cleared).'

/** Why a running handoff has no continuation in this process, as far as the session start knows. */
const lossCauses = { reload: 'mod reload', process: 'the session\'s previous process ended', unknown: 'cause unknown' }

/** Tells how to start a failed handoff again. */
const againLine = rowKinds.handoff.action

/** Reserves room for the handoff turn before auto-compaction. */
const handoffRoomTokens = 25000

// why: a queued /handoff runs once the session is idle, within a tick or two even behind a few delivery turns; three idle ticks (three minutes) is long past that, while short enough that frozen mail waits little.
const lockUpTicks = 3

// why: the engine names these as API errors that may clear on their own; any other kind, or none, holds as a lasting failure would.
const transientKinds = new Set(['rate_limit', 'overloaded', 'server_error'])
/** The most events a running handoff's trail keeps: the oldest go first. */
const trailLimit = 40
/** The tools a /handoff turn may write its document with; the turn's end judges it on disk whichever wrote it. */
const documentTools = new Set(['Write', 'Edit', 'MultiEdit'])

/** Ends an automatic attempt's wording that holds every later automatic handoff. */
const stopsUntilCommand = 'automatic handoffs stop in this session until /flow handoff'

/** Ends the wording of a person's own attempt, which says nothing of automatic handoffs. */
const triesAgain = '/flow handoff tries again'

/** What `/flow handoff` answers while this load carries a claimed handoff into the cleared chat, having started and reset nothing. */
export const handoffCarryingRefusal = 'A handoff is being carried into the cleared chat; try again once it has continued.'

/** Why a failure is not written: the chat's record names a newer handoff, which it must never overwrite. */
const newer = 'the chat\'s record names a newer handoff: a later one of the same session, or one this chat started after the handoff that carried it here'

/** Why a kept takeover is dropped: the chat's record holds something other than this handoff's own failure or carry-over not yet submitted, which it keeps. */
const takenFirst = 'the chat\'s record no longer allows the takeover: it holds a unit, a claim, a running handoff, a carry-over or a notice other than this handoff\'s own'

const handoff = moduleState((): HandoffRuntime => ({ current: null, isMailFrozen: false, isCarrying: false, continuation: null, lastPrompt: null,
  isTurnStarted: false, ending: null, unrecorded: null, lastKeyMs: null, unsettled: null }))
// why: set from the plugin's options when the module loads, which a reload does again, so it is configuration, not state a reload starts over.
const handoffConfig = { tokenThreshold: 150000 }

/**
 * Sets the context size from which a session counts as long, when the user's configuration gives a usable one.
 *
 * @param tokens - The configured threshold.
 */
export function setHandoffThreshold(tokens: unknown): void {
  if (isFiniteNumber(tokens) && tokens > 0) handoffConfig.tokenThreshold = tokens
}

/**
 * Tells whether mail waits: from a handoff's start until its continuation enters, or it fails.
 * @returns Whether no injection point takes mail now.
 */
export const isHandoffFreezingMail = (): boolean => handoff.isMailFrozen

/**
 * Reads the /handoff turn of the handoff this load runs.
 * @returns Its turn id, or null while no /handoff turn is under way.
 */
export const readHandoffTurnId = (): string | null => handoff.current?.phase.kind === 'turn' ? handoff.current.phase.turnId : null

/**
 * Reads the /handoff turn's end this load started, which carries the handoff over and settles its pending notice after the turn's end hook returned.
 * @returns It, settling once the end, its carry-over included, settled and never rejecting; null while none runs.
 */
export const readHandoffEnd = (): Promise<void> | null => handoff.ending

/** Notes that the continuation prompt entered: mail flows again, and the turn it starts is the continuation's own. */
export function noteContinuationEntered(): void {
  handoff.isMailFrozen = false
  handoff.continuation = { turnId: null }
}

/**
 * Detects a long session from used tokens or the room left before auto-compaction.
 * @param context - The engine's summary context estimate.
 * @param tokenThreshold - The configured used-token threshold.
 * @returns Whether either boundary has been reached.
 */
export function isLongSession(context: SessionContextUsage, tokenThreshold: number): boolean {
  const breakdown = context.breakdown
  const room = breakdown?.autoCompactThreshold !== undefined
    ? breakdown.autoCompactThreshold - breakdown.totalTokens
    : breakdown?.categories.find(category => category.kind === 'free')?.tokens
  return (context.tokens ?? 0) >= tokenThreshold || (room !== undefined && room <= handoffRoomTokens)
}

/**
 * Clears a finished unit's session without carrying it over, unless a handoff is running or being carried into the cleared chat, which
 * it logs and refuses with the words /flow handoff refuses it with.
 * @param port - The engine and core calls.
 * @returns The refusal, or null once the clear is queued.
 */
export async function startNewSession(port: HandoffPort): Promise<string | null> {
  const busy = handoff.isCarrying ? handoffCarryingRefusal
    : handoff.current || (await port.readSession()).handoff?.state === 'running' ? handoffRunningRefusal : null
  if (busy) {
    port.logDebug(`working-agreement: the new session is not started: ${busy}`)
    return busy
  }
  port.defer(() => { void port.runSlashCommand('clear').then(() => port.refresh()) })
  return null
}

/**
 * Words a /handoff turn an API error ended, from the error's kind as far as it is known and whether the handoff was a retry: a first
 * attempt's transient error is retried, one whose kind may still prove transient says so, and any other holds as before. Only an attempt the
 * mod started by itself says what automatic handoffs do next; a person's names the command that starts it again.
 * @param apiError - The API error.
 * @param attempt - The failed handoff: whether it was itself a retry, and whether the mod started it by itself.
 * @returns The wording.
 */
function describeApiFailure(apiError: HandoffApiError, attempt: { isRetry?: boolean; isAutomatic?: boolean } | undefined): ApiFailureWording {
  const kind = apiError.kind
  const isTransient = kind !== undefined && transientKinds.has(kind)
  const isAutomatic = attempt?.isAutomatic === true
  const lead = 'the /handoff turn ended on an API error'
  if (attempt?.isRetry) return { reason: `${lead} on its retry (${kind ?? 'kind not known'}); ${isAutomatic ? stopsUntilCommand : triesAgain}`, isOutcomeWorded: true }
  if ((kind !== undefined && !isTransient) || (kind === undefined && apiError.promptId === undefined)) return { reason: 'turn ended with error', isOutcomeWorded: false }
  if (isTransient) return { reason: `${lead} (${kind}); ${isAutomatic ? 'automatic handoff retries at the next quiet turn that answers' : triesAgain}`, isOutcomeWorded: true }
  return { reason: `${lead} whose kind is not known yet; ${isAutomatic ? `${stopsUntilCommand}, unless the error proves transient` : triesAgain}`, isOutcomeWorded: true }
}

/**
 * Tells whether a failed handoff is due its one retry: its API error proved transient and it was not itself a retry.
 * @param state - The session's handoff record.
 * @returns Whether it is.
 */
const isRetryDue = (state: HandoffState): boolean => state.state === 'failed' && !state.isRetry && transientKinds.has(state.apiError?.kind ?? '')

/**
 * Asks the /handoff turn for its document at the path the mod expects, with a tool the mod sees.
 * @param document - The expected path.
 * @returns The line.
 */
const writeToolLine = (document: string): string =>
  `Write the handoff document with the Write tool, as one Markdown file outside the repository, at ${document}.`

/**
 * Tells whether a turn is an adopted handoff's /handoff turn, or, with no turn id, the turn this load may still be in after the reload.
 * @param running - The running handoff.
 * @param turnId - The turn, or null when this load cannot name it.
 * @returns Whether it is.
 */
function isOwnTurn(running: RunningHandoff | null, turnId: string | null): boolean {
  if (running?.phase.kind !== 'turn') return false
  return turnId === null ? running.isAdopted : running.phase.turnId === turnId
}

/**
 * Fails the handoff for an error that nothing awaits; when the failure itself cannot be recorded, as when the session's records cannot be
 * read, it logs both errors, so no rejection goes unhandled.
 * @param port - The handoff's persistence and display calls.
 * @param error - The error the handoff fails with.
 * @param key - The handoff's key.
 * @returns Once the failure is recorded or logged; never rejects.
 */
async function failUnawaited(port: HandoffPort, error: unknown, key: string): Promise<void> {
  const kept = handoff.unrecorded?.key === key ? handoff.unrecorded : null
  // why: a kept failure keeps its first reason, which the write error must not replace; a kept takeover is tried again, so the cleared chat takes the unit and the failure in its kept wording.
  if (kept) endRunOf(key)
  const failed = !kept ? await settle(failHandoff(port, formatError(error), key)) : kept.takeOver ? await settle(recordUnrecorded(port)) : fail(formatError(error))
  if (!failed.isOk) port.logDebug(`working-agreement: the handoff failed (${formatError(error)}), and recording that failure failed too (${failed.error}); the tick retries it`)
}

/** Ends this load's own run in memory: no handoff runs or carries, and mail flows again. */
function endRun(): void {
  handoff.current = null
  handoff.isMailFrozen = false
  handoff.isCarrying = false
}

/**
 * Ends this load's run in memory only when it is the failing handoff's, or none runs: a handoff started since keeps its run and its freeze.
 * @param key - The failing handoff's key.
 */
function endRunOf(key: string): void {
  if (!handoff.current || handoff.current.key === key) endRun()
}

/**
 * Records a kept handoff failure whose write threw, the same write again, so the record stops showing a handoff nothing runs; the layer's
 * tick then sends the notice it owes. It writes only in the chat the failure was kept in, and only while that chat's record names no
 * newer handoff, or, for a takeover, while nothing but its own shown failure or its own carry-over not yet submitted is there; otherwise
 * it drops the failure, logged. It never touches the in-memory state of the run this load may have started since. A write that throws
 * keeps the failure as it was for the next tick, and one that lands drops it.
 * @param port - The handoff's persistence and display calls.
 * @throws What the write throws, the failure kept.
 */
async function recordUnrecorded(port: HandoffPort): Promise<void> {
  const owed = handoff.unrecorded
  if (!owed) return
  const chat = await port.readSessionId()
  if (owed.chat !== chat) return dropUnrecorded(port, owed, `this load is now in chat ${chat}, not ${owed.chat}, whose record it is`)
  if (owed.takeOver) {
    const canTake = (saved: Session): boolean => isUntaken(saved) || isOwnPending(saved, owed.key)
    if (!await takeOver(port, owed.takeOver.previous, owed.key, owed.takeOver.reason, canTake)) return dropUnrecorded(port, owed, takenFirst)
    await port.updateCarry(held => held?.key === owed.key ? null : held)
    return
  }
  if (!await writeFailure(port, owed, owed.reason)) return dropUnrecorded(port, owed, newer)
  await port.refresh()
}

/**
 * Drops a kept handoff failure unrecorded, saying why in the log.
 * @param port - The handoff's persistence and display calls.
 * @param owed - The failure.
 * @param why - Why it is not written.
 */
function dropUnrecorded(port: HandoffPort, owed: UnrecordedFailure, why: string): void {
  if (handoff.unrecorded === owed) handoff.unrecorded = null
  port.logDebug(`working-agreement: the kept failure of handoff ${owed.key} is dropped unrecorded: ${why}`)
}

/**
 * Tells whether a chat's record names a handoff newer than a failure's, which the failure must never overwrite: in its handoff, claim,
 * notice or carried field, a key of the same session with a later time part, or a key this chat minted where the failure's came from the
 * session that carried it here.
 * @param saved - The record, read under the lock.
 * @param key - The failure's handoff key.
 * @returns Whether it does.
 */
function namesNewerKey(saved: Session, key: string): boolean {
  const split = (named: string): [string, number] => [named.slice(0, named.lastIndexOf(':')), Number(named.slice(named.lastIndexOf(':') + 1))]
  const [session, time] = split(key)
  return [saved.handoff?.key, saved.claim?.key, saved.handoffNotice?.key, saved.carried].some(named => {
    if (!named || named === key) return false
    const [other, at] = split(named)
    return other === session ? at > time : other === saved.sessionId && session !== saved.sessionId
  })
}

/**
 * Persists a failed handoff with the notice it owes, releases the mail freeze and refreshes its visible state. A turn an API error ended
 * keeps its /handoff prompt's id and the error kind buffered while it ran, so a kind named before or after still words it.
 * A handoff started since keeps its run, and a record naming a newer handoff is left as it is, logged.
 * @param port - The handoff's persistence and display calls.
 * @param bare - The failure shown to the user, for any failure but an API error, before the trail is added.
 * @param key - The handoff's key, which keys its notice.
 * @param isApiError - Whether the /handoff turn ended on an API error.
 * @param isClaimed - Whether a load claimed it, so the failure ends the claim.
 */
async function failHandoff(port: HandoffPort, bare: string, key: string, isApiError = false, isClaimed = false): Promise<void> {
  const reason = withTrail(bare, handoff.current?.key === key ? handoff.current.trail : [])
  endRunOf(key)
  const kept: UnrecordedFailure = { key, chat: await port.readSessionId(), reason, isApiError, isClaimed, takeOver: null }
  if (!await writeFailure(port, kept, reason)) port.logDebug(`working-agreement: the failure of handoff ${key} is not written: ${newer}`)
  await port.refresh()
}

/**
 * Writes a handoff's failure, with the notice it owes, on this chat's record unless that record names a newer handoff, keeping it for the
 * tick when the write throws.
 * @param port - The handoff's persistence and display calls.
 * @param kept - The failure, as the tick keeps it.
 * @param reason - The failure shown to the user, for any failure but an API error.
 * @returns Whether the record was written; false when it names a newer handoff.
 * @throws What the write throws, once the failure is kept.
 */
async function writeFailure(port: HandoffPort, kept: UnrecordedFailure, reason: string): Promise<boolean> {
  const { key, isApiError, isClaimed } = kept
  return !!await keepUnrecorded(kept, () => port.withLock(() => port.updateSession(fresh => {
    if (namesNewerKey(fresh, key)) return null
    const saved = isClaimed ? endClaim(fresh, key) : fresh
    const running = saved.handoff?.state === 'running' ? saved.handoff : null
    const retry = saved.handoff?.isRetry ? { isRetry: true as const } : {}
    if (!isApiError) return { ...saved, handoff: { state: 'failed', key, reason, ...retry }, handoffNotice: { kind: 'failed', key, reason } }
    const apiError: HandoffApiError = { key, ...running?.promptId ? { promptId: running.promptId } : {}, ...running?.failure ? { kind: running.failure } : {} }
    const worded = describeApiFailure(apiError, saved.handoff)
    return { ...saved, handoff: { state: 'failed', key, reason: worded.reason, ...retry, ...saved.handoff?.isAutomatic ? { isAutomatic: true } : {}, apiError },
      handoffNotice: { kind: 'failed', key, reason: worded.reason, ...worded.isOutcomeWorded ? { isOutcomeWorded: true } : {} } }
  })))
}

/**
 * Runs a handoff failure's write: one that throws keeps the failure for the tick to record, and one that lands drops it.
 * @param kept - The failure the write records.
 * @param write - The write.
 * @returns What the write answers.
 * @throws What the write throws, once the failure is kept.
 */
async function keepUnrecorded<T>(kept: UnrecordedFailure, write: () => Promise<T>): Promise<T> {
  try {
    const written = await write()
    if (handoff.unrecorded?.key === kept.key) handoff.unrecorded = null
    return written
  } catch (error) {
    handoff.unrecorded = kept
    throw error
  }
}

/**
 * Adds a handoff's event trail to a failure's wording, so the failure shows what the run heard.
 * @param bare - The failure.
 * @param trail - The trail.
 * @returns The wording.
 */
const withTrail = (bare: string, trail: readonly string[]): string => trail.length > 0 ? `${bare}; trail: ${trail.join(' | ')}` : bare

/**
 * Ends a claimed handoff on a record, as every write that ends one does: the claim's own record drops it, any other session's marks it
 * carried, so no later load recovers it.
 * @param saved - The record written.
 * @param key - The handoff's key.
 * @returns The record with the claim ended.
 */
function endClaim(saved: Session, key: string): Session {
  // why: a handoff ended before its claim was written leaves its own session's record with nothing to drop and nothing it carried.
  if (saved.claim?.key !== key) return saved.sessionId === key.split(':')[0] ? saved : { ...saved, carried: key }
  const { claim, ...rest } = saved
  return rest
}

/**
 * Tells whether a chat's record holds nothing of a unit or a handoff, as the record of a chat a /clear just started does.
 * @param saved - The record.
 * @returns Whether it does.
 */
const isBlank = (saved: Session): boolean => !saved.unit && !saved.handoffNotice && !saved.handoff && !saved.claim && !saved.carried

/**
 * Tells whether nothing took a chat over yet: its record is blank once a shown failure is set aside, as a takeover's own failure, shown
 * before its unit lands, leaves it.
 * @param saved - The record.
 * @returns Whether it is.
 */
const isUntaken = (saved: Session): boolean => isBlank(saved.handoff?.state === 'failed' ? { ...saved, handoff: undefined } : saved)

/**
 * Appends an event to the trail of the handoff this load runs, dropping the oldest past the limit.
 * @param event - The event.
 * @returns The trail now, empty when no handoff runs.
 */
function pushTrail(event: string): string[] {
  const running = handoff.current
  if (!running) return []
  running.trail = [...running.trail, event].slice(-trailLimit)
  return running.trail
}

/**
 * Records an event on the running handoff's trail, kept on its record so a load after a reload goes on with it; nothing when no handoff
 * runs in this load.
 * @param port - The engine and core calls.
 * @param event - The event.
 */
export async function noteHandoffTrail(port: HandoffPort, event: string): Promise<void> {
  const running = handoff.current
  if (!running) return
  const trail = pushTrail(event)
  await port.withLock(() => port.updateSession(saved => saved.handoff?.state === 'running' && saved.handoff.key === running.key && !saved.handoff.isClaimed
    ? { ...saved, handoff: { ...saved.handoff, trail } } : null))
}

/**
 * Takes up at a session start a handoff the stored session or the process state still shows when this module holds no run of it.
 * After a reload, a handoff whose /handoff turn was bound and not yet claimed is adopted: this load completes it at that turn's end.
 * Any other is marked failed, naming only what is established and the document it expected: a carry-over the claiming load left
 * unfinished, a claim with no carry-over, a turn not yet bound, a new process, or a carried session whose continuation never came.
 * A chat whose record is blank takes over a claim of this process that the load clearing it never carried there, and a session whose own
 * claim no record carried fails it once the process that claimed it is gone.
 *
 * @param port - The engine and core calls.
 * @param origin - Whether the mod reloaded in this process, the process is new, or neither is known.
 */
export async function recoverHandoff(port: HandoffPort, origin: 'reload' | 'process' | 'unknown'): Promise<void> {
  // why: the /clear of this load's own handoff starts the cleared chat's session while the carry-over still runs.
  if (handoff.current || handoff.isCarrying) return
  const record = await port.readSession()
  // why: the host may start the cleared chat's process state empty, so a handoff lost there is found by this process's claim on the records.
  if (isBlank(record)) return recoverLostClaim(port)
  const held = origin === 'process' ? null : await port.readCarry()
  // why: an intent the record has moved past is an older handoff's, left in this process state when its session was resumed, so it never fails the newer one the record shows.
  const isStale = !!held && namesNewerKey(record, held.key)
  if (held && isStale) await settle(port.updateCarry(intent => intent?.key === held.key ? null : intent))
  const carry = isStale ? null : held
  // why: a resumed claiming session may still hold, in its own process state, the intent of a handoff the cleared chat carried on.
  if (carry && record.claim?.key === carry.key && !record.handoff) {
    const mirrors = await port.readMirrors()
    // why: unreadable session files cannot show whether the cleared chat carried it, so nothing is judged, as every other judgement here does.
    if (mirrors.kind !== 'found') return
    if (mirrors.value.some(saved => saved.carried === carry.key)) return dropCarry(port, carry.key)
  }
  // why: a claim beside a later handoff is an older one this session went on past, so only a record the claim left as it was is judged.
  if (record.claim && !carry && !record.handoff) return judgeOwnClaim(port, record.claim)
  const stored = record.handoff
  const running = stored?.state === 'running' ? stored : null
  // why: the continuation was submitted from the cleared chat's record, so the handoff went on; the carrying load, if it resumes, finds the notice settled.
  if (!carry && record.handoffNotice?.kind === 'pending' && record.handoffNotice.isSubmitted) return settleOrKeep(port, record.handoffNotice)
  if (!carry && running && !running.isClaimed && running.turnId && origin === 'reload') return adoptHandoff(port, running, running.turnId, origin)
  const key = await makeKey(port, record)
  const cause = lossCauses[origin]
  // why: a carry-over intent is dropped by the load that reports it, so the claiming load, if it resumes, finds it gone and neither clears nor continues.
  if (carry) await port.updateCarry(held => held?.key === carry.key ? null : held)
  const unfinished = carry ? `the load that claimed the handoff ended before its carry-over finished (${cause}), so its continuation may have been submitted: check the pane; its document is ${carry.document}; ${againLine}` : null
  // why: claimed only while it still runs, as the replaced module's own end of the /handoff turn claims it, so never both act on it; a carry-over left pending past /clear is claimed the same way.
  const written = await port.withLock(() => port.updateSession(fresh => {
    // why: a newer handoff may have reached the record since it was read outside the lock, and an older failure never overwrites it.
    if (carry && namesNewerKey(fresh, carry.key)) return null
    const saved = carry ? endClaim(fresh, carry.key) : fresh
    if (saved.handoff?.state === 'running') {
      const reason = withTrail(unfinished ?? describeLost(saved.handoff, origin), [...saved.handoff.trail ?? [], `load ${origin}`])
      return { ...saved, handoff: { state: 'failed', key: carry?.key ?? key, reason, ...saved.handoff.isRetry ? { isRetry: true } : {} },
        handoffNotice: { kind: 'failed', key: carry?.key ?? key, reason } }
    }
    if (carry && saved.handoffNotice?.kind === 'pending' && saved.handoffNotice.key !== carry.key) return null
    if (unfinished && carry) return { ...saved, handoff: { state: 'failed', key: carry.key, reason: unfinished }, handoffNotice: { kind: 'failed', key: carry.key, reason: unfinished } }
    if (saved.handoffNotice?.kind !== 'pending') return null
    const reason = saved.handoff?.state === 'failed' ? saved.handoff.reason
      : `the load that cleared the session ended before its carry-over finished (${cause}), so its continuation may have been submitted: check the pane; its document is ${saved.handoffNotice.document}; ${againLine}`
    return { ...saved, handoff: { state: 'failed', key: saved.handoffNotice.key, reason }, handoffNotice: { kind: 'failed', key: saved.handoffNotice.key, reason } }
  }))
  if (!written) return
  await port.refresh()
}

/**
 * Takes over, in a chat whose record is blank, the one claimed handoff of this process that no record carried and no notice reported:
 * the load that cleared the session for it ended before carrying it here. The chat takes the unit over as the carry-over would have,
 * shows the failure naming the document and owes its notice; a retired unit is left alone. An identity or session file that cannot be
 * read, or more than one such handoff, recovers nothing.
 * @param port - The engine and core calls.
 */
async function recoverLostClaim(port: HandoffPort): Promise<void> {
  const identity = await port.readHost()
  if (!identity) return
  const mirrors = await port.readMirrors()
  if (mirrors.kind !== 'found') return
  const carried = new Set(mirrors.value.flatMap(saved => saved.carried ? [saved.carried] : []))
  const candidates = mirrors.value.slice(1).filter(saved => saved.claim?.host && isSameHost(saved.claim.host, identity) && !carried.has(saved.claim.key))
  const lost: SessionRecord[] = []
  for (const saved of candidates) if (!await isClaimReported(port, saved)) lost.push(saved)
  const previous = lost.length === 1 ? lost[0] : undefined
  const claim = previous?.claim
  // why: a unit whose declaration is gone was retired or redone, so its claim is left alone; any other is taken over.
  if (!previous || !claim || (previous.unit && await port.isRetired(previous.unit))) return
  const reason = `the load that cleared the session for this handoff ended before it carried the handoff here (a mod reload or a hooks-worker respawn), so no continuation was submitted; its document is ${claim.document}; ${againLine}`
  await takeOver(port, previous, claim.key, reason)
}

/**
 * Takes a claimed handoff over in a chat whose record allows it, blank by default, with no continuation: the chat takes the unit over as
 * the carry-over would have, shows the failure and owes its notice. A takeover that throws is kept for the tick, and the failure alone,
 * with no unit, is shown on the chat at once while nothing took it; that write's own failure leaves the takeover kept.
 * @param port - The engine and core calls.
 * @param previous - The claiming session's record.
 * @param key - The handoff's key.
 * @param reason - The failure.
 * @param canTake - Whether the chat's record, read under the lock, may be taken over.
 * @returns Whether this chat took it over; false when its record did not allow it.
 * @throws What the takeover's write throws, once it is kept.
 */
async function takeOver(port: HandoffPort, previous: SessionRecord, key: string, reason: string, canTake = isBlank): Promise<boolean> {
  const sessionId = await port.readSessionId()
  const taken: Session = { ...buildCarried(previous, sessionId, key), handoff: { state: 'failed', key, reason }, handoffNotice: { kind: 'failed', key, reason } }
  const kept: UnrecordedFailure = { key, chat: sessionId, reason, isApiError: false, isClaimed: true, takeOver: { previous, reason } }
  // why: taken only while the chat's record is still blank, so of two loads recovering at once one writes, and a carry-over that landed first is kept.
  const write = keepUnrecorded(kept, () => port.withLock(() => port.updateSession(saved => canTake(saved) ? taken : null)))
  // why: the unit's write may keep failing, so the failure is shown without it; the kept takeover adds the unit and the one notice later.
  if (!await write.catch(async (error: unknown) => {
    await settle(port.withLock(() => port.updateSession(saved => isUntaken(saved) ? { ...saved, handoff: { state: 'failed', key, reason } } : null)))
    await settle(port.refresh())
    throw error
  })) return false
  port.openPane()
  await port.refresh()
  return true
}

/**
 * Tells whether the coordinator was already sent a claimed handoff's notice, as the unit's notice record keeps its key.
 * @param port - The engine and core calls.
 * @param saved - The record holding the claim.
 * @returns Whether it was; false for a session with no unit.
 */
async function isClaimReported(port: HandoffPort, saved: SessionRecord): Promise<boolean> {
  return !!saved.unit && !!saved.claim && (await port.readReportedHandoffs(saved.unit.branch)).includes(saved.claim.key)
}

/**
 * Fails this session's own claimed handoff once the process that claimed it is gone and no record carried it on: that process ended after
 * /clear, before the cleared chat took the handoff over. A claiming process still live, or one that cannot be judged, is left alone, as
 * is a claim when any session file cannot be read.
 * @param port - The engine and core calls.
 * @param claim - The claim on this session's record.
 */
async function judgeOwnClaim(port: HandoffPort, claim: HandoffClaim): Promise<void> {
  const mirrors = await port.readMirrors()
  if (mirrors.kind !== 'found' || mirrors.value.some(saved => saved.carried === claim.key)) return
  const own = mirrors.value[0]
  const identity = await port.readHost()
  // why: a claim of this very process belongs to a load of it that may still carry the handoff on.
  if (identity && claim.host && isSameHost(identity, claim.host)) return
  if (!own || await isClaimReported(port, own) || await port.judgeHost(claim.host) !== 'gone') return
  // why: the cleared chat may have carried the handoff while the process was judged, just before that process ended.
  const again = await port.readMirrors()
  if (again.kind !== 'found' || again.value.some(saved => saved.carried === claim.key)) return
  const reason = `the session's process ended after /clear, before the cleared session took the handoff over, so no continuation was submitted; its document is ${claim.document}; ${againLine}`
  const written = await port.withLock(() => port.updateSession(saved => saved.claim?.key !== claim.key ? null
    : { ...endClaim(saved, claim.key), handoff: { state: 'failed', key: claim.key, reason }, handoffNotice: { kind: 'failed', key: claim.key, reason } }))
  if (!written) return
  await port.refresh()
}

/**
 * Words why a running handoff this load cannot adopt failed, naming the document it expected.
 * @param running - The running record.
 * @param origin - How this module's process state began.
 * @returns The reason.
 */
function describeLost(running: HandoffRunning, origin: 'reload' | 'process' | 'unknown'): string {
  if (running.isClaimed) return `the handoff was claimed, but its carry-over did not start (${lossCauses[origin]}); its document is ${running.document}; ${againLine}`
  if (origin === 'reload' && !running.turnId) return `the mod reloaded before the /handoff turn was recorded as started, so no load can take its end; ${againLine}`
  return `a handoff was running and has no continuation in this process (${lossCauses[origin]}); its document was expected at ${running.document}; ${againLine}`
}

/**
 * Adopts after a reload a handoff whose /handoff turn was bound: this load holds it in that turn, with mail frozen, and completes it at
 * that turn's end; a turn start or end with another id fails it, since that turn's end then went unheard.
 * @param port - The engine and core calls.
 * @param record - The running record.
 * @param turnId - Its /handoff turn.
 * @param origin - How this load began, kept on its trail.
 */
function adoptHandoff(port: HandoffPort, record: HandoffRunning, turnId: string, origin: string): void {
  handoff.current = createRunning(port, { key: record.key, isAutomatic: record.isAutomatic, startedAt: record.startedAt, document: record.document,
    heard: record.heard ?? null, trail: [...record.trail ?? [], `load ${origin}: adopted`].slice(-trailLimit), isAdopted: true, phase: { kind: 'turn', turnId }, idleTicks: 0 })
  handoff.isMailFrozen = true
  handoff.isTurnStarted = true
}

/**
 * Builds a running handoff whose end continues or fails it.
 * @param port - The engine and core calls.
 * @param fields - Its fields.
 * @returns The running handoff.
 */
function createRunning(port: HandoffPort, fields: Omit<RunningHandoff, 'end'>): RunningHandoff {
  const running: RunningHandoff = {
    ...fields,
    end: reason => {
      const ending: Promise<void> = finishHandoff(port, running, reason).catch(error => failUnawaited(port, error, running.key))
        .finally(() => { if (handoff.ending === ending) handoff.ending = null })
      handoff.ending = ending
    },
  }
  return running
}

/**
 * Makes a new handoff key for this chat's session: its id and a time later than every key of that session its record shows and this
 * load made, so two handoffs of one session never share a key, even when the clock steps back.
 * @param port - The engine and core calls.
 * @param saved - The chat's record.
 * @returns The key.
 */
async function makeKey(port: HandoffPort, saved: Session): Promise<string> {
  const sessionId = await port.readSessionId()
  const prefix = `${sessionId}:`
  const shown = [saved.handoff?.key, saved.claim?.key, saved.handoffNotice?.key]
    .flatMap(key => key?.startsWith(prefix) ? [Number(key.slice(prefix.length))] : []).filter(Number.isFinite)
  const ms = Math.max(await port.readNow(), ...[...shown, ...handoff.lastKeyMs === null ? [] : [handoff.lastKeyMs]].map(last => last + 1))
  handoff.lastKeyMs = ms
  return `${prefix}${ms}`
}

/**
 * Starts a handoff: freezes mail, runs /handoff with the flow's next action, then clears and continues in a new session once the document is written.
 *
 * @param port - The engine and core calls.
 * @param isAutomatic - Whether the mod starts it by itself, which owes the coordinator a notice once it continues.
 * @param isRetry - Whether it retries a handoff a transient API error failed.
 */
export async function startHandoff(port: HandoffPort, isAutomatic = false, isRetry = false): Promise<void> {
  const session = await port.readSession()
  // why: a handoff started while this load carries a claimed one into the cleared chat would race its carry-over, whose loss ends this load's run.
  if (session.handoff?.state === 'running' || handoff.current || handoff.isCarrying) return
  const position = session.flow ? await port.locate(session) : null
  const next = session.flow ? 'The next session continues this unit.' : 'The next session continues this work.'
  const startedAt = await port.readNow()
  // why: the path is named in the /handoff arguments and kept on the record, so a load that heard no Write still knows where to look.
  const document = `${await port.readTempDir()}/handoff-${session.sessionId}-${startedAt}.md`
  const args = [position ? `Flow: ${composeInstruction(position, session)}` : '', next, writeToolLine(document)].filter(Boolean).join(' ')
  const key = await makeKey(port, session)
  const running = createRunning(port, { key, isAutomatic, startedAt, document, heard: null, trail: [], isAdopted: false, phase: { kind: 'queued' }, idleTicks: 0 })
  handoff.current = running
  handoff.isTurnStarted = false
  // why: mail taken by the /handoff turn would be lost with its context, and mail taken before the continuation would be acted on with no document read.
  handoff.isMailFrozen = true
  const record: HandoffRunning = { state: 'running', key, isAutomatic, startedAt, document, ...isRetry ? { isRetry: true } : {} }
  // why: every load reads the handoff back from this record, where it waits until the end of its /handoff turn.
  await port.withLock(() => port.updateSession(saved => ({ ...saved, handoff: record })))
  await port.refresh()
  // why: a hook the turn waits on cannot run a command, so the command is deferred until the caller has returned.
  port.defer(() => void port.runSlashCommand('handoff', args).catch(error => handoff.current === running ? failUnawaited(port, error, key) : undefined))
}

/**
 * Starts a unit's handoff by itself at a safe turn end, as op 4's automatic form asks once the caller's own gates passed: the turn ended
 * with an answer and is not the continuation's, the session is long, no handoff runs or failed in it but a first attempt a transient API
 * error failed, which it retries once, and the unit is not finished. Any other turn end starts nothing; the next one judges again.
 *
 * @param port - The engine and core calls.
 * @param turnId - The turn that ended.
 * @param reason - How it ended.
 * @returns Whether a handoff started, or the gate that held it.
 */
export async function judgeAutoHandoff(port: HandoffPort, turnId: string, reason: string): Promise<AutoHandoffOutcome> {
  const session = await port.readSession()
  const gate = await findHeldGate(port, session, turnId, reason)
  if (gate !== null) return { kind: 'held', gate, isWatched: session.isLong && !!session.flow }
  await startHandoff(port, true, session.handoff?.state === 'failed')
  return { kind: 'started' }
}

/**
 * Finds the first gate that holds a turn end's automatic handoff.
 * @param port - The engine and core calls.
 * @param session - The session record.
 * @param turnId - The turn that ended.
 * @param reason - How it ended.
 * @returns The gate, or null when every gate is open.
 */
async function findHeldGate(port: HandoffPort, session: Session, turnId: string, reason: string): Promise<string | null> {
  if (reason !== 'answer') return `turn ended with ${reason}`
  // why: past /clear the running handoff is gone from module memory while its carry-over and continuation are still to come.
  if (handoff.current !== null || handoff.isCarrying || handoff.isMailFrozen) return 'handoff under way'
  if (handoff.continuation?.turnId === turnId) return 'continuation turn'
  if (session.handoff && !isRetryDue(session.handoff)) return 'handoff recorded'
  if (!session.isLong || !session.flow) return 'session not long or without a flow'
  return judgeFinished(await port.locate(session)) !== 'no' ? 'unit finished or unknown' : null
}

/**
 * Judges whether a unit is finished, or that its position cannot tell: unread, or with its current step's fact unreadable.
 * @param position - The unit's position, or null when it could not be located.
 * @returns Whether it is finished, as known.
 */
function judgeFinished(position: Position | null): 'yes' | 'no' | 'unknown' {
  if (isUnitFinished(position)) return 'yes'
  if (!position) return 'unknown'
  const code = position.current?.factCode
  return code === 'read-failed' || code === 'github-unreachable' || position.integration?.state === 'unknown-end' ? 'unknown' : 'no'
}

/**
 * Counts a tick while a handoff waits for its document, or while its /handoff has not started and no main-agent turn runs, failing the
 * handoff once the bound passes.
 * @param port - The engine and core calls.
 * @param isTurnRunning - Whether a main-agent turn runs, as this load's turn starts and ends know it.
 */
export async function tickHandoff(port: HandoffPort, isTurnRunning: boolean): Promise<void> {
  // why: a kept failure that still cannot be written never holds back the lock-up of the run this load started since.
  const recorded = await settle(recordUnrecorded(port))
  if (!recorded.isOk) port.logDebug(`working-agreement: a kept handoff failure is still unrecorded (${recorded.error}); the next tick retries it`)
  // why: the pending notice is on the record of the chat it was kept in, so a tick in another chat, as after a /clear, keeps it for that chat.
  // why: an unreadable session id keeps the notice for a later tick and never skips this tick's lock-up.
  if (handoff.unsettled && handoff.unsettled.chat === unwrapOr(await settle(port.readSessionId()), null)) await settleOrKeep(port, handoff.unsettled)
  const running = handoff.current
  if (running?.phase.kind === 'waiting' || (running?.phase.kind === 'queued' && !isTurnRunning)) {
    running.idleTicks += 1
    // why: the grace period ends here: the document is judged on disk once more, whatever turn wrote it, before the run fails.
    if (running.idleTicks >= lockUpTicks) {
      const lead = running.phase.kind === 'queued' ? `/handoff did not start within ${lockUpTicks} ticks of the session being idle, and ` : ''
      // why: as at the /handoff turn's end, a carry-over that cannot fail its handoff ends the run, so no load stays carrying with mail frozen.
      await finishHandoff(port, running, 'answer', lead).catch(error => failUnawaited(port, error, running.key))
    }
  }
}

/**
 * Continues a handoff after its `/handoff` turn ends. The claim marks the record first, then moves the carry-over intent to the process
 * state and replaces the running handoff with the record's claim, stamped with this process, so a reload at any point finds one of them.
 * Until the cleared chat's record marks it carried, a load there finds the claim, since the host holds the process state per session and
 * may start the cleared chat's empty at any point; from /clear on, the cleared session's record holds the handoff as its pending notice;
 * each carry step re-checks the intent or the notice, so a load that lost it, as a replaced load resuming after the new one reported it,
 * neither clears nor continues, and a loss no load reported fails the handoff where the chat shows it.
 * @param port - The engine and core calls.
 * @param running - The active handoff state.
 * @param reason - The turn's end reason.
 * @param lockUp - At the grace period's end, the lead of the failure it words, ending in "and "; null at a /handoff turn's end, where a
 * missing document leaves the run waiting instead.
 * @returns Once the handoff continues, waits or fails.
 */
async function finishHandoff(port: HandoffPort, running: RunningHandoff, reason: string, lockUp: string | null = null): Promise<void> {
  if (handoff.current !== running) return
  if (reason !== 'answer') return failHandoff(port, reason === 'aborted' ? 'turn interrupted' : `turn ended with ${reason}`, running.key, reason === 'error')
  const root = await port.readRoot()
  // read site: handoff.finishHandoff
  // why: a document whose place cannot be judged may lie inside the repository, so the chat is never cleared on it.
  if (root.kind === 'unreadable') return failHandoff(port, `the handoff document cannot be judged: ${describeReadFailure(root.failure)}`, running.key)
  const saved = (await port.readSession()).handoff
  // why: the record keeps the last heard path, which the replaced load still updates after a reload when it hears a write.
  const heard = saved?.state === 'running' && saved.key === running.key ? saved.heard ?? running.heard : running.heard
  const judged = await judgeDocument(port, { ...running, heard }, root)
  // why: a /handoff turn's end may come before its Write (09:48), so a missing document waits for the lock-up, mail still frozen.
  if (judged.kind === 'failed' && lockUp === null) {
    const waiting = handoff.current
    if (waiting === running) {
      waiting.phase = { kind: 'waiting' }
      waiting.idleTicks = 0
    }
    return
  }
  if (judged.kind === 'failed') return failHandoff(port, `${lockUp}${judged.reason}`, running.key)
  const path = judged.path
  const isOwn = (saved: Session): boolean => saved.handoff?.state === 'running' && saved.handoff.key === running.key
  const claimed = await port.withLock(() => port.updateSession(saved =>
    isOwn(saved) && saved.handoff?.state === 'running' && !saved.handoff.isClaimed ? { ...saved, handoff: { ...saved.handoff, isClaimed: true } } : null))
  handoff.current = null
  // why: a module that took over after a reload marked this run failed or claimed it itself, so this load writes nothing and carries nothing on.
  if (!claimed) {
    handoff.isMailFrozen = false
    return
  }
  handoff.isCarrying = true
  // why: once /clear moved this load to the cleared chat, whose record may still be blank, the catch takes the handoff over there.
  const cleared: { previous: Session | null } = { previous: null }
  try {
    await port.updateCarry(() => ({ key: running.key, document: path, isAutomatic: running.isAutomatic }))
    const host = await port.readHost()
    const claim: HandoffClaim = { key: running.key, document: path, isAutomatic: running.isAutomatic, ...host ? { host } : {}, ...root.kind === 'found' ? { root: root.value } : {} }
    // why: the claim stays on this record past /clear, where the process state may start empty, so a load in the cleared chat of this process still finds it, by its worktree's top level.
    const claimed = await port.withLock(() => port.writeSession(saved => isOwn(saved) ? { ...saved, handoff: undefined, claim } : null))
    if (!claimed || !await isCarryHeld(port, running.key)) return await loseCarry(port, running.key, path, 'before /clear')
    if (!claimed.isMirrored) return await loseCarry(port, running.key, path, 'before /clear (its claim did not reach the session mirror other loads read)')
    const previous = claimed.session
    cleared.previous = previous
    await port.runSlashCommand('clear')
    const continuation = await carryOver(port, previous, path, running)
    if (continuation === null) return await loseCarry(port, running.key, path, 'at /clear')
    // why: the cleared session's pending notice holds the handoff from here, so the intent the host may already have dropped is not read again.
    await settle(port.updateCarry(held => held?.key === running.key ? null : held))
    await port.refresh()
    // why: marked under the lock before the submit, so a load taking over after a reload settles a submitted handoff instead of failing it, and never submits twice.
    const isHeld = await port.withLock(async () =>
      await port.updateSession(saved => isOwnPending(saved, running.key) ? { ...saved, handoffNotice: { ...saved.handoffNotice, isSubmitted: true } } : null) !== null)
    if (!isHeld) return await loseCarry(port, running.key, path, 'after /clear')
    await port.submitPrompt(continuation)
    handoff.isCarrying = false
    await settleOrKeep(port, { key: running.key, isAutomatic: running.isAutomatic, document: path })
  } catch (error) {
    // why: the cleanup is best-effort, so its own failure never hides the error the handoff fails with.
    await settle(port.updateCarry(held => held?.key === running.key ? null : held))
    const failure = formatError(error)
    const moved = cleared.previous && cleared.previous.sessionId !== await port.readSessionId() ? cleared.previous : null
    const reason = `the carry-over failed after /clear (${failure}) before it carried the handoff here, so no continuation was submitted; its document is ${path}; ${againLine}`
    if (moved && await takeOver(port, moved, running.key, reason)) return dropCarry(port, running.key)
    await failHandoff(port, failure, running.key, false, true)
  }
}

/**
 * Tells whether this process still holds a claimed handoff's carry-over intent, which a load that reported it as failed dropped.
 * @param port - The engine and core calls.
 * @param key - The handoff's key.
 * @returns Whether it does.
 */
async function isCarryHeld(port: HandoffPort, key: string): Promise<boolean> {
  return port.withLock(async () => (await port.readCarry())?.key === key)
}

/**
 * Tells whether a session record holds a handoff's pending notice, not yet submitted.
 * @param saved - The record.
 * @param key - The handoff's key.
 * @returns Whether it does.
 */
function isOwnPending(saved: Session, key: string): saved is Session & { handoffNotice: HandoffNoticePending } {
  return saved.handoffNotice?.kind === 'pending' && saved.handoffNotice.key === key && !saved.handoffNotice.isSubmitted
}

/**
 * Tells whether a session record shows a handoff's failure, as a load that took over reports it.
 * @param saved - The record.
 * @param key - The handoff's key.
 * @returns Whether it does.
 */
function isFailureShown(saved: Session, key: string): boolean {
  // why: a sent failure notice is cleared while its failure stays, but the carried unit's own note on what is unfinished is no failure.
  return saved.handoffNotice?.kind === 'failed' ? saved.handoffNotice.key === key
    : saved.handoffNotice === undefined && saved.handoff?.state === 'failed' && saved.handoff.key === key
}

/**
 * Ends a carry-over this load lost after its claim: the handoff fails in the chat this load is in, naming its document, unless that
 * chat's record already shows the failure a load that took over reported or names a newer handoff; then mail flows again and its intent goes.
 * @param port - The engine and core calls.
 * @param key - The handoff's key.
 * @param path - Its document.
 * @param when - Where the carry-over stood.
 */
async function loseCarry(port: HandoffPort, key: string, path: string, when: string): Promise<void> {
  const reason = `the handoff was claimed, but its carry-over was lost ${when} with no load reporting it, so no continuation was submitted; its document is ${path}; ${againLine}`
  // why: written before the carry ends, so a write that throws leaves this load carrying until the carry-over's catch fails the handoff.
  const written = await port.withLock(() => port.updateSession(saved => isFailureShown(saved, key) || namesNewerKey(saved, key) ? null
    : { ...endClaim(saved, key), handoff: { state: 'failed', key, reason }, handoffNotice: { kind: 'failed', key, reason } }))
  await dropCarry(port, key)
  if (!written) return port.logDebug(`working-agreement: the lost carry-over of handoff ${key} is not written: the chat's record already shows its failure, as a load that took it over wrote, or ${newer.slice('the chat\'s record '.length)}`)
  await port.refresh()
}

/**
 * Ends a carry-over this load lost: mail flows again and its intent, if still held, goes.
 * @param port - The engine and core calls.
 * @param key - The handoff's key.
 */
async function dropCarry(port: HandoffPort, key: string): Promise<void> {
  handoff.isCarrying = false
  handoff.isMailFrozen = false
  await port.updateCarry(held => held?.key === key ? null : held)
}

/**
 * Judges a /handoff turn's document at its end, on disk, whatever tool wrote it: the path the /handoff arguments named first, else the
 * last Markdown file under the temporary directory the turn was heard writing; a document must be a regular file outside the repository
 * (the root read at the turn end), written since the handoff started.
 * @param port - The engine and core calls.
 * @param running - The handoff: its named path, the last heard path and when it started.
 * @param root - The repository root, read at the turn end.
 * @returns The document taken, or the failure naming each path looked at and why it was rejected.
 */
async function judgeDocument(port: HandoffPort, running: Pick<RunningHandoff, 'document' | 'heard' | 'startedAt'>, root: Read<string>): Promise<DocumentJudgement> {
  const paths = [running.document, ...running.heard && running.heard !== running.document ? [running.heard] : []]
  const rejections: string[] = []
  for (const path of paths) {
    const rejection = await rejectDocument(port, path, running.startedAt, root)
    if (rejection === null) return { kind: 'taken', path }
    rejections.push(rejection)
  }
  const looked = `no handoff document was taken: looked for ${running.document}, where the /handoff turn was asked to write it`
  return { kind: 'failed', reason: `${looked}${running.heard ? `, and ${running.heard}, which the turn was heard writing` : ''} (${rejections.join('; ')}); ${againLine}` }
}

/**
 * Tells why a path is not the handoff document, or that it is.
 * @param port - The engine and core calls.
 * @param path - The path.
 * @param startedAt - When the handoff started.
 * @param root - The repository root, read at the turn end.
 * @returns Why it is rejected, or null when it is the document.
 */
async function rejectDocument(port: HandoffPort, path: string, startedAt: number, root: Read<string>): Promise<string | null> {
  if (root.kind === 'found' && toRepoRelative(path, root.value)) return `${path} lies inside the repository`
  const read = await port.statFile(path)
  // read site: handoff.judgeDocument
  if (read.kind === 'unreadable') return `${path} is there but could not be read: ${describeReadFailure(read.failure)}`
  const seen = read.kind === 'found' ? read.value : null
  if (seen?.kind !== 'file') return `no file at ${path}`
  return seen.mtimeMs < startedAt ? `${path} was last written before the handoff started` : null
}

/**
 * Settles a completed carry-over's pending marker: an automatic handoff owes the coordinator its continuation, a person's owes nothing.
 * @param port - The engine and core calls.
 * @param running - The handoff carried on: its key and whether the mod started it.
 * @param path - Its document.
 * @returns Whether the record still held the pending marker, now settled.
 */
async function settleCarried(port: HandoffPort, running: Pick<RunningHandoff, 'key' | 'isAutomatic'>, path: string): Promise<boolean> {
  return !!await port.withLock(() => port.updateSession(saved => saved.handoffNotice?.kind === 'pending' && saved.handoffNotice.key === running.key
    ? { ...saved, handoffNotice: running.isAutomatic ? { kind: 'continued', key: running.key, document: path } : undefined } : null))
}

/**
 * Settles a carried handoff's pending notice on this chat's record, keeping it, with that chat, for a later tick in that chat when the
 * write throws, so a pending notice never stays behind until the next session start; a write that lands, or finds the notice no longer
 * pending, drops it. A chat whose session id cannot be read keeps nothing, and the next session start in it settles the notice.
 * @param port - The engine and core calls.
 * @param carried - The handoff carried on.
 */
async function settleOrKeep(port: HandoffPort, carried: CarriedHandoff): Promise<void> {
  // why: called after the continuation was submitted, so an unreadable session id never throws into the carry-over's catch, which would fail a handoff that went on.
  const chat = unwrapOr(await settle(port.readSessionId()), null)
  const settled = await settle(settleCarried(port, carried, carried.document))
  if (settled.isOk) {
    if (handoff.unsettled?.key === carried.key) handoff.unsettled = null
    if (!settled.value) port.logDebug(`working-agreement: the pending notice of handoff ${carried.key} is gone from the chat's record, so there is nothing to settle`)
    return
  }
  if (chat === null) {
    port.logDebug(`working-agreement: the pending notice of handoff ${carried.key} is not settled (${settled.error}) and the chat's session id cannot be read, so nothing keeps it; the next session start in that chat settles it`)
    return
  }
  handoff.unsettled = { key: carried.key, isAutomatic: carried.isAutomatic, document: carried.document, chat }
  port.logDebug(`working-agreement: the pending notice of handoff ${carried.key} is not settled (${settled.error}); a later tick in this chat settles it again`)
}

/**
 * Keeps a unit entry's lifetime fields, an absent one staying absent.
 * @param entry - The entry.
 * @returns Its generation, base and base branch.
 */
function pickLifetime({ generation, base, baseBranch }: UnitEntry): Pick<UnitEntry, 'generation' | 'base' | 'baseBranch'> {
  return { ...generation === undefined ? {} : { generation }, ...base === undefined ? {} : { base }, ...baseBranch === undefined ? {} : { baseBranch } }
}

/**
 * Builds the record a cleared chat takes a handoff over with: the previous session's unit, its own lifetime and its link to the source in
 * one write, never its evidence, so the session the spawn record then names owns the unit, marked carried.
 * @param previous - The previous session's record.
 * @param sessionId - The cleared chat's session.
 * @param key - The handoff's key.
 * @returns The record, before its handoff fields.
 */
function buildCarried(previous: SessionRecord, sessionId: string, key: string): Session {
  const source = previous.unit ? previous.units.find(entry => sameIdentity(entry.identity, previous.unit!)) : undefined
  const lifetime = source ? [{ ...createEmptyUnit(), identity: source.identity, ...pickLifetime(source), carriedFrom: previous.sessionId }] : []
  return { ...createEmptySession(sessionId), unit: previous.unit, units: lifetime, info: previous.info, gh: previous.gh, carried: key }
}

/**
 * Creates the continuation prompt and restores the prior unit in the new session, marked pending until its continuation finishes.
 * @param port - The engine and core calls.
 * @param previous - The previous session.
 * @param path - The handoff document.
 * @param running - The handoff carried on.
 * @returns The continuation prompt, or null when a load that took over already reported this handoff in the cleared chat and nothing was written.
 */
async function carryOver(port: HandoffPort, previous: Session, path: string, running: RunningHandoff): Promise<string | null> {
  const resume = `${handoffResumeLead}${path}. Read it first, then follow its suggested skills.`
  const pending: HandoffNoticePending = { kind: 'pending', key: running.key, document: path, isAutomatic: running.isAutomatic }
  // why: the process state may already be empty in the cleared chat, so only this handoff's notice or its shown failure on that record, which a load that took over wrote, stops the carry-over.
  const isReported = (saved: Session): boolean => saved.handoffNotice?.key === running.key || isFailureShown(saved, running.key)
  const backOff = (): null => {
    port.logDebug(`working-agreement: the carry-over of handoff ${running.key} backs off: the cleared chat's record already reports it, as a load that took it over wrote`)
    return null
  }
  if (!previous.unit) {
    const written = await port.withLock(() => port.updateSession(saved => isReported(saved) ? null : { ...saved, handoffNotice: pending, carried: running.key }))
    return written ? resume : backOff()
  }
  const carried: Session = { ...buildCarried(previous, await port.readSessionId(), running.key), handoffNotice: pending }
  // why: the cleared chat starts its own record, so the carried unit replaces it whole, unless a load that took over after a reload reported the failure on that record.
  const written = await port.withLock(() => port.updateSession(saved => isReported(saved) ? null : carried))
  if (!written) return backOff()
  port.openPane()
  return resume
}

/**
 * Runs `/flow handoff [cancel]`.
 *
 * @param port - The engine and core calls.
 * @param args - The words after `handoff`.
 * @returns The message for the user.
 */
export async function runHandoffCommand(port: HandoffPort, args: string): Promise<string> {
  if (handoff.isCarrying) return handoffCarryingRefusal
  if (args === 'cancel') {
    handoff.current = null
    handoff.isMailFrozen = false
    if (handoff.unrecorded) dropUnrecorded(port, handoff.unrecorded, 'the handoff was cancelled')
    await port.withLock(() => port.updateSession(saved => ({ ...saved, handoff: undefined })))
    await port.refresh()
    return 'Handoff reset. Nothing was cleared.'
  }
  // why: a run this load holds may have lost its record, as a start whose record write threw or a /clear while it waits for its document leaves it.
  if (handoff.current || (await port.readSession()).handoff?.state === 'running') return handoffRunningRefusal
  await startHandoff(port)
  return 'Continuing in a new session: /handoff, then /clear once the document is written.'
}

/**
 * Binds a starting main turn: the queued handoff's own when the turn's text names the run's document, as the /handoff command envelope
 * carries its arguments verbatim, or the continuation's once its prompt entered. A wake's turn, or one the agent's own handoff skill
 * started, never names that path, so neither is taken for the run's turn, whenever the engine expands the skill.
 * @param turnId - The starting turn.
 * @param text - The turn's text, as the engine starts it.
 * @returns Whether the turn was bound to the queued handoff.
 */
export function armHandoffTurn(turnId: string, text: string): boolean {
  const isBound = handoff.current?.phase.kind === 'queued' && namesHandoffRun(text, handoff.current.document)
  if (isBound && handoff.current) {
    handoff.current.phase = { kind: 'turn', turnId }
    handoff.isTurnStarted = true
  }
  if (handoff.continuation?.turnId === null) handoff.continuation = { turnId }
  return isBound
}

/**
 * Tells whether a turn's text is the /handoff command envelope with a run's document in its arguments; a notice, mail or wake that
 * only quotes the path carries no such envelope.
 * @param text - The turn's text.
 * @param document - The run's document.
 * @returns Whether it is.
 */
function namesHandoffRun(text: string, document: string): boolean {
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]
  return text.includes('<command-name>/handoff</command-name>') && !!args?.includes(document)
}

/**
 * Keeps the running handoff's bound /handoff turn on its record, so a load after a reload knows which turn's end is the handoff's.
 * @param port - The engine and core calls.
 */
export async function recordHandoffTurn(port: HandoffPort): Promise<void> {
  const running = handoff.current
  if (running?.phase.kind !== 'turn' || running.isAdopted) return
  const turnId = running.phase.turnId
  await port.withLock(() => port.updateSession(saved => saved.handoff?.state === 'running' && saved.handoff.key === running.key && saved.handoff.turnId !== turnId
    ? { ...saved, handoff: { ...saved.handoff, turnId } } : null))
}

/**
 * Fails a handoff this load adopted after a reload once a turn other than its /handoff turn starts or ends: that turn's end went unheard,
 * so the handoff can never complete, and mail flows again.
 * @param port - The engine and core calls.
 * @param turnId - The turn that started or ended.
 */
export async function checkAdoptedTurn(port: HandoffPort, turnId: string): Promise<void> {
  const running = handoff.current
  if (!running?.isAdopted || running.phase.kind !== 'turn' || running.phase.turnId === turnId) return
  await failHandoff(port, `the end of the /handoff turn went unheard across a mod reload, and another turn followed it; its document was expected at ${running.document}; ${againLine}`,
    running.key)
}

/**
 * Tells whether a main turn is the running handoff's /handoff turn; with no turn id, a handoff this load adopted after a reload counts
 * as in its turn until this load hears another turn, which fails it.
 * @param turnId - The turn, or null when this load cannot name it.
 * @returns Whether it is.
 */
export const isHandoffTurn = (turnId: string | null): boolean => isOwnTurn(handoff.current, turnId)

/**
 * Reports the end of a main turn to the running handoff, which takes only its own /handoff turn's end.
 *
 * @param turnId - The turn that ended.
 * @param reason - How the turn ended.
 * @returns True when the turn was the handoff's, so nothing else reacts to it.
 */
export function endHandoffTurn(turnId: string, reason: string): boolean {
  const running = handoff.current
  if (!running || !isOwnTurn(running, turnId)) return false
  running.phase = { kind: 'ended' }
  running.end(reason)
  return true
}

/**
 * Notes a main-agent prompt entering: the `/handoff` prompt of a handoff whose run is queued records its prompt id, only when this load
 * saw an earlier prompt with another id, so an engine that kept the earlier id never lets that prompt's error pass for the handoff's.
 * @param port - The engine and core calls.
 * @param prompt - The prompt's text.
 * @param promptId - Its prompt id, if it carries one.
 */
export async function noteHandoffPrompt(port: HandoffPort, prompt: string, promptId: string | undefined): Promise<void> {
  const earlier = handoff.lastPrompt
  handoff.lastPrompt = { id: promptId }
  const running = handoff.current
  const isHandoffPrompt = prompt === '/handoff' || prompt.startsWith('/handoff ')
  if (running && isHandoffPrompt) await noteHandoffTrail(port, 'UserPromptSubmit /handoff')
  if (running?.phase.kind !== 'queued' || !isHandoffPrompt) return
  if (promptId === undefined || earlier === null || earlier.id === promptId) return
  await port.withLock(() => port.updateSession(saved =>
    saved.handoff?.state === 'running' && handoff.current === running ? { ...saved, handoff: { ...saved.handoff, promptId } } : null))
}

/**
 * Attaches the kind of a main-agent API error to the handoff whose /handoff prompt it names, once that prompt's turn started: buffered on
 * the running record while the turn runs, or set on the failed record that kept the prompt's id. A first attempt's error that proves
 * transient rewords the failure and owes the coordinator a correction; any other StopFailure attaches nothing.
 * @param port - The engine and core calls.
 * @param kind - The error's kind.
 * @param promptId - The prompt id the StopFailure carries, if any.
 */
export async function noteHandoffFailure(port: HandoffPort, kind: string, promptId: string | undefined): Promise<void> {
  if (promptId === undefined || !kind) return
  const written = await port.withLock(() => port.updateSession(saved => {
    const state = saved.handoff
    if (state?.state === 'running') return handoff.isTurnStarted && state.promptId === promptId && !state.failure ? { ...saved, handoff: { ...state, failure: kind } } : null
    if (state?.state !== 'failed' || !state.apiError || state.apiError.promptId !== promptId || state.apiError.kind !== undefined) return null
    const apiError = { ...state.apiError, kind }
    const isCorrected = !state.isRetry && transientKinds.has(kind)
    return { ...saved, handoff: { ...state, reason: describeApiFailure(apiError, state).reason, apiError },
      ...isCorrected ? { handoffCorrection: { key: apiError.key, kind } } : {} }
  }))
  if (written?.handoff?.state !== 'failed') return
  await port.refresh()
}

/**
 * Records whether the session is long. The caller holds the lock.
 *
 * @param port - The engine and core calls.
 */
export async function trackSessionLength(port: HandoffPort): Promise<void> {
  if (!(await port.readSession()).flow) return
  const isLong = isLongSession(await port.readContext(), handoffConfig.tokenThreshold)
  const written = await port.updateSession(session => session.flow && isLong !== session.isLong ? { ...session, isLong } : null)
  if (written) await port.refresh(true)
}

/**
 * Keeps on the record the last Markdown file under the temporary directory that a Write, Edit or MultiEdit of the /handoff turn wrote:
 * the turn's end takes it as the document when the named path holds none, after judging it on disk; a file elsewhere, such as a memory
 * or plan file the turn also touched, is never taken.
 *
 * @param port - The engine and core calls.
 * @param tool - The tool's name.
 * @param filePath - The path the tool wrote.
 * @param isError - Whether the call failed.
 */
export async function recordHandoffDocument(port: HandoffPort, tool: string, filePath: string, isError: boolean): Promise<void> {
  const running = handoff.current
  if (running?.phase.kind !== 'turn' || !documentTools.has(tool) || isError || !filePath.endsWith('.md')) return
  const path = normalizePath(filePath, await port.readCwd())
  const directory = (await port.readTempDir()).replace(/\/+$/, '')
  if (!path.startsWith(`${directory}/`) || handoff.current !== running) return
  running.heard = path
  const trail = pushTrail(`heard ${tool} ${path}`)
  await port.withLock(() => port.updateSession(saved => saved.handoff?.state === 'running' && saved.handoff.key === running.key && !saved.handoff.isClaimed
    ? { ...saved, handoff: { ...saved.handoff, heard: path, trail } } : null))
}
