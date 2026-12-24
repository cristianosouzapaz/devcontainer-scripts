import { hasOnlyKeys, isNonEmptyString, isRecord } from '../lib/guards'
import type { Identification } from './dialogs'
import { bodyLimit } from './mail'
import { formatIssueReferences } from './messages'

/** What the unit host reads of a unit's session now: ready for input, or in a turn. */
type HostStatus = 'idle' | 'working'

/** A unit's oldest unread message, the file it waits in, and how long it has waited there, null when that file's time cannot be read. */
interface UnreadMail { id: string; file: string; ageMs: number | null; error?: string }

/** A unit whose process ended, with the start time its host record names, which keys its death. */
interface GoneWatch { isGone: true; pidStart: string }

/**
 * A unit whose process runs: the host's status of its session now, when its transcripts last changed while it works, and its oldest
 * unread mail, or why its unread mail cannot be read.
 */
interface LiveWatch { isGone: false; status: HostStatus; transcriptAt: number | null; oldestUnread: UnreadMail | null; mailFault: string | null }

/** What a coordinator's tick reads of one unit from host facts. */
export type UnitWatch = GoneWatch | LiveWatch

/**
 * The stall a coordinator last reported for a unit, kept on disk so a restarted coordinator does not report the same episode again. A
 * `cannot-tell` record is the report that the sweep could not judge the unit; its session is the literal `cannot-tell`, since no session
 * was judged.
 */
export interface StallRecord { v: 1; session: string; stall: StallKind; key: string; unjudged?: Unjudged }

/**
 * The run of sweeps in a row that judged no unit, since a lifecycle change overlapped their reads or a dispatched close stands: how many,
 * since when (ISO 8601), and whether the coordinator was told; only a judged sweep ends it.
 */
export interface Unjudged { count: number; since: string; notified: boolean }

/** Each clause a stall record may name: the clauses judged now, and the report that the sweep could not judge the unit. */
type StallKind = Stall | 'cannot-tell'

/**
 * What an idle unit was last recorded as waiting on: the Stop's time, or null when it is unknown, its background tasks and session
 * crons, the questions it awaits, its step's approval action, whether it awaits its escalation, and each fact that could
 * not be read, which makes its pending work unknown.
 */
export interface IdlePending {
  mailFault: string | null; stoppedAt: number | null; tasks: readonly Readonly<Record<string, unknown>>[]; crons: readonly Readonly<Record<string, unknown>>[]
  awaited: readonly string[]; approval: string | null; isEscalating: boolean; unknowns: readonly string[]
}

/**
 * Why a unit is reported: its process ended, it is held idle with mail unread past the bound or of an age that cannot be read, or the
 * host shows it working while its transcript stays still, which is no progress.
 */
export type Stall = 'dead' | 'held' | 'progress'

const stalls: readonly StallKind[] = ['dead', 'held', 'progress', 'cannot-tell']
const minuteMs = 60000
/** How long a unit may hold unread mail while idle before it is reported: five ticks, so mail its session's nudges never woke it for is held, not slow. */
const mailStallMs = 5 * minuteMs
// why: the engine's Bash tool refuses a timeout above ten minutes unless its environment raises the cap.
const bashMaxMs = 10 * minuteMs
const marginMs = 5 * minuteMs
/** The most characters of a pane an unknown dialog's report carries, well inside a message's body limit. */
const excerptLimit = 6000
/** The most characters of a background task's command an idle report carries. */
const commandLimit = 60
/** The most characters of one listed text, such as a task's description or a cron's prompt, or of one unknown cause, an idle report carries. */
const textLimit = 300

/**
 * Bounds how long a unit the host shows working may leave its transcript unchanged: a Verify call waits up to its timeout for the queue and CI, then runs up to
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
 * Opens every report of a held unit with one wording, whatever held it.
 * @param issue - The unit's issue.
 * @param detail - How it is idle, following "it is idle".
 * @returns The report's head.
 */
function composeHeldHead(issue: number, detail: string): string {
  return `${formatIssueReferences([issue], ' ')} is held: it is idle ${detail}`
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
  const head = composeHeldHead(issue, `for ${Math.floor(idleMs / minuteMs)} min at ${at}, with ${mail} and no turn running`)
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
 * Judges a unit from host facts: dead once its process ended, else held while idle with mail unread past the bound, or unread mail whose
 * age cannot be read, which is never taken for fresh, else no progress while the host shows it working and its transcript has not changed
 * within the bound.
 * @param watch - What the tick read of the unit.
 * @param now - The time.
 * @param turnLimitMs - The bound on a silent turn.
 * @returns Why to report the unit, or null.
 */
export function judgeUnit(watch: UnitWatch, now: number, turnLimitMs: number): Stall | null {
  if (watch.isGone) return 'dead'
  const unread = watch.oldestUnread
  if (watch.status === 'idle' && unread) return unread.ageMs === null || unread.ageMs > mailStallMs ? 'held' : null
  return watch.status === 'working' && watch.transcriptAt !== null && now - watch.transcriptAt > turnLimitMs ? 'progress' : null
}

/**
 * Words the report of a dead or stalled unit for its coordinator's mailbox, naming the next step: spawn for a dead unit, the unit's pane
 * otherwise, where whoever is there answers the dialog its screen shows; a dialog the catalogue does not know is shown as its excerpt.
 * @param issue - The unit's issue.
 * @param stall - Why it is reported.
 * @param turnLimitMs - The bound on a silent turn.
 * @param unread - The oldest unread message, which a held unit's report names.
 * @param seen - The dialog the unit's screen shows, if any.
 * @returns The report.
 */
export function composeStallReport(issue: number, stall: Stall, turnLimitMs: number, unread: UnreadMail | null, seen: Identification): string {
  const unit = formatIssueReferences([issue], ' ')
  if (stall === 'dead') return `${unit} is dead: its session's process ended; \`spawn ${issue}\` resumes it, unless a host restore is under way, which resumes it itself.`
  const head = stall === 'held'
    ? composeHeldHead(issue, `with ${unread?.ageMs === null ? `mail unread whose age is unknown, as the time of ${unread.file} cannot be read (${unread.error ?? 'no time'})` : `mail unread for over ${mailStallMs / minuteMs} min`}, and the mod does not wake it`)
    : `${unit} makes no progress: its host shows it working, and its transcript has not changed for over ${turnLimitMs / minuteMs} min`
  if (seen.kind === 'none') return `${head}; read its pane with \`unit_read ${issue}\`.`
  if (seen.kind === 'unread') return `${head}; its screen could not be read (${clip(seen.error, textLimit)}); read its pane with \`unit_read ${issue}\`.`
  if (seen.kind === 'known') return `${head}; its pane shows ${seen.entry.name} (${seen.entry.id}), which whoever is at the pane answers.`
  // why: the excerpt is cut to what a message carries, keeping the bottom rows, where a dialog's options are.
  return `${head}; its pane shows a dialog the mod does not know, which whoever is at the pane answers. Its visible screen:\n\`\`\`\n${seen.excerpt.slice(-excerptLimit)}\n\`\`\``
}

/**
 * Keys one episode of a stall on facts that outlive a coordinator restart: the oldest unread message for a held unit, the transcript's
 * time, which stays still while the turn is stuck, for no progress, and the process start time for dead; a new episode gets a new key.
 * @param session - The unit's session.
 * @param stall - The stall.
 * @param watch - What the tick read of the unit.
 * @returns The key.
 */
export function composeStallKey(session: string, stall: Stall, watch: UnitWatch): string {
  if (watch.isGone) return `${session}:${stall}:${watch.pidStart}`
  const episode = stall === 'held' ? watch.oldestUnread?.id ?? '' : String(watch.transcriptAt ?? '')
  return `${session}:${stall}:${episode}`
}

/**
 * Names the first check a stall record read from disk fails.
 * @param value - The decoded JSON.
 * @returns Why it is not a stall record, or undefined when it is one.
 */
export function describeStallRecordDefect(value: unknown): string | undefined {
  if (!isRecord(value)) return 'it is not a JSON object'
  if (!hasOnlyKeys(value, ['v', 'session', 'stall', 'key', 'unjudged'])) return 'it holds a key other than v, session, stall, key and unjudged'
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
  return { v: 1, session: value.session, stall: value.stall, key: value.key, ...isUnjudged(value.unjudged) ? { unjudged: value.unjudged } : {} }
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
