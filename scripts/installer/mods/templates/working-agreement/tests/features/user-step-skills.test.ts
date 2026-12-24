import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { CommandRunResult } from 'claude-code'

import { noFlow } from '../support/builders'
import { callModTool, declareFlow, readFlowStatus, readPromptContext, runFlowCommand, startSkill } from '../support/helpers'
import { createIssueGithub } from '../support/issue-github'
import { test } from '../support/kit'
import { createWorld, dispatchCommand, root } from '../support/world'
import type { Options } from '../support/world'

const spec = {
  title: 'feat(mod): produced spec', kind: 'spec', triage: 'ready-for-agent', type: 'feat', priority: 'medium',
  sections: { 'Problem': 'It breaks.', 'Solution': 'Fix it.', 'Acceptance criteria': '- [ ] works' },
}

// why: a spawned unit's declaration carries this grant, which the delegation layer writes when the unit declares.
const granted = ['to-spec', 'to-tickets']

/**
 * Fails the read of a unit's declaration record, which every check of the session reads.
 * @param path - The path read.
 * @returns Whether the read fails.
 */
const unreadableRecord = (path: string): boolean => path.includes('/working-agreement/u/')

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
 * Types a slash command in the prompt box, as the user does.
 * @param $ - The test's engine.
 * @param command - The command's name, without its slash.
 * @param args - What follows the name.
 * @returns What the command answered.
 */
const typeCommand = ($: Engine, command: string, args = ''): Promise<CommandRunResult> =>
  dispatchCommand(() => $.command.run({ command, args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } }))

/**
 * Calls the Skill tool, from the main agent or a subagent.
 * @param $ - The test's engine.
 * @param skill - The skill's name.
 * @param agentId - The subagent that calls it, if any.
 * @returns What the call was denied with, if it was.
 */
const callSkill = async ($: Engine, skill: string, agentId?: string): Promise<string | undefined> =>
  (await $.tool.call({ tool: 'Skill', skill, ...(agentId ? { agentId } : {}) } as never)).deny

// group: Typed commands
// contract: a typed /to-spec while Grill is not done is answered at command.run with Grill and both ways forward, records no skip, and runs once Grill is skipped by the user
test('a typed /to-spec before Grill is answered with the step and both ways forward, then runs after /flow skip grill', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  await declareFlow($, 'small-feature')
  const refused = (await typeCommand($, 'to-spec')).text ?? ''
  expect(refused).toContain('Grill')
  expect(refused).toContain('/grilling')
  expect(refused).toContain('/flow skip grill <reason>')
  expect(await readFlowStatus($)).not.toContain('↷ Grill')
  expect((await runFlowCommand($, 'skip grill settled in the issue')).text).toContain('Skipped Grill')
  expect((await typeCommand($, 'to-spec')).text ?? '').not.toContain('/flow skip grill')
  expect(await readFlowStatus($)).toContain('↷ Grill')
  expect(await readFlowStatus($)).toContain('settled in the issue')
})

// contract: in a Large feature, a typed /to-tickets while Map is not done is refused, naming Map
test('a typed /to-tickets before Map is refused, naming Map', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  await declareFlow($, 'large-feature')
  const refused = (await typeCommand($, 'to-tickets')).text ?? ''
  expect(refused).toContain('Map')
  expect(refused).toContain('/wayfinder')
})

// group: The main agent's Skill call
// contract: the main agent's Skill call for to-spec, outside delegation, is refused with the user's /to-spec and no other route, and a spec create afterwards is still refused
test('the main agent\'s Skill to-spec is refused, asking the user to type /to-spec, and a spec create stays refused', async ($, on) => {
  const github = createIssueGithub()
  createWorld(on, { branch: 'feat' }, { session: noFlow, gh: github.gh })
  await declareFlow($, 'small-feature')
  await startSkill($, 'grilling')
  const deny = await callSkill($, 'to-spec') ?? ''
  expect(deny).toContain('/to-spec')
  expect(deny).toContain('ask the user to type /to-spec')
  expect(deny).not.toContain('coordinator')
  const created = await callModTool($, 'issue_create', spec)
  expect(created.deny ?? (created.isError ? created.text : '')).toContain('/to-spec')
})

// contract: a subagent's Skill call for a user step's skill is refused: a flow step runs in the main session
test('a subagent\'s Skill to-spec is refused', async ($, on) => {
  createWorld(on, { branch: 'feat' }, smallFeatureOn1(['grilling']))
  expect(await callSkill($, 'to-spec', 'helper')).toContain('main session')
})

// group: Units whose declaration authorises a user step
// contract: in a unit whose declaration authorises to-spec, the agent's Skill to-spec is refused for order before Grill, naming Grill and both ways forward, then runs, and its start is recorded in the unit's steps
test('an authorised unit\'s Skill to-spec waits for Grill, then runs and is recorded as a step', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, smallFeatureOn1([], granted))
  const early = await callSkill($, 'to-spec') ?? ''
  expect(early).toContain('Grill')
  expect(early).toContain('/flow skip grill <reason>')
  await startSkill($, 'grilling')
  expect(await callSkill($, 'to-spec')).toBeUndefined()
  await startSkill($, 'to-spec')
  expect(world.sessions.get('sid')?.units[0]?.steps).toEqual(['/to-spec'])
})

// contract: in a unit whose declaration authorises to-tickets, the agent's Skill to-tickets is refused while Spec is not done, naming Spec
test('an authorised unit\'s Skill to-tickets waits for Spec', async ($, on) => {
  createWorld(on, { branch: 'feat' }, smallFeatureOn1(['grilling'], granted))
  expect(await callSkill($, 'to-tickets')).toContain('Spec')
})

for (const [flow, skill] of [['fix', 'triage'], ['large-feature', 'wayfinder']] as const) {
  // contract: in a flow that runs the step, a unit whose declaration authorises no user step is refused Skill triage and Skill wayfinder as the user's step, told to ask the user to type it
  test(`an unauthorised unit's Skill ${skill} is refused, asking the user to type /${skill}`, async ($, on) => {
    createWorld(on, { branch: 'feat' }, { session: { flow, issues: [1], info: { 1: { title: 'x', labels: [] } } }, issueLabels: { 1: [] } })
    expect(await callSkill($, skill)).toContain(`ask the user to type /${skill}`)
  })
}

// contract: a unit past Grill whose declaration carries no authorisation is refused Skill to-spec as the user's step
test('a unit whose declaration carries no authorisation is refused Skill to-spec', async ($, on) => {
  createWorld(on, { branch: 'feat' }, smallFeatureOn1(['grilling']))
  expect(await callSkill($, 'to-spec')).toContain('ask the user to type /to-spec')
})

// contract: when the command.run guard's check throws, a typed /to-spec is answered with could not be checked
test('a typed /to-spec whose check throws is answered as not checked', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { ...smallFeatureOn1(['grilling']), failRead: unreadableRecord })
  expect((await typeCommand($, 'to-spec')).text).toContain('could not be checked')
})

// contract: a Skill to-spec whose check fails is refused, while a Skill grilling whose check fails passes on doubt
test('a failed check refuses Skill to-spec and passes Skill grilling', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { ...smallFeatureOn1(['grilling']), failRead: unreadableRecord })
  expect(await callSkill($, 'to-spec')).toBeDefined()
  expect(await callSkill($, 'grilling')).toBeUndefined()
})

// group: No declared flow
// contract: with no flow, grilling is free: the main agent's and a subagent's Skill call and a typed /grilling all run
test('with no flow, grilling runs for the main agent, a subagent and the user', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  expect(await callSkill($, 'grilling')).toBeUndefined()
  expect(await callSkill($, 'grilling', 'helper')).toBeUndefined()
  await startSkill($, 'grilling')
})

for (const skill of ['triage', 'to-spec', 'to-tickets', 'wayfinder']) {
  // contract: with no flow, an agent's Skill call for a user step's skill is the user's step, never a cue to declare a flow; the user types it freely
  test(`with no flow, the agent's Skill ${skill} is the user's step and the typed /${skill} runs`, async ($, on) => {
    createWorld(on, { branch: 'feat' }, { session: noFlow })
    const deny = await callSkill($, skill) ?? ''
    expect(deny).toContain(`is the user's step: stop and ask the user to type /${skill}`)
    expect(deny).not.toContain('declare_flow')
    expect(await callSkill($, skill, 'helper')).toContain('runs in the main session')
    expect((await typeCommand($, skill)).text ?? '').not.toMatch(/user's step|declare_flow|flow step/)
  })
}

for (const skill of ['diagnosing-bugs', 'generate-commit', 'create-pr']) {
  // contract: with no flow, a delivery skill's Skill call is refused, naming declare_flow: its step writes or records evidence for a unit
  test(`with no flow, the agent's Skill ${skill} is refused, naming declare_flow`, async ($, on) => {
    createWorld(on, { branch: 'feat' }, { session: noFlow })
    expect(await callSkill($, skill)).toContain('declare_flow')
  })
}

// contract: in a declared Small feature, a grilling start makes Grill done
test('in a Small feature, a grilling start makes Grill done', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  await declareFlow($, 'small-feature')
  await startSkill($, 'grilling')
  expect(await readFlowStatus($)).toContain('✓ Grill')
})

// contract: a grilling the main agent ran before any flow is credited to the Small feature declared after it
test('a grilling run before the declaration makes Grill done once Small feature is declared', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  expect(await callSkill($, 'grilling')).toBeUndefined()
  await startSkill($, 'grilling')
  await declareFlow($, 'small-feature')
  expect(await readFlowStatus($)).toContain('✓ Grill')
})

// contract: neither the no-flow prompt line nor declare_flow's description names grilling as a flow step
test('the no-flow prompt line and declare_flow\'s description do not list grilling', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  expect(await readPromptContext($)).not.toContain('grilling')
  expect(world.toolDescriptions.get('declare_flow')).not.toContain('grilling')
})
