import type { SessionContextUsage } from 'claude-code'

import type { IssueRebind, RebindOutcome } from '../domain/delegation'
import { composeInstruction } from '../domain/instruction'
import { formatIssueReferences } from '../domain/messages'
import { describeReadFailure } from '../domain/read-direction'
import { createEmptySession, createEmptyUnit, sameIdentity } from '../domain/records'
import { rowKinds } from '../domain/rows'
import type { Session, UnitEntry } from '../domain/records'
import type { HandoffApiError, HandoffCarry, HandoffNoticePending, HandoffRunning, HandoffState } from '../../types'
import { isUnitFinished } from '../domain/step-states'
import type { Position } from '../domain/step-states'
import { monitorDescription } from '../domain/wake'
import { normalizePath, toRepoRelative } from '../lib/paths'
import { isFiniteNumber } from '../lib/guards'
import { formatError, settle } from '../lib/result'
import type { Judgement, Read } from '../lib/read'
import { moduleState } from '../lib/module-state'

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

/** A /handoff turn's document as its end judged it: the path taken, or the failure naming each path looked at. */
type DocumentJudgement = { kind: 'taken'; path: string } | { kind: 'failed'; reason: string }

/** The last Stop of a main turn, and what it left in flight besides the mod's own monitor, null when nothing. */
interface StopSeen { turnId: string; noise: string | null }

/** A background task as a Stop lists it. */
interface BackgroundTaskView { type: string; description?: string; command?: string }

/** What a handoff's rebind of the carried unit left: the Handoff row's reason, null when it completed, and whether a retirement marks the unit. */
interface CarriedRebind { reason: string | null; isRetiring: boolean }

/**
 * The handoff state kept for the life of one module load; a reload evaluates the module again, so it starts over, which releases the
 * mail freeze and forgets every Stop, so no automatic handoff starts before a Stop of this load.
 */
interface HandoffRuntime {
  current: RunningHandoff | null
  isMailFrozen: boolean
  isCarrying: boolean
  stop: StopSeen | null
  /** The continuation's turn: its id once it started, null while its prompt entered and its turn has not started; absent before it entered. */
  continuation: { turnId: string | null } | null
  /** The latest main-agent prompt this load saw, with its prompt id when it carried one; null before any. */
  lastPrompt: { id: string | undefined } | null
  /** Whether the running handoff's /handoff turn started in this load, after which a StopFailure of its prompt is its own. */
  isTurnStarted: boolean
}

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
  locate: (session: Session) => Promise<Position | null>
  /** Whether a live coordinator delegates the session's unit, or the read that left it unknown. */
  readIsDelegated: (session: Session) => Promise<Judgement>
  /** Whether a cancel gates this unit's tools, true when that cannot be read. */
  isCancelGating: () => Promise<boolean>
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
  /** Sends the handoff notice the session owes its coordinator, if any; never throws. */
  noticeHandoff: () => Promise<void>
  runSlashCommand: (command: string, args?: string) => Promise<void>
  submitPrompt: (text: string) => Promise<void>
  defer: (work: () => void) => void
  openPane: () => void
  /** Runs a read-modify-write of the records under the store lock; the work must not refresh the pane, whose GitHub sync takes the lock too. */
  withLock: <T>(work: () => Promise<T>) => Promise<T>
  /** Rebinds the unit's spawn records from the previous session to this one under the spawn lock; never throws. */
  rebind: (issues: number[], previous: string) => Promise<RebindOutcome>
  /** Restores this session's own unit pane name in herdr; never throws, and counts toward no fault. */
  repairUnitName: () => Promise<void>
}

/** Opens the prompt that continues a handoff in the new session. */
export const handoffResumeLead = 'Continue from the handoff document at '

/** Why a running handoff has no continuation in this process, as far as the session start knows. */
const lossCauses = { reload: 'mod reload', process: 'the session\'s previous process ended', unknown: 'cause unknown' }

/** Tells how to start a failed handoff again. */
const againLine = rowKinds.handoff.action
/** Words the carried unit's note that its rebind is unfinished, which is no failure of the handoff. */
const unfinishedRebind = 'has not finished yet; if this row stays after the continuation prompt'

/** The end of the command the engine lists for the mod's own monitor, which an agent's background task could not take with its description alone. */
const monitorScript = '/scripts/coordinator-monitor.pl'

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

/** Ends a wording that holds every later automatic handoff. */
const stopsUntilCommand = 'automatic handoffs stop in this session until /flow handoff'

const handoff = moduleState((): HandoffRuntime => ({ current: null, isMailFrozen: false, isCarrying: false, stop: null, continuation: null, lastPrompt: null,
  isTurnStarted: false }))
// why: set from the plugin's options when the module loads, which a reload does again, so it is configuration, not state a reload starts over.
const handoffConfig = { tokenThreshold: 150000, isAutomatic: true }

/**
 * Sets the context size from which a session counts as long, when the user's configuration gives a usable one.
 *
 * @param tokens - The configured threshold.
 */
export function setHandoffThreshold(tokens: unknown): void {
  if (isFiniteNumber(tokens) && tokens > 0) handoffConfig.tokenThreshold = tokens
}

/**
 * Sets whether a delegated unit hands itself off, when the user's configuration gives a boolean.
 *
 * @param value - The configured option.
 */
export function setAutoHandoff(value: unknown): void {
  if (typeof value === 'boolean') handoffConfig.isAutomatic = value
}

/**
 * Tells whether a background task is the mod's manifest monitor, which the engine lists as a monitor task under the manifest's
 * description, with a command that ends in the monitor script; the command on a monitor task is observed, not typed.
 * @param task - The task.
 * @returns Whether it is.
 */
const isModMonitor = (task: BackgroundTaskView): boolean =>
  task.type === 'monitor' && task.description === monitorDescription && !!task.command?.endsWith(monitorScript)

/**
 * Names what a Stop left in flight besides the mod's own monitor: a list it left out, each other background task as
 * `<type>:<description>`, and its session crons.
 * @param tasks - The Stop's background tasks.
 * @param crons - The Stop's session crons.
 * @returns The names, or null when the Stop is quiet.
 */
function describeStopNoise(tasks: readonly BackgroundTaskView[] | undefined, crons: readonly unknown[] | undefined): string | null {
  const others = tasks?.filter(task => !isModMonitor(task)) ?? []
  if (tasks && crons && !others.length && !crons.length) return null
  return [...tasks ? [] : ['no task list'], ...others.map(task => `${task.type}:${task.description ?? ''}`), crons ? `crons ${crons.length}` : 'no cron list'].join(', ')
}

/**
 * Records the Stop of the main turn running now; the last Stop of a turn wins.
 * @param turnId - The running turn, or null when this load cannot name it.
 * @param tasks - The Stop's background tasks.
 * @param crons - The Stop's session crons.
 */
export function noteHandoffStop(turnId: string | null, tasks: readonly BackgroundTaskView[] | undefined, crons: readonly unknown[] | undefined): void {
  handoff.stop = turnId === null ? null : { turnId, noise: describeStopNoise(tasks, crons) }
}

/**
 * Tells whether mail waits: from a handoff's start until its continuation enters, or it fails.
 * @returns Whether no injection point takes mail now.
 */
export const isHandoffFreezingMail = (): boolean => handoff.isMailFrozen

/** Notes that the continuation prompt entered: mail flows again, and the turn it starts is the continuation's own. */
export function noteContinuationEntered(): void {
  handoff.isMailFrozen = false
  handoff.continuation = { turnId: null }
}

/**
 * Records that a submitted continuation entered, in the process state every load of this process reads: the load still carrying the
 * handoff settles it itself, and any other load, such as one a reload started, settles it here.
 * @param port - The engine and core calls.
 * @param prompt - The prompt that entered.
 */
export async function recordContinuationEntry(port: HandoffPort, prompt: string): Promise<void> {
  if (!prompt.startsWith(handoffResumeLead)) return
  const entered = await port.withLock(async () => {
    const carry = await port.readCarry()
    if (!carry?.isSubmitted || carry.isEntered || !prompt.includes(carry.document)) return null
    await port.updateCarry(held => held?.key === carry.key ? { ...held, isEntered: true } : held)
    return carry
  })
  if (entered && !handoff.isCarrying) await settleEnteredCarry(port, entered)
}

/**
 * Settles a handoff whose continuation entered, for a load that did not carry it on: drops the carry-over intent and settles the pending
 * marker as the carrying load would have.
 * @param port - The engine and core calls.
 * @param carry - The carry-over intent.
 */
async function settleEnteredCarry(port: HandoffPort, carry: HandoffCarry): Promise<void> {
  await port.updateCarry(held => held?.key === carry.key ? null : held)
  await settleCarried(port, carry, carry.document)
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
 * Clears a finished unit's session without carrying it over, unless a handoff is running.
 * @param port - The engine and core calls.
 */
export async function startNewSession(port: HandoffPort): Promise<void> {
  if ((await port.readSession()).handoff?.state === 'running' || handoff.current) return
  port.defer(() => { void port.runSlashCommand('clear').then(() => port.refresh()) })
}

/**
 * Words a /handoff turn an API error ended, from the error's kind as far as it is known and whether the handoff was a retry: a first
 * attempt's transient error is retried, one whose kind may still prove transient says so, and any other holds as before.
 * @param apiError - The API error.
 * @param isRetry - Whether the failed handoff was itself a retry.
 * @returns The wording.
 */
function describeApiFailure(apiError: HandoffApiError, isRetry: boolean): ApiFailureWording {
  const kind = apiError.kind
  const isTransient = kind !== undefined && transientKinds.has(kind)
  const lead = 'the /handoff turn ended on an API error'
  if (isRetry) return { reason: `${lead} on its retry (${kind ?? 'kind not known'}); ${stopsUntilCommand}`, isOutcomeWorded: true }
  if ((kind !== undefined && !isTransient) || (kind === undefined && apiError.promptId === undefined)) return { reason: 'turn ended with error', isOutcomeWorded: false }
  if (isTransient) return { reason: `${lead} (${kind}); automatic handoff retries at the next quiet turn that answers`, isOutcomeWorded: true }
  return { reason: `${lead} whose kind is not known yet; ${stopsUntilCommand}, unless the error proves transient`, isOutcomeWorded: true }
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
 * Persists a failed handoff with the notice it owes, releases the mail freeze, refreshes its visible state and sends the notice. A turn an
 * API error ended keeps its /handoff prompt's id and the error kind buffered while it ran, so a kind named before or after still words it.
 * @param port - The handoff's persistence and display calls.
 * @param bare - The failure shown to the user, for any failure but an API error, before the trail is added.
 * @param key - The handoff's key, which keys its notice.
 * @param isApiError - Whether the /handoff turn ended on an API error.
 */
async function failHandoff(port: HandoffPort, bare: string, key: string, isApiError = false): Promise<void> {
  const reason = withTrail(bare, handoff.current?.key === key ? handoff.current.trail : [])
  handoff.current = null
  handoff.isMailFrozen = false
  handoff.isCarrying = false
  await port.withLock(() => port.updateSession(saved => {
    const running = saved.handoff?.state === 'running' ? saved.handoff : null
    const retry = saved.handoff?.isRetry ? { isRetry: true as const } : {}
    if (!isApiError) return { ...saved, handoff: { state: 'failed', reason, ...retry }, handoffNotice: { kind: 'failed', key, reason } }
    const apiError: HandoffApiError = { key, ...running?.promptId ? { promptId: running.promptId } : {}, ...running?.failure ? { kind: running.failure } : {} }
    const worded = describeApiFailure(apiError, !!saved.handoff?.isRetry)
    return { ...saved, handoff: { state: 'failed', reason: worded.reason, ...retry, apiError },
      handoffNotice: { kind: 'failed', key, reason: worded.reason, ...worded.isOutcomeWorded ? { isOutcomeWorded: true } : {} } }
  }))
  await port.refresh()
  // why: a failure past /clear leaves an idle session with no later turn, so the notice goes now, and the tick retries a failed send.
  await port.noticeHandoff()
}

/**
 * Adds a handoff's event trail to a failure's wording, so the failure shows what the run heard.
 * @param bare - The failure.
 * @param trail - The trail.
 * @returns The wording.
 */
const withTrail = (bare: string, trail: readonly string[]): string => trail.length > 0 ? `${bare}; trail: ${trail.join(' | ')}` : bare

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
 *
 * @param port - The engine and core calls.
 * @param origin - Whether the mod reloaded in this process, the process is new, or neither is known.
 */
export async function recoverHandoff(port: HandoffPort, origin: 'reload' | 'process' | 'unknown'): Promise<void> {
  // why: the /clear of this load's own handoff starts the cleared chat's session while the carry-over still runs.
  if (handoff.current || handoff.isCarrying) return
  const carry = origin === 'process' ? null : await port.readCarry()
  const record = await port.readSession()
  const stored = record.handoff
  const running = stored?.state === 'running' ? stored : null
  // why: the continuation was submitted from the cleared chat's record, so the handoff went on; the carrying load, if it resumes, finds the notice settled.
  if (!carry && record.handoffNotice?.kind === 'pending' && record.handoffNotice.isSubmitted) return settleCarried(port, record.handoffNotice, record.handoffNotice.document)
  if (!carry && running && !running.isClaimed && running.turnId && origin === 'reload') return adoptHandoff(port, running, running.turnId, origin)
  // why: the continuation entered, or was submitted and may still enter, so the handoff went on: a load that heard the entry settles it, and one still to come is settled by the load that hears it.
  if (carry?.isEntered) return settleEnteredCarry(port, carry)
  if (carry?.isSubmitted) return
  const key = `${await port.readSessionId()}:${await port.readNow()}`
  const cause = lossCauses[origin]
  // why: a carry-over intent is dropped by the load that reports it, so the claiming load, if it resumes, finds it gone and neither clears nor continues.
  if (carry) await port.updateCarry(held => held?.key === carry.key ? null : held)
  const unfinished = carry ? `the load that claimed the handoff ended before its carry-over finished (${cause}), so its continuation may have been submitted: check the pane; its document is ${carry.document}; ${againLine}` : null
  // why: claimed only while it still runs, as the replaced module's own end of the /handoff turn claims it, so never both act on it; a carry-over left pending past /clear is claimed the same way.
  const written = await port.withLock(() => port.updateSession(saved => {
    if (saved.handoff?.state === 'running') {
      const reason = withTrail(unfinished ?? describeLost(saved.handoff, origin), [...saved.handoff.trail ?? [], `load ${origin}`])
      return { ...saved, handoff: { state: 'failed', reason, ...saved.handoff.isRetry ? { isRetry: true } : {} },
        handoffNotice: { kind: 'failed', key: carry?.key ?? key, reason } }
    }
    if (carry && saved.handoffNotice?.kind === 'pending' && saved.handoffNotice.key !== carry.key) return null
    if (unfinished && carry) return { ...saved, handoff: { state: 'failed', reason: unfinished }, handoffNotice: { kind: 'failed', key: carry.key, reason: unfinished } }
    if (saved.handoffNotice?.kind !== 'pending') return null
    const reason = saved.handoff?.state === 'failed' ? saved.handoff.reason
      : `the load that cleared the session ended before its carry-over finished (${cause}), so its continuation may have been submitted: check the pane; its document is ${saved.handoffNotice.document}; ${againLine}`
    return { ...saved, handoff: { state: 'failed', reason }, handoffNotice: { kind: 'failed', key: saved.handoffNotice.key, reason } }
  }))
  if (!written) return
  await port.refresh()
  await port.noticeHandoff()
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
    end: reason => void finishHandoff(port, running, reason).catch(error => failHandoff(port, formatError(error), running.key)),
  }
  return running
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
  if (session.handoff?.state === 'running' || handoff.current) return
  const position = session.flow ? await port.locate(session) : null
  const next = session.flow ? 'The next session continues this unit.' : 'The next session continues this work.'
  const startedAt = await port.readNow()
  // why: the path is named in the /handoff arguments and kept on the record, so a load that heard no Write still knows where to look.
  const document = `${await port.readTempDir()}/handoff-${session.sessionId}-${startedAt}.md`
  const args = [position ? `Flow: ${composeInstruction(position, session, await port.readIsDelegated(session))}` : '', next, writeToolLine(document)].filter(Boolean).join(' ')
  const key = `${session.sessionId}:${startedAt}`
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
  port.defer(() => void port.runSlashCommand('handoff', args).catch(error => handoff.current === running ? failHandoff(port, formatError(error), key) : undefined))
}

/**
 * Starts a delegated unit's handoff by itself at a safe turn end: the turn ended with an answer and is not the continuation's, the
 * session is long, no handoff runs or failed in it but a first attempt a transient API error failed, which it retries once, the turn's last Stop left nothing in flight but the mod's monitor, the live
 * delegation read is yes and the unit is not finished, and the option is on. Any other turn end starts nothing; the next one judges again.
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
  if (!handoffConfig.isAutomatic) return 'option off'
  if (reason !== 'answer') return `turn ended with ${reason}`
  // why: past /clear the running handoff is gone from module memory while its carry-over and continuation are still to come.
  if (handoff.current !== null || handoff.isCarrying || handoff.isMailFrozen) return 'handoff under way'
  if (handoff.continuation?.turnId === turnId) return 'continuation turn'
  if (handoff.stop?.turnId !== turnId) return 'no Stop for this turn'
  if (handoff.stop.noise !== null) return `Stop not quiet (${handoff.stop.noise})`
  if (session.handoff && !isRetryDue(session.handoff)) return 'handoff recorded'
  if (!session.isLong || !session.flow) return 'session not long or without a flow'
  const delegated = await port.readIsDelegated(session)
  if (delegated.kind !== 'yes') return `not delegated (${delegated.kind})`
  if (judgeFinished(await port.locate(session)) !== 'no') return 'unit finished or unknown'
  // why: a cancel denies the /handoff turn's Write, which would fail the handoff and stop automatic ones for good.
  return await port.isCancelGating() ? 'cancel gating' : null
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
 * handoff once the bound passes; then sends a handoff notice still owed.
 * @param port - The engine and core calls.
 * @param isTurnRunning - Whether a main-agent turn runs, as this load's turn starts and ends know it.
 */
export async function tickHandoff(port: HandoffPort, isTurnRunning: boolean): Promise<void> {
  const running = handoff.current
  if (running?.phase.kind === 'waiting' || (running?.phase.kind === 'queued' && !isTurnRunning)) {
    running.idleTicks += 1
    // why: the grace period ends here: the document is judged on disk once more, whatever turn wrote it, before the run fails.
    if (running.idleTicks >= lockUpTicks) {
      const lead = running.phase.kind === 'queued' ? `/handoff did not start within ${lockUpTicks} ticks of the session being idle, and ` : ''
      await finishHandoff(port, running, 'answer', lead)
    }
  }
  await port.noticeHandoff()
}

/**
 * Continues a handoff after its `/handoff` turn ends. The claim marks the record first, then moves the carry-over intent to the process
 * state and clears the record, so a reload at any point finds one of them. From /clear on, the cleared session's record holds the
 * handoff as its pending notice, since the host holds the process state per session and may start the cleared chat's empty at any point;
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
  try {
    await port.updateCarry(() => ({ key: running.key, document: path, isAutomatic: running.isAutomatic }))
    const previous = await port.withLock(() => port.updateSession(saved => isOwn(saved) ? { ...saved, handoff: undefined } : null))
    if (!previous || !await isCarryHeld(port, running.key)) return await loseCarry(port, running.key, path, 'before /clear')
    await port.runSlashCommand('clear')
    const text = await carryOver(port, previous, path, running)
    if (text === null) return await loseCarry(port, running.key, path, 'at /clear')
    // why: the cleared session's pending notice holds the handoff from here, so the intent the host may already have dropped is not read again.
    await settle(port.updateCarry(held => held?.key === running.key ? null : held))
    const rebound = previous.unit ? await rebindCarried(port, previous, previous.unit.issues, running.key) : { reason: null, isRetiring: false }
    if (previous.unit && rebound.reason === null) await port.repairUnitName()
    await port.refresh()
    // why: marked under the lock before the submit, so a load taking over after a reload settles a submitted handoff instead of failing it, and never submits twice.
    const isHeld = await port.withLock(async () => rebound.reason === null
      ? await port.updateSession(saved => isOwnPending(saved, running.key) ? { ...saved, handoffNotice: { ...saved.handoffNotice, isSubmitted: true } } : null) !== null
      : isFailedWith((await port.readSession()).handoff, rebound.reason))
    if (!isHeld) return await loseCarry(port, running.key, path, 'after /clear')
    // why: a unit being retired takes no more work, so its session is not told to go on with it.
    if (!rebound.isRetiring) await port.submitPrompt(text)
    handoff.isCarrying = false
    if (rebound.reason === null) await settle(settleCarried(port, running, path))
  } catch (error) {
    // why: the cleanup is best-effort, so its own failure never hides the error the handoff fails with.
    await settle(port.updateCarry(held => held?.key === running.key ? null : held))
    await failHandoff(port, formatError(error), running.key)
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
 * Tells whether a handoff record still shows the failure this load wrote, which a load that took over would have replaced.
 * @param state - The record's handoff.
 * @param reason - The failure.
 * @returns Whether it does.
 */
const isFailedWith = (state: HandoffState | undefined, reason: string): boolean => state?.state === 'failed' && state.reason === reason

/**
 * Tells whether a session record shows a handoff's failure, as a load that took over reports it.
 * @param saved - The record.
 * @param key - The handoff's key.
 * @returns Whether it does.
 */
function isFailureShown(saved: Session, key: string): boolean {
  // why: a sent failure notice is cleared while its failure stays, but the carried unit's own note on what is unfinished is no failure.
  return saved.handoffNotice?.kind === 'failed' ? saved.handoffNotice.key === key
    : saved.handoffNotice === undefined && saved.handoff?.state === 'failed' && !saved.handoff.reason.includes(unfinishedRebind)
}

/**
 * Ends a carry-over this load lost after its claim: mail flows again, its intent goes, and the handoff fails in the chat this load is in,
 * naming its document, unless that chat's record already shows the failure a load that took over reported.
 * @param port - The engine and core calls.
 * @param key - The handoff's key.
 * @param path - Its document.
 * @param when - Where the carry-over stood.
 */
async function loseCarry(port: HandoffPort, key: string, path: string, when: string): Promise<void> {
  await dropCarry(port, key)
  const reason = `the handoff was claimed, but its carry-over was lost ${when} with no load reporting it, so no continuation was submitted; its document is ${path}; ${againLine}`
  const written = await port.withLock(() => port.updateSession(saved => isFailureShown(saved, key) ? null
    : { ...saved, handoff: { state: 'failed', reason }, handoffNotice: { kind: 'failed', key, reason } }))
  if (!written) return
  await port.refresh()
  await port.noticeHandoff()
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
 */
async function settleCarried(port: HandoffPort, running: Pick<RunningHandoff, 'key' | 'isAutomatic'>, path: string): Promise<void> {
  await port.withLock(() => port.updateSession(saved => saved.handoffNotice?.kind === 'pending' && saved.handoffNotice.key === running.key
    ? { ...saved, handoffNotice: running.isAutomatic ? { kind: 'continued', key: running.key, document: path } : undefined } : null))
  await port.noticeHandoff()
}

/**
 * Rebinds the carried unit's spawn records to this session and records what was established on the carried session.
 * @param port - The engine calls.
 * @param previous - The previous session.
 * @param issues - The carried unit's issues.
 * @param key - The carried handoff's key.
 * @returns The Handoff row's reason, null when no scope covers the unit or every record that named the previous session names this one,
 * and whether a retirement marks the unit, so its session is not told to go on.
 */
async function rebindCarried(port: HandoffPort, previous: Session, issues: number[], key: string): Promise<CarriedRebind> {
  const current = await port.readSessionId()
  const outcome = await port.rebind(issues, previous.sessionId)
  const reason = describeRebind(outcome, issues, current)
  // why: a load that took over after a reload reported this carry-over failed, so the replaced load's rebind never overwrites that failure.
  const isPending = (saved: Session): boolean => saved.handoffNotice?.kind === 'pending' && saved.handoffNotice.key === key
  await port.withLock(() => port.updateSession(saved => !isPending(saved) ? null : reason === null ? { ...saved, handoff: undefined }
    : { ...saved, handoff: { state: 'failed', reason }, handoffNotice: { kind: 'failed', key, reason } }))
  if (reason !== null) await port.noticeHandoff()
  return { reason, isRetiring: outcome.kind === 'checked' && outcome.issues.some(entry => entry.kind === 'retiring') }
}

/**
 * Words what a handoff's rebind established, as the Handoff row shows it after `not completed · `. A test imports it to render the row
 * from a rebind outcome no handoff reaches today, an unreadable common directory.
 * @param outcome - The rebind's outcome.
 * @param issues - The carried unit's issues.
 * @param current - This session's id.
 * @returns Null for a unit no scope covers or one whose every record that named the previous session now names this one; else the reason.
 * @public
 */
export function describeRebind(outcome: RebindOutcome, issues: number[], current: string): string | null {
  if (outcome.kind === 'undelegated') return null
  const failed = outcome.issues.filter(entry => entry.kind === 'unchanged' || entry.kind === 'unknown' || entry.kind === 'retiring')
  const rebound = outcome.issues.filter(entry => entry.kind === 'rebound')
  if (!failed.length && rebound.length) return null
  const isSingle = outcome.issues.length === 1
  const carried = `cleared and carried ${formatIssueReferences(issues, ', ')}`
  const clause = (entry: IssueRebind): string => {
    const record = isSingle ? `its spawn record ${entry.path}` : `#${entry.issue}'s spawn record ${entry.path}`
    if (entry.kind === 'rebound') return `${record} now names this session`
    if (entry.kind === 'unknown') return `${describeReadFailure(entry.failure)} (this session is ${current})`
    if (entry.kind === 'retiring') {
      return `${record} was not changed: #${entry.issue}'s unit is being retired (retirement ${entry.stamp} is unfinished), so this session is not its delegated unit and goes on with no work of it`
    }
    return `${record} was not changed (${entry.reason}), so this session is not #${entry.issue}'s delegated unit; check that file`
  }
  // why: with no record rebound, a record that names neither session is part of why this session is not the unit; beside a rebound one, it is no failure.
  const shown = rebound.length ? [...rebound, ...failed] : outcome.issues
  const scope = outcome.scopeError ? [`whether a coordinator's scope covers ${formatIssueReferences(issues, ', ')} is unknown (${describeReadFailure(outcome.scopeError)})`] : []
  return [carried, ...shown.map(clause), ...scope].join('; ')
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
 * Creates the continuation prompt and restores the prior unit in the new session, marked pending until its rebind and continuation finish.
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
  if (!previous.unit) {
    const written = await port.withLock(() => port.updateSession(saved => isReported(saved) ? null : { ...saved, handoffNotice: pending }))
    return written ? resume : null
  }
  const sessionId = await port.readSessionId()
  // why: written before the rebind, so a reload or a process end before it finishes leaves this note, true then, and no completed handoff.
  const note = `cleared and carried ${formatIssueReferences(previous.unit.issues, ', ')}; the rebind of ${previous.unit.issues.length > 1 ? 'their spawn records' : 'its spawn record'} `
    + 'to this session has not finished yet; if this row stays after the continuation prompt, it did not finish in the load that cleared the session; '
    + `check the sessionId of spawn/<issue>.json under working-agreement in git rev-parse --git-common-dir against this session's id ${sessionId}`
  // why: the continuation carries the source's own lifetime and its link to the source in one write, never its evidence, so the session the spawn record then names owns the unit.
  const source = previous.units.find(entry => sameIdentity(entry.identity, previous.unit!))
  const lifetime = source ? [{ ...createEmptyUnit(), identity: source.identity, ...pickLifetime(source), carriedFrom: previous.sessionId }] : []
  const carried: Session = {
    ...createEmptySession(sessionId), unit: previous.unit, units: lifetime, info: previous.info,
    gh: previous.gh, handoff: { state: 'failed', reason: note }, handoffNotice: pending,
  }
  // why: the cleared chat starts its own record, so the carried unit replaces it whole, unless a load that took over after a reload reported the failure on that record.
  const written = await port.withLock(() => port.updateSession(saved => isReported(saved) ? null : carried))
  if (!written) return null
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
  if (args === 'cancel') {
    handoff.current = null
    handoff.isMailFrozen = false
    await port.withLock(() => port.updateSession(saved => ({ ...saved, handoff: undefined })))
    await port.refresh()
    return 'Handoff reset. Nothing was cleared.'
  }
  if ((await port.readSession()).handoff?.state === 'running') return 'A handoff is already running — /flow handoff cancel resets it (nothing is cleared).'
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
    return { ...saved, handoff: { ...state, reason: describeApiFailure(apiError, !!state.isRetry).reason, apiError },
      ...isCorrected ? { handoffCorrection: { key: apiError.key, kind } } : {} }
  }))
  if (written?.handoff?.state !== 'failed') return
  await port.refresh()
  await port.noticeHandoff()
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
