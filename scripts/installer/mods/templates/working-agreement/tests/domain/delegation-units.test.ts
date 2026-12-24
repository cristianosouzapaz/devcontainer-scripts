import { expect } from 'claude-code/testing'

import { approvalCommand, diagnoseRuns, diagnosisComment, noFlow, verifyFile, smallFeatureOn1 } from '../support/builders'
import { callModTool, readFlowStatus, runFlowCommand, startSkill } from '../support/helpers'
import { test } from '../support/kit'
import { buildScope, configBlob, createWorld, markSpawned, records, scopeFile, seedDelegation } from '../support/world'

/** A scope file that delegates issue 1 to the coordinator session coord. */
const unitScope = buildScope('coord', [1])

// contract: the user's /to-spec and /flow skip taken in a delegated unit are each in the unit's steps, in the order taken, and the skip is answered
test('the user\'s steps taken in a delegated unit are in its steps, in order', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, smallFeatureOn1(['ready-for-agent']))
  seedDelegation(world, 'coord', [1], { spawned: [1, 3, 7] })
  await startSkill($, 'to-spec')
  expect((await runFlowCommand($, 'skip PR delivered elsewhere')).text).toContain('Skipped PR')
  expect(world.sessions.get('sid')?.units[0]?.steps).toEqual(['/to-spec', '/flow skip pr'])
})

// contract: the step list the core's declare_flow answers hands the commit commands to the user and tells the agent never to commit or push
test('declare_flow\'s step list hands the commit commands to the user', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  const { text } = await callModTool($, 'declare_flow', { flow: 'fix', issues: [3] })
  expect(text).toContain('never commit or push yourself')
})

for (const source of ['projectSettings', 'plugin', 'built-in'] as const) {
  test(`a ${source} skill named like a flow skill proves no step and records no step`, async ($, on) => {
    const world = createWorld(on, { branch: 'feat' }, smallFeatureOn1([]))
    seedDelegation(world, 'coord', [1], { spawned: [1, 3, 7] })
    await startSkill($, 'to-spec', source)
    expect(world.sessions.get('sid')?.units[0]?.skills).not.toContain('to-spec')
    expect(world.sessions.get('sid')?.units[0]?.steps).toBeUndefined()
  })
}

test('the diagnosis approval in a delegated unit is in its steps', async ($, on) => {
  const world = createWorld(on, { branch: 'fix' }, {
    session: { flow: 'fix', info: { 1: { title: 'bug', labels: ['ready-for-agent'] } } },
    unit: { runs: [diagnoseRuns[0]!] }, comments: { 1: [diagnosisComment] }, issueLabels: { 1: ['ready-for-agent'] },
  })
  seedDelegation(world, 'coord', [1], { spawned: [1, 3, 7] })
  expect((await runFlowCommand($, `approve ${diagnosisComment.url}`)).text).toContain('Diagnosis approved')
  expect(world.sessions.get('sid')?.units[0]?.steps).toEqual(['/flow approve'])
})

// contract: a diagnosis approval that arrived through Remote Control in a delegated unit is in its steps with the Remote Control note
test('a Remote Control diagnosis approval in a delegated unit is recorded with the Remote Control note', async ($, on) => {
  const world = createWorld(on, { branch: 'fix' }, {
    session: { flow: 'fix', info: { 1: { title: 'bug', labels: ['ready-for-agent'] } } },
    unit: { runs: [diagnoseRuns[0]!] }, comments: { 1: [diagnosisComment] }, issueLabels: { 1: ['ready-for-agent'] }, allowRemoteCommands: true,
  })
  seedDelegation(world, 'coord', [1], { spawned: [1, 3, 7] })
  expect((await runFlowCommand($, `approve ${diagnosisComment.url}`, { kind: 'bridge' })).text).toContain('Diagnosis approved')
  expect(world.sessions.get('sid')?.units[0]?.steps).toEqual(['/flow approve (via Remote Control)'])
})

// contract: a session whose issue a running coordinator's scope covers, while the spawn record names another session, records its user's step as any unit does
test('a session spawn did not start, though a live scope covers its issue, records its step as any unit does', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, smallFeatureOn1(['ready-for-agent']))
  world.files.set(scopeFile('coord'), unitScope)
  markSpawned(world, [1], 'unit')
  await startSkill($, 'to-spec')
  expect(world.sessions.get('sid')?.units[0]?.steps).toEqual(['/to-spec'])
})

// contract: the steps the user takes in a unit go to its steps in the order taken, whether the scope on disk covers another issue, covers the unit or is gone when each is taken
test('the user\'s steps are in the unit\'s steps in order, whatever scope stands when each is taken', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, smallFeatureOn1([]))
  seedDelegation(world, 'coord', [7], { spawned: [1, 3, 7] })
  await startSkill($, 'to-spec')
  world.files.set(scopeFile('coord'), unitScope)
  await startSkill($, 'to-tickets')
  world.files.delete(scopeFile('coord'))
  await runFlowCommand($, 'skip verify covered separately')
  expect(world.sessions.get('sid')?.units[0]?.steps).toEqual(['/to-spec', '/to-tickets', '/flow skip verify'])
})

// contract: a unit no spawn record names records its user's step like any unit, and the core's /flow status shows the unit with no Delegation row
test('a unit with no spawn record records /to-spec in its steps, and /flow status has no Delegation row', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, smallFeatureOn1([]))
  await startSkill($, 'to-spec')
  expect(world.sessions.get('sid')?.units[0]?.steps).toEqual(['/to-spec'])
  const status = await readFlowStatus($)
  expect(status).toContain('Small feature')
  expect(status).not.toContain('Delegation')
})

for (const [name, scope] of [['in a delegated unit', unitScope], ['outside delegation', undefined]] as const) {
  test(`/flow approve verify <id> ${name} approves nothing and names the terminal command`, async ($, on) => {
    const world = createWorld(on, { branch: 'feat' }, { verifyFile })
    if (scope) world.files.set(scopeFile('coord'), scope)
    markSpawned(world, [1, 3, 7])
    const blob = configBlob(verifyFile)
    const reply = (await runFlowCommand($, `approve verify ${blob.slice(0, 12)}`)).text
    expect(reply).toContain('Approve it from your own terminal, never from a session: bash ')
    expect(reply).toContain(approvalCommand())
    expect(reply).not.toContain('delegate stop')
    expect(world.files.has(`${records}/ok/${blob}.json`)).toBe(false)
    expect(world.sessions.get('sid')?.units[0]?.steps).toBeUndefined()
  })
}
