import { expect } from 'claude-code/testing'

import { approvalCommand, buildChanged, buildParentGraph, diagnosed, diagnosisComment, fixed, verifyFile } from '../support/builders'
import { callModTool, endTurn, inside, readPromptContext, runFlowCommand } from '../support/helpers'
import { test } from '../support/kit'
import { parChild } from '../support/parallel-worktrees'
import { createTestPort, createWorld, markSpawned, scopeFile, seedDelegation } from '../support/world'
import type { Options, World } from '../support/world'

const stop = 'stop and tell the user'
const goOn = 'valid whether or not this unit is delegated'

const unit = { session: { flow: 'fix', issues: [1], info: { 1: { title: 'bug', labels: ['ready-for-agent'], comments: [diagnosisComment] } } }, herdrEnv: inside,
  issueLabels: { 1: ['ready-for-agent'] }, comments: { 1: [diagnosisComment] } } satisfies Options
const verifySkipped = { step: 'verify', reason: 'covered separately' }

/**
 * Leaves delegation unreadable for the unit of issue `issue`: a bad scope file and no covering scope.
 * @param world - The world.
 * @param issue - The unit's issue.
 */
const unreadable = (world: World, issue = 1): void => {
  world.files.set(scopeFile('aaa'), '{')
  markSpawned(world, [issue])
}

/**
 * Names the unit's current step as op 1 answers it to the layer, which composes its lines from that answer.
 * @param world - The world.
 * @returns The step's label, or undefined when the position names none.
 */
async function readStep(world: World): Promise<string | undefined> {
  const position = (await createTestPort(world).readFlow({ form: 'session', fields: ['unit.position'] }))['unit.position']
  return position?.kind === 'found' ? position.value.current?.step.label : undefined
}

// contract: with delegation unreadable, a step whose action does not depend on it, such as Code, carries the go-on note and never the stop
test('an unreadable delegation at Code carries the go-on note without the stop', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { ...unit, unit: { skills: ['diagnosing-bugs'], ...diagnosed } })
  unreadable(world)
  const context = await readPromptContext($)
  expect(await readStep(world)).toBe('Code')
  expect(context).toContain('whether this unit is delegated is unknown')
  expect(context).toContain(goOn)
  expect(context).not.toContain(stop)
})

// contract: with delegation unreadable, the PR step is the stop, which replaces the flow line's next action to open the PR, and carries no go-on note
test('an unreadable delegation at PR is the stop, with no go-on note', async ($, on) => {
  const world = createWorld(on, { branch: 'feat', ahead: 9 }, { ...unit, unit: { skills: ['diagnosing-bugs', 'generate-commit'], skips: [verifySkipped], ...fixed } })
  unreadable(world)
  const context = await readPromptContext($)
  expect(await readStep(world)).toBe('PR')
  expect(context).toContain(stop)
  expect(context).toContain('this replaces the flow line\'s next action')
  expect(context).not.toContain(goOn)
})

// contract: with the delegation readable, the PR step adds no superseding line and no stop: the delegated unit gets only its standing lines
test('a readable delegation at PR adds no superseding line and no stop', async ($, on) => {
  const world = createWorld(on, { branch: 'feat', ahead: 9 }, { ...unit, unit: { skills: ['diagnosing-bugs', 'generate-commit'], skips: [verifySkipped], ...fixed } })
  seedDelegation(world, 'coord', [1], { spawned: [1] })
  const context = await readPromptContext($)
  expect(await readStep(world)).toBe('PR')
  expect(context).toContain('This unit is delegated')
  expect(context).not.toContain('the next action is instead')
  expect(context).not.toContain(stop)
})

// contract: guard: with delegation unreadable, the Commit step is the stop, with no go-on note
test('an unreadable delegation at Commit is the stop, with no go-on note', async ($, on) => {
  const world = createWorld(on, { branch: 'feat', ahead: 8, isDirty: true }, { ...unit, unit: { skills: ['diagnosing-bugs', 'generate-commit'], skips: [verifySkipped], ...fixed } })
  unreadable(world)
  const context = await readPromptContext($)
  expect(await readStep(world)).toBe('Commit')
  expect(context).toContain(stop)
  expect(context).not.toContain(goOn)
})

// contract: guard: with delegation unreadable, the Integrate step is the stop, with no go-on note
test('an unreadable delegation at Integrate is the stop, with no go-on note', async ($, on) => {
  const world = createWorld(on, { branch: 'a', graph: buildParentGraph(), worktrees: { '/repo': { branch: 'a' }, '/par': { branch: 'par' } } }, parChild())
  unreadable(world, 1)
  const context = await readPromptContext($)
  expect(await readStep(world)).toBe('Integrate')
  expect(context).toContain(stop)
  expect(context).not.toContain(goOn)
})

// contract: with delegation unreadable, the Verify approval wait names the approval command and the stop, with no go-on note
test('an unreadable delegation at the Verify approval wait names the approval command and the stop', async ($, on) => {
  unreadable(createWorld(on, buildChanged(), { ...unit, verifyFile, unit: { skills: ['diagnosing-bugs'], ...fixed } }))
  await $.tool.call({ tool: 'mcp__working-agreement__verify' })
  await endTurn($)
  const context = await readPromptContext($)
  expect(context).toContain(approvalCommand())
  expect(context).toContain(stop)
  expect(context).not.toContain(goOn)
})

// contract: declare_flow with delegation unreadable at a non-stop step gives a next action carrying the go-on note and not the stop
test('declare_flow with an unreadable delegation carries the go-on note in its next action', async ($, on) => {
  // why: a declaration is refused while a scope file cannot be read, so the unknown here is a covering scope whose coordinator has unknown liveness.
  seedDelegation(createWorld(on, { branch: 'feat' }, { ...unit, session: { flow: null, issues: [], info: {} } }), 'coord', [1], { host: null })
  const reply = (await callModTool($, 'declare_flow', { flow: 'fix', issues: [1] })).text
  expect(reply).toContain('Flow declared')
  const next = reply.slice(reply.indexOf('current step:'))
  expect(next).toContain(goOn)
  // why: Diagnose's own text tells the agent to stop and tell the user about a missing red, so only the stop's retry clause names the unknown delegation's stop.
  expect(next).not.toContain('retry; if it keeps failing, stop and tell the user')
})

// contract: a handoff with delegation unreadable at a non-stop step carries the go-on note in its skill text and not the stop
test('a handoff with an unreadable delegation carries the go-on note', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { ...unit, unit: { skills: ['diagnosing-bugs'], ...diagnosed } })
  unreadable(world)
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  // why: the core's /handoff arguments carry the user's path, and the delegation layer adds its lines as the skill's text is built, which a hook's $ never raises.
  const { text } = await $.skill.prompt({ skill: 'handoff', text: world.commandArgs.join('\n'), source: 'userSettings' })
  expect(text).toContain(goOn)
  expect(text).not.toContain(stop)
})
