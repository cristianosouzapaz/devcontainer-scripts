import { expect } from 'claude-code/testing'

import { coordinator, diagnoseRuns, diagnosisComment, guarded, noFlow } from '../support/builders'
import { createTicket, readScope, review, spec } from '../support/delegation'
import { callModTool, declareFlow, failRootRead, readFlowStatus, readPromptContext, rootUnreadable, runFlowCommand, startSession, startSkill } from '../support/helpers'
import { createIssueGithub } from '../support/issue-github'
import { test } from '../support/kit'
import { createModuleHarness, reloadModule } from '../support/reload'
import { recordDelegatedStep } from '../../hooks/core/delegation-write'
import { judgeEscalator } from '../../hooks/core/delegation-liveness'
import { coversUnit, freshParents, lookUpParents, readCoveringScope } from '../../hooks/core/delegation-coverage'
import { parseScope } from '../../hooks/domain/delegation'
import { denyDelegatedCommand } from '../../hooks/core/delegated-commits'
import type { EnginePort } from '../../hooks/core/engine-port'
import { buildScope, coordinatorHost, createTestPort, createWorld, records, scopeFile, seedDelegation } from '../support/world'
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

// contract: the Bash word guard takes the recorded parents from this session's record at most once per judgement, however many scopes lack a declared issue
test('the word guard reads the session record as often with two scopes that lack a declared issue as with one', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat' }, {
    session: { flow: 'small-feature', issues: [3, 31], info: { 3: { title: 'a', labels: [] }, 31: { title: 'sub', labels: [], parent: 9 } } },
  })
  seedDelegation(world, 'a', [3])
  const port = createTestPort(world)
  const reads = { count: 0 }
  const counted: EnginePort = { ...port, readSessionState: async () => {
    reads.count += 1
    return port.readSessionState()
  } }
  expect(await denyDelegatedCommand(counted, 'git push')).toBeUndefined()
  const oneScope = reads.count
  world.files.set(scopeFile('b'), buildScope('b', [3]))
  reads.count = 0
  expect(await denyDelegatedCommand(counted, 'git push')).toBeUndefined()
  expect(reads.count).toBe(oneScope)
})

// contract: a diagnosis approval in a unit whose declared sub-issue's native parent cannot be read is applied but not recorded as delegated, and its reply names the read and /flow status
test('the diagnosis approval in a unit whose delegation cannot be read is not recorded as delegated, naming the read', async ($, on) => {
  const world = createWorld(on, { branch: 'fix' }, {
    session: { flow: 'fix', issues: [1, 11], info: { 1: { title: 'bug', labels: ['ready-for-agent'] }, 11: { title: 'sub', labels: [] } } },
    unit: { runs: [diagnoseRuns[0]!] }, comments: { 1: [diagnosisComment] }, issueLabels: { 1: ['ready-for-agent'] },
    gh: args => args.some(arg => arg.includes('{number parent{')) ? { exitCode: 1, stderr: 'HTTP 502' } : undefined,
  })
  seedDelegation(world, 'coord', [1], { spawned: [1, 3, 7] })
  const reply = (await runFlowCommand($, `approve ${diagnosisComment.url}`)).text
  expect(reply).toContain('Diagnosis approved')
  expect(reply).toContain('it was not recorded as delegated (whether this unit is delegated could not be read: the ancestor chain of #11 on GitHub is unreadable: ')
  expect(((reply ?? '').split('it was not recorded as delegated')[1] ?? '').split('; check ')).toHaveLength(2)
  expect(world.sessions.get('sid')?.units[0]?.delegated).toBeUndefined()
})

// contract: a second diagnosis approval while the delegation cannot be read says it was not recorded, naming the read, never that it was recorded, though the unit holds the command from an earlier approval
test('a second /flow approve while the parent read fails says it was not recorded, never that it was', async ($, on) => {
  const world = createWorld(on, { branch: 'fix' }, {
    session: { flow: 'fix', issues: [1, 11], info: { 1: { title: 'bug', labels: ['ready-for-agent'] }, 11: { title: 'sub', labels: [] } } },
    unit: { runs: [diagnoseRuns[0]!], delegated: ['/flow approve'] }, comments: { 1: [diagnosisComment] }, issueLabels: { 1: ['ready-for-agent'] },
    gh: args => args.some(arg => arg.includes('{number parent{')) ? { exitCode: 1, stderr: 'HTTP 502' } : undefined,
  })
  seedDelegation(world, 'coord', [1], { spawned: [1, 3, 7] })
  const reply = (await runFlowCommand($, `approve ${diagnosisComment.url}`)).text
  expect(reply).toContain('Diagnosis approved')
  expect(reply).toContain('it was not recorded as delegated (whether this unit is delegated could not be read: the ancestor chain of #11 on GitHub is unreadable: ')
  expect(reply).not.toContain('it was recorded as delegated')
  expect(world.sessions.get('sid')?.units[0]?.delegated).toEqual(['/flow approve'])
})

for (const nth of [1, 2]) {
  // contract: the delegated-step record reads this session's record before it writes, and a failing read there is unreadable, naming the record, never a throw a caller reads back as a write that may have landed
  test(`recording a delegated step whose declaration read ${nth} fails before the write is unreadable and writes nothing`, async (_$, on) => {
    const reads = { count: 0 }
    const world = createWorld(on, { branch: 'fix' }, {
      session: { flow: 'fix', issues: [1], info: { 1: { title: 'bug', labels: ['ready-for-agent'] } } },
      failRead: path => path.startsWith(`${records}/u/`) && ++reads.count === nth,
    })
    seedDelegation(world, 'coord', [1])
    const recorded = await recordDelegatedStep(createTestPort(world), '/flow approve', true)
    expect(recorded).toMatchObject({ kind: 'unreadable', failure: { what: 'this session\'s record', check: '/flow status' } })
    expect(world.sessions.get('sid')?.units[0]?.delegated).toBeUndefined()
  })
}

// contract: a /to-spec taken in a unit whose declared sub-issue's native parent cannot be read is not recorded as delegated, and a pane fault names the read and /flow status
test('a /to-spec in a unit whose delegation cannot be read is not recorded as delegated, and the pane names the read', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, {
    session: { flow: 'small-feature', issues: [1, 11], info: { 1: { title: 'a', labels: ['ready-for-agent'] }, 11: { title: 'sub', labels: [] } } },
    gh: args => args.some(arg => arg.includes('{number parent{')) ? { exitCode: 1, stderr: 'HTTP 502' } : undefined,
  })
  seedDelegation(world, 'coord', [1], { spawned: [1, 3, 7] })
  await startSkill($, 'to-spec')
  expect(world.sessions.get('sid')?.units[0]?.delegated).toBeUndefined()
  const status = await readFlowStatus($)
  expect(status).toContain('/to-spec was not recorded as delegated: whether this unit is delegated could not be read: the ancestor chain of #11 on GitHub is unreadable: ')
  const row = status?.split('\n').find(line => line.includes('/to-spec was not recorded as delegated')) ?? ''
  expect(row.split('; check ')).toHaveLength(2)
})

// contract: a /to-spec in a delegated unit whose delegated-step write fails, which may have landed, says on the pane that it may have been recorded as delegated and names /flow status, never that it was not recorded
test('a /to-spec whose delegated-step write fails says it may have been recorded, never that it was not', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, {
    session: { flow: 'small-feature', issues: [1], info: { 1: { title: 'a', labels: ['ready-for-agent'] } } },
    missSessionWrite: value => value.units.some(unit => unit.delegated?.includes('/to-spec')),
  })
  seedDelegation(world, 'coord', [1], { spawned: [1, 3, 7] })
  await startSkill($, 'to-spec')
  const status = await readFlowStatus($)
  expect(status).toContain('/to-spec may have been recorded as delegated')
  expect(status).toContain('check /flow status')
  expect(status).not.toContain('/to-spec was not recorded as delegated')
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

// contract: the Delegation row and the prompt line follow the parent the issue sync records: when the sync first answers outside the scope and then inside it, both change at the next sync, with no tool call between
test('a sub-issue the sync first reads outside the scope and then inside it shows delegated at the next sync, with no tool call between', async ($, on) => {
  const parents: Record<number, number> = { 11: 9 }
  const world = createWorld(on, { branch: 'feat' }, { parents, session: { flow: 'small-feature', issues: [1, 11],
    info: { 1: { title: 'a', labels: ['ready-for-agent'] }, 11: { title: 'sub', labels: [] } } } })
  seedDelegation(world, 'coord', [1], { spawned: [1, 3, 7] })
  await startSession($)
  await world.clock.advance(2 * tickMs)
  await world.clock.settle()
  expect(world.sessions.get('sid')?.info[11]).toMatchObject({ parent: 9 })
  expect(world.views.at(-1)?.meta.some(row => row.key === 'Delegation')).toBe(false)
  expect(await readPromptContext($)).not.toContain('This unit is delegated')
  parents[11] = 1
  await world.clock.advance(2 * tickMs)
  await world.clock.settle()
  expect(world.sessions.get('sid')?.info[11]).toMatchObject({ parent: 1 })
  expect(world.views.at(-1)?.meta).toContainEqual(expect.objectContaining({ key: 'Delegation', value: 'on' }))
  expect(await readPromptContext($)).toContain('This unit is delegated')
})

for (const [name, options, reason] of [
  ['the repository root', { failRun: failRootRead }, rootUnreadable],
  ['the rulesets', { rulesError: 500 }, 'the rulesets of main are unreadable'],
] as [string, Options, string][]) {
  // contract: a /flow delegate whose push guard read fails records and shows the ruleset as unknown, naming the read, never as absent
  test(`regression: /flow delegate shows the signed-commit ruleset unknown when ${name} cannot be read`, async ($, on) => {
    const world = createWorld(on, { branch: 'feat' }, { session: coordinator, ...options })
    const answer = (await runFlowCommand($, 'delegate #3')).text
    expect(answer).toContain(`${unknownRuleset}${reason}`)
    expect(answer).not.toContain('no signed-commit ruleset')
    const row = world.views.at(-1)?.meta.find(entry => entry.key === 'Delegating')
    expect(row?.value).toContain(`#3 · ${unknownRuleset}${reason}`)
    expect(row?.value).not.toContain('no signed-commit ruleset')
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
