import { expect } from 'claude-code/testing'

import { diagnoseRuns, diagnosisComment } from '../support/builders'
import { readFlowStatus, runFlowCommand, startSession, startSkill } from '../support/helpers'
import { test } from '../support/kit'
import { createWorld, seedDelegation } from '../support/world'
import { tickMs } from '../../hooks/core/timing'

// contract: a diagnosis approval reads no delegation for its step record, so with a declared sub-issue's native parent unreadable it is still in the unit's steps
test('the diagnosis approval in a unit whose delegation cannot be read is in the unit\'s steps', async ($, on) => {
  const world = createWorld(on, { branch: 'fix' }, {
    session: { flow: 'fix', issues: [1, 11], info: { 1: { title: 'bug', labels: ['ready-for-agent'] }, 11: { title: 'sub', labels: [] } } },
    unit: { runs: [diagnoseRuns[0]!] }, comments: { 1: [diagnosisComment] }, issueLabels: { 1: ['ready-for-agent'] },
    gh: args => args.some(arg => arg.includes('{number parent{')) ? { exitCode: 1, stderr: 'HTTP 502' } : undefined,
  })
  seedDelegation(world, 'coord', [1], { spawned: [1, 3, 7] })
  const reply = (await runFlowCommand($, `approve ${diagnosisComment.url}`)).text
  expect(reply).toContain('Diagnosis approved')
  expect(reply).not.toContain('not recorded')
  expect(world.sessions.get('sid')?.units[0]?.steps).toEqual(['/flow approve'])
})

// contract: a unit record still carrying the old delegated key reads as valid, and a step taken then goes to its steps
test('a unit record carrying the old delegated key reads as valid, and its next /flow approve is in its steps', async ($, on) => {
  const world = createWorld(on, { branch: 'fix' }, {
    session: { flow: 'fix', info: { 1: { title: 'bug', labels: ['ready-for-agent'] } } },
    unit: { runs: [diagnoseRuns[0]!], delegated: ['/flow approve'] } as never, comments: { 1: [diagnosisComment] }, issueLabels: { 1: ['ready-for-agent'] },
  })
  expect((await runFlowCommand($, `approve ${diagnosisComment.url}`)).text).toContain('Diagnosis approved')
  expect(world.sessions.get('sid')?.units[0]?.steps).toEqual(['/flow approve'])
})

// contract: an authorised /to-spec run reads no delegation for its step record, so with a declared sub-issue's native parent unreadable it is in the unit's steps and no fault shows
test('an authorised /to-spec in a unit whose delegation cannot be read is in the unit\'s steps, with no fault', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, {
    session: { flow: 'small-feature', issues: [1, 11], info: { 1: { title: 'a', labels: ['ready-for-agent'] }, 11: { title: 'sub', labels: [] } } },
    gh: args => args.some(arg => arg.includes('{number parent{')) ? { exitCode: 1, stderr: 'HTTP 502' } : undefined,
  })
  seedDelegation(world, 'coord', [1], { spawned: [1, 3, 7] })
  await startSkill($, 'to-spec')
  expect(world.sessions.get('sid')?.units[0]?.steps).toEqual(['/to-spec'])
  expect(await readFlowStatus($)).not.toContain('as a step')
})

// contract: an undelegated unit's /to-spec whose step write fails, which may have landed, names the step and the cause on the pane under a process fault, cleared by the next step write
test('an undelegated unit\'s /to-spec whose steps write fails shows it as a step with its cause', async ($, on) => {
  const failing = { isOn: true }
  createWorld(on, { branch: 'feat' }, {
    session: { flow: 'small-feature', issues: [1], info: { 1: { title: 'a', labels: ['ready-for-agent'] } } },
    missSessionWrite: value => failing.isOn && value.units.some(unit => unit.steps?.includes('/to-spec')),
  })
  await startSkill($, 'to-spec').catch(() => undefined)
  const status = await readFlowStatus($)
  expect(status).toMatch(/\/to-spec [^\n]* as a step: /)
  expect(status).toContain('check /flow status')
  failing.isOn = false
  await startSkill($, 'to-spec')
  expect(await readFlowStatus($)).not.toContain('as a step')
})

// contract: at each of its ticks the issue sync records on an issue of the unit the native parent GitHub answers then, so a parent changed on GitHub is on the session record after the next tick, with no tool call between
test('the issue sync records the native parent GitHub answers at each tick, with no tool call between', async ($, on) => {
  const parents: Record<number, number> = { 11: 9 }
  const world = createWorld(on, { branch: 'feat' }, { parents, session: { flow: 'small-feature', issues: [1, 11],
    info: { 1: { title: 'a', labels: ['ready-for-agent'] }, 11: { title: 'sub', labels: [] } } } })
  await startSession($)
  await world.clock.advance(2 * tickMs)
  await world.clock.settle()
  expect(world.sessions.get('sid')?.info[11]).toMatchObject({ parent: 9 })
  parents[11] = 1
  await world.clock.advance(2 * tickMs)
  await world.clock.settle()
  expect(world.sessions.get('sid')?.info[11]).toMatchObject({ parent: 1 })
})
