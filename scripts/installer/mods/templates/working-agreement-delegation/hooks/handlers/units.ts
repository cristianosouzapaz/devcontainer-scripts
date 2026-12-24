import type { Args, EventResult, Frozen } from 'claude-code'

import type { EnginePort } from '../core/engine-port'
import { approveUnit, parseApproveMessage } from '../core/approve-unit'
import { recordAdmitted } from '../core/delegation-write'
import { requireInScope } from '../core/delegation-coverage'
import type { ScopeAction, ScopeTarget } from '../core/delegation-coverage'
import { findHeadingLine, nameSubject, readDecisionInput } from '../core/decision-write'
import { relayStep, relayStepHeld } from '../core/delegated-relay'
import { commentMarker, oweCommentHeld } from '../core/owed-comment'
import { isOwnCoordinator, scopePath } from '../core/delegation'
import { UnwrittenError } from '../core/record-paths-pure'
import { describeMail, retireUnit } from '../core/retire'
import type { RetirementPlan } from '../core/retire'
import type { Archive } from '../core/retire-archives'
import { escalateOrRequest } from '../core/escalation'
import { spawnUnit } from '../core/spawn'
import { gateReopen } from '../core/unit-capacity'
import { describeNoAddress, efforts, parseEffort, readSpawnedSessionId, resolveUnitAddress } from '../core/spawn-record'
import { assertNever, matchRead } from '../lib/read'
import { describeReadFailure } from '../domain/read-direction'
import { findUnit, noUnitHost, readUnitHost } from '../core/unit-host'
import { sendNudged, sendNudgedHeld } from '../core/mailbox'
import { describeNudge } from '../core/nudge'
import { judgeExpects } from '../core/mail-expects'
import type { UnitLevel } from '../core/spawn-record'
import type { unitTools } from '../domain/coordinator'
import { composeDecision } from '../domain/delegated-decision'
import { markForAgent } from '../domain/messages'
import { costs, isCost } from '../domain/review-table'
import { describeOutcome, describeUnknown, stop, unknown } from '../domain/outcome'
import { isIssueNumber, isSafeInteger } from '../lib/guards'
import { fail, formatErrorLine, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'

/** One unit tool's name. */
type UnitTool = (typeof unitTools)[number]

/** What a retirement's decision carries from the coordinator: its reason and cost, and the owed comment's marker, which the Choice ends with. */
interface RetirementTerms { reason: string; cost: string; marker: string }

/** What a unit tool's gate passes on: the issue the tool then runs on, or the text of unit_read, which the gate reads whole. */
type Gated = { kind: 'run'; issue: number } | { kind: 'read'; text: string }

/** The issues one call addresses and what its refusal names, or why the call's fields are malformed. */
type Addressed = Result<{ targets: ScopeTarget[]; refused: ScopeAction }>

/** What a coordinator reads before retrying a unit tool that did not finish. */
export const unitCheck = 'plan and unit_read'

/**
 * Runs a unit tool for a coordinator session, refusing it in any other session.
 * @param port - The engine calls.
 * @param tool - The unit tool called.
 * @param event - The tool call.
 * @returns What the tool did, or an error result naming why it did not.
 */
export async function handleUnitCall(port: EnginePort, tool: UnitTool, event: Frozen<Args<'tool.call'>>): Promise<EventResult<'tool.call'>> {
  const args = { ...event }
  // why: the gate only reads, so a throw there is a refusal with nothing changed; past it, a throw cannot tell what the tool changed.
  const gated = await gateUnitCall(port, tool, args)
  if (!gated.isOk) return { result: markForAgent(describeOutcome(tool, gated)), isError: true }
  if (gated.value.kind === 'read' || tool === 'unit_read') return { result: gated.value.kind === 'read' ? gated.value.text : '' }
  const settled = await runUnitTool(port, tool, gated.value.issue, args).then(succeed, (error: unknown) => fail(formatErrorLine(error)))
  if (!settled.isOk) return { result: markForAgent(describeUnknown(tool, settled.error, unitCheck)), isError: true }
  const result = settled.value
  return result.isOk ? { result: result.value } : { result: markForAgent(describeOutcome(tool, result)), isError: true }
}

/**
 * Runs a gate read, taking a throw for a refusal that names the read: the gate changes nothing.
 * @param what - The read, as the refusal names it.
 * @param read - The read.
 * @returns What the read returns, or the refusal.
 */
async function gateRead<T>(what: string, read: () => Promise<T>): Promise<Result<T>> {
  return read().then(succeed, (error: unknown) => fail(`${what} failed (${formatErrorLine(error)}); nothing was changed`))
}

/**
 * The settled gate of a unit tool: the role, the call's fields, the session id, the scope and the unit host environment, each read without a change,
 * and the whole of unit_read, which only reads; a throw in any of them is a refusal naming that read.
 * @param port - The engine calls.
 * @param tool - The unit tool called.
 * @param args - The call's arguments.
 * @returns The issue the tool runs on, unit_read's text, or the refusal.
 */
async function gateUnitCall(port: EnginePort, tool: UnitTool, args: Record<string, unknown>): Promise<Result<Gated>> {
  const sessionId = await gateRead('the session id read', () => port.readSessionId())
  if (!sessionId.isOk) return sessionId
  const role = await gateRead('this session\'s role read', () => isOwnCoordinator(port))
  if (!role.isOk) return role
  if (!role.value) return fail('only a coordinator session starts and messages unit sessions — the user makes one with /flow coordinate')
  const issue = args.number
  if (!isIssueNumber(issue)) return fail('number must be an issue number')
  const addressed = readAddressed(tool, issue, args)
  if (!addressed.isOk) return addressed
  // why: the scope is judged before any other read or effect of the tool, the unit-host check and the cap included, so an issue outside it is refused for its scope alone.
  const scoped = await gateRead('the delegation scope read', () => requireInScope(port, addressed.value.targets, addressed.value.refused))
  if (!scoped.isOk) return scoped
  if (!scoped.value.isOk) return scoped.value
  if (tool !== 'escalate_unit' && tool !== 'unit_read') return succeed({ kind: 'run', issue })
  const hosted = await gateRead('the unit host read', () => readUnitHost(port))
  if (!hosted.isOk) return hosted
  const host = hosted.value
  if (!host) return fail(noUnitHost)
  if (tool === 'escalate_unit') return succeed({ kind: 'run', issue })
  const lines = args.lines ?? 40
  if (!isSafeInteger(lines) || lines < 1 || lines > 500) return fail('lines must be a whole number from 1 to 500')
  const read = await gateRead(`#${issue}'s unit terminal read`, async () => {
    const own = await findUnit(port, host, issue)
    if (!own) return fail(`the unit host holds no session of #${issue}; nothing read`)
    const screen = await host.screen(port, own.handle, lines).catch((error: unknown) => {
      // why: the host names its own commands to check a failed read of this unit, which the refusal carries.
      throw new Error(`${formatErrorLine(error)}; check ${host.describeFailure(issue, formatErrorLine(error), own.handle).check}`)
    })
    // why: a host may give only the visible frame of a unit that is not idle, which the reply says.
    return succeed(screen.isVisibleOnly ? `Unit not idle: returned only its visible screen (${lines} lines requested); read again once it is idle for the full history.\n${screen.text}` : screen.text)
  })
  if (!read.isOk) return read
  return read.value.isOk ? succeed({ kind: 'read', text: read.value.value }) : read.value
}

/**
 * Runs a unit tool past its gate.
 * @param port - The engine calls.
 * @param tool - The unit tool called.
 * @param issue - The issue the gate judged.
 * @param args - The call's arguments.
 * @returns The tool's output, or the refusal.
 */
async function runUnitTool(port: EnginePort, tool: Exclude<UnitTool, 'unit_read'>, issue: number, args: Record<string, unknown>): Promise<Result<string>> {
  // why: the escalation judgements, the declaration hold and the watchdog never read GitHub, so they know a unit the gate proved covered through an ancestor only from the scope file; retire_unit takes it out instead.
  if (tool !== 'retire_unit') {
    const refused = await admitIssue(port, issue)
    if (refused) return refused
  }
  if (tool === 'spawn') {
    const instructions = args.instructions ?? ''
    if (typeof instructions !== 'string') return fail('instructions must be text')
    const level = readLevel(args)
    if (!level.isOk) return level
    return spawnUnit(port, issue, instructions.trim(), level.value)
  }
  if (tool === 'retire_unit') return retireDelegated(port, issue, args)
  if (tool === 'unit_prompt') return promptUnit(port, issue, args.text, args.kind, args.expects)
  if (tool === 'skip_unit' || tool === 'follow_up_unit') return relayUserStep(port, issue, tool, args)
  if (tool === 'approve_unit') {
    const message = parseApproveMessage(args)
    return message.isOk ? approveUnit(port, issue, message.value) : message
  }
  return escalateDelegated(port, issue, args.reason)
}

/**
 * Admits an issue the scope gate proved covered, before the tool's effect, so a failed write stops the tool.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @returns Null once admitted or already held; the refusal for a write proven not landed; unknown for one that may have landed.
 */
async function admitIssue(port: EnginePort, issue: number): Promise<Result<string> | null> {
  const failed = await recordAdmitted(port, issue, true).then(() => null, (error: unknown) => error)
  if (failed === null) return null
  const id = await settle(port.readSessionId())
  // read site: units.admitIssue
  // why: a session id that cannot be read leaves the scope file named without its path; the answer is about the write, not the id.
  const file = `this coordinator's scope file ${id.isOk ? await scopePath(port, id.value) : ''}`.trimEnd()
  return failed instanceof UnwrittenError
    ? fail(`admitting #${issue} in ${file} failed: ${formatErrorLine(failed)}; nothing was changed`)
    : unknown(`whether admitting #${issue} in ${file} landed is unknown: ${formatErrorLine(failed)}; nothing else was done`, file)
}

/**
 * Sends the coordinator's text to a spawned unit's mailbox, as an inform unless it opens new work as an assign; refuses a slash
 * command, which a message cannot run: a user's step goes through approve_unit, skip_unit or follow_up_unit.
 * @param port - The engine calls.
 * @param issue - The unit's issue.
 * @param text - The call's text.
 * @param kind - The call's kind.
 * @param expects - The step the message is written for, if any.
 * @returns Where it went, or why it was not sent.
 */
async function promptUnit(port: EnginePort, issue: number, text: unknown, kind: unknown, expects: unknown): Promise<Result<string>> {
  if (typeof text !== 'string' || !text.trim()) return fail('text must be the message to send')
  if (kind !== undefined && kind !== 'inform' && kind !== 'assign') return fail(`unknown kind ${String(kind)}: kind must be inform or assign`)
  const command = text.trim()
  // why: a message is never an approval; a user's step reaches a unit only as a step message after its decision's checks.
  const step = /^\/flow\s+(approve|skip|follow-up)\b/.exec(command)?.[1]
  if (step) return fail(`a /flow ${step} goes only through ${step === 'approve' ? 'approve_unit' : step === 'skip' ? 'skip_unit' : 'follow_up_unit'}, which checks its delegated decision before the unit's mod applies it`)
  if (command.startsWith('/')) return fail('a message cannot run a slash command: send a skill as plain text asking the unit to run it (a text that does not start with /)')
  // why: the tool's own precondition, a mailbox to send to, so an unread record refuses the send rather than passing as a guard's doubt.
  // read site: units.promptUnit
  const unsent = matchRead(await readSpawnedSessionId(port, issue), { found: () => null,
    absent: () => `#${issue} has no unit spawn started, so it has no mailbox: start it with spawn`, unreadable: failure => `${describeReadFailure(failure)}; nothing sent` })
  if (unsent) return fail(unsent)
  // why: the address carries the unit's lifetime, so a retiring unit, or one of another lifetime, gets nothing written anywhere.
  const address = await resolveUnitAddress(port, issue)
  if (address.kind !== 'found') return fail(`${describeNoAddress(issue, address)}; nothing was sent`)
  const refusal = await judgeExpects(port, issue, kind ?? 'inform', expects)
  if (refusal) return fail(refusal)
  const messageKind: 'inform' | 'assign' = kind === 'assign' ? kind : 'inform'
  const message = { kind: messageKind, to: address.value, issue, body: text, ...typeof expects === 'string' ? { expects } : {} }
  // why: an assign counts its unit against the cap again, so it is sent fenced under the hold; an inform hands no new work.
  const sent = kind === 'assign' ? await gateReopen(port, issue, held => sendNudgedHeld(held, port, message)) : await sendNudged(port, message)
  return sent.isOk ? succeed(markForAgent([`Sent to #${issue}'s mailbox as message ${sent.value.id}: its session reads it at its next prompt or turn end.`,
    describeNudge(sent.value.nudge), 'Read its answer with unit_read once it is idle.'].filter(Boolean).join(' '))) : sent
}

/**
 * Relays a user's skip or follow-up step to a delegated unit, with the delegated decision the mod writes for it.
 * @param port - The engine calls.
 * @param issue - The unit's issue.
 * @param tool - skip_unit or follow_up_unit.
 * @param args - The call's arguments.
 * @returns What was posted and sent, or the first unmet check, or where it stopped.
 */
async function relayUserStep(port: EnginePort, issue: number, tool: 'skip_unit' | 'follow_up_unit', args: Record<string, unknown>): Promise<Result<string>> {
  const { step, issue: followed } = args
  const input = readDecisionInput(args)
  if (!input.isOk) return input
  if (tool === 'follow_up_unit') {
    if (!isIssueNumber(followed)) return fail('issue must be the follow-up\'s issue number')
    // why: a follow-up reopens a finished unit, so it passes the cap like a spawn; the decision is posted only once the slot is judged.
    return gateReopen(port, issue, held => relayStepHeld(held, port, { issue, step: { kind: 'follow-up', issue: followed }, action: 'follow_up_unit',
      question: `Declare Follow-up on #${followed} in #${issue}'s unit?`, choice: `/flow follow-up #${followed}`,
      subject: nameSubject(issue, `follow-up #${followed}`) }, input.value))
  }
  const id = readStepId(step)
  if (id === null) return fail('step must be the id of a step of the unit\'s flow, such as diagnose')
  return relayStep(port, { issue, step: { kind: 'skip', step: id, reason: input.value.reason }, action: 'skip_unit', question: `Skip the ${id} step of #${issue}'s unit?`,
    choice: `/flow skip ${id}`, subject: nameSubject(issue, `skip ${id}`) }, input.value)
}

/**
 * Reads the issues a call addresses, each with the words its refusal names it by, and what its refusal says the tool would have done.
 * @param tool - The unit tool called.
 * @param issue - The unit's issue.
 * @param args - The call's arguments.
 * @returns The issues and the refusal's words, or why the call names no issue or step to judge.
 */
function readAddressed(tool: UnitTool, issue: number, args: Record<string, unknown>): Addressed {
  const unit: ScopeTarget[] = [{ issue }]
  const user = (action: string, command = ''): Addressed => succeed({ targets: unit, refused: { action, command } })
  switch (tool) {
    case 'spawn': return user('starting its unit', `: /flow delegate ${issue}`)
    case 'approve_unit': return user('its approval', ': /flow approve')
    case 'retire_unit': return user('retiring its unit', `: /flow retire ${issue}`)
    case 'escalate_unit': return user('escalating its unit')
    case 'unit_prompt': return user('messaging its unit')
    case 'unit_read': return user('reading its unit')
    case 'skip_unit': {
      const id = readStepId(args.step)
      return id === null ? fail('step must be the id of a step of the unit\'s flow, such as diagnose') : user(`/flow skip ${id} there`, ': /flow skip')
    }
    case 'follow_up_unit': {
      const followed = args.issue
      if (!isIssueNumber(followed)) return fail('issue must be the follow-up\'s issue number')
      return succeed({ targets: [...unit, { issue: followed, role: 'the follow-up\'s issue' }], refused: { action: `/flow follow-up #${followed} there`, command: ': /flow follow-up' } })
    }
    default: return assertNever(tool)
  }
}

/**
 * Reads a skip call's step id.
 * @param step - The call's step.
 * @returns The id in lower case, or null when it is no step id.
 */
function readStepId(step: unknown): string | null {
  return typeof step === 'string' && /^[a-z-]+$/i.test(step.trim()) ? step.trim().toLowerCase() : null
}

/**
 * Reads the model, effort and reason a spawn call picks.
 * @param args - The call's arguments.
 * @returns The level, empty when neither model nor effort is given, or why it is refused.
 */
function readLevel(args: Record<string, unknown>): Result<UnitLevel> {
  const { model, effort, reason } = args
  if (model === undefined && effort === undefined) return succeed({})
  // why: the name reaches claude as an argument value; one starting with a dash would read as an option.
  if (model !== undefined && (typeof model !== 'string' || !/^[\w.][\w.:@/[\]-]*$/.test(model))) return fail('model must be a model name or alias the claude CLI accepts')
  const level = parseEffort(effort)
  if (effort !== undefined && !level) return fail(`effort must be one of ${efforts.join(', ')}`)
  if (typeof reason !== 'string' || !reason.trim()) return fail('reason must say in one line why this unit gets that model or effort')
  return succeed({ ...typeof model === 'string' ? { model } : {}, ...level ? { effort: level } : {}, reason: reason.trim().split('\n')[0] ?? '' })
}

/**
 * Raises a unit of this coordinator's scope to the escalation target, now when it is idle, else once it is.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param reason - Why the coordinator raises the unit.
 * @returns The escalation, the recorded request, or the refusal.
 */
async function escalateDelegated(port: EnginePort, issue: number, reason: unknown): Promise<Result<string>> {
  const delegated = requireReason(reason, 'reason must say why the unit needs more capability')
  return delegated.isOk ? escalateOrRequest(port, issue, delegated.value) : delegated
}

/**
 * Retires a unit of an issue this coordinator delegates, then records the retirement as a delegated decision on the issue; a decision the
 * post could not land is owed, and the coordinator's tick posts it.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param args - The call's arguments: reason, the decision's reason, and cost, its cost of going back.
 * @returns What was kept and removed, or the refusal.
 */
async function retireDelegated(port: EnginePort, issue: number, args: Record<string, unknown>): Promise<Result<string>> {
  const delegated = requireReason(args.reason, 'reason must say why the unit is redone')
  if (!delegated.isOk) return delegated
  const cost = typeof args.cost === 'string' ? args.cost.trim().toLowerCase() : ''
  if (!isCost(cost)) return fail(`cost must be the cost of going back, one of: ${costs.join(', ')}`)
  const heading = findHeadingLine('reason', delegated.value)
  if (heading) return fail(heading)
  const retired = await retireUnit(port, issue, () => succeed(undefined), async (plan, archive, held) => {
    const id = `retire-${issue}-${archive.ref.split('/').pop() ?? ''}`
    const owed = await oweCommentHeld(held, port, issue, id, composeRetirementDecision(plan, archive, { reason: delegated.value, cost, marker: commentMarker(id) }))
    return succeed(owed.note ? `The delegated decision is owed:${owed.note}` : `The delegated decision is posted ${owed.url}`)
  })
  if (!retired.isOk) return retired
  // why: the scope write is no step of the retirement's hold, so it runs once the hold is freed, and its failure follows a retirement already done.
  const unadmitted = await recordAdmitted(port, issue, false).then(() => null, (error: unknown) => error)
  if (unadmitted === null) return retired
  const scope = `taking #${issue} out of this coordinator's scope file (its admitted issues)`
  return unadmitted instanceof UnwrittenError
    ? stop(`${retired.value}\nThen ${scope} failed: ${formatErrorLine(unadmitted)}; nothing was written, so the scope file is as it was`)
    : unknown(`${retired.value}\nThen whether ${scope} landed is unknown: ${formatErrorLine(unadmitted)}`, 'the admitted list of this coordinator\'s scope file')
}

/**
 * Checks that a call gives a reason.
 * @param reason - The call's reason.
 * @param missing - The refusal of a call without a reason.
 * @returns The trimmed reason, or the refusal.
 */
function requireReason(reason: unknown, missing: string): Result<string> {
  return typeof reason === 'string' && reason.trim() ? succeed(reason.trim()) : fail(missing)
}

/**
 * Writes the delegated decision a coordinator's retirement posts on the issue once it acted: what was done, why, and its cost of going back.
 * @param plan - The retirement.
 * @param archive - What the archive kept.
 * @param given - The coordinator's reason and cost, and the owed comment's marker.
 * @returns The comment body.
 */
function composeRetirementDecision(plan: RetirementPlan, archive: Archive, given: RetirementTerms): string {
  return composeDecision({ action: 'retire_unit', question: `Retire #${plan.issue}'s unit on ${plan.branch} and respawn it?`,
    alternatives: '- Keep the unit and steer it with unit_prompt.\n- Leave it for the user\'s /flow retire.',
    choice: `Retired: ${plan.branch} (${plan.tip.slice(0, 7)}) is kept as \`${archive.ref}\``
      + `${plan.workspace ? '; its session is closed' : ''}${archive.checkout ? `; its checkout is moved aside to \`${archive.checkout}\` with every file it held` : ''}`
      + `; its branch, records and transcript are removed; `
      + `its mailbox's ${describeMail(plan.mail)} move into the archive. Resume with \`${archive.restore}\``
      + `${archive.reclaim ? `; reclaiming the checkout's disk is the user's: \`${archive.reclaim}\`` : ''}. ${given.marker}`,
    reason: given.reason, cost: given.cost })
}
