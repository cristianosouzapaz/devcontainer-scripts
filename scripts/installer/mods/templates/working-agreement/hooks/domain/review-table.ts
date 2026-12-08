/** An action that records its own delegated decision, one row of the review table. */
export type DecisionAction = 'approve_unit' | 'skip_unit' | 'follow_up_unit' | 'retire_unit' | 'body edit' | 'delegated triage' | 'triage at creation'

/** Whether the user must review a decision (required) or it is logged and pre-approved (routine). */
export type ReviewClass = 'required' | 'routine'

/** A cost of going back, one of `costs`. */
export type Cost = typeof costs[number]

/** The facts the class is computed from: the action, its declared cost of going back, and whether it carries amendments. */
interface ReviewFacts { action: DecisionAction; cost: string; hasAmendments: boolean }

/** The review table: one row per action, one column. */
// why: ITIL's standard change (pre-approved, logged) against normal change (approved); only a plain approval of a diagnosis is standard.
const reviewTable: Record<DecisionAction, ReviewClass> = {
  approve_unit: 'routine',
  skip_unit: 'required',
  follow_up_unit: 'required',
  retire_unit: 'required',
  'body edit': 'required',
  'delegated triage': 'required',
  'triage at creation': 'required',
}

/** The costs of going back a delegated decision declares, lowest first. */
export const costs = ['low', 'medium', 'high'] as const

/** The only text of the `### Review` section, which only a routine decision carries; every decision without it is required. */
export const routineMarker = 'routine: approve_unit, no amendments, cost low'

/**
 * Tells a cost of going back as written; it normalises nothing, so each caller trims or lowercases first as it does now.
 * @param value - The text.
 * @returns Whether it is one of the costs.
 */
export function isCost(value: string): value is Cost {
  return costs.some(cost => cost === value)
}

/**
 * Classifies a decision by the fixed table: any amendment, or a declared cost of medium or high, makes a routine action required.
 * @param facts - The action, its cost and whether it carries amendments.
 * @returns required or routine.
 */
export function classifyDecision(facts: ReviewFacts): ReviewClass {
  if (reviewTable[facts.action] === 'required' || facts.hasAmendments) return 'required'
  return facts.cost.toLowerCase() === 'low' ? 'routine' : 'required'
}
