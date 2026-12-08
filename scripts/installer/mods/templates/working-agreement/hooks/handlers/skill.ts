import type { Args, EventResult, Frozen, Next } from 'claude-code'

import { recordDelegatedStep } from '../core/delegation-write'
import type { EnginePort } from '../core/engine-port'
import { clearFault, raiseFault } from '../core/fault-registry'
import { refreshView } from '../core/pane-view'
import { updateUnits } from '../core/branch-units'
import { readSession, updateSession } from '../core/session-records'
import { withRecordLock } from '../core/session-memory'
import { mergeUnique } from '../domain/records'
import { delegableSkills } from '../domain/step-guards'
import { describeReadFailure } from '../domain/read-direction'
import { settle } from '../lib/result'

/** The fault key of a skill step whose delegation could not be read. */
const delegatedStepFault = 'delegated-step'


/**
 * Records a started skill for the turn and for the unit; before a flow is declared, the session keeps it until the declaration credits it to the unit.
 * Only a skill the installer put in the user's skills counts: one a plugin, a server or the repository supplies under the same name proves no step.
 *
 * @param port - The engine calls.
 * @param event - The skill's prompt.
 * @param next - The rest of the chain.
 * @returns What the chain answers.
 */
export async function handleSkillPrompt(port: EnginePort, event: Frozen<Args<'skill.prompt'>>, next: Next<'skill.prompt'>): Promise<EventResult<'skill.prompt'>> {
  if (event.source !== 'userSettings' || event.pluginName !== undefined) return next(event)
  const name = event.skill
  const hasFlow = await withRecordLock(async () => {
    const session = await readSession(port)
    if (!session.flow) {
      await updateSession(port, current => current.flow || current.skills?.includes(name) ? null : { ...current, skills: mergeUnique(current.skills ?? [], [name]) })
      return false
    }
    await updateUnits(port, session, unit => ({ ...unit, skills: mergeUnique(unit.skills, [name]) }))
    return true
  })
  if (!hasFlow) return next(event)
  if (delegableSkills.includes(name)) {
    // read site: skill.handleSkillPrompt
    const recorded = await settle(recordDelegatedStep(port, `/${name}`, true))
    // why: a throw is a failed write that may have landed, so only an unreadable judgement, which wrote nothing, says it was not recorded.
    const fault = !recorded.isOk ? { cause: recorded.error, outcome: 'may have been recorded', check: '; check /flow status' } : recorded.value.kind === 'unreadable'
      ? { cause: `whether this unit is delegated could not be read: ${describeReadFailure(recorded.value.failure)}`, outcome: 'was not recorded', check: '' } : null
    // why: a skill has no reply of its own, so a step whose record is unknown is named on the pane until a later skill step is judged.
    if (fault === null) clearFault(delegatedStepFault)
    else raiseFault(delegatedStepFault, { kind: 'delegation-fault', cause: fault.cause, text: `/${name} ${fault.outcome} as delegated: ${fault.cause}${fault.check}` })
  }
  await refreshView(port, { isQuiet: true })
  return next(event)
}
