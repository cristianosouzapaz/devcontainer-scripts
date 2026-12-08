import { formatIssueReferences } from './messages'
import type { MarkedComment } from '../lib/github'
import { markForAgent } from './messages'
import { costs, isCost, routineMarker } from './review-table'
import type { Cost } from './review-table'

/** A delegated decision as the coordinator's report lists it: whether it is routine, and whether it is still open. */
export interface DecisionFact { url: string; question: string; cost: Cost; isRoutine: boolean; isOpen: boolean }

/** The sections of a delegated decision that carry its reasoning. */
export interface DecisionReasoning { choice: string; reason: string }

/** The texts of a decision the mod writes: Question and Choice from the action, the rest from the tool's caller. */
export interface DecisionDraft { question: string; alternatives: string; choice: string; reason: string; cost: string; isRoutine: boolean }

/** A comment's record kind, read from its first line. */
type RecordKind = 'decision' | 'review' | 'closed' | undefined

/** The section a delegated unit's spec carries, one line per decision. */
export const decisionsSection = 'Delegated decisions'

/** The first line that marks an issue comment as a delegated decision. */
const decisionMarker = '## Delegated decision'

/** The fields of a delegated decision, as `###` headings in this order. */
const decisionFields = ['Question', 'Alternatives considered', 'Choice', 'Reason', 'Cost of going back']
/** The sixth section, after Cost of going back, that only a routine decision carries and only the mod writes. */
const reviewSection = 'Review'

/** The first line that marks an issue comment as the review of one delegated decision. */
const reviewMarker = '## Delegated review'

/** The fields of a review: the decision comment's URL, and its outcome. */
const reviewFields = ['Decision', 'Outcome']
/** A GitHub issue comment's URL, as a decision, a diagnosis or a review names one. */
export const commentUrl = /^https:\/\/\S+#issuecomment-\d+$/
const outcomePattern = /^(confirmed|(follow-up|fix) #\d+|superseded https:\/\/\S+#issuecomment-\d+|not applied)$/

/** The first line that marks an issue comment as the mod's closing of a decision no review is needed for. */
const closedMarker = '## Delegated decision closed'

/** The fields of a closing: the decision comment's URL, and the fact it was closed on. */
const closedFields = ['Decision', 'Fact']
const factPattern = /^superseded by https:\/\/\S+#issuecomment-\d+$/

/**
 * Names the record a comment's first line marks it as.
 * @param body - The comment's markdown.
 * @returns decision, review, closed, or undefined for any other comment.
 */
export function readRecordKind(body: string): RecordKind {
  const first = body.trim().split('\n')[0]?.trim()
  return first === decisionMarker ? 'decision' : first === reviewMarker ? 'review' : first === closedMarker ? 'closed' : undefined
}

/**
 * Splits a marked comment into its `###` fields, refusing any other headings or order.
 * @param body - The comment's markdown, marker first.
 * @param marker - Its marker.
 * @param fields - The headings it carries, in order.
 * @param name - What the record is, for the refusal.
 * @param optional - A last heading it may carry after them.
 * @returns Each field's text in order, the optional one last when present, or the defect.
 */
function readFields(body: string, marker: string, fields: string[], name: string, optional?: string): string[] | string {
  const parts = body.trim().split('\n').slice(1).join('\n').split(/^### (.+)$/m)
  const headings = parts.filter((_, index) => index % 2 === 1).map(heading => heading.trim())
  const texts = parts.filter((_, index) => index % 2 === 0).map(text => text.trim())
  const shape = `${marker} then the headings ${fields.map(field => `### ${field}`).join(', ')}, in that order`
  const isShaped = headings.join('\n') === fields.join('\n') || (optional !== undefined && headings.join('\n') === [...fields, optional].join('\n'))
  if (texts[0] || !isShaped) return `A ${name} is ${shape}.`
  const empty = headings.find((_, index) => !texts[index + 1])
  return empty ? `A ${name} needs a non-empty ${empty}.` : texts.slice(1)
}

/**
 * Reads a decision's fields, the Review section last when it carries one.
 * @param body - The comment's markdown.
 * @returns The texts, or the defect.
 */
const readDecisionFields = (body: string): string[] | string => readFields(body, decisionMarker, decisionFields, 'delegated decision', reviewSection)

/**
 * Finds what is wrong with a comment marked as a delegated decision, the review of one or the mod's closing of one.
 * @param body - The comment's markdown.
 * @returns The defect, or undefined when the comment is well-formed or carries no marker.
 */
export function findDecisionDefect(body: string): string | undefined {
  const kind = readRecordKind(body)
  if (kind === 'review') {
    const texts = readFields(body, reviewMarker, reviewFields, 'delegated review')
    if (typeof texts === 'string') return texts
    if (!commentUrl.test(texts[0]!)) return 'The Decision of a delegated review is the decision comment\'s URL.'
    return outcomePattern.test(texts[1]!) ? undefined
      : 'The Outcome of a delegated review is confirmed, follow-up #<issue>, fix #<issue>, superseded <later decision URL> or not applied.'
  }
  if (kind === 'closed') {
    const texts = readFields(body, closedMarker, closedFields, 'delegated decision closing')
    if (typeof texts === 'string') return texts
    if (!commentUrl.test(texts[0]!)) return 'The Decision of a delegated decision closing is the decision comment\'s URL.'
    return factPattern.test(texts[1]!) ? undefined : 'The Fact of a delegated decision closing is superseded by <later decision URL>.'
  }
  if (kind !== 'decision') return undefined
  const texts = readDecisionFields(body)
  if (typeof texts === 'string') return texts
  if (!isCost(texts[4]!.toLowerCase())) return `The cost of going back must be one of: ${costs.join(', ')}.`
  return texts.length > decisionFields.length && texts[5] !== routineMarker ? `The ### ${reviewSection} section reads exactly: ${routineMarker}` : undefined
}

/**
 * Tells whether a decision body carries a `### Review` heading, which only the mod writes.
 * @param body - The comment's markdown.
 * @returns Whether it is a decision with that heading.
 */
export function hasReviewSection(body: string): boolean {
  return readRecordKind(body) === 'decision' && new RegExp(`^###\\s+${reviewSection}\\s*$`, 'mi').test(body)
}

/**
 * Tells whether a well-formed decision is marked routine; every decision without the marker is required.
 * @param body - The comment's markdown.
 * @returns Whether it is a routine decision.
 */
export function isRoutineDecision(body: string): boolean {
  if (readRecordKind(body) !== 'decision' || findDecisionDefect(body)) return false
  return (readDecisionFields(body) as string[]).length > decisionFields.length
}

/**
 * Reads the Choice and Reason of a well-formed delegated decision, the sections that carry its reasoning.
 * @param body - The comment's markdown.
 * @returns The two sections' texts, or undefined when the comment is no well-formed delegated decision.
 */
export function readDecisionReasoning(body: string): DecisionReasoning | undefined {
  if (readRecordKind(body) !== 'decision' || findDecisionDefect(body)) return undefined
  const texts = readDecisionFields(body) as string[]
  return { choice: texts[decisionFields.indexOf('Choice')]!, reason: texts[decisionFields.indexOf('Reason')]! }
}

/**
 * Reads the decision a well-formed review or closing names.
 * @param body - The review or closing comment's markdown.
 * @returns The decision comment's URL, or empty for a comment that is no well-formed review or closing.
 */
export function readReviewedDecision(body: string): string {
  const texts = readRecordKind(body) === 'closed' ? readFields(body, closedMarker, closedFields, 'delegated decision closing')
    : readFields(body, reviewMarker, reviewFields, 'delegated review')
  return typeof texts === 'string' ? '' : texts[0]!
}

/**
 * Reads the Outcome of a well-formed review.
 * @param body - The review comment's markdown.
 * @returns The outcome text, or empty for a comment that is no well-formed review.
 */
export function readReviewOutcome(body: string): string {
  const texts = readFields(body, reviewMarker, reviewFields, 'delegated review')
  return typeof texts === 'string' ? '' : texts[1]!
}

/**
 * Lists the well-formed comments of one record kind.
 * @param comments - The issue's comments.
 * @param kind - The record kind.
 * @returns The comments of that kind.
 */
const listKind = (comments: MarkedComment[], kind: RecordKind): MarkedComment[] =>
  comments.filter(comment => readRecordKind(comment.body) === kind && !findDecisionDefect(comment.body))

/**
 * Lists the well-formed delegated decisions among an issue's comments that no well-formed review covers: each one can be reviewed, routine ones included.
 * @param comments - The issue's comments.
 * @returns The reviewable decisions' URLs.
 */
export function listReviewable(comments: MarkedComment[]): string[] {
  const reviewed = new Set(listKind(comments, 'review').map(comment => readReviewedDecision(comment.body)))
  return listKind(comments, 'decision').filter(comment => !reviewed.has(comment.url)).map(comment => comment.url)
}

/**
 * Lists the open decisions among an issue's comments: required, neither reviewed nor closed by the mod. Only these call for the user.
 * @param comments - The issue's comments.
 * @returns The open decisions' URLs.
 */
export function listOpen(comments: MarkedComment[]): string[] {
  const closed = new Set(listKind(comments, 'closed').map(comment => readReviewedDecision(comment.body)))
  const reviewable = new Set(listReviewable(comments))
  return listKind(comments, 'decision').filter(comment => reviewable.has(comment.url) && !closed.has(comment.url) && !isRoutineDecision(comment.body))
    .map(comment => comment.url)
}

/**
 * Lists the well-formed delegated decisions among an issue's comments, the highest cost of going back first.
 * @param comments - The issue's comments.
 * @returns Each decision's URL, the first line of its question, its cost in lowercase, whether it is routine and whether it is open.
 */
export function listDecisions(comments: MarkedComment[]): DecisionFact[] {
  const open = new Set(listOpen(comments))
  return listKind(comments, 'decision').flatMap(comment => {
    const texts = readDecisionFields(comment.body) as string[]
    const cost = texts[4]!.toLowerCase()
    // why: a well-formed decision's cost is always one of the costs, so the guard only narrows its type.
    return isCost(cost) ? [{ url: comment.url, question: texts[0]!.split('\n')[0]!, cost, isRoutine: texts.length > decisionFields.length, isOpen: open.has(comment.url) }] : []
  }).sort((a, b) => costs.indexOf(b.cost) - costs.indexOf(a.cost))
}

/**
 * Writes a decision the mod posts for a tool-bound action, with the Review section when it is routine.
 * @param draft - Its texts and class.
 * @returns The comment body.
 */
export function composeDecision(draft: DecisionDraft): string {
  return [decisionMarker, '', '### Question', draft.question, '', '### Alternatives considered', draft.alternatives, '', '### Choice', draft.choice, '',
    '### Reason', draft.reason, '', '### Cost of going back', draft.cost.toLowerCase(), ...draft.isRoutine ? ['', `### ${reviewSection}`, routineMarker] : []].join('\n')
}

/**
 * Writes the mod's closing of a decision a later one superseded.
 * @param url - The closed decision's URL.
 * @param later - The superseding decision's URL.
 * @returns The comment body.
 */
export function composeClosing(url: string, later: string): string {
  return [closedMarker, '', '### Decision', url, '', '### Fact', `superseded by ${later}`].join('\n')
}

/**
 * Writes the line that tells a delegated unit session to route its decisions to the coordinator and record them.
 * @param issues - The unit's issues, which receive the decision comments.
 * @returns The line, marked as the working agreement's.
 */
export function composeDelegatedLine(issues: number[]): string {
  const references = formatIssueReferences(issues, ' or ')
  return markForAgent('This unit is delegated: never stop for a user decision. Route each decision to the coordinator instead — send it with send, kind question: the question, ' +
    'the alternatives and your proposal, then end the turn; its answer arrives in this session\'s mailbox, never through herdr. Record each answer as one issue_comment on ' +
    `${references} whose body is ${decisionMarker} then ${decisionFields.map(field => `### ${field}`).join(', ')} (low, medium or high); ` +
    'every decision recorded this way is required, so the user reviews it. ' +
    `In a grilling, propose the decision tree to the coordinator instead of interviewing the user; the spec then carries a ${decisionsSection} section ` +
    '(question → choice → reason → cost of going back). The PR body lists every high-cost delegated decision under High-cost delegated decisions.')
}
