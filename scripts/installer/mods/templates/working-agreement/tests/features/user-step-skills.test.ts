import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { CommandRunResult } from 'claude-code'

import { noFlow } from '../support/builders'
import { callModTool, declareFlow, readFlowStatus, runFlowCommand, startSkill } from '../support/helpers'
import { createIssueGithub } from '../support/issue-github'
import { test } from '../support/kit'
import { createWorld, dispatchCommand, markSpawned, records, scopeFile, seedDelegation } from '../support/world'
import type { Options, World } from '../support/world'

const spec = {
  title: 'feat(mod): produced spec', kind: 'spec', triage: 'ready-for-agent', type: 'feat', priority: 'medium',
  sections: { 'Problem': 'It breaks.', 'Solution': 'Fix it.', 'Acceptance criteria': '- [ ] works' },
}

/**
 * Fails the read of a unit's declaration record, which every check of the session reads.
 * @param path - The path read.
 * @returns Whether the read fails.
 */
const unreadableRecord = (path: string): boolean => path.includes('/working-agreement/u/')

/**
 * Builds a Small feature on issue 1, which this session did not create, not ready yet, with the given skills started.
 * @param skills - The skills already started.
 * @returns The world's options.
 */
const smallFeatureOn1 = (skills: string[] = []): Options => ({
  session: { flow: 'small-feature', issues: [1], info: { 1: { title: 'feat', labels: [] } } }, unit: { skills }, issueLabels: { 1: [] },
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

/**
 * Delegates issue 1 to the coordinator coord, spawned as this session's unit.
 * @param world - The world.
 */
const delegate = (world: World): void => { seedDelegation(world, 'coord', [1], { spawned: [1] }) }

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

// group: Delegated units
// contract: in a delegated unit, Skill to-spec is refused for order before grilling, then runs and is recorded as delegated
test('a delegated unit\'s Skill to-spec waits for Grill, then runs as delegated', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, smallFeatureOn1())
  delegate(world)
  const early = await callSkill($, 'to-spec') ?? ''
  expect(early).toContain('Grill')
  expect(early).toContain('/flow skip grill <reason>')
  await startSkill($, 'grilling')
  expect(await callSkill($, 'to-spec')).toBeUndefined()
  await startSkill($, 'to-spec')
  expect(world.sessions.get('sid')?.units[0]?.delegated).toEqual(['/to-spec'])
})

// contract: in a delegated unit, Skill to-tickets is refused while Spec is not done, naming Spec
test('a delegated unit\'s Skill to-tickets waits for Spec', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, smallFeatureOn1(['grilling']))
  delegate(world)
  expect(await callSkill($, 'to-tickets')).toContain('Spec')
})

// contract: a delegated unit's Skill refused for order tells its coordinator, by a mod-written inform, which unit lacks which step
test('a delegated unit\'s refused Skill to-tickets tells its coordinator the unit lacks Spec', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, smallFeatureOn1(['grilling']))
  delegate(world)
  expect(await callSkill($, 'to-tickets')).toContain('Spec')
  await world.clock.settle()
  const mail = [...world.files.entries()].filter(([path]) => path.startsWith(`${records}/mail/coordinator-coord/new/`))
    .map(([, text]) => JSON.parse(text) as { kind: string; body: string })
  expect(mail).toContainEqual(expect.objectContaining({ kind: 'inform', body: expect.stringMatching(/#1 .*\/to-tickets.*Spec/) }))
})

for (const [flow, skill] of [['fix', 'triage'], ['large-feature', 'wayfinder']] as const) {
  // contract: in a delegated unit, Skill triage and Skill wayfinder are refused, naming the coordinator
  test(`a delegated unit's Skill ${skill} is refused, naming the coordinator`, async ($, on) => {
    const world = createWorld(on, { branch: 'feat' }, { session: { flow, issues: [1], info: { 1: { title: 'x', labels: [] } } }, issueLabels: { 1: [] } })
    delegate(world)
    expect(await callSkill($, skill)).toContain('coordinator')
  })
}

// group: Failure paths
// contract: with a delegation record that is really unreadable, Skill to-spec is refused, naming the failed read
test('Skill to-spec with an unreadable delegation record is refused, naming the read', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, smallFeatureOn1(['grilling']))
  world.files.set(scopeFile('aaa'), '{')
  markSpawned(world, [1])
  const deny = await callSkill($, 'to-spec') ?? ''
  expect(deny).toContain('delegated')
  expect(deny).toContain('delegation')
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
