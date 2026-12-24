import type { HandoffNotice } from '../../types'
import { isNonEmptyString, isRecord, isStringArray } from '../lib/guards'
import { formatIssueReferences } from './messages'

/** What a delegated unit's mod reports for a fact its agent cannot: the state it names, compared to skip an unchanged one, the fixed
 * message, sent to the coordinator's mailbox as a mod-written inform. */
export interface Notice { key: string; text: string }

/**
 * The last notice a unit composed, whether it reached the coordinator, the messages that did, oldest first, and the keys of the handoffs
 * whose notice did, so a handoff already reported is never recovered and reported again.
 */
export interface NoticeRecord { v: 1; key: string; text: string; isSent: boolean; sent: string[]; handoffs?: string[] }

/** Which of a unit's tool registrations failed: the core's, known as a fault key alone, and the layer's with its cause, null when it did not fail. */
export interface ToolsFailure { isCoreFailed: boolean; layerCause: string | null }

/** Where a delegated unit stands as its turn ends, as the notice reads it. */
export interface UnitTurn {
  issues: number[]
  /** The current step's label and whether it is the user's, or null once the flow has no current step. */
  step: { id: string; label: string; isHuman: boolean } | null
  reason: 'answer' | 'aborted' | 'refusal' | 'error'
}

// why: The report lists the sent notices; a long-running unit keeps only its latest ones.
const keptNotices = 20

/**
 * Composes the notice a delegated unit's turn end owes its coordinator, keyed on records only; the same turn always composes the same bytes.
 * Any other turn end is the agent's to report with send, which the Stop hook asks for.
 * @param turn - Where the unit stands.
 * @returns The notice, or null after an interrupted turn, which someone at the pane caused, and wherever the agent reports.
 */
export function composeTurnNotice(turn: UnitTurn): Notice | null {
  const unit = formatIssueReferences(turn.issues, ' ')
  if (turn.reason === 'aborted') return null
  if (turn.reason !== 'answer') {
    return { key: `blocked:${turn.reason}`, text: `${unit} is blocked: its turn ended on ${turn.reason === 'error' ? 'an API error' : 'a refusal'}; read its pane.` }
  }
  const step = turn.step
  // why: a user's step is not the coordinator's to lift, so it is no blocked: the coordinator tells the user, who runs it in the unit's own terminal.
  if (step?.isHuman) return { key: `user:${step.id}`, text: `${unit} is at the user's step ${step.label}: tell the user, who runs it in that unit's own terminal.` }
  return null
}

/**
 * Words a failed registration of the layer's tools, as its prompt line and `/flow report` show it.
 * @param cause - Why the registration failed.
 * @returns The words.
 */
export const describeDelegationToolsFailure = (cause: string): string => `the mod's delegation tools did not register: ${cause}; the agent cannot send`

/**
 * Composes the notice that the mod's tools failed to register in a delegated unit's session, which its agent can then not report, keyed
 * on the failure so one failure is told once.
 * @param issues - The unit's issues.
 * @param failure - Which registrations failed; at least one did.
 * @returns The notice, naming only what failed: each failed side's own text, both when both failed.
 */
export function composeToolsNotice(issues: number[], failure: ToolsFailure): Notice {
  const unit = formatIssueReferences(issues, ' ')
  const { isCoreFailed, layerCause } = failure
  // why: the core's failure reaches the layer as a fault key alone, so its text names no cause it does not know and points where the core shows it.
  const sides = [...isCoreFailed ? [`${unit}'s mod core tools did not register in its session, so it cannot run Verify; its /flow status shows why.`] : [],
    ...layerCause === null ? [] : [`${unit}'s mod delegation tools did not register in its session (${layerCause}), so it cannot send.`]]
  const keys = [...isCoreFailed ? ['core'] : [], ...layerCause === null ? [] : [hashText(layerCause)]]
  return { key: `tools:${keys.join(':')}`, text: `${sides.join(' ')} A restart of its session retries the registration: ask the user to restart it.` }
}

/**
 * Composes the text of a handoff notice owed to the coordinator.
 * @param issues - The unit's issues.
 * @param notice - The owed notice; a pending one owes nothing yet.
 * @returns The text, or null for a pending notice.
 */
export function composeHandoffNotice(issues: number[], notice: HandoffNotice): string | null {
  const unit = formatIssueReferences(issues, ' ')
  if (notice.kind === 'continued') return `${unit} continued in a new session from ${notice.document}`
  if (notice.kind === 'failed') return `${unit} handoff failed: ${notice.reason}${notice.isOutcomeWorded ? '' : '; automatic handoffs stop in this session until /flow handoff'}`
  return null
}

/**
 * Composes the late correction of a first attempt's handoff failure, once its API error proved transient.
 * @param issues - The unit's issues.
 * @param kind - The API error's kind.
 * @returns The text.
 */
export const composeHandoffCorrection = (issues: number[], kind: string): string =>
  `${formatIssueReferences(issues, ' ')} handoff failure: the API error was ${kind}; automatic handoff retries at the next quiet turn that answers`

/**
 * Adds a sent handoff notice to the record's sent messages, leaving the turn notice it tracks as it was.
 * @param record - The last record, or null before the first notice.
 * @param key - The handoff notice's key, which keys a record that had none.
 * @param text - The notice sent.
 * @returns The new record.
 */
export function recordHandoffNotice(record: NoticeRecord | null, key: string, text: string): NoticeRecord {
  const handoffs = [...record?.handoffs ?? [], key].slice(-keptNotices)
  return record ? { ...record, sent: [...record.sent, text].slice(-keptNotices), handoffs } : { v: 1, key, text, isSent: true, sent: [text], handoffs }
}

/**
 * Composes the notice of a permission dialog the unit's session raised.
 * @param issues - The unit's issues.
 * @param message - The dialog's notification text.
 * @returns The notice.
 */
export function composePermissionNotice(issues: number[], message: string): Notice {
  return { key: `blocked:permission:${hashText(message)}`, text: `${formatIssueReferences(issues, ' ')} is blocked on a permission dialog: read its pane.` }
}

/**
 * Composes the notice of a delegable step's skill the unit was refused because an earlier step is not done, naming the unit and the step.
 * @param issues - The unit's issues.
 * @param branch - The unit's branch, which names a unit with no issue yet.
 * @param skill - The refused skill.
 * @param step - The earlier step that is not done: its id, label and skill.
 * @returns The notice.
 */
export function composeStepOrderNotice(issues: number[], branch: string, skill: string, step: { id: string; label: string; skill?: string }): Notice {
  const unit = issues.length ? formatIssueReferences(issues, ' ') : branch
  const forward = `${step.skill ? `/${step.skill}` : `finishing ${step.label}`} or /flow skip ${step.id} <reason>`
  return { key: `step-order:${skill}:${step.id}`, text: `${unit} asked for /${skill}, but it lacks ${step.label}, which is not done: it needs ${forward}.` }
}

/**
 * Validates a notice record read from disk.
 * @param value - The decoded JSON.
 * @returns The record, or null.
 */
export function parseNoticeRecord(value: unknown): NoticeRecord | null {
  return isRecord(value) && value.v === 1 && isNonEmptyString(value.key) && isNonEmptyString(value.text) && typeof value.isSent === 'boolean' && isStringArray(value.sent)
    && (value.handoffs === undefined || isStringArray(value.handoffs))
    ? { v: 1, key: value.key, text: value.text, isSent: value.isSent, sent: value.sent, ...value.handoffs ? { handoffs: value.handoffs } : {} } : null
}

/**
 * Records the outcome of a send.
 * @param record - The last record, or null before the first notice.
 * @param notice - The notice sent.
 * @param isSent - Whether it reached the coordinator.
 * @returns The new record.
 */
export function recordNotice(record: NoticeRecord | null, notice: Notice, isSent: boolean): NoticeRecord {
  const sent = record?.sent ?? []
  return { v: 1, key: notice.key, text: notice.text, isSent, sent: isSent ? [...sent, notice.text].slice(-keptNotices) : sent, ...record?.handoffs ? { handoffs: record.handoffs } : {} }
}

/**
 * Tells whether a notice is owed: its state changed since the last one, or the last send failed.
 * @param record - The last record, or null before the first notice.
 * @param notice - The notice composed now.
 * @returns Whether to send it.
 */
export const isNoticeOwed = (record: NoticeRecord | null, notice: Notice): boolean => record?.key !== notice.key || !record.isSent

/**
 * Hashes a text to a short stable key part (FNV-1a, 32 bits).
 * @param text - The text.
 * @returns The hash in hex.
 */
function hashText(text: string): string {
  const hash = [...text].reduce((value, char) => Math.imul(value ^ (char.codePointAt(0) ?? 0), 16777619) >>> 0, 2166136261)
  return hash.toString(16)
}
