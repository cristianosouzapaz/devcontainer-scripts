import { commentUrl, parseArgvJson } from './records'

/** A user's step a coordinator takes for a delegated unit: approve a diagnosis, skip a step with a reason, or declare a follow-up. */
export type UserStep = ApproveStep | SkipStep | FollowUpStep

/** Approves the diagnosis comment, pinning the red the unit recorded before it: the cited argv, or the only red when none is cited. */
interface ApproveStep { kind: 'approve'; diagnosis: string; red?: string[] }
/** Skips a step of the unit's flow, by its id, for a reason. */
interface SkipStep { kind: 'skip'; step: string; reason: string }
/** Declares the Follow-up flow on an issue. */
interface FollowUpStep { kind: 'follow-up'; issue: number }

/** The longest Choice a relay carries to the unit, so the step's terms reach it whole beside the step's own entry. */
export const choiceRelayLimit = 4000
// why: an approval announced before its done arrived let a unit start editing, though nothing but its final write waits on Diagnose.
/** What a relayed step means to the coordinator and how it learns the outcome, said in each relay tool's description and success result. */
export const relayContract = 'Relayed means sent, not applied: send the unit nothing about the step, and wait for its done. The unit\'s mod answers the step itself '
  + 'with a done naming the outcome (applied, refused, or did not finish). If no done arrives, read the unit\'s pane (unit_read): '
  + 'the unit may not have read the step yet, or its done may not have been sent, which its mod resends at its next prompt or, when it cannot, '
  + 'tells the user about in that pane.'

/**
 * Writes the command a step runs, as the user would type it: a step message carries it as its body.
 * @param step - The step.
 * @returns The command line.
 */
export function composeStepCommand(step: UserStep): string {
  if (step.kind === 'approve') return `/flow approve ${step.diagnosis}${step.red ? ` ${JSON.stringify(step.red)}` : ''}`
  return step.kind === 'skip' ? `/flow skip ${step.step} ${step.reason}` : `/flow follow-up #${step.issue}`
}

/**
 * Reads a step back from the command a step message carries.
 * @param text - The message's body.
 * @returns The step, or null when the text is no step command.
 */
export function parseStepCommand(text: string): UserStep | null {
  const match = /^\/flow (approve|skip|follow-up) (\S+)(?: ([\s\S]+))?$/.exec(text)
  if (!match) return null
  const [, kind, first = '', rest] = match
  if (kind === 'approve') {
    const red = rest === undefined ? undefined : parseArgvJson(rest)
    return commentUrl.test(first) && red !== null ? { kind, diagnosis: first, ...red ? { red } : {} } : null
  }
  if (kind === 'skip') return rest?.trim() && /^[a-z-]+$/.test(first) ? { kind, step: first, reason: rest.trim() } : null
  const issue = Number(first.replace(/^#/, ''))
  return !rest && first.startsWith('#') && Number.isSafeInteger(issue) && issue > 0 ? { kind: 'follow-up', issue } : null
}

/**
 * Words how approve_unit cites a red, for a refusal that pins none.
 * @param example - The argv JSON of a red the records hold.
 * @returns The phrase.
 */
export const citeForApproveUnit = (example: string): string =>
  `cite the one the diagnosis was written on as approve_unit's red, by its argv JSON, such as ${example}`

/**
 * Names a step by its command, as results and refusals word it.
 * @param step - The step.
 * @returns The command's name, such as `/flow skip diagnose`.
 */
export function nameStep(step: UserStep): string {
  if (step.kind === 'approve') return '/flow approve'
  return step.kind === 'skip' ? `/flow skip ${step.step}` : `/flow follow-up #${step.issue}`
}
