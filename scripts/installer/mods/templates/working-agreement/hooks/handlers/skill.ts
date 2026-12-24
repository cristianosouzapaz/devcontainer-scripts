import type { Args, EventResult, Frozen, Next } from 'claude-code'

import type { EnginePort } from '../core/engine-port'
import { refreshView } from '../core/pane-view'
import { updateUnits } from '../core/branch-units'
import { ponytailSkill } from '../core/ponytail-gate'
import { readSession, updateSession } from '../core/session-records'
import { withRecordLock } from '../core/session-memory'
import { mergeUnique } from '../domain/records'
import { isUserStepSkill } from '../domain/step-guards'
import { clearFault, raiseFault } from '../core/fault-registry'
import { stepFault } from '../core/user-steps'
import { settle } from '../lib/result'

/**
 * Records a started skill for the turn and for the unit; before a flow is declared, the session keeps it until the declaration credits it to the unit.
 * Only a skill the installer put in the user's skills counts: one a plugin, a server or the repository supplies under the same name proves no step.
 * Ponytail is never recorded: the write guard reads it from the writing loop's context.
 *
 * @param port - The engine calls.
 * @param event - The skill's prompt.
 * @param next - The rest of the chain.
 * @returns What the chain answers.
 */
export async function handleSkillPrompt(port: EnginePort, event: Frozen<Args<'skill.prompt'>>, next: Next<'skill.prompt'>): Promise<EventResult<'skill.prompt'>> {
  // why: ponytail counts only while its text is in the writing loop's context, so no unit-scoped record of it exists to go stale.
  if (event.source !== 'userSettings' || event.pluginName !== undefined || event.skill === ponytailSkill) return next(event)
  const name = event.skill
  // why: a user step's skill that reached its prompt passed the Skill guard, so it is the user's or authorised, and its run is a step taken.
  const step = isUserStepSkill(name) ? `/${name}` : null
  const hasFlow = await withRecordLock(async () => {
    const session = await readSession(port)
    if (!session.flow) {
      await updateSession(port, current => current.flow || current.skills?.includes(name) ? null : { ...current, skills: mergeUnique(current.skills ?? [], [name]) })
      return false
    }
    const written = await settle(updateUnits(port, session, unit => ({ ...unit, skills: mergeUnique(unit.skills, [name]), ...step ? { steps: mergeUnique(unit.steps ?? [], [step]) } : {} })))
    // why: a skill has no reply of its own, so a step whose write failed, which may have landed, is named on the pane until a later step write succeeds.
    if (step && written.isOk) clearFault(stepFault)
    if (step && !written.isOk) raiseFault(stepFault, { kind: 'process-write', cause: written.error, text: `${step} may have been recorded as a step: ${written.error}; check /flow status` })
    if (!written.isOk) throw new Error(written.error)
    return true
  })
  if (!hasFlow) return next(event)
  await refreshView(port, { isQuiet: true })
  return next(event)
}
