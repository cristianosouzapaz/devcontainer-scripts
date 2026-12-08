import { hasOnlyKeys, isNonEmptyString, isRecord } from '../lib/guards'
import type { DialogEntry } from './dialogs'
import { findDialog } from './dialogs'
import { bodyLimit } from './mail'
import { formatIssueReferences } from './messages'

/** What herdr reads of a unit's agent now: held by a dialog, ready for input, or in a turn. */
export type HostStatus = 'blocked' | 'idle' | 'working'

/** A unit's oldest unread message, the file it waits in, and how long it has waited there, null when that file's time cannot be read. */
interface UnreadMail { id: string; file: string; ageMs: number | null; error?: string }

/** A unit whose process ended, with the start time its host record names, which keys its death. */
interface GoneWatch { isGone: true; pidStart: string }

/**
 * A unit whose process runs: herdr's status of its agent now and whether herdr showed it blocked on two ticks in a row, when its
 * transcripts last changed while it works, and its oldest unread mail, or why its unread mail cannot be read.
 */
interface LiveWatch {
  isGone: false; status: HostStatus; isBlocked: boolean; transcriptAt: number | null; oldestUnread: UnreadMail | null; mailFault: string | null
}

/** What a coordinator's tick reads of one unit from host facts. */
export type UnitWatch = GoneWatch | LiveWatch

/**
 * The stall a coordinator last reported for a unit, kept on disk so a restarted coordinator does not report the same episode again, with
 * the catalogue id of the dialog the report named, which is the only dialog dismiss_dialog may clear. A `cannot-tell` record is the
 * report that the sweep could not judge the unit; its session is the literal `cannot-tell`, since no session was judged.
 */
export interface StallRecord { v: 1; session: string; stall: StallKind; key: string; dialog?: string; unjudged?: Unjudged }

/**
 * The run of sweeps in a row that judged no unit, since a lifecycle change overlapped their reads or a dispatched close stands: how many,
 * since when (ISO 8601), and whether the coordinator was told; only a judged sweep ends it.
 */
export interface Unjudged { count: number; since: string; notified: boolean }

/** Each clause a stall record may name: the clauses judged now, and the report that the sweep could not judge the unit. */
type StallKind = Stall | 'idle' | 'cannot-tell'

/**
 * What an idle unit was last recorded as waiting on: the Stop's time, or null when it is unknown, its background tasks and session
 * crons, the questions and blockeds it awaits, its step's approval action, whether it awaits its escalation, and each fact that could
 * not be read, which makes its pending work unknown.
 */
export interface IdlePending {
  mailFault: string | null; stoppedAt: number | null; tasks: readonly Readonly<Record<string, unknown>>[]; crons: readonly Readonly<Record<string, unknown>>[]
  awaited: readonly string[]; approval: string | null; isEscalating: boolean; unknowns: readonly string[]
}

/** A publish that waited past its deadline for its publish lock, held by another load of the session, an earlier publish of this load, or a session sharing that lock, with the command that lists the lock's queue. */
interface PublishTimeout { kind: 'timeout'; lock: string; waitedMs: number; check: string }

/** A publish whose hold ended, as its holder process did, before its rename. */
interface PublishLost { kind: 'lost'; lock: string }

/** A publish whose rename its lock holder was asked for and ended before answering, so whether the record was written is unknown. */
interface PublishUnknown { kind: 'unknown'; lock: string }

/** A publish that could not take its publish lock at all. */
interface PublishFailed { kind: 'failed'; lock: string; cause: string }

/** A publish whose write failed while it held its publish lock. */
interface PublishWriteFailed { kind: 'write'; lock: string; cause: string }

/** Why a publish of a session record wrote nothing. */
export type PublishFault = PublishTimeout | PublishLost | PublishUnknown | PublishFailed | PublishWriteFailed

/**
 * Why a unit is reported: its process ended, herdr shows it blocked, it is idle with mail unread past the bound or of an age that cannot
 * be read, or herdr shows it working while its transcript stays still.
 */
export type Stall = 'dead' | 'blocked' | 'mail' | 'unread' | 'turn'

const stalls: readonly StallKind[] = ['dead', 'blocked', 'mail', 'unread', 'turn', 'idle', 'cannot-tell']
/** Why a process state of a shape this module does not know cannot be used. */
export const unknownProcessShape = 'the host holds a value of a shape this module does not know, left as it is'
const minuteMs = 60000
/** How long a unit may hold unread mail while idle before it is reported: five ticks, so mail its session's nudges never woke it for is held, not slow. */
const mailStallMs = 5 * minuteMs
// why: the engine's Bash tool refuses a timeout above ten minutes unless its environment raises the cap.
const bashMaxMs = 10 * minuteMs
const marginMs = 5 * minuteMs
/** The most characters of a pane an unknown dialog's question carries, well inside a message's body limit. */
const excerptLimit = 6000
/** The most characters of a background task's command an idle report carries. */
const commandLimit = 60
/** The most characters of one listed text, such as a task's description or a cron's prompt, or of one unknown cause, an idle report carries. */
const textLimit = 300

/**
 * Bounds how long a unit herdr shows working may leave its transcript unchanged: a Verify call waits up to its timeout for the queue and CI, then runs up to
 * its timeout again, so a unit inside the longest legitimate call is never reported.
 * @param verifyTimeoutMinutes - The repository's Verify timeout.
 * @returns The bound.
 */
export const turnStallMs = (verifyTimeoutMinutes: number): number => Math.max(2 * verifyTimeoutMinutes * minuteMs, bashMaxMs) + marginMs

/**
 * Bounds how long a unit may stay idle at a step that is not final: a tick past its anchor when nothing can wake it, the same two-tick rule
 * as a dialog's; else the Verify timeout and a margin, as long as the longest call it may wait on, when something recorded can wake it or
 * what can is unknown.
 * @param pending - What it was last recorded as waiting on.
 * @param tickMs - The tick's period.
 * @param verifyTimeoutMinutes - The repository's Verify timeout.
 * @returns The bound, which the time since the anchor must exceed.
 */
export function idleBoundMs(pending: IdlePending, tickMs: number, verifyTimeoutMinutes: number): number {
  const isWakeable = pending.tasks.length > 0 || pending.crons.length > 0 || pending.awaited.length > 0 || pending.approval !== null || pending.isEscalating
  return isWakeable || pending.unknowns.length ? verifyTimeoutMinutes * minuteMs + marginMs : tickMs
}

/**
 * Words the report of a unit idle past its bound, as a fact: how long, at which step, and what it was last recorded as waiting on.
 * @param issue - The unit's issue.
 * @param idleMs - How long since its idle period's anchor.
 * @param step - The current step's label, or why it cannot be read.
 * @param pending - What it was last recorded as waiting on.
 * @returns The report.
 */
export function composeIdleReport(issue: number, idleMs: number, step: { label: string } | { unknown: string }, pending: IdlePending): string {
  const at = 'label' in step ? step.label : `step unknown (${clip(step.unknown, textLimit)})`
  const mail = pending.mailFault === null ? 'no unread mail' : 'its unread mail unknown'
  const head = `${formatIssueReferences([issue], ' ')} has been idle for ${Math.floor(idleMs / minuteMs)} min at ${at}, with ${mail} and no turn running`
  const items = [...pending.tasks.map(describeTask), ...pending.crons.map(cron => `cron ${clip(String(cron.schedule ?? '?'), textLimit)} "${clip(String(cron.prompt ?? ''), textLimit)}"`),
    ...pending.awaited.map(id => `awaited: question ${id}`), ...pending.approval ? [clip(pending.approval, textLimit)] : [], ...pending.isEscalating ? ['awaiting escalation'] : []]
  const recorded = pending.stoppedAt === null ? 'pending' : `pending (last recorded at ${new Date(pending.stoppedAt).toISOString()})`
  const unknown = pending.unknowns.length ? `; pending work unknown (${pending.unknowns.map(cause => clip(cause, textLimit)).join('; ')})` : ''
  const tail = `. The mod sends it nothing; read its pane with \`unit_read ${issue}\`.`
  // why: a report past a message's body limit is never sent, so the list is cut to fit and says how much it left out.
  const room = bodyLimit - head.length - unknown.length - tail.length - recorded.length - 64
  const shown = items.reduce<string[]>((kept, item) => [...kept, item].join(', ').length <= room ? [...kept, item] : kept, [])
  const omitted = items.length - shown.length
  const list = `${shown.join(', ')}${omitted ? `${shown.length ? ', ' : ''}and ${omitted} more not shown` : ''}`
  const known = items.length ? `; ${recorded}: ${list}` : pending.unknowns.length ? '' : '; nothing pending'
  return `${head}${unknown}${known}${tail}`
}

/**
 * Words the inform that tells a coordinator its unit's unknown dialog became the user's question.
 * @param issue - The unit's issue.
 * @returns The inform.
 */
export const composeUnknownDialogInform = (issue: number): string =>
  `${formatIssueReferences([issue], ' ')} is held by a dialog the mod does not know; the user was asked to answer it in the unit's pane, and the mod sent it no key.`

/**
 * Words a failed registration of the mod's tools, as the unit's pane and `/flow status` show it.
 * @param cause - Why the registration failed.
 * @returns The words.
 */
export const describeToolsFailure = (cause: string): string => `the mod's tools did not register: ${cause}; the agent can neither send nor run Verify`

/**
 * Words a process state the mod cannot read, or a change to it the mod could not write, as the unit's pane and `/flow status` show it.
 * @param kind - Whether a read or a write failed.
 * @param cause - Why.
 * @returns The words.
 */
export function describeProcessStateFailure(kind: 'read' | 'write', cause: string): string {
  const what = 'the Verify config ask and the turn-end asks it keeps'
  if (cause === unknownProcessShape) {
    return `the mod cannot use its process state (${cause}), so ${what} are unknown; since it never overwrites a value it does not know, only a new process clears this row: restart the session`
  }
  return kind === 'read'
    ? `the mod cannot read its process state (${cause}), so ${what} are unknown until a read succeeds, which clears this row`
    : `the mod could not write a change to its process state (${cause}), so ${what} may predate that change until a write succeeds, which clears this row`
}

/**
 * Judges a unit from host facts: dead once its process ended, else blocked once herdr showed it so on two ticks in a row, else held while
 * idle with mail unread past the bound, or unread mail whose age cannot be read, which is never taken for fresh, else a silent turn while
 * herdr shows it working and its transcript has not changed within the bound.
 * @param watch - What the tick read of the unit.
 * @param now - The time.
 * @param turnLimitMs - The bound on a silent turn.
 * @returns Why to report the unit, or null.
 */
export function judgeUnit(watch: UnitWatch, now: number, turnLimitMs: number): Stall | null {
  if (watch.isGone) return 'dead'
  if (watch.isBlocked) return 'blocked'
  const unread = watch.oldestUnread
  if (watch.status === 'idle' && unread) return unread.ageMs === null ? 'unread' : unread.ageMs > mailStallMs ? 'mail' : null
  return watch.status === 'working' && watch.transcriptAt !== null && now - watch.transcriptAt > turnLimitMs ? 'turn' : null
}

/**
 * Words the report of a dead or stalled unit for its coordinator's mailbox, naming the next step: spawn for a dead unit, dismiss_dialog
 * for a catalogued dialog Esc clears, the unit's pane otherwise.
 * @param issue - The unit's issue.
 * @param stall - Why it is reported.
 * @param turnLimitMs - The bound on a silent turn.
 * @param unread - The oldest unread message, which a mail stall names.
 * @param dialog - The catalogued dialog the pane shows, if any.
 * @returns The report.
 */
export function composeStallReport(issue: number, stall: Stall, turnLimitMs: number, unread: UnreadMail | null, dialog?: DialogEntry): string {
  const unit = formatIssueReferences([issue], ' ')
  if (stall === 'dead') return `${unit} is dead: its session's process ended; \`spawn ${issue}\` resumes it.`
  const head = `${unit} ${stall === 'mail' || stall === 'unread' ? 'is interrupted or held' : 'is stalled'}: ${describeStall(stall, turnLimitMs, unread)}`
  if (!dialog) return `${head}; read its pane with \`unit_read ${issue}\`.`
  const clear = dialog.key ? `\`dismiss_dialog ${issue} ${dialog.id}\` clears it with Esc` : 'the mod sends it no key: the user answers it in the unit\'s pane'
  return `${head}; its pane shows ${dialog.name} (${dialog.id}): ${clear}.`
}

/**
 * Words the question a stalled unit whose pane shows a dialog the catalogue does not know becomes: nothing was sent to it, and the user
 * sees what the pane shows.
 * @param issue - The unit's issue.
 * @param stall - The stalled clause that fired.
 * @param turnLimitMs - The bound on a silent turn.
 * @param unread - The oldest unread message, which a mail stall names.
 * @param excerpt - The pane's visible rows.
 * @returns The question's body.
 */
export function composeUnknownDialogQuestion(issue: number, stall: Exclude<Stall, 'dead'>, turnLimitMs: number, unread: UnreadMail | null, excerpt: string): string {
  const head = `${formatIssueReferences([issue], ' ')} is stalled: ${describeStall(stall, turnLimitMs, unread)}; its pane shows a dialog the mod does not know, so it sent no key. `
    + 'Answer it in the unit\'s pane. Its visible screen:'
  // why: the excerpt is cut to what a message carries, keeping the bottom rows, where a dialog's options are.
  return `${head}\n\`\`\`\n${excerpt.slice(-excerptLimit)}\n\`\`\``
}

/**
 * Words the stalled clause that fired.
 * @param stall - The clause.
 * @param turnLimitMs - The bound on a silent turn.
 * @param unread - The oldest unread message, which a mail stall names.
 * @returns The clause's words.
 */
function describeStall(stall: Exclude<Stall, 'dead'>, turnLimitMs: number, unread: UnreadMail | null): string {
  return {
    blocked: 'herdr reports it blocked',
    mail: `herdr reports it idle with mail unread for over ${mailStallMs / minuteMs} min, and the mod does not wake it`,
    unread: `herdr reports it idle with mail unread whose age is unknown, as the time of ${unread?.file ?? 'its file'} cannot be read (${unread?.error ?? 'no time'}), and the mod does not wake it`,
    turn: `herdr reports it working, and its transcript has not changed for over ${turnLimitMs / minuteMs} min`,
  }[stall]
}

/**
 * Keys one episode of a stall on facts that outlive a coordinator restart: the oldest unread message for mail, the transcript's time,
 * which stays still while the turn is stuck, for a silent turn, the process start time for dead, and none for blocked, whose record a
 * tick that sees the unit unblocked clears; a new episode of the same clause gets a new key.
 * @param session - The unit's session.
 * @param stall - The stall.
 * @param watch - What the tick read of the unit.
 * @returns The key.
 */
export function composeStallKey(session: string, stall: Stall, watch: UnitWatch): string {
  if (watch.isGone) return `${session}:${stall}:${watch.pidStart}`
  const episode = stall === 'mail' || stall === 'unread' ? watch.oldestUnread?.id ?? '' : stall === 'turn' ? String(watch.transcriptAt ?? '') : ''
  return `${session}:${stall}:${episode}`
}

/**
 * Names the first check a stall record read from disk fails.
 * @param value - The decoded JSON.
 * @returns Why it is not a stall record, or undefined when it is one.
 */
export function describeStallRecordDefect(value: unknown): string | undefined {
  if (!isRecord(value)) return 'it is not a JSON object'
  if (!hasOnlyKeys(value, ['v', 'session', 'stall', 'key', 'dialog', 'unjudged'])) return 'it holds a key other than v, session, stall, key, dialog and unjudged'
  if (value.v !== 1) return 'its v is not 1'
  if (!isNonEmptyString(value.session)) return 'its session is not a non-empty string'
  if (!isStallKind(value.stall)) return `its stall is not one of ${stalls.join(', ')}`
  if (!isNonEmptyString(value.key)) return 'its key is not a non-empty string'
  if (value.unjudged !== undefined && !isUnjudged(value.unjudged)) return 'its unjudged is not a count, an ISO since and a notified flag'
  return undefined
}

/**
 * Validates a stall record read from disk.
 * @param value - The decoded JSON.
 * @returns The record, or null.
 */
export function parseStallRecord(value: unknown): StallRecord | null {
  if (describeStallRecordDefect(value) !== undefined || !isRecord(value) || !isNonEmptyString(value.session) || !isStallKind(value.stall)
    || !isNonEmptyString(value.key)) return null
  // why: a record naming no catalogued dialog still keys its episode; it only allows no dismissal.
  const dialog = typeof value.dialog === 'string' && findDialog(value.dialog) ? { dialog: value.dialog } : {}
  return { v: 1, session: value.session, stall: value.stall, key: value.key, ...dialog, ...isUnjudged(value.unjudged) ? { unjudged: value.unjudged } : {} }
}

/**
 * Tells whether a value is a stall record's run of unjudged sweeps.
 * @param value - The value.
 * @returns Whether it is.
 */
function isUnjudged(value: unknown): value is Unjudged {
  return isRecord(value) && hasOnlyKeys(value, ['count', 'since', 'notified']) && Number.isInteger(value.count) && typeof value.count === 'number'
    && value.count > 0 && typeof value.since === 'string' && !Number.isNaN(Date.parse(value.since)) && typeof value.notified === 'boolean'
}

/**
 * Tells whether a value names a clause a stall record may hold.
 * @param value - The value.
 * @returns Whether it does.
 */
function isStallKind(value: unknown): value is StallKind {
  return stalls.some(each => each === value)
}

/**
 * Words a background task an idle unit's last Stop listed: its type, description and clipped command.
 * @param task - The task as the Stop listed it.
 * @returns The words.
 */
function describeTask(task: Readonly<Record<string, unknown>>): string {
  const clipped = clip(typeof task.command === 'string' ? task.command : '', commandLimit)
  return `${clip(String(task.type ?? 'background'), textLimit)} task "${clip(String(task.description ?? ''), textLimit)}"${clipped ? ` (\`${clipped}\`)` : ''}`
}

/**
 * Cuts a text to a length, marking the cut.
 * @param text - The text.
 * @param limit - The most characters kept.
 * @returns The text, or its start and an ellipsis.
 */
function clip(text: string, limit: number): string {
  if (text.length <= limit) return text
  // why: a cut between a surrogate pair's halves would leave a lone high surrogate, a damaged glyph.
  const isSplit = /[\uD800-\uDBFF]/.test(text.charAt(limit - 1))
  return `${text.slice(0, isSplit ? limit - 1 : limit)}…`
}

/**
 * Words a publish that wrote nothing, as the unit's pane and `/flow status` show it until a publish of that record runs to its end.
 * @param file - The record.
 * @param fault - Why nothing was written.
 * @returns The words.
 */
export function describePublishFault(file: string, fault: PublishFault): string {
  if (fault.kind === 'timeout') {
    return `the publish of ${file} waited ${Math.round(fault.waitedMs / 1000)} s for its publish lock (${fault.lock}), held by another load of this session, an earlier publish of this load that has not ended, or a session sharing that lock, so nothing was written; each tick tries again, and this row stays while the lock is held; a host lock is held exactly while its holder process lives: \`${fault.check}\` lists its queue, each hold named by its session`
  }
  if (fault.kind === 'unknown') return `the publish of ${file} asked its publish lock's holder (${fault.lock}) to rename it into place, and the holder ended before it answered, so whether ${file} was written is unknown: inspect it; each tick publishes it again`
  if (fault.kind === 'lost') return `the publish of ${file} lost its publish lock (${fault.lock}) before its rename, as its holder process ended, so nothing was written; each tick tries again`
  if (fault.kind === 'write') return `the publish of ${file} failed under its publish lock (${fault.lock}): ${fault.cause}; each tick tries again`
  return `the publish of ${file} could not take its publish lock (${fault.lock}): ${fault.cause}; nothing was written, and each tick tries again`
}

