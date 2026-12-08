import { expect } from 'claude-code/testing'

import { approvalCommand, coordinator, diagnoseRuns, diagnosisComment, fixed, noFlow, verifyFile } from '../support/builders'
import { createDelegatedUnit, smallFeatureOn1, unitScope } from '../support/delegation'
import { callModTool, declareFlow, readFlowStatus, readPromptContext, readStatusRow, runFlowCommand, startSkill } from '../support/helpers'
import { test } from '../support/kit'
import { buildScope, configBlob, coordinatorHost, createWorld, markSpawned, records, scopeFile, seedDelegation, testEpoch, makeUnitBoxes } from '../support/world'
import type { World } from '../support/world'

/**
 * Writes another session's record whose current declaration names the issues, with a running process.
 * @param world - The test's world.
 * @param sessionId - The other session.
 * @param issues - The issues its declaration names.
 */
function seedDeclaringSession(world: World, sessionId: string, issues: number[]): void {
  const identity = { branch: 'other', issues }
  const unit = { identity, skills: [], verifyRuns: [], runs: [] }
  world.files.set(`${records}/s/${sessionId}.json`, JSON.stringify({ ...world.sessions.get('sid'), sessionId, unit: identity, units: [unit] }))
  world.files.set(`${records}/host/${sessionId}.json`, JSON.stringify(coordinatorHost))
}

test('the user\'s steps taken in a delegated unit are recorded as delegated and shown in the pane and /flow status', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, smallFeatureOn1(['ready-for-agent']))
  seedDelegation(world, 'coord', [1], { spawned: [1, 3, 7] })
  await startSkill($, 'to-spec')
  expect((await runFlowCommand($, 'skip PR delivered elsewhere')).text).toContain('Skipped PR')
  expect(world.sessions.get('sid')?.units[0]?.delegated).toEqual(['/to-spec', '/flow skip pr'])
  const row = { kind: 'delegation', key: 'Delegation', value: 'on · took /to-spec, /flow skip pr', severity: 'info' }
  expect(world.views.at(-1)?.meta).toContainEqual(row)
  expect(await readFlowStatus($)).toContain('took /to-spec, /flow skip pr')
  expect(await readPromptContext($)).toContain('This unit is delegated')
})

test('a delegated unit\'s prompt tells it to commit its own work with the commit tool, overriding the rule that commits are the user\'s', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, smallFeatureOn1(['ready-for-agent']))
  seedDelegation(world, 'coord', [1], { spawned: [1, 3, 7] })
  const context = await readPromptContext($)
  expect(context).toContain('commit it with the commit tool')
  expect(context).toContain('overrides')
})

test('a delegated unit at Commit is told to commit with the commit tool and go on, never to hand the commands to the user', async ($, on) => {
  const world = createWorld(on, { branch: 'feat', ahead: 8, isDirty: true }, {
    session: noFlow, unit: { skills: ['diagnosing-bugs', 'generate-commit'], ...fixed }, issueLabels: { 1: ['ready-for-agent'] }, comments: { 1: [diagnosisComment] },
  })
  await declareFlow($, 'fix', [1])
  await runFlowCommand($, 'skip verify covered separately')
  seedDelegation(world, 'coord', [1], { spawned: [1, 3, 7] })
  const context = await readPromptContext($)
  expect(context).toContain('current step: Commit')
  expect(context).not.toContain('ask the user to run the commit commands')
  expect(context).toContain('Next action: stage the finished work with git add, commit it with the commit tool with the message generate-commit produced and go on')
})

test('a delegated unit\'s declare_flow step list tells it to commit with the commit tool, never to hand the commands to the user', async ($, on) => {
  createDelegatedUnit(on)
  const { text } = await callModTool($, 'declare_flow', { flow: 'fix', issues: [3] })
  expect(text).toContain('Commit (stage the finished work with git add, commit it with the commit tool')
  expect(text).not.toContain('never commit or push yourself')
})

test('an undelegated unit\'s declare_flow step list still hands the commit commands to the user', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  const { text } = await callModTool($, 'declare_flow', { flow: 'fix', issues: [3] })
  expect(text).toContain('never commit or push yourself')
  expect(text).not.toContain('commit it with the commit tool')
})

for (const source of ['projectSettings', 'plugin', 'built-in'] as const) {
  test(`a ${source} skill named like a flow skill proves no step and records nothing delegated`, async ($, on) => {
    const world = createWorld(on, { branch: 'feat' }, smallFeatureOn1([]))
    seedDelegation(world, 'coord', [1], { spawned: [1, 3, 7] })
    await startSkill($, 'to-spec', source)
    expect(world.sessions.get('sid')?.units[0]?.skills).not.toContain('to-spec')
    expect(world.sessions.get('sid')?.units[0]?.delegated).toBeUndefined()
  })
}

test('the diagnosis approval in a delegated unit is recorded as delegated', async ($, on) => {
  const world = createWorld(on, { branch: 'fix' }, {
    session: { flow: 'fix', info: { 1: { title: 'bug', labels: ['ready-for-agent'] } } },
    unit: { runs: [diagnoseRuns[0]!] }, comments: { 1: [diagnosisComment] }, issueLabels: { 1: ['ready-for-agent'] },
  })
  seedDelegation(world, 'coord', [1], { spawned: [1, 3, 7] })
  expect((await runFlowCommand($, `approve ${diagnosisComment.url}`)).text).toContain('Diagnosis approved')
  expect(world.sessions.get('sid')?.units[0]?.delegated).toEqual(['/flow approve'])
})

// contract: a diagnosis approval that arrived through Remote Control in a delegated unit is recorded as delegated with the Remote Control note
test('a Remote Control diagnosis approval in a delegated unit is recorded with the Remote Control note', async ($, on) => {
  const world = createWorld(on, { branch: 'fix' }, {
    session: { flow: 'fix', info: { 1: { title: 'bug', labels: ['ready-for-agent'] } } },
    unit: { runs: [diagnoseRuns[0]!] }, comments: { 1: [diagnosisComment] }, issueLabels: { 1: ['ready-for-agent'] }, allowRemoteCommands: true,
  })
  seedDelegation(world, 'coord', [1], { spawned: [1, 3, 7] })
  expect((await runFlowCommand($, `approve ${diagnosisComment.url}`, { kind: 'bridge' })).text).toContain('Diagnosis approved')
  expect(world.sessions.get('sid')?.units[0]?.delegated).toEqual(['/flow approve (via Remote Control)'])
})

test('a session spawn did not start, though a live scope covers its issue, gets no delegated-unit rules and records no step as delegated', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, smallFeatureOn1(['ready-for-agent']))
  world.files.set(scopeFile('coord'), unitScope)
  markSpawned(world, [1], 'unit')
  await startSkill($, 'to-spec')
  expect(await readPromptContext($)).not.toContain('This unit is delegated')
  expect(world.sessions.get('sid')?.units[0]?.delegated).toBeUndefined()
})

test('declaring an issue whose spawned unit runs in another session is refused, naming that session, until that session is gone', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  world.files.set(scopeFile('coord'), buildScope('coord', [3]))
  markSpawned(world, [3], 'unit')
  world.files.set(`${records}/host/unit.json`, JSON.stringify(coordinatorHost))
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [3] })).deny).toContain('runs in session unit')
  world.files.set(`${records}/host/unit.json`, JSON.stringify({ ...coordinatorHost, pid: 404 }))
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [3] })).deny).toBeUndefined()
})

// contract: a session that is no unit declares a native sub-issue with no unit of its own while its parent's spawned unit runs in another session, since a native parent holds nothing
test('declaring a sub-issue with no unit of its own is accepted while its native parent\'s spawned unit runs in another session', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, parents: { 31: 3 } })
  world.files.set(scopeFile('coord'), buildScope('coord', [3]))
  markSpawned(world, [3], 'unit')
  world.files.set(`${records}/host/unit.json`, JSON.stringify(coordinatorHost))
  const { deny } = await callModTool($, 'declare_flow', { flow: 'fix', issues: [31] })
  expect(deny).toBeUndefined()
  expect(world.sessions.get('sid')?.unit?.issues).toEqual([31])
})

// contract: a spawned unit declares a sibling native sub-issue of the integration issue beside its own while the integration unit runs in another session, records both and stays delegated
test('a spawned unit declares a sibling sub-issue beside its own issue while the integration unit runs, and stays delegated', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, parents: { 771: 799, 772: 799 } })
  world.files.set(scopeFile('coord'), buildScope('coord', [771, 799]))
  markSpawned(world, [799], 'integration')
  markSpawned(world, [771])
  world.files.set(`${records}/host/integration.json`, JSON.stringify(coordinatorHost))
  const { deny, text } = await callModTool($, 'declare_flow', { flow: 'fix', issues: [771, 772] })
  expect(deny).toBeUndefined()
  expect(world.sessions.get('sid')?.unit?.issues).toEqual([771, 772])
  expect(text).toContain('Commit (stage the finished work with git add, commit it with the commit tool')
})

// contract: an issue that another running delegated unit's current declaration names is refused, naming that unit's own issue, session and herdr agent
test('declaring an issue another running delegated unit declared is refused, naming that unit', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  await readPromptContext($)
  world.files.set(scopeFile('coord'), buildScope('coord', [7]))
  markSpawned(world, [7], 'other')
  seedDeclaringSession(world, 'other', [7, 31])
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [31] })).deny).toContain(
    '#31 is declared by the unit of #7, which runs in session other (herdr agent issue-7). Work on it there, or ask the coordinator to take #31 from that unit first.')
})

// contract: an issue declared only by sessions no spawn record names, including one a handoff superseded, is held by none of them
test('declaring an issue declared only by a session no spawn record names, or by one a handoff superseded, is accepted', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  await readPromptContext($)
  world.files.set(scopeFile('coord'), buildScope('coord', [7]))
  world.files.set(`${records}/spawn/7.json`, JSON.stringify({ mailEpoch: testEpoch(7), isStarted: true, isPrompted: true, mode: 'default', model: 'default', sessionId: 'successor', predecessors: ['predecessor'] }))
  makeUnitBoxes(world, 7)
  seedDeclaringSession(world, 'predecessor', [7, 31])
  seedDeclaringSession(world, 'triage', [31])
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [31] })).deny).toBeUndefined()
})

// contract: a spawn record that cannot be read refuses the declaration, naming the record, and never counts as not held
test('declaring an issue whose spawn record cannot be read is refused, naming the record', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, failRead: path => path === `${records}/spawn/3.json` })
  world.files.set(scopeFile('coord'), buildScope('coord', [3]))
  markSpawned(world, [3], 'unit')
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [3] })).deny).toContain(`the record ${records}/spawn/3.json could not be read`)
})

test('the user\'s steps stay the user\'s outside the scope and after /flow delegate stop', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, smallFeatureOn1([]))
  seedDelegation(world, 'coord', [7], { spawned: [1, 3, 7] })
  await startSkill($, 'to-spec')
  expect(world.sessions.get('sid')?.units[0]?.delegated).toBeUndefined()
  expect(await readPromptContext($)).not.toContain('This unit is delegated')
  world.files.set(scopeFile('coord'), unitScope)
  await startSkill($, 'to-tickets')
  world.files.delete(scopeFile('coord'))
  await runFlowCommand($, 'skip verify covered separately')
  expect(world.sessions.get('sid')?.units[0]?.delegated).toEqual(['/to-tickets'])
  expect(await readFlowStatus($)).toContain('Delegation  not delegated · no coordinator\'s scope covers #1; check delegation/ under working-agreement in git rev-parse --git-common-dir · took /to-tickets')
})

for (const [name, arrange, row] of [
  ['its spawn record names another session', (world: World) => { world.files.set(scopeFile('coord'), unitScope); markSpawned(world, [1], 'other') },
    `not delegated · the spawn record for #1 (${records}/spawn/1.json) names session other, not this session sid`],
  ['it has no spawn record', (world: World) => { world.files.set(scopeFile('coord'), unitScope) }, `not delegated · #1 has no spawn record (${records}/spawn/1.json)`],
  ['no scope covers it', (world: World) => { markSpawned(world, [1]) },
    'not delegated · no coordinator\'s scope covers #1; check delegation/ under working-agreement in git rev-parse --git-common-dir'],
] as const) {
  // contract: a unit that took delegated actions and finds no delegation names why on its Delegation row, with how to check, and a failed read shows unknown, never not delegated
  test(`the Delegation row of a unit that took a delegated step says not delegated when ${name}`, async ($, on) => {
    const world = createWorld(on, { branch: 'feat' }, { ...smallFeatureOn1([]), unit: { delegated: ['/to-tickets'] } })
    arrange(world)
    expect(readStatusRow(await readFlowStatus($), 'Delegation')).toBe(`Delegation  ${row} · took /to-tickets`)
  })
}

for (const [name, options, check] of [
  ['its spawn record cannot be read', { failRead: (path: string) => path === `${records}/spawn/1.json` }, `${records}/spawn/1.json`],
  ['its issue\'s parent cannot be read from GitHub', { session: { flow: 'small-feature', issues: [31], info: { 31: { title: 'a', labels: [] } } },
    gh: (args: string[]) => args.some(arg => arg.includes('{number parent{')) ? { exitCode: 1, stderr: 'HTTP 502' } : undefined }, 'gh issue view 31'],
] as const) {
  test(`the Delegation row says unknown, never not delegated, when ${name}`, async ($, on) => {
    const world = createWorld(on, { branch: 'feat' }, { ...smallFeatureOn1([]), ...options, unit: { delegated: ['/to-tickets'] } })
    world.files.set(scopeFile('coord'), unitScope)
    markSpawned(world, [1, 31])
    const row = readStatusRow(await readFlowStatus($), 'Delegation')
    expect(row).toMatch(/^Delegation {2}unreadable · .+ is unreadable: .+; check /)
    expect(row.endsWith(`; check ${check} · took /to-tickets`)).toBe(true)
  })
}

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
    expect(world.sessions.get('sid')?.units[0]?.delegated).toBeUndefined()
  })
}

for (const [name, issues, isDelegated] of [['a delegated unit is told', [3], true], ['a unit outside the scope is not told', [7], false]] as const) {
  test(`${name} to route its decisions to the coordinator and record them`, async ($, on) => {
    createDelegatedUnit(on, [...issues])
    await declareFlow($, 'small-feature', [3])
    const context = await readPromptContext($)
    expect(context.includes('Route each decision to the coordinator')).toBe(isDelegated)
    expect(context.includes('## Delegated decision')).toBe(isDelegated)
    expect(context.includes('High-cost delegated decisions')).toBe(isDelegated)
  })
}

test('the coordinator is told to answer delegated decisions with unit_prompt', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: coordinator })
  expect(await readPromptContext($)).toContain('unit_prompt')
})
