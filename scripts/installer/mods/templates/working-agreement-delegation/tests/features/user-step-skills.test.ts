import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'
import type { Engine, Plugin } from 'claude-code/testing'

import { judgeUserStepSkill } from '../../.claude-plugin/types/working-agreement/hooks/core/user-step-guard'
import { markForAgent } from '../../.claude-plugin/types/working-agreement/hooks/domain/messages'
import { noFlow } from '../support/builders'
import { buildCorePort } from '../support/core-noun'
import { callModTool } from '../support/helpers'
import { test } from '../support/kit'
import { createWorld, markSpawned, records, scopeFile, seedDelegation } from '../support/world'
import type { Options, World } from '../support/world'

// why: a spawned unit's declaration carries this grant, which the delegation layer writes when the unit declares.
const granted = ['to-spec', 'to-tickets']

// why: it runs in its own environment, which gets this function's text alone.
/** A plugin outside the core that answers op 4's authorisation of the delegable skills as unfinished, as the core does once its hook ran past its budget. */
const unfinishedGrant: Plugin = { name: 'unfinished-grant', tier: 'prepend', register: on => {
  on('workingAgreement.step', (_$, e, next) => {
    if (e.form !== 'authorize') return next(e)
    return { value: { kind: 'unfinished', why: 'the step may have run, or may still be running (timeout)' } }
  })
} }

/**
 * Builds a Small feature on issue 1, which this session did not create, not ready yet, with the given skills started.
 * @param skills - The skills already started.
 * @param authorized - The steps the unit's declaration authorises, when it carries any.
 * @returns The world's options.
 */
const smallFeatureOn1 = (skills: string[] = [], authorized?: string[]): Options => ({
  session: { flow: 'small-feature', issues: [1], info: { 1: { title: 'feat', labels: [] } } }, unit: { skills, ...authorized ? { authorized } : {} }, issueLabels: { 1: [] },
})

/**
 * Builds a world whose Skill calls the core's own judge of a user step's skill answers beneath the layer, since the core's guard does not
 * run there.
 * @param on - The test's hook registrar.
 * @param options - The world's options.
 * @returns The world.
 */
function createJudgedWorld(on: On, options: Options): World {
  // why: it precedes the world, whose own hook on the event ends the chain.
  on('tool.call', { tool: 'Skill' }, async (_$, e, next) => {
    const refusal = await judgeUserStepSkill(buildCorePort(world), e.skill, e.agentId)
    return refusal === undefined ? next(e) : { deny: markForAgent(refusal) }
  })
  const world = createWorld(on, { branch: 'feat' }, options)
  return world
}

/**
 * Calls the Skill tool, from the main agent or a subagent.
 * @param $ - The test's engine.
 * @param skill - The skill's name.
 * @param agentId - The subagent that calls it, if any.
 * @returns What the call was denied with, if it was.
 */
const callSkill = async ($: Engine, skill: string, agentId?: string): Promise<string | undefined> =>
  (await $.tool.call({ tool: 'Skill', skill, ...(agentId ? { agentId } : {}) } as never)).deny

/**
 * Delegates issue 1 to the coordinator coord, spawned as this session's unit.
 * @param world - The world.
 */
const delegate = (world: World): void => { seedDelegation(world, 'coord', [1], { spawned: [1] }) }

// group: Delegated units
// contract: in a unit a live coordinator delegates, the layer passes Skill to-spec down to the core, whose refusal for order before Grill comes back whole
test('a delegated unit\'s Skill to-spec before Grill brings back the core\'s order refusal whole', async ($, on) => {
  const world = createJudgedWorld(on, smallFeatureOn1([], granted))
  delegate(world)
  const refusal = await judgeUserStepSkill(buildCorePort(world), 'to-spec', undefined) ?? ''
  expect(refusal).toContain('Grill')
  expect(await callSkill($, 'to-spec')).toContain(refusal)
})

// contract: a Skill to-spec the core lets through runs in a unit a live coordinator delegates, and is refused by the layer as the user's step once none does, whatever the unit's declaration authorises
test('a delegated unit\'s Skill to-spec after Grill runs, and is the user\'s step once no coordinator delegates the unit', async ($, on) => {
  const world = createJudgedWorld(on, smallFeatureOn1(['grilling'], granted))
  delegate(world)
  expect(await callSkill($, 'to-spec')).toBeUndefined()
  world.files.delete(scopeFile('coord'))
  expect(await callSkill($, 'to-spec')).toContain('ask the user to type /to-spec')
})

// contract: a delegated unit's Skill refused for order tells its coordinator, by a mod-written inform, which unit lacks which step
test('a delegated unit\'s refused Skill to-tickets tells its coordinator the unit lacks Spec', async ($, on) => {
  const world = createJudgedWorld(on, smallFeatureOn1(['grilling'], granted))
  delegate(world)
  expect(await callSkill($, 'to-tickets')).toContain('Spec')
  await world.clock.settle()
  const mail = [...world.files.entries()].filter(([path]) => path.startsWith(`${records}/mail/coordinator-coord/new/`))
    .map(([, text]) => JSON.parse(text) as { kind: string; body: string })
  expect(mail).toContainEqual(expect.objectContaining({ kind: 'inform', body: expect.stringMatching(/#1 .*\/to-tickets.*Spec/) }))
})

for (const [flow, skill] of [['fix', 'triage'], ['large-feature', 'wayfinder']] as const) {
  // contract: the core's refusal of Skill triage and Skill wayfinder as the user's step comes back to a delegated unit with the unit's own lines, which name the coordinator as the one to ask
  test(`a delegated unit's refused Skill ${skill} names the coordinator as the one to ask`, async ($, on) => {
    delegate(createJudgedWorld(on, { session: { flow, issues: [1], info: { 1: { title: 'x', labels: [] } } }, issueLabels: { 1: [] } }))
    const deny = await callSkill($, skill) ?? ''
    expect(deny).toContain(`ask the user to type /${skill}`)
    expect(deny).toContain('ask the coordinator for it with send')
  })
}

// contract: a spawned unit's own declaration records the authorisation of to-spec and to-tickets, on which the core lets its Skill to-spec run
test('a spawned unit\'s declaration authorises to-spec and to-tickets, and its Skill to-spec runs', async ($, on) => {
  // why: the core credits a skill started before the declaration to the unit it declares, so Grill is done and holds nothing back.
  const world = createJudgedWorld(on, { session: { ...noFlow, skills: ['grilling'] }, issueLabels: { 1: [] } })
  delegate(world)
  expect(await callSkill($, 'grilling')).toBeUndefined()
  expect((await callModTool($, 'declare_flow', { flow: 'small-feature', issues: [1] })).deny).toBeUndefined()
  expect(world.sessions.get('sid')?.units[0]?.authorized).toEqual(granted)
  expect(world.logs.filter(entry => entry.text.includes('delegable skills authorisation'))).toEqual([])
  expect(await callSkill($, 'to-spec')).toBeUndefined()
})

// contract: a spawned unit whose authorisation of to-spec and to-tickets may not have finished still gets its declaration's own reply, and why is logged
test('a spawned unit\'s declaration whose authorisation did not finish is answered as landed, and why is logged', { plugins: [unfinishedGrant] }, async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, issueLabels: { 1: [] } })
  delegate(world)
  const declared = await callModTool($, 'declare_flow', { flow: 'small-feature', issues: [1] })
  expect(declared.deny).toBeUndefined()
  expect(declared).toMatchObject({ isError: false, text: expect.stringContaining('Flow declared: Small feature') })
  expect(world.logs).toContainEqual({ text: expect.stringContaining('delegable skills authorisation failed: the step may have run, or may still be running (timeout)'), to: 'debug' })
})

// group: Failure paths
// contract: with a delegation record that is really unreadable, Skill to-spec is refused, naming the failed read
test('Skill to-spec with an unreadable delegation record is refused, naming the read', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, smallFeatureOn1(['grilling'], granted))
  world.files.set(scopeFile('aaa'), '{')
  markSpawned(world, [1])
  const deny = await callSkill($, 'to-spec') ?? ''
  expect(deny).toContain('delegated')
  expect(deny).toContain('delegation')
})

// contract: a spawned unit with no flow yet is told to declare one for a user step's skill, never to ask the user
test('a spawned unit with no flow has its Skill to-spec refused, naming declare_flow', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  seedDelegation(world, 'coord', [1])
  const deny = await callSkill($, 'to-spec') ?? ''
  expect(deny).toContain('declare_flow')
  expect(deny).not.toContain('ask the user')
})

// contract: a spawned unit's subagent with no flow yet is refused a user step's skill as its main agent is, told to declare first
test('a spawned unit\'s subagent with no flow has its Skill to-spec refused with the declare-first wording', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  seedDelegation(world, 'coord', [1])
  const deny = await callSkill($, 'to-spec', 'helper') ?? ''
  expect(deny).toContain('to-spec is a flow step and no flow is declared — classify the work per AGENTS.md (read the issue if there is one), call declare_flow, then run to-spec again.')
})
