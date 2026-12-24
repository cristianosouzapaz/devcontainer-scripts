import { expect } from 'claude-code/testing'

import { coordinator, guarded, noFlow } from '../support/builders'
import { createTicket, readScope, review, spec } from '../support/delegation'
import { callModTool, declareFlow, failRootRead, readFlowReport, readPromptContext, readStatusRow, rootUnreadable, runFlowCommand, startSession } from '../support/helpers'
import { createIssueGithub } from '../support/issue-github'
import { test } from '../support/kit'
import { createModuleHarness, reloadModule } from '../support/reload'
import { judgeEscalator } from '../../hooks/core/delegation-liveness'
import { coversUnit, freshParents, lookUpParents, readCoveringScope, refreshParents } from '../../hooks/core/delegation-coverage'
import { parseScope } from '../../hooks/domain/delegation'
import { denyDelegatedCommand } from '../../hooks/core/delegated-commits'
import type { EnginePort } from '../../hooks/core/engine-port'
import { buildScope, coordinatorHost, createTestPort, createWorld, scopeFile, seedDelegation } from '../support/world'
import type { Options, World } from '../support/world'
import { tickMs } from '../../hooks/core/timing'
import { isCost } from '../../hooks/domain/review-table'

const unknownRuleset = 'signed-commit ruleset unknown: '

const scopeRecord = { v: 1, sessionId: 'sid', issues: [3], coversCreated: false }

/**
 * Counts the gh calls that read native parents for a delegation judgement.
 * @param world - The world.
 * @returns The number of parent reads.
 */
const countParentReads = (world: World): number => world.runs.filter(run => /i\d+:issue\(number:\d+\)\{number parent\{/.test(run)).length

// contract: coversUnit judges an issue its scope holds with no GitHub call, a native sub-issue of a scope issue yes, a parent elsewhere or none no, and an unreadable parent unreadable with the read named, never no
test('coversUnit judges yes, no and unreadable, and reads no parent for an issue the scope holds', async (_$, on) => {
  const github = { isDown: false }
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, parents: { 31: 3, 32: 9 },
    gh: args => github.isDown && args.some(arg => arg.includes('{number parent{')) ? { exitCode: 1, stderr: 'HTTP 502' } : undefined })
  const port = createTestPort(world)
  const scope = parseScope(JSON.parse(buildScope('coord', [3])))!
  const judge = (issues: number[]) => coversUnit(scope, issues, lookUpParents(port, freshParents(true)))
  expect(await judge([3])).toEqual({ kind: 'yes' })
  expect(countParentReads(world)).toBe(0)
  expect(await judge([3, 31])).toEqual({ kind: 'yes' })
  expect(await judge([3, 32])).toEqual({ kind: 'no' })
  expect(await judge([33])).toEqual({ kind: 'no' })
  expect(await judge([])).toEqual({ kind: 'no' })
  github.isDown = true
  expect(await judge([3, 31])).toEqual({ kind: 'unreadable',
    failure: { what: 'the ancestor chain of #31 on GitHub', error: expect.stringContaining('HTTP 502'), check: 'gh issue view 31' } })
})

// contract: one delegation judgement over several scopes decides by a scope that holds every issue with no parent read, and otherwise reads the parents it lacks in one GitHub call, not one per scope
test('a judgement over several scopes reads no parent when one scope holds every issue, and one call for all scopes otherwise', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, parents: { 31: 3, 41: 9 } })
  world.files.set(scopeFile('a'), buildScope('a', [3]))
  world.files.set(scopeFile('b'), buildScope('b', [3, 31]))
  const port = createTestPort(world)
  expect(await readCoveringScope(port, [3, 31], freshParents(true))).toMatchObject({ kind: 'found', value: { sessionId: 'b' } })
  expect(countParentReads(world)).toBe(0)
  expect(await readCoveringScope(port, [3, 41], freshParents(true))).toEqual({ kind: 'absent' })
  expect(countParentReads(world)).toBe(1)
})

// contract: the Bash word guard takes a declared sub-issue's parent from the parents refresh's cache, reading none from GitHub however many scopes lack the issue
test('the word guard reads no parent from GitHub with two scopes that lack a declared issue, as with one', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat' }, {
    session: { flow: 'small-feature', issues: [3, 31], info: { 3: { title: 'a', labels: [] }, 31: { title: 'sub', labels: [] } } }, parents: { 31: 9 },
  })
  seedDelegation(world, 'a', [3])
  const port = createTestPort(world)
  await refreshParents(port, false)
  const before = countParentReads(world)
  expect(await denyDelegatedCommand(port, 'git push')).toBeUndefined()
  world.files.set(scopeFile('b'), buildScope('b', [3]))
  expect(await denyDelegatedCommand(port, 'git push')).toBeUndefined()
  expect(countParentReads(world)).toBe(before)
})

// contract: the issue tools judge the delegation from native parents read fresh, and an unreadable one refuses a spec without decisions with today's refusal, naming the read
test('a spec without decisions is refused, naming the read, when a declared sub-issue\'s native parent cannot be read', async ($, on) => {
  const github = createIssueGithub()
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow,
    gh: args => args.some(arg => arg.includes('{number parent{')) ? { exitCode: 1, stderr: 'HTTP 502' } : github.gh(args) })
  seedDelegation(world, 'coord', [3], { spawned: [1, 3, 7] })
  await declareFlow($, 'small-feature', [3, 31])
  const refused = (await callModTool($, 'issue_create', spec)).text
  expect(refused).toContain('Whether this session is delegated cannot be read (the ancestor chain of #31 on GitHub is unreadable: ')
  expect(refused).toContain('so a spec without a Delegated decisions section is refused.')
})

// contract: with a declared sub-issue whose native parent cannot be read, a triage change and a Delegated review are each refused, naming the parent read, and nothing is written
test('a triage change and a Delegated review are refused, naming the read, when a declared sub-issue\'s native parent cannot be read', async ($, on) => {
  const github = createIssueGithub({ issues: { 3: { labels: ['needs-triage'] } } })
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow,
    gh: args => args.some(arg => arg.includes('{number parent{')) ? { exitCode: 1, stderr: 'HTTP 502' } : github.gh(args) })
  seedDelegation(world, 'coord', [3], { spawned: [1, 3, 7] })
  await declareFlow($, 'small-feature', [3, 31])
  const comments = github.comments.length
  const triage = await callModTool($, 'issue_edit', { number: 3, triage: 'ready-for-agent' })
  expect(triage.isError).toBe(true)
  expect(triage.text).toContain('the ancestor chain of #31 on GitHub is unreadable: ')
  const reviewed = await callModTool($, 'issue_comment', { number: 3, body: review(1, 'confirmed') })
  expect(reviewed.isError).toBe(true)
  expect(reviewed.text).toContain('the ancestor chain of #31 on GitHub is unreadable: ')
  expect(github.issues.get(3)?.labels).toEqual(['needs-triage'])
  expect(github.comments).toHaveLength(comments)
})

// contract: /flow report's Delegation row and the prompt follow the native parent the layer's parents refresh reads at its start and ticks: with a declared sub-issue's parent first outside the scope and then inside it, both change after the next tick, with no tool call between
test('a sub-issue whose parent moves into the scope shows delegated after the next tick, with no tool call between', async ($, on) => {
  const parents: Record<number, number> = { 11: 9 }
  const world = createWorld(on, { branch: 'feat' }, { parents, session: { flow: 'small-feature', issues: [1, 11],
    info: { 1: { title: 'a', labels: ['ready-for-agent'] }, 11: { title: 'sub', labels: [] } } } })
  seedDelegation(world, 'coord', [1], { spawned: [1, 3, 7] })
  await startSession($)
  await world.clock.advance(2 * tickMs)
  await world.clock.settle()
  expect(readStatusRow(await readFlowReport($), 'Delegation')).toStartWith('Delegation  not delegated')
  expect(await readPromptContext($)).not.toContain('This unit is delegated')
  parents[11] = 1
  await world.clock.advance(2 * tickMs)
  await world.clock.settle()
  expect(readStatusRow(await readFlowReport($), 'Delegation')).toBe('Delegation  on')
  expect(await readPromptContext($)).toContain('This unit is delegated')
})

for (const [name, options, reason] of [
  ['the repository root', { failRun: failRootRead }, rootUnreadable],
  ['the rulesets', { rulesError: 500 }, 'the rulesets of main are unreadable'],
] as [string, Options, string][]) {
  // contract: a /flow delegate whose push guard read fails records and shows the ruleset as unknown, naming the read, never as absent
  test(`regression: /flow delegate shows the signed-commit ruleset unknown when ${name} cannot be read`, async ($, on) => {
    const world = createWorld(on, { branch: 'feat' }, { session: coordinator, ...options })
    await startSession($)
    const answer = (await runFlowCommand($, 'delegate #3')).text
    expect(answer).toContain(`${unknownRuleset}${reason}`)
    expect(answer).not.toContain('no signed-commit ruleset')
    const row = readStatusRow(await readFlowReport($), 'Delegating')
    expect(row).toContain(`#3 · ${unknownRuleset}${reason}`)
    expect(row).not.toContain('no signed-commit ruleset')
    expect(readScope(world)).toMatchObject({ pushRulesetFailure: expect.stringContaining(reason) })
    expect(readScope(world)).not.toHaveProperty('isPushUnguarded')
  })
}

// contract: a scope record with the unknown ruleset alone, or with neither ruleset key, parses with exactly its keys
test('new contract: parseScope accepts pushRulesetFailure alone and a record with neither ruleset key', () => {
  expect(parseScope({ ...scopeRecord, pushRulesetFailure: 'the repository root is unreadable: x; check y' }))
    .toEqual({ ...scopeRecord, pushRulesetFailure: 'the repository root is unreadable: x; check y' })
  expect(parseScope(scopeRecord)).toEqual(scopeRecord)
})

for (const [name, record] of [
  ['an empty pushRulesetFailure', { ...scopeRecord, pushRulesetFailure: '' }],
  ['a non-string pushRulesetFailure', { ...scopeRecord, pushRulesetFailure: 7 }],
  ['both ruleset keys', { ...scopeRecord, isPushUnguarded: true, pushRulesetFailure: 'reason' }],
] as [string, unknown][]) {
  // contract: a scope record whose unknown ruleset is empty, not a string, or set with isPushUnguarded does not parse
  test(`new contract: parseScope rejects ${name}`, () => {
    expect(parseScope(record)).toBeNull()
  })
}

for (const [name, options, target, readModel] of [
  ['a model', { configModel: 'opus' }, { model: 'opus' }, async () => 'opus'],
  ['unknown', { configFails: () => true }, { unknown: 'no implementation for config.list' }, async () => { throw new Error('no implementation for config.list') }],
] as [string, Options, Record<string, string>, EnginePort['readModel']][]) {
  // contract: the escalation target key parses with exactly its key and survives delegate creation and widening, a created issue, the tick's refresh with nothing changed, a reload, and every read, the escalation judgement included
  test(`the escalation target as ${name} survives delegate creation and widening, a created issue, the tick, a reload and parseScope`, async ($, on) => {
    const world = createWorld(on, { branch: 'feat' }, { session: coordinator, gh: createIssueGithub().gh, ...options })
    await runFlowCommand($, 'delegate #3')
    expect(readScope(world)).toMatchObject({ issues: [3], target })
    await runFlowCommand($, 'delegate #4')
    expect(readScope(world)).toMatchObject({ issues: [3, 4], target })
    await runFlowCommand($, 'delegate')
    expect(await createTicket($)).toContain('#101 is delegated')
    expect(readScope(world)).toMatchObject({ issues: [3, 4, 101], target })
    await startSession($)
    await world.clock.advance(tickMs)
    await world.clock.settle()
    expect(readScope(world)).toMatchObject({ target })
    await reloadModule(createModuleHarness(world, { readModel }))
    expect(readScope(world)).toMatchObject({ target })
    expect(parseScope(readScope(world))).toEqual(readScope(world))
    // why: the escalation judgement of both sides reads the target from the scope on disk, so it judges what the reload left there.
    expect(await judgeEscalator(createTestPort(world), 3)).toEqual({ liveness: 'live', target: 'unknown' in target ? { unknown: `the escalation target could not be read (${target.unknown})` } : target })
  })
}

for (const [name, target] of [['an empty model', { model: '' }], ['both keys', { model: 'opus', unknown: 'x' }], ['no key', {}]] as const) {
  // contract: a scope whose escalation target is neither exactly a model nor exactly a failed read does not parse
  test(`parseScope rejects an escalation target with ${name}`, () => {
    expect(parseScope({ ...scopeRecord, target })).toBeNull()
  })
}

// contract: the unknown ruleset survives a reload of the scope and a created issue widening it, and the stop output names it
test('new contract: the unknown ruleset survives a reload and addCreatedIssue, and /flow delegate stop names it', async ($, on) => {
  const failing = { failRun: failRootRead as Options['failRun'] }
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, gh: createIssueGithub().gh,
    failRun: argv => failing.failRun?.(argv) })
  await runFlowCommand($, 'delegate')
  const recorded = (readScope(world) as { pushRulesetFailure?: string }).pushRulesetFailure
  expect(recorded).toContain(rootUnreadable)
  failing.failRun = undefined
  expect(await createTicket($)).toContain('#101 is delegated')
  expect(readScope(world)).toEqual({ v: 1, sessionId: 'sid', issues: [101], coversCreated: true, pushRulesetFailure: recorded, target: { model: 'default' }, host: coordinatorHost })
  const stopped = (await runFlowCommand($, 'delegate stop')).text
  expect(stopped).toContain(`Ruleset      ${unknownRuleset}${rootUnreadable}`)
  expect(stopped).not.toContain('no signed-commit ruleset')
})

for (const [name, options, expected] of [
  ['guarded', guarded(), {}],
  ['unguarded', {}, { isPushUnguarded: true }],
] as [string, Options, Record<string, unknown>][]) {
  // contract: a later /flow delegate whose push guard reads succeed replaces the unknown ruleset with what they read
  test(`new contract: a later delegate whose reads succeed replaces the unknown ruleset with ${name}`, async ($, on) => {
    const failing = { failRun: failRootRead as Options['failRun'] }
    const world = createWorld(on, { branch: 'feat' }, { session: coordinator, ...options, failRun: argv => failing.failRun?.(argv) })
    await runFlowCommand($, 'delegate #3')
    expect(readScope(world)).toHaveProperty('pushRulesetFailure')
    failing.failRun = undefined
    expect((await runFlowCommand($, 'delegate #4')).text).not.toContain(unknownRuleset)
    expect(readScope(world)).toEqual({ v: 1, sessionId: 'sid', issues: [3, 4], coversCreated: false, ...expected, target: { model: 'default' }, host: coordinatorHost })
  })
}

// contract: isCost accepts only a cost as written, normalising nothing, so each caller keeps its own trim and lowercasing
test('isCost accepts a cost as written and normalises nothing', () => {
  expect({ low: isCost('low'), upper: isCost('Low'), padded: isCost(' low') }).toEqual({ low: true, upper: false, padded: false })
})
