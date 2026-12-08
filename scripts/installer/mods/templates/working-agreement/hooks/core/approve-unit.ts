import { commentUrl } from '../domain/delegated-decision'
import { describeDiagnoseNeed } from '../domain/instruction'
import { pinDiagnosedRed } from '../domain/records'
import { describeUnpinned, parseArgvJson } from '../domain/user-step'
import { fail, formatErrorLine, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { readDiagnoseWait } from './approval-gate'
import { findHeadingLine, nameSubject, readDecisionInput } from './decision-write'
import type { DecisionInput } from './decision-write'
import { relayStep } from './delegated-relay'
import type { EnginePort } from './engine-port'
import { readDeclaration } from './record-declarations'
import { describeNoAddress, readUnitSession, resolveUnitAddress } from './spawn-record'

/**
 * A coordinator's approval of a unit's diagnosis, as a typed message: the diagnosis it read, the red that diagnosis explains, as its argv
 * joined by spaces or as its argv JSON, the amendments to the approved fix if any, and the decision fields the mod's decision carries.
 */
export interface ApproveMessage extends DecisionInput { kind: 'approve'; diagnosis: string; red: string; amendments: string }

/**
 * Reads the typed approval message from a tool call's untyped arguments.
 * @param args - The call's arguments.
 * @returns The message, or why it is malformed.
 */
export function parseApproveMessage(args: Record<string, unknown>): Result<ApproveMessage> {
  const { kind, diagnosis, red, amendments } = args
  if (kind !== 'approve') return fail('kind must be approve')
  if (typeof diagnosis !== 'string' || !commentUrl.test(diagnosis)) return fail('diagnosis must be the unit\'s diagnosis comment URL')
  if (typeof red !== 'string' || !red.trim()) return fail('red must be the unit\'s recorded red command')
  if (amendments !== undefined && (typeof amendments !== 'string' || !amendments.trim())) return fail('amendments must be the changes to the approved fix, or left out')
  const heading = typeof amendments === 'string' ? findHeadingLine('amendments', amendments) : undefined
  if (heading) return fail(heading)
  const input = readDecisionInput(args)
  if (!input.isOk) return input
  return succeed({ kind: 'approve', diagnosis, red: red.trim(), amendments: typeof amendments === 'string' ? amendments.trim() : '', ...input.value })
}

/**
 * Approves a delegated unit's diagnosis: checks that the unit's Diagnose waits and pins the red the unit recorded before the diagnosis, then
 * posts the decision the mod writes for it and relays the step `/flow approve <diagnosis URL>` to the unit's mod.
 * @param port - The engine calls.
 * @param issue - The unit's issue.
 * @param message - The approval.
 * @returns What was posted and sent, or the first unmet check, or where it stopped.
 */
export async function approveUnit(port: EnginePort, issue: number, message: ApproveMessage): Promise<Result<string>> {
  // why: a retiring unit is refused for its retirement before its Diagnose is judged, which its records may no longer show.
  const address = await resolveUnitAddress(port, issue)
  if (address.kind === 'retiring') return fail(`${describeNoAddress(issue, address)}; nothing was posted`)
  // why: the unit session is read before anything is posted, so a read that throws is a refusal that changed nothing.
  const resolved = await readUnitSession(port, issue, { live: true }).catch((error: unknown) => fail(`${formatErrorLine(error)}; nothing was changed`))
  if (!resolved.isOk) return resolved
  const record = resolved.value
  const declaration = await readDeclaration(port, record.unit)
  const wait = await readDiagnoseWait(port, record.unit, declaration?.flow ?? null)
  if (!wait) return fail(`#${issue}'s unit has no Diagnose to approve`)
  if (wait.judgement.done) return fail(`#${issue}'s Diagnose is already approved`)
  if (!wait.judgement.isWaitingApproval) {
    return fail(wait.unread ?? `#${issue}'s Diagnose, judged in unit session ${record.sessionId}, is not waiting for approval: ${describeDiagnoseNeed(wait.judgement.need, record.unit.issues, wait.judgement.miss)}`)
  }
  const diagnosis = wait.comments.find(comment => comment.url === message.diagnosis)
  if (!diagnosis) return fail(`${message.diagnosis} is not a comment of #${issue}`)
  const cited = parseArgvJson(message.red) ?? message.red
  const pin = pinDiagnosedRed(wait.unit.runs, Date.parse(diagnosis.createdAt), cited)
  if (pin.kind !== 'pinned') return fail(describeUnpinned(pin, message.diagnosis, cited))
  const recorded = pin.red.argv.join(' ')
  // why: the Choice names the step command, the diagnosis and the red, the words the unit's mod checks the step against.
  const choice = `/flow approve ${message.diagnosis} on red \`${recorded}\`${message.amendments ? `\n\nAmendments:\n${message.amendments}` : ''}`
  const relayed = await relayStep(port, { issue, step: { kind: 'approve', diagnosis: message.diagnosis, red: pin.red.argv }, action: 'approve_unit',
    question: `Approve #${issue}'s diagnosis ${message.diagnosis}?`, choice, hasAmendments: message.amendments !== '', subject: nameSubject(issue, 'approve') }, message)
  // why: an approval that replaces a lost one is named as such, with the session judged, so the coordinator sees which approval it stands in for.
  const { miss } = wait.judgement
  return relayed.isOk && miss
    ? succeed(`${relayed.value} It approves a replacement: a fresh read of #${issue}'s comments, judged for unit session ${record.sessionId}, lacks the approved comment ${miss.approval}.`)
    : relayed
}
