import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { handleSkillPrompt } from '../../.claude-plugin/types/working-agreement/hooks/handlers/skill'
import { test } from '../support/kit'
import { coordinator, guarded, noFlow } from '../support/builders'
import { raceFlowWrite } from '../support/concurrent-write'
import { buildCorePort } from '../support/core-noun'
import { readRevision, runFlowCommand } from '../support/helpers'
import { branch, createScene } from '../support/retire'
import { coordinatorFile, createWorld, scopeFile } from '../support/world'
import type { World } from '../support/world'

/**
 * Starts a main-loop turn as a delivered mail starts one.
 * @param $ - The test's engine.
 * @returns Once the turn hooks ran.
 */
const startMailTurn = async ($: Engine): Promise<void> => {
  await $.turn.start({ text: 'mail 1 waiting', turnId: 't' })
}

/**
 * Ends the main-loop turn {@link startMailTurn} started.
 * @param $ - The test's engine.
 * @returns Once the turn hooks ran.
 */
const endMailTurn = async ($: Engine): Promise<void> => {
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 't' })
}

/**
 * Puts the core's own record of the raced skill's start beneath the layer, which the kit loads alone. Called before the world is built,
 * whose own hook on the event ends the chain.
 * @param on - The test's hook registrar.
 * @param readWorld - Gives the world once it is built.
 */
function recordRacedSkill(on: On, readWorld: () => World): void {
  on('skill.prompt', { skill: 'grilling' }, (_$, e, next) => handleSkillPrompt(buildCorePort(readWorld()), e, next))
}

// contract: inside a running mail turn, /flow status carries the coordinator's lines after the core's answer, and /flow delegate answers and writes the scope
test('/flow status and /flow delegate answer a coordinator during a running mail turn', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, ...guarded() })
  await startMailTurn($)
  const status = (await runFlowCommand($, 'status')).text
  expect(status).toStartWith('No flow declared (talk).')
  expect(status).toContain('Coordinator:')
  expect((await runFlowCommand($, 'delegate #4')).text).toContain('Delegating #4')
  expect(JSON.parse(world.files.get(scopeFile('sid')) ?? '{}')).toMatchObject({ issues: [4] })
  await endMailTurn($)
})

// contract: /flow coordinate, which changes the session's own role, typed in a turn the layer saw start, is refused, marked display-only, and names why
test('/flow coordinate typed mid-turn is refused and names why', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  await startMailTurn($)
  const { text, isTextDisplayOnly } = await runFlowCommand($, 'coordinate')
  expect(text).toContain("/flow coordinate changes this session's own flow, step or role")
  expect(text).toContain('Run it again once the turn ends.')
  expect(isTextDisplayOnly).toBe(true)
  await endMailTurn($)
})

// contract: the layer marks /flow report display-only mid-turn and keeps the core's mark on the /flow status it adds the coordinator's lines to; the answer of /flow delegate is not marked, nor an origin refusal addressed to the agent that typed it
test('/flow report and a coordinator\'s /flow status typed mid-turn are display-only, and /flow delegate is not', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: coordinator, ...guarded() })
  await startMailTurn($)
  expect((await runFlowCommand($, 'report')).isTextDisplayOnly).toBe(true)
  const status = await runFlowCommand($, 'status')
  expect(status.text).toContain('Coordinator:')
  expect(status.isTextDisplayOnly).toBe(true)
  const delegated = await runFlowCommand($, 'delegate #4')
  expect(delegated.text).toContain('Delegating #4')
  expect(delegated.isTextDisplayOnly).toBeUndefined()
  const refused = await runFlowCommand($, 'delegate #4', { kind: 'model' } as never)
  expect(refused.text).toContain("/flow delegate is the user's to run at the local terminal")
  expect(refused.isTextDisplayOnly).toBeUndefined()
  await endMailTurn($)
})

// group: Concurrent writes
// contract: /flow delegate run mid-turn beside the core's record of a started skill writes its scope, and the session record keeps the skill
test('/flow delegate mid-turn keeps its scope and a concurrent write of the core', async ($, on) => {
  recordRacedSkill(on, () => world)
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, ...guarded() })
  expect((await raceFlowWrite($, world, 'delegate #4', 'mid-turn')).text).toContain('Delegating #4')
  expect(JSON.parse(world.files.get(scopeFile('sid')) ?? '{}')).toMatchObject({ issues: [4] })
})

// contract: /flow delegate triage run mid-turn beside the core's record of a started skill writes the hand-over, and the session record keeps the skill
test('/flow delegate triage mid-turn keeps its hand-over and a concurrent write of the core', async ($, on) => {
  recordRacedSkill(on, () => world)
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, ...guarded() })
  await raceFlowWrite($, world, 'delegate triage #3', 'mid-turn')
  expect(JSON.parse(world.files.get(scopeFile('sid')) ?? '{}')).toMatchObject({ issues: [3], triage: [3] })
})

// contract: /flow coordinate run at its refusal boundary, as the turn ends, beside the core's record of a started skill writes the role record, and the session record keeps the skill
test('/flow coordinate at the turn end keeps its role and a concurrent write of the core', async ($, on) => {
  recordRacedSkill(on, () => world)
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  expect((await raceFlowWrite($, world, 'coordinate', 'turn-end')).text).toContain('Coordinator:')
  expect(JSON.parse(world.files.get(coordinatorFile(world.chat.id)) ?? '{}')).toEqual({ v: 1, sessionId: world.chat.id })
})

// contract: /flow retire run mid-turn beside the core's record of a started skill retires the unit, and the session record keeps the skill
test('/flow retire mid-turn retires the unit and keeps a concurrent write of the core', async ($, on) => {
  recordRacedSkill(on, () => scene.world)
  const scene = await createScene(on)
  expect((await raceFlowWrite($, scene.world, 'retire 12 u1', 'mid-turn')).text).toContain('Retired #12\'s unit')
  expect(await readRevision(scene.world, branch)).toBe('')
})
