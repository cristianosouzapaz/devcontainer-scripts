import { expect } from 'claude-code/testing'

import { approvalCommand, buildChanged, coordinator, diagnosisComment, fixed, noFlow, verifyFile } from '../support/builders'
import { createDelegatedUnit, smallFeatureOn1, unitScope } from '../support/delegation'
import { callModTool, declareFlow, endTurn, readFlowReport, readPromptContext, readStatusRow, runFlowCommand } from '../support/helpers'
import { test } from '../support/kit'
import { buildScope, coordinatorHost, createWorld, markSpawned, records, scopeFile, seedDelegation, testEpoch, makeUnitBoxes, seedHostRecord } from '../support/world'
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
  seedHostRecord(world, sessionId, JSON.stringify(coordinatorHost))
}

// contract: a delegated unit that took the user's steps is told in its prompt that it is delegated, and /flow report's Delegation row names those steps in the order taken
test('a delegated unit\'s report names the user\'s steps it took, and its prompt says it is delegated', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { ...smallFeatureOn1(['ready-for-agent']), unit: { steps: ['/to-spec', '/flow skip pr'] } })
  seedDelegation(world, 'coord', [1], { spawned: [1, 3, 7] })
  expect(readStatusRow(await readFlowReport($), 'Delegation')).toBe('Delegation  on · took /to-spec, /flow skip pr')
  expect(await readPromptContext($)).toContain('This unit is delegated')
})

test('a delegated unit\'s prompt tells it to commit its own work with the commit tool, overriding the rule that commits are the user\'s', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, smallFeatureOn1(['ready-for-agent']))
  seedDelegation(world, 'coord', [1], { spawned: [1, 3, 7] })
  const context = await readPromptContext($)
  expect(context).toContain('commit it with the commit tool')
  expect(context).toContain('overrides')
})

// contract: at Commit the layer's line replaces the core's next action in a delegated unit: stage, commit with the commit tool and the message its skill produced, and go on, never handing the commands to the user
test('a delegated unit at Commit is told to commit with the commit tool and go on, never to hand the commands to the user', async ($, on) => {
  const world = createWorld(on, { branch: 'feat', ahead: 8, isDirty: true }, {
    session: noFlow, unit: { skills: ['diagnosing-bugs', 'generate-commit'], ...fixed }, issueLabels: { 1: ['ready-for-agent'] }, comments: { 1: [diagnosisComment] },
  })
  await declareFlow($, 'fix', [1])
  await runFlowCommand($, 'skip verify covered separately')
  seedDelegation(world, 'coord', [1], { spawned: [1, 3, 7] })
  const context = await readPromptContext($)
  expect(context).toContain('so at Commit the next action is instead: stage the finished work with git add, commit it with the commit tool with the message generate-commit produced and go on (never hand the commands to the user, never push)')
})

// contract: a delegated unit waiting on the Verify config approval is told, through op 1's route, to send the coordinator the command the user approves it with
test('a delegated unit at the Verify approval wait is told to send the coordinator the approval command', async ($, on) => {
  const world = createWorld(on, buildChanged(), { session: { flow: 'fix', issues: [1], info: { 1: { title: 'bug', labels: ['ready-for-agent'], comments: [diagnosisComment] } } },
    issueLabels: { 1: ['ready-for-agent'] }, comments: { 1: [diagnosisComment] }, verifyFile, unit: { skills: ['diagnosing-bugs'], ...fixed } })
  seedDelegation(world, 'coord', [1], { spawned: [1] })
  await $.tool.call({ tool: 'mcp__working-agreement__verify' })
  await endTurn($)
  const context = await readPromptContext($)
  expect(context).toContain('send a question to the coordinator naming the command the user runs from their own terminal to approve the Verify config (')
  expect(context).toContain(approvalCommand())
})

test('a delegated unit\'s declare_flow reply tells it to commit with the commit tool, overriding the rule that commits are the user\'s', async ($, on) => {
  createDelegatedUnit(on)
  const { text } = await callModTool($, 'declare_flow', { flow: 'fix', issues: [3] })
  expect(text).toContain('stage the finished work with git add and commit it with the commit tool, without stopping; never push')
  expect(text).toContain('overrides the Commit step\'s and AGENTS.md\'s rule that commits are the user\'s')
})

// contract: the declare_flow reply of a unit no coordinator delegates comes back as the core worded it, with no line of the layer's
test('an undelegated unit\'s declare_flow reply comes back unchanged', async ($, on) => {
  on('tool.call', { tool: 'mcp__working-agreement__declare_flow' }, () => ({ result: 'declared, the commit is the user\'s' }))
  createWorld(on, { branch: 'feat' }, { ...smallFeatureOn1(['ready-for-agent']), core: 'noun' })
  expect((await callModTool($, 'declare_flow', { flow: 'small-feature', issues: [1] })).text).toBe('declared, the commit is the user\'s')
})

// contract: a session whose issue a running coordinator's scope covers, while the spawn record names another session, is never told in its prompt that its unit is delegated
test('a session spawn did not start, though a live scope covers its issue, gets no delegated-unit rules', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, smallFeatureOn1(['ready-for-agent']))
  world.files.set(scopeFile('coord'), unitScope)
  markSpawned(world, [1], 'unit')
  expect(await readPromptContext($)).not.toContain('This unit is delegated')
})

test('declaring an issue whose spawned unit runs in another session is refused, naming that session, until that session is gone', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  world.files.set(scopeFile('coord'), buildScope('coord', [3]))
  markSpawned(world, [3], 'unit')
  seedHostRecord(world, 'unit', JSON.stringify(coordinatorHost))
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [3] })).deny).toContain('runs in session unit')
  seedHostRecord(world, 'unit', JSON.stringify({ ...coordinatorHost, pid: 404 }))
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [3] })).deny).toBeUndefined()
})

// contract: a session that is no unit declares a native sub-issue with no unit of its own while its parent's spawned unit runs in another session, since a native parent holds nothing
test('declaring a sub-issue with no unit of its own is accepted while its native parent\'s spawned unit runs in another session', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, parents: { 31: 3 } })
  world.files.set(scopeFile('coord'), buildScope('coord', [3]))
  markSpawned(world, [3], 'unit')
  seedHostRecord(world, 'unit', JSON.stringify(coordinatorHost))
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
  seedHostRecord(world, 'integration', JSON.stringify(coordinatorHost))
  const { deny, text } = await callModTool($, 'declare_flow', { flow: 'fix', issues: [771, 772] })
  expect(deny).toBeUndefined()
  expect(world.sessions.get('sid')?.unit?.issues).toEqual([771, 772])
  expect(text).toContain('commit it with the commit tool')
})

// contract: an issue that another running delegated unit's current declaration names is refused, naming that unit's own issue, session and herdr agent
test('declaring an issue another running delegated unit declared is refused, naming that unit', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  await readPromptContext($)
  world.files.set(scopeFile('coord'), buildScope('coord', [7]))
  markSpawned(world, [7], 'other')
  seedDeclaringSession(world, 'other', [7, 31])
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [31] })).deny).toContain(
    '#31 is declared by the unit of #7, which runs in session other. Work on it there, or ask the coordinator to take #31 from that unit first.')
})

// contract: a declaration refused because another running delegated unit holds its issue is logged as a deny with its reason in the layer's own log, `dlog/`, and never in the core's `log/`
test('a declaration refused for a held issue is logged as a deny in the layer\'s log only', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' })
  await readPromptContext($)
  world.files.set(scopeFile('coord'), buildScope('coord', [7]))
  markSpawned(world, [7], 'other')
  seedDeclaringSession(world, 'other', [7, 31])
  const refusal = '#31 is declared by the unit of #7, which runs in session other.'
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [31] })).deny).toContain(refusal)
  await world.clock.settle()
  const read = (bucket: string): { event: string; reason?: string }[] => [...world.files.entries()].filter(([path]) => path.startsWith(`${records}/${bucket}/`))
    .flatMap(([, text]) => text.trimEnd().split('\n')).map(line => JSON.parse(line) as { event: string; reason?: string })
  expect(read('dlog')).toContainEqual(expect.objectContaining({ event: 'deny', reason: expect.stringContaining(refusal) }))
  expect(read('log').filter(line => line.event === 'deny')).toEqual([])
})

// contract: the user's /flow follow-up on an issue another running delegated unit's current declaration names is refused, naming that unit
test('a follow-up on an issue another running delegated unit declared is refused, naming that unit', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  await readPromptContext($)
  world.files.set(scopeFile('coord'), buildScope('coord', [7]))
  markSpawned(world, [7], 'other')
  seedDeclaringSession(world, 'other', [7, 31])
  expect((await runFlowCommand($, 'follow-up #31')).text).toContain(
    '#31 is declared by the unit of #7, which runs in session other. Work on it there, or ask the coordinator to take #31 from that unit first.')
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

// contract: a spawned unit outside every scope is never told in its prompt that it is delegated, and /flow report's Delegation row says that no scope covers it and names the steps it took in order
test('a spawned unit no scope covers gets no delegated-unit rules, and its report names the steps it took in order', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { ...smallFeatureOn1([]), unit: { steps: ['/to-spec', '/to-tickets', '/flow skip verify'] } })
  seedDelegation(world, 'coord', [7], { spawned: [1, 3, 7] })
  expect(await readPromptContext($)).not.toContain('This unit is delegated')
  expect(await readFlowReport($)).toContain('Delegation  not delegated · no coordinator\'s scope covers #1; check delegation/ under working-agreement in git rev-parse --git-common-dir · took /to-spec, /to-tickets, /flow skip verify')
})

// contract: a unit neither a scope nor a spawn record names is never told in its prompt that it is delegated, and its report says not delegated without naming the steps it took
test('a unit with no spawn record that took /to-spec is reported not delegated, its steps unnamed', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { ...smallFeatureOn1([]), unit: { steps: ['/to-spec'] } })
  expect(await readPromptContext($)).not.toContain('This unit is delegated')
  expect(readStatusRow(await readFlowReport($), 'Delegation')).toBe('Delegation  not delegated')
})

// contract: a unit a live scope covers but no spawn record names is never told in its prompt that it is delegated and is reported not delegated, the steps it took unnamed, an accepted known limit
test('a unit a scope covers with no spawn record that took /to-tickets is reported not delegated', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { ...smallFeatureOn1([]), unit: { steps: ['/to-tickets'] } })
  world.files.set(scopeFile('coord'), unitScope)
  expect(await readPromptContext($)).not.toContain('This unit is delegated')
  expect(readStatusRow(await readFlowReport($), 'Delegation')).toBe('Delegation  not delegated')
})

for (const [name, arrange, row] of [
  ['its spawn record names another session', (world: World) => { world.files.set(scopeFile('coord'), unitScope); markSpawned(world, [1], 'other') },
    `not delegated · the spawn record for #1 (${records}/spawn/1.json) names session other, not this session sid`],
  ['no scope covers it', (world: World) => { markSpawned(world, [1]) },
    'not delegated · no coordinator\'s scope covers #1; check delegation/ under working-agreement in git rev-parse --git-common-dir'],
] as const) {
  // contract: a spawned unit that took steps and finds no delegation names why on its Delegation row, with how to check, and a failed read shows unknown, never not delegated
  test(`the Delegation row of a unit that took a delegated step says not delegated when ${name}`, async ($, on) => {
    const world = createWorld(on, { branch: 'feat' }, { ...smallFeatureOn1([]), unit: { steps: ['/to-tickets'] } })
    arrange(world)
    expect(readStatusRow(await readFlowReport($), 'Delegation')).toBe(`Delegation  ${row} · took /to-tickets`)
  })
}

for (const [name, options, check] of [
  ['its spawn record cannot be read', { failRead: (path: string) => path === `${records}/spawn/1.json` }, `${records}/spawn/1.json`],
  ['its issue\'s parent cannot be read from GitHub', { session: { flow: 'small-feature', issues: [31], info: { 31: { title: 'a', labels: [] } } },
    gh: (args: string[]) => args.some(arg => arg.includes('{number parent{')) ? { exitCode: 1, stderr: 'HTTP 502' } : undefined }, 'gh issue view 31'],
] as const) {
  test(`the Delegation row says unknown, never not delegated, when ${name}`, async ($, on) => {
    const world = createWorld(on, { branch: 'feat' }, { ...smallFeatureOn1([]), ...options, unit: { steps: ['/to-tickets'] } })
    world.files.set(scopeFile('coord'), unitScope)
    markSpawned(world, [1, 31])
    const row = readStatusRow(await readFlowReport($), 'Delegation')
    expect(row).toMatch(/^Delegation {2}unreadable · .+ is unreadable: .+; check /)
    expect(row.endsWith(`; check ${check} · took /to-tickets`)).toBe(true)
  })
}

for (const [name, issues, isDelegated] of [['a delegated unit is told', [3], true], ['a unit outside the scope is not told', [7], false]] as const) {
  test(`${name} to route its decisions to the coordinator and never post the answers`, async ($, on) => {
    createDelegatedUnit(on, [...issues])
    await declareFlow($, 'small-feature', [3])
    const context = await readPromptContext($)
    expect(context.includes('Route each decision to the coordinator')).toBe(isDelegated)
    expect(context.includes('never post it yourself')).toBe(isDelegated)
    expect(context.includes('High-cost delegated decisions')).toBe(isDelegated)
  })
}

// contract: the coordinator's prompt line says to post a unit's decision on its issue first, then to answer it with send, in reply to its question
test('the coordinator is told to post a unit\'s decision before it answers it with send', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: coordinator })
  expect(await readPromptContext($)).toContain('post the decision first with issue_comment on the unit\'s issue, then answer it with send, kind answer and in_reply_to its id')
})
