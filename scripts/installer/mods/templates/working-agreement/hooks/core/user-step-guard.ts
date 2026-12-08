import { notDelegated } from '../domain/requirements'
import { delegableSkills, describeNeededStep, findNeededStep, findOpenStep, hasSkillStep, judgeSkillCall, judgeStepOrder } from '../domain/step-guards'
import type { NeededStep, StepWrite } from '../domain/step-guards'
import { findFlow } from '../domain/flow-definitions'
import { settle } from '../lib/result'
import { logFailure } from './best-effort'
import { noticeStepOrder } from './coordinator-notice'
import { judgeLiveDelegated, recordedParents } from './delegation-coverage'
import type { EnginePort } from './engine-port'
import { locatePosition } from './position'
import { recoverEdited } from './produced'
import { createReadPort } from './read-port'
import { readUnit } from './branch-units'
import { readSession } from './session-records'

/**
 * Judges the main agent's or a subagent's Skill call for a user step's skill, in a session whose declared flow runs that step.
 * @param port - The engine calls.
 * @param skill - The skill, without its plugin prefix.
 * @param agentId - The subagent that calls it, if any.
 * @returns The refusal, or undefined when the call may run.
 * @throws When the session or the unit's position cannot be read: the call's check then failed, and the guard's doubt refuses it.
 */
export async function judgeUserStepSkill(port: EnginePort, skill: string, agentId: string | undefined): Promise<string | undefined> {
  const session = await readSession(port)
  if (!hasSkillStep(session, skill)) return undefined
  if (agentId) return judgeSkillCall(skill, agentId, notDelegated, [])
  // read site: user-step-guard.judgeUserStepSkill
  const delegated = await judgeLiveDelegated(port, session.issues, recordedParents('read', session.info))
  const position = delegated.kind === 'yes' ? await locatePosition(createReadPort(port), session, true) : null
  const refusal = judgeSkillCall(skill, undefined, delegated, position?.states ?? [])
  const open = refusal && delegableSkills.includes(skill) ? findOpenStep(position?.states ?? [], skill) : undefined
  // why: the coordinator is the one asked for a delegable step, so it is told which unit lacks which step, off the call's budget.
  if (open) port.defer(() => { void settle(noticeStepOrder(port, skill, open.step)).then(sent => { if (!sent.isOk) logFailure(port, 'step order notice', sent) }) })
  return refusal
}

/**
 * Judges a user step's skill the user typed: in a session whose declared flow runs the step, it waits for every earlier required step.
 * @param port - The engine calls.
 * @param skill - The typed command's name.
 * @returns The refusal, or undefined when the skill may run.
 * @throws When the session or the unit's position cannot be read, which the command's guard answers as not checked.
 */
export async function judgeTypedStep(port: EnginePort, skill: string): Promise<string | undefined> {
  const session = await readSession(port)
  if (!hasSkillStep(session, skill)) return undefined
  const position = await locatePosition(createReadPort(port), session, true)
  return position ? judgeStepOrder(position.states, skill) : undefined
}

/**
 * Judges an issue write against the steps of the session's produced flow: a write that needs a step's skill the unit has not recorded is
 * refused, worded by who starts that skill. The coordinator, a session with no flow and a flow that produces no issue are never judged.
 * @param port - The engine calls.
 * @param write - The write as it leaves the issue.
 * @returns The refusal, or undefined when the write may go ahead.
 * @throws When the session or the unit cannot be read: a write the mod cannot place in its flow must not change the issue.
 */
export async function judgeStepWrite(port: EnginePort, write: StepWrite): Promise<string | undefined> {
  const session = await readSession(port)
  if (session.role === 'coordinator' || !session.unit || findFlow(session.flow)?.issue !== 'produced') return undefined
  // why: an edited issue whose create never returned its number is recovered first, so it is judged as this unit's, never as another's.
  if (write.tool === 'issue_edit' && write.result.number !== undefined) await recoverEdited(port, write.result.number)
  const unit = await readUnit(port, session.unit)
  const needed: NeededStep | undefined = findNeededStep(session, unit, write)
  if (!needed) return undefined
  // read site: user-step-guard.judgeStepWrite
  return describeNeededStep(needed, await judgeLiveDelegated(port, session.issues, recordedParents('read', session.info)))
}
