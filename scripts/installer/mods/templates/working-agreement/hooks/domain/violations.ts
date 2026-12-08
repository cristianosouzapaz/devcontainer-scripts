import type { Violation } from '../../types'
import { pluralize } from './messages'

/**
 * Describes a recorded violation for the user's pane note and status row.
 * @param fact - The recorded fact.
 * @returns The user's note.
 */
export function describeViolation(fact: Violation): string {
  // why: the row is keyed `Unchecked`, which already says it.
  if (fact.kind === 'unchecked') return `${fact.fact.reasons.join(', ')}, for ${pluralize(fact.count, 'call')}, latest ${fact.fact.toolUseId}`
  // why: the turn-end check spans a whole turn, in which the user or another session may also have moved the branch, so it accuses no one.
  return `The default branch moved during this turn at ${fact.fact.root} (cause not attributed)`
}
