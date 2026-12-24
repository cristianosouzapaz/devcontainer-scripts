import { findFlow } from './flow-definitions'
import type { ProducingClaim, Session, Unit } from './records'

/** The user's command that releases a claim whose create made nothing. */
export const releaseHint = '/flow claim release <reason>'

/**
 * Words what a produced flow with no issue declared waits on: a create in flight, an issue created and not bound, a create that may have
 * landed, or no issue yet.
 * @param flow - The declared flow's id.
 * @param claim - The unit's open claim, if any.
 * @param isInFlight - Whether the claim's create still runs in this load.
 * @returns The pending line.
 */
export function describePending(flow: string, claim: ProducingClaim | undefined, isInFlight: boolean): string {
  if (!claim) return 'issue not yet created'
  if (claim.number !== undefined) return `#${claim.number} created, not bound: call declare_flow ${flow} issues [${claim.number}]`
  if (isInFlight) return `${claim.kind} being created (write id ${claim.writeId})`
  return `a ${claim.kind} create may have landed (write id ${claim.writeId}): find the issue carrying that id on ${claim.page ?? "the repository's issues"}, `
    + `then call declare_flow ${flow} issues [n]; or, if none was created, the user runs ${releaseHint}`
}

/**
 * Tells whether a declared flow's session waits on its produced issue, and words what it waits on for the pane and the instruction.
 * @param session - The session.
 * @param unit - The session's unit.
 * @param isInFlight - Whether the create of the unit's open claim still runs in this load.
 * @returns The pending line, or null when the flow produces no issue or one is declared.
 */
export function readPending(session: Pick<Session, 'flow' | 'issues'>, unit: Pick<Unit, 'claim'>, isInFlight: boolean): string | null {
  if (session.issues.length || !session.flow || findFlow(session.flow)?.issue !== 'produced') return null
  return describePending(session.flow, unit.claim, isInFlight)
}
