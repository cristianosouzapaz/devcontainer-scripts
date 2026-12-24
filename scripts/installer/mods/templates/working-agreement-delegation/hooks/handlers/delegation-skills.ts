import type { Args, EventResult, Frozen } from 'claude-code'

import { logFailure } from '../core/best-effort'
import { noticeStepOrder } from '../core/coordinator-notice'
import { judgeLiveDelegated, recordedParents } from '../core/delegation-coverage'
import { delegationMemory } from '../core/delegation-memory'
import type { EnginePort } from '../core/engine-port'
import { readOwnAddresses } from '../core/mailbox'
import { readOwnSession } from '../core/core-read'
import { parseUnitAddress } from '../domain/mail'
import { markForAgent } from '../domain/messages'
import { describeReadFailure } from '../domain/read-direction'
import { hasSkillStep } from '../domain/step-guards'
import { flowDefinitions } from '../domain/flow-definitions'
import { fail, settle } from '../lib/result'

/** The chain beneath the layer's guard: the core's guard and the tool. */
type ToolChain = (event: Frozen<Args<'tool.call'>>) => Promise<EventResult<'tool.call'>>

// why: under delegation the coordinator may have a unit run only these user-step skills; the others stay the user's.
/** The user-step skills a spawned unit's declaration authorises its agent to run, when its coordinator asks. */
const delegableSkills = ['to-spec', 'to-tickets']

/**
 * Runs the agent's declaration, then, in a spawned unit, records the authorisation of the delegable skills on the unit it declared: the
 * delegation grants them, so no action asks for them.
 * @param port - The engine calls.
 * @param event - The declare_flow call.
 * @param next - The core's guard and the tool.
 * @returns What the core answers.
 */
export async function declareThenAuthorize(port: EnginePort, event: Frozen<Args<'tool.call'>>, next: ToolChain): Promise<EventResult<'tool.call'>> {
  const result = await next(event)
  if ('deny' in result || ('isError' in result && result.isError)) return result
  // why: the session may hold another unit now, so what the records gate last saw of it no longer answers for it.
  delegationMemory.gated = null
  if (event.agentId) return result
  // why: the declaration already landed, so an address read that fails is logged and its reply still returned, never answered as failed.
  const addresses = await settle(readOwnAddresses(port))
  if (!addresses.isOk) logFailure(port, 'own addresses read', addresses)
  if (!addresses.isOk || !addresses.value.some(address => !!parseUnitAddress(address))) return result
  const authorized = await settle(port.applyUserStep({ form: 'authorize', skills: [...delegableSkills] }))
  const failed = !authorized.isOk ? authorized : authorized.value.kind === 'applied' ? null
    : fail(authorized.value.kind === 'refused' || authorized.value.kind === 'unfinished' ? authorized.value.why : `unexpected answer ${authorized.value.kind}`)
  if (failed) logFailure(port, 'delegable skills authorisation', failed)
  return result
}

/**
 * Judges the main agent's Skill call for a delegable skill before the core's guard, which lets through what the unit's declaration
 * authorises: the layer refuses it while no live coordinator delegates the unit, or while that cannot be read, and tells the coordinator
 * which earlier step a refused call lacks.
 * @param port - The engine calls.
 * @param skill - The skill, without its plugin prefix.
 * @param event - The Skill call.
 * @param next - The core's guard and the tool.
 * @returns The refusal, or what the chain answers.
 */
export async function judgeDelegableSkill(port: EnginePort, skill: string, event: Frozen<Args<'tool.call'>>, next: ToolChain): Promise<EventResult<'tool.call'>> {
  const session = await readOwnSession(port)
  if (event.agentId || !delegableSkills.includes(skill) || !hasSkillStep(session, skill)) return next(event)
  // read site: delegation-skills.judgeDelegableSkill
  const delegated = await judgeLiveDelegated(port, session.issues, recordedParents('read'))
  if (delegated.kind === 'unreadable') {
    return { deny: markForAgent(`${skill} is the user's step, and whether this unit is delegated could not be read (${describeReadFailure(delegated.failure)}), so it is refused: retry; if it keeps failing, stop and tell the user.`) }
  }
  if (delegated.kind === 'no') {
    return { deny: markForAgent(`${skill} is the user's step: stop and ask the user to type /${skill}.`) }
  }
  const result = await next(event)
  if (!('deny' in result)) return result
  const position = (await port.readFlow({ form: 'session', fields: ['unit.position'] }))['unit.position']
  const current = position?.kind === 'found' ? position.value.current?.step : undefined
  const open = current ? Object.values(flowDefinitions.flows).flatMap(flow => flow.steps).find(step => step.id === current.id) : undefined
  // why: the coordinator is the one asked for a delegable step, so it is told which unit lacks which step, off the call's budget; the current step, unless it is the skill's own, is the earlier one that holds it back.
  if (current && open?.skill !== skill) {
    const step = { id: current.id, label: current.label, ...open?.skill ? { skill: open.skill } : {} }
    // why: started now, never deferred past the hook's answer, since the notice reads the unit through the noun on the hook's own engine calls.
    void settle(noticeStepOrder(port, skill, step)).then(sent => { if (!sent.isOk) logFailure(port, 'step order notice', sent) })
  }
  return result
}

