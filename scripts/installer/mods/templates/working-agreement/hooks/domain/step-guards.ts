import type { Judgement } from '../lib/read'
import { flowDefinitions, findFlow } from './flow-definitions'
import { describeReadFailure } from './read-direction'
import type { Session, Unit } from './records'
import { isIssueStepDone } from './step-states'
import type { IssueStepId, StepState } from './step-states'

/** A producing create: the flow it produces for, the step it belongs to, that step's skill and the issue kind it creates. */
export interface ProducingKind { flow: string; step: IssueStepId; skill: string; kind: string }

/** An issue as a write leaves it: whether it is new, its number when it exists, and its triage, parent and labels after the write. */
interface WriteResult { isNew: boolean; number?: number; triage: string | undefined; parent: number | null; labels: string[] }

/** A write a step guard judges: the tool, the issue as the write leaves it, and what the write itself asks for. */
export interface StepWrite { tool: 'issue_create' | 'issue_edit'; kind: string | undefined; result: WriteResult; setsTriage: string | undefined; addsLabels: string[] }

/** A step whose skill a write needs, by the step's label and its skill. */
export interface NeededStep { label: string; skill: string }

// why: a step the user runs is the one marked as a human step; grilling and diagnosing-bugs are the agent's own and stay free.
const userSteps = Object.values(flowDefinitions.flows).flatMap(flow => flow.steps).filter(step => step.isHuman && step.skill)
/** The skills of the user's flow steps. */
export const userStepSkills = [...new Set(userSteps.map(step => step.skill ?? ''))]
// why: under delegation the coordinator may have a unit run only these user-step skills; the others stay the user's.
/** The user-step skills a delegated unit runs itself, when its coordinator asks. */
export const delegableSkills = ['to-spec', 'to-tickets']
const readyLabels = ['ready-for-agent', 'ready-for-human']

/**
 * Tells whether a skill is a user step's.
 * @param skill - The skill's name, with or without its plugin prefix.
 * @returns Whether it is.
 */
export const isUserStepSkill = (skill: string): boolean => userStepSkills.includes(skill.split(':').pop() ?? '')

/**
 * Finds the earlier required step that holds back a user step's skill: the first step before it that is neither done nor skipped.
 * @param states - The unit's step states.
 * @param skill - The user step's skill.
 * @returns That step's state, or undefined when the flow has no such step or none holds it back.
 */
export function findOpenStep(states: StepState[], skill: string): StepState | undefined {
  const index = states.findIndex(state => state.step.skill === skill)
  return index < 0 ? undefined : states.slice(0, index).find(state => !state.step.isOptional && state.state !== 'done' && state.state !== 'skipped')
}

/**
 * Names the earlier required step that holds back a user step's skill: the first step before it that is neither done nor skipped; an
 * optional step never holds one back.
 * @param states - The unit's step states.
 * @param skill - The user step's skill.
 * @returns The refusal naming that step and both ways forward, or undefined when the flow has no such step or none holds it back.
 */
export function judgeStepOrder(states: StepState[], skill: string): string | undefined {
  const open = findOpenStep(states, skill)
  if (!open) return undefined
  const run = open.step.skill ? `run /${open.step.skill}` : `finish ${open.step.label}`
  return `/${skill} waits for ${open.step.label}, which is not done: ${run}, or /flow skip ${open.step.id} <reason>`
}

/**
 * Tells whether a session's declared flow runs a skill's step, which only then judges the skill.
 * @param session - The session.
 * @param skill - The skill.
 * @returns Whether it does.
 */
export const hasSkillStep = (session: Pick<Session, 'flow'>, skill: string): boolean => !!findFlow(session.flow)?.steps.some(step => step.skill === skill)

/**
 * Names the producing create an issue_create is, in a produced flow with no issue declared: the spec of a Small feature, the bug of a Fix,
 * the map of a Large feature.
 * @param flow - The declared flow's id.
 * @param issues - The declared issues.
 * @param kind - The create's kind.
 * @param labels - The create's other labels.
 * @returns The producing kind, or undefined for any other create.
 */
export function findProducingKind(flow: string | null, issues: number[], kind: string | undefined, labels: string[]): ProducingKind | undefined {
  if (issues.length || !flow) return undefined
  if (flow === 'small-feature' && kind === 'spec') return { flow, step: 'spec', skill: 'to-spec', kind: 'spec' }
  if (flow === 'fix' && kind === 'bug') return { flow, step: 'triage', skill: 'triage', kind: 'bug' }
  if (flow === 'large-feature' && labels.includes('wayfinder:map')) return { flow, step: 'map', skill: 'wayfinder', kind: 'map' }
  return undefined
}

/**
 * Names the step whose skill a write needs and has not recorded, in a produced flow: the producing create, the edit that completes Spec,
 * Triage or Map on a declared issue, and any write that leaves a ticket ready under the declared issues or their native parents while
 * Tickets is not done; a step already done never refuses.
 * @param session - The session, its flow and its declared issues with their facts.
 * @param unit - The unit's skills and created issues.
 * @param write - The write as it leaves the issue.
 * @returns The needed step, or undefined when the write may go ahead.
 */
export function findNeededStep(session: Pick<Session, 'flow' | 'issues' | 'info'>, unit: Pick<Unit, 'skills' | 'created'>, write: StepWrite): NeededStep | undefined {
  const { flow } = session
  const needs = (label: string, skill: string): NeededStep | undefined => unit.skills.includes(skill) ? undefined : { label, skill }
  const producing = write.tool === 'issue_create' ? findProducingKind(flow, session.issues, write.kind, write.result.labels) : undefined
  if (producing) return needs(findFlow(flow)?.steps.find(step => step.id === producing.step)?.label ?? producing.step, producing.skill)
  const isDeclared = write.result.number !== undefined && session.issues.includes(write.result.number)
  if (write.tool === 'issue_edit' && isDeclared) {
    if (flow === 'small-feature' && write.setsTriage === 'ready-for-agent' && !isIssueStepDone('spec', session, unit)) return needs('Spec', 'to-spec')
    if (flow === 'fix' && write.setsTriage && readyLabels.includes(write.setsTriage) && !isIssueStepDone('triage', session, unit)) return needs('Triage', 'triage')
    if (flow === 'large-feature' && write.addsLabels.includes('wayfinder:map') && !isIssueStepDone('map', session, unit)) return needs('Map', 'wayfinder')
  }
  if ((flow !== 'small-feature' && flow !== 'large-feature') || isDeclared || isIssueStepDone('tickets', session, unit)) return undefined
  const created = new Set((unit.created ?? []).flatMap(entry => entry.number === undefined ? [] : [entry.number]))
  const isOwn = write.result.isNew || (write.result.number !== undefined && created.has(write.result.number))
  const parents = new Set(session.issues.flatMap(number => {
    const info = session.info[number]
    return [number, ...info && 'parent' in info && typeof info.parent === 'number' ? [info.parent] : []]
  }))
  const isTicket = write.result.triage === 'ready-for-agent' && write.result.parent !== null && parents.has(write.result.parent)
    && !write.result.labels.some(label => label.startsWith('wayfinder:'))
  return isOwn && isTicket ? needs('Tickets', 'to-tickets') : undefined
}

/**
 * Words a write a step guard refuses, by who may start the step's skill: the user, the coordinator, or nobody known while the delegation
 * is unreadable.
 * @param needed - The step and its skill.
 * @param delegated - Whether a live coordinator delegates the unit, or the read that left it unknown.
 * @returns The refusal.
 */
export function describeNeededStep(needed: NeededStep, delegated: Judgement): string {
  const lead = `${needed.label} is not done and its skill ${needed.skill} has not run in this unit, so this write is refused`
  if (delegated.kind === 'unreadable') return `${lead}; whether this unit is delegated could not be read: ${describeReadFailure(delegated.failure)}`
  return delegated.kind === 'yes' ? `${lead}: ask your coordinator for /${needed.skill}, then write it inside that skill`
    : `${lead}: stop and tell the user, who types /${needed.skill}; write it inside that skill`
}

/**
 * Judges a Skill call for a user step's skill in a session whose flow runs that step: a subagent never runs one; a unit not delegated
 * leaves it to the user; a delegated unit runs to-spec and to-tickets in order and leaves triage and wayfinder to its coordinator; a
 * delegation that cannot be read refuses it.
 * @param skill - The skill.
 * @param agentId - The subagent that calls it, if any.
 * @param delegated - Whether a live coordinator delegates the unit, or the read that left it unknown.
 * @param states - The unit's step states.
 * @returns The refusal, or undefined when the call may run.
 */
export function judgeSkillCall(skill: string, agentId: string | undefined, delegated: Judgement, states: StepState[]): string | undefined {
  if (agentId) return `${skill} is a flow step, which runs in the main session, never in a subagent: return to the main session and leave it to the flow.`
  if (delegated.kind === 'unreadable') return `${skill} is the user's step, and whether this unit is delegated could not be read (${describeReadFailure(delegated.failure)}), so it is refused: retry; if it keeps failing, stop and tell the user.`
  if (delegated.kind === 'no') return `${skill} is the user's step: stop and ask the user to type /${skill}.`
  if (!delegableSkills.includes(skill)) return `${skill} is the user's step even under delegation: ask your coordinator, who leaves it to the user.`
  const order = judgeStepOrder(states, skill)
  return order ? `${order}; ask your coordinator if this unit lacks it.` : undefined
}
