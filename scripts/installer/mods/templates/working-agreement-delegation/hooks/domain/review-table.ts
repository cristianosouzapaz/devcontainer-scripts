/** An action that records its own delegated decision, one row of the review table; answer is a decision an agent posts through issue_comment. */
export type DecisionAction = 'approve_unit' | 'answer' | 'skip_unit' | 'follow_up_unit' | 'retire_unit'

/** Whether the user must review a decision (required) or it is logged and pre-approved (routine). */
export type ReviewClass = 'required' | 'routine'

/** A cost of going back, one of `costs`. */
export type Cost = typeof costs[number]

/** The facts the class is computed from, both recorded by the mod: the action that ran and its declared cost of going back. */
interface ReviewFacts { action: DecisionAction; cost: string }

/** The review table: one row per action, one column. */
// why: ITIL's standard change (pre-approved, logged) against normal change (approved), per delegated-decisions.md § "Required or routine": only a change to the contract (the body) or the flow is normal.
const reviewTable: Record<DecisionAction, ReviewClass> = {
  approve_unit: 'routine',
  answer: 'routine',
  retire_unit: 'routine',
  skip_unit: 'required',
  follow_up_unit: 'required',
}

/** The costs of going back a delegated decision declares, lowest first. */
export const costs = ['low', 'medium', 'high'] as const

/** What tells a required decision from a routine one, as every agent-facing text that asks for a decision states it. */
export const contractRule = 'A decision is required when it changes the issue\'s contract (its body, acceptance criteria included) or the flow: ' +
  'an issue_edit of a delegated issue\'s body, a delegated triage, skip_unit, follow_up_unit, or any decision at cost medium or high. ' +
  'An approval (amendments included), an answer to a unit and a retirement at cost low are routine: posted and recorded, never put in front of the user. ' +
  'A change to an acceptance criterion is an issue_edit of the delegated issue\'s body, never only an amendment or an answer; ' +
  'a user-visible design choice the body does not carry is declared at cost medium.'

// why: decisions posted before the marker named its action keep their stored class, so their text still reads as routine.
const legacyRoutineMarker = 'routine: approve_unit, no amendments, cost low'

/**
 * Tells a cost of going back as written; it normalises nothing, so each caller trims or lowercases first as it does now.
 * @param value - The text.
 * @returns Whether it is one of the costs.
 */
export function isCost(value: string): value is Cost {
  return costs.some(cost => cost === value)
}

/**
 * Classifies a decision by the fixed table: a declared cost of medium or high makes a routine action required.
 * @param facts - The action and its cost.
 * @returns required or routine.
 */
export function classifyDecision(facts: ReviewFacts): ReviewClass {
  if (reviewTable[facts.action] === 'required') return 'required'
  return facts.cost.toLowerCase() === 'low' ? 'routine' : 'required'
}

/**
 * Writes the only text of the `### Review` section a routine decision carries; every decision without it is required.
 * @param action - The routine action.
 * @returns The marker, such as `routine: answer, cost low`.
 */
export const composeRoutineMarker = (action: DecisionAction): string => `routine: ${action}, cost low`

/**
 * Lists every `### Review` text that reads as routine: one per routine action, and the marker written before it named its action.
 * @returns The texts.
 */
export const listRoutineMarkers = (): string[] => [...Object.entries(reviewTable).filter(([, kind]) => kind === 'routine')
  .map(([action]) => composeRoutineMarker(action as DecisionAction)), legacyRoutineMarker]
