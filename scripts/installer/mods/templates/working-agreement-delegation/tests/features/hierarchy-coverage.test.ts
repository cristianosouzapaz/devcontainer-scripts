import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { coversUnit, freshParents, lookUpParents, recordedParents, refreshParents } from '../../hooks/core/delegation-coverage'
import { parseScope } from '../../hooks/domain/delegation'
import { createEmptySession } from '../../hooks/domain/records'
import { tickMs } from '../../hooks/core/timing'
import type { DelegationScope } from '../../hooks/domain/delegation'
import { coordinator, noFlow } from '../support/builders'
import { spec } from '../support/delegation'
import { createIssueGithub } from '../support/issue-github'
import { mergeA } from '../support/child-merge'
import { mergeThroughGate } from '../support/gates'
import { createHerdr } from '../support/herdr'
import type { HerdrAgent, HerdrHost } from '../support/herdr'
import { callModTool, declareFlow, inside } from '../support/helpers'
import { test } from '../support/kit'
import { mailBox, unitSession } from '../support/mail'
import { createAgent, createSpawnWorld, flagValue, readMail, readSpawnRecord, repository, runTick, seedVerifies, unitArgvs } from '../support/spawn'
import type { Agent } from '../support/spawn'
import { describeEscalationStop } from '../../hooks/core/escalation'
import { coveredSkips, gatedCheckout, gateOptions, seedUnit, tipA } from '../support/parallel-worktrees'
import { buildScope, coordinatorHost, createGate, createTestPort, createWorld, delegatedFile, markSpawned, records, root, scopeFile, seedDelegation, seedHostRecord } from '../support/world'
import type { Options, World } from '../support/world'

/** Issue 3 two levels under scope issue 1, through the branchless spec 30. */
const grandchild = { 3: 30, 30: 1 }
/** Issue 12 two levels under scope issue 1, through 30, as GitHub answers it to a spawn world. */
const nestedIssues = { 1: { labels: [] }, 30: { parent: 1, labels: [] }, 12: { parent: 30 } }
/** The tool descriptions that state the scope gate's refusals. */
const scopedDescriptions = ['unit_prompt', 'unit_read']
/** The refusals a call past the scope never carries. */
const scopeRefusals = ['is not in this coordinator', 'delegates nothing', 'cannot tell whether', 'delegation scope']
/** Each coordinator unit tool on issue 3, with the arguments beside the number and a fragment of its next check's refusal once past the scope. */
const tools: [string, Record<string, unknown>, string][] = [
  ['spawn', {}, 'is not triaged'],
  ['retire_unit', { reason: 'r', cost: 'low' }, 'has no unit branch'],
  ['escalate_unit', { reason: 'r' }, 'has no unit spawn started'],
  ['approve_unit', { kind: 'approve', diagnosis: 'https://github.com/o/r/issues/3#issuecomment-1', red: 'x', alternatives: 'a', reason: 'r', cost: 'low' }, 'has no spawned unit'],
  ['skip_unit', { step: 'diagnose', alternatives: 'a', reason: 'r', cost: 'low' }, 'has no unit spawn started'],
  ['follow_up_unit', { issue: 3, alternatives: 'a', reason: 'r', cost: 'low' }, 'has no unit spawn started'],
]

/**
 * Reads a scope as the mod parses it.
 * @param issues - The scope's issues.
 * @param admitted - The issues spawn admitted through an ancestor.
 * @returns The scope.
 */
function scopeOf(issues: number[], admitted?: number[]): DelegationScope {
  const scope = parseScope({ ...JSON.parse(buildScope('sid', issues)) as object, ...admitted ? { admitted } : {} })
  if (!scope) throw new Error('unparsable scope')
  return scope
}

/**
 * Counts the hierarchy reads of ancestor chains the world answered.
 * @param world - The world.
 * @returns How many ran.
 */
const countChainReads = (world: World): number => world.runs.filter(run => /i\d+:issue\(number:\d+\)\{number parent\{/.test(run)).length

/**
 * Builds a coordinator world inside herdr whose scope holds issue 1.
 * @param on - The test's hook registration.
 * @param options - Options beside the defaults.
 * @returns The world.
 */
function arrangeCoordinator(on: On, options: Options = {}): World {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, herdrEnv: inside, parents: grandchild, ...options })
  world.files.set(scopeFile('sid'), buildScope('sid', [1]))
  return world
}

// group: Coverage
// contract: a grandchild of a scope issue is covered through its fresh ancestor chain
test('a grandchild is covered through an ancestor read fresh', async (_$, on) => {
  const world = arrangeCoordinator(on)
  await world.ready
  expect(await coversUnit(scopeOf([1]), [3], lookUpParents(createTestPort(world), freshParents(true)))).toEqual({ kind: 'yes' })
  expect(await coversUnit(scopeOf([7]), [3], lookUpParents(createTestPort(world), freshParents(true)))).toEqual({ kind: 'no' })
})

// contract: a grandchild is covered through the ancestor chain the parents refresh cached, with no GitHub read, whatever a missing chain would get
test('a grandchild is covered through its cached chain, reading nothing from GitHub', async (_$, on) => {
  const world = arrangeCoordinator(on)
  await world.ready
  markSpawned(world, [3])
  await refreshParents(createTestPort(world), true)
  const before = countChainReads(world)
  for (const ifMissing of ['unreadable', 'read'] as const) {
    expect(await coversUnit(scopeOf([1]), [3], lookUpParents(createTestPort(world), recordedParents(ifMissing)))).toEqual({ kind: 'yes' })
  }
  expect(countChainReads(world)).toBe(before)
})

// contract: with the parents refresh's last read failed, a coverage judgement answers unreadable, naming the refresh's error, and never takes the chain an earlier refresh cached
test('a failed parents refresh leaves coverage unreadable, naming its error, never the chain cached before', async (_$, on) => {
  const github = { isDown: false }
  const world = arrangeCoordinator(on, { gh: args => github.isDown && args.some(arg => arg.includes('{number parent{')) ? { exitCode: 1, stderr: 'HTTP 502' } : undefined })
  await world.ready
  markSpawned(world, [3])
  await refreshParents(createTestPort(world), true)
  github.isDown = true
  await refreshParents(createTestPort(world), true)
  expect(await coversUnit(scopeOf([1]), [3], lookUpParents(createTestPort(world), recordedParents('unreadable')))).toEqual({ kind: 'unreadable',
    failure: { what: 'the ancestor chain of #3', error: expect.stringMatching(/^the parents refresh's last read failed: .*HTTP 502/), check: '/flow report' } })
})

// contract: of two overlapping parents refreshes, as a session start's and a tick's, the one started first and answered last never replaces the chains the later one cached
test('a parents refresh answered after a later one keeps the later refresh\'s chains', async (_$, on) => {
  const held = createGate()
  const reached = createGate()
  const hold = { isOn: true }
  const options: Options = { session: coordinator, herdrEnv: inside, parents: grandchild, beforeRun: async argv => {
    if (!hold.isOn || !argv.some(arg => arg.includes('{number parent{'))) return
    hold.isOn = false
    reached.open()
    await held.promise
  } }
  const world = createWorld(on, { branch: 'main' }, options)
  world.files.set(scopeFile('sid'), buildScope('sid', [1]))
  await world.ready
  markSpawned(world, [3])
  const older = refreshParents(createTestPort(world), true)
  await reached.promise
  options.parents = { 3: 7 }
  await refreshParents(createTestPort(world), true)
  options.parents = grandchild
  held.open()
  await older
  expect(await coversUnit(scopeOf([1]), [3], lookUpParents(createTestPort(world), recordedParents('unreadable')))).toEqual({ kind: 'no' })
})

// contract: a chain that cannot be read complete is unreadable, never no and never top-level, and names the read
test('an incomplete chain is unreadable, naming the read', async (_$, on) => {
  const world = arrangeCoordinator(on, { gh: args => args.some(arg => arg.includes('{number parent{')) ? { stdout: JSON.stringify({ data: { repository: { nameWithOwner: 'o/r', i3: { number: 3 } } } }) } : undefined })
  await world.ready
  expect(await coversUnit(scopeOf([1]), [3], lookUpParents(createTestPort(world), freshParents(true)))).toEqual({ kind: 'unreadable',
    failure: { what: 'the ancestor chain of #3 on GitHub', error: 'the parent field of #3 is missing', check: 'gh issue view 3' } })
})

for (const [tool, args, next] of tools) {
  // contract: every coordinator unit tool accepts a grandchild of a scope issue, so nested work is delegated end to end
  test(`${tool} on a grandchild of a scope issue proceeds past the scope`, async ($, on) => {
    const world = arrangeCoordinator(on)
    await world.ready
    const reply = await callModTool($, tool, { number: 3, ...args })
    for (const refusal of scopeRefusals) expect(reply.text).not.toContain(refusal)
    expect(reply.text).toContain(next)
  })
}

// group: Admitted issues
// contract: spawn records a unit it admits through an ancestor in the scope file, so the judgements that never read GitHub reach it
test('spawn admits a grandchild in the scope file, and a declaration elsewhere is refused while its unit runs', async ($, on) => {
  const world = createSpawnWorld(on, [], { 5: { labels: [] }, 30: { parent: 5, labels: [] }, 12: { parent: 30 } }, {}, repository())
  await world.ready
  world.files.set(scopeFile('sid'), buildScope('sid', [5]))
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(JSON.parse(world.files.get(scopeFile('sid')) ?? '{}')).toMatchObject({ issues: [5], admitted: [12] })
})

// contract: a declaration of a nested issue whose spawned unit runs in another session is refused through the scope's admitted issues
test('a nested unit admitted by the scope holds its issue against another session\'s declaration', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  world.files.set(scopeFile('coord'), JSON.stringify({ ...JSON.parse(buildScope('coord', [1])) as object, admitted: [3] }))
  markSpawned(world, [3], 'unit')
  seedHostRecord(world, 'unit', JSON.stringify(coordinatorHost))
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [3] })).deny).toContain('runs in session unit')
  world.files.set(scopeFile('coord'), buildScope('coord', [1]))
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [3] })).deny).toBeUndefined()
})

/**
 * Spawns issue 12, two levels under scope issue 1, at haiku with effort low, then leaves it out of the scope's admitted issues, as a unit
 * another coordinator session spawned is; its agent is idle.
 * @param $ - The test's engine.
 * @param on - The test's hook registration.
 * @param options - Further world options.
 * @returns The world and the unit's agent.
 */
async function spawnUnadmitted($: Engine, on: On, options: Options = {}): Promise<{ world: World; agent: Agent }> {
  const agent = createAgent()
  const world = createSpawnWorld(on, [], nestedIssues, options, repository(), agent)
  await world.ready
  world.files.set(scopeFile('sid'), buildScope('sid', [1]))
  expect((await callModTool($, 'spawn', { number: 12, model: 'haiku', effort: 'low', reason: 'a typo fix' })).isError).toBe(false)
  agent.isWorking = false
  world.files.set(scopeFile('sid'), buildScope('sid', [1]))
  return { world, agent }
}

/**
 * Gives the coordinator's scope the world's live coordinator process, keeping its other fields, since a test process records no host of its own.
 * @param world - The world.
 */
function pinCoordinatorHost(world: World): void {
  world.files.set(scopeFile('sid'), JSON.stringify({ ...JSON.parse(world.files.get(scopeFile('sid')) ?? '{}') as object, host: coordinatorHost }))
}

/**
 * Calls declare_flow on issue 12 from another session that declared no flow, then returns to the coordinator's chat.
 * @param $ - The test's engine.
 * @param world - The world.
 * @returns The denial, or undefined when the declaration went ahead.
 */
async function declareElsewhere($: Engine, world: World): Promise<string | undefined> {
  pinCoordinatorHost(world)
  const was = world.chat.id
  world.seedChat('other', createEmptySession('other'))
  world.chat.id = 'other'
  try {
    return (await callModTool($, 'declare_flow', { flow: 'fix', issues: [12] })).deny
  } finally {
    world.chat.id = was
  }
}

/**
 * Judges issue 12's unit's next Verify after two red ones, as its own session would, from the records on disk.
 * @param world - The world, left in the coordinator's chat.
 * @returns The escalation stop's kind, or `runs` when Verify runs unnoted.
 */
async function judgeNestedVerify(world: World): Promise<string> {
  await seedVerifies(world, ['fail', 'fail'])
  pinCoordinatorHost(world)
  const unit = String(readSpawnRecord(world, 12).sessionId)
  world.seedChat(unit, JSON.parse(world.files.get(`${records}/s/${unit}.json`) ?? '{}') as Parameters<World['seedChat']>[1])
  const was = world.chat.id
  world.chat.id = unit
  try {
    return (await describeEscalationStop(createTestPort(world)))?.kind ?? 'runs'
  } finally {
    world.chat.id = was
  }
}

/**
 * Reads the bodies of the mod's messages in the coordinator's mailbox, unread and read.
 * @param world - The world.
 * @returns The bodies.
 */
const readModReports = (world: World): string[] => [...world.files.entries()]
  .filter(([path]) => path.startsWith(`${mailBox('coordinator-sid')}/new/`) || path.startsWith(`${mailBox('coordinator-sid')}/cur/`))
  .map(([, text]) => JSON.parse(text) as { body: string; author: string }).filter(message => message.author === 'mod').map(message => message.body)

// group: One scope proof
// contract: escalate_unit on a nested issue whose idle unit another coordinator session spawned escalates it, and the scope admits the issue
test('escalate_unit escalates an idle nested unit another session spawned, and admits its issue', async ($, on) => {
  const { world } = await spawnUnadmitted($, on)
  expect(await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).toEqual({ text: expect.stringContaining('#12 escalated'), isError: false })
  expect(JSON.parse(world.files.get(scopeFile('sid')) ?? '{}')).toMatchObject({ issues: [1], admitted: [12] })
})

// contract: escalate_unit on a nested issue whose working unit another coordinator session spawned escalates it at the tick after it goes idle
test('escalate_unit on a working nested unit another session spawned escalates it at the tick after it goes idle', async ($, on) => {
  const { world, agent } = await spawnUnadmitted($, on)
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  agent.isWorking = true
  expect((await callModTool($, 'escalate_unit', { number: 12, reason: 'a design decision' })).text).toContain('applied once it is idle')
  agent.isWorking = false
  await world.clock.advance(tickMs)
  await world.clock.settle()
  expect(flagValue(unitArgvs(world)[1], '--effort')).toBe('high')
})

// contract: after one unit_prompt on a nested issue whose live unit another coordinator session spawned, another session's declaration of the issue is denied
test('a unit_prompt admits a live nested unit, so another session\'s declaration of its issue is denied', async ($, on) => {
  const { world } = await spawnUnadmitted($, on)
  seedHostRecord(world, String(readSpawnRecord(world, 12).sessionId), JSON.stringify(coordinatorHost))
  await callModTool($, 'unit_prompt', { number: 12, text: 'go on' })
  expect(await declareElsewhere($, world)).toContain('runs in session')
})

// contract: after one unit_prompt on a nested issue whose unit is dead, the watchdog reports it
test('a unit_prompt admits a dead nested unit, which the watchdog reports', async ($, on) => {
  const agent: HerdrAgent = { status: 'blocked', name: 'issue-12' }
  const herdr: HerdrHost = { workspaces: [{ id: 'w1', label: 'wa-spawn:12', path: '/wt/12', agent }], screen: '' }
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, herdrEnv: { ...inside, CLAUDE_CONFIG_DIR: '/claude' }, herdrReply: createHerdr(herdr),
    parents: { 12: 30, 30: 1 } })
  world.files.set(scopeFile('sid'), buildScope('sid', [1]))
  markSpawned(world, [12], unitSession, () => '/wt/12')
  world.seedChat(unitSession, createEmptySession(unitSession))
  seedHostRecord(world, unitSession, JSON.stringify({ ...coordinatorHost, pid: 300, pidStart: '8000' }))
  await callModTool($, 'unit_prompt', { number: 12, text: 'go on' })
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  await world.clock.advance(tickMs * 3)
  await world.clock.settle()
  expect(readModReports(world)).toContain('#12 is dead: its session\'s process ended; `spawn 12` resumes it, unless a host restore is under way, which resumes it itself.')
})

// contract: with no unit tool call, the coordinator's tick admits a nested issue whose started unit a gone coordinator spawned once its chain reaches the scope, so the declaration hold and the escalation stop apply; the tick after the issue is re-parented outside the scope drops the admission
test('the tick admits a live nested unit a gone coordinator spawned, and drops it once re-parented outside the scope', async ($, on) => {
  const options: Options = { session: coordinator, herdrEnv: inside, parents: { 12: 30, 30: 1 } }
  const world = createWorld(on, { branch: 'main' }, options)
  world.files.set(scopeFile('sid'), buildScope('sid', [1]))
  markSpawned(world, [12], unitSession)
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...readSpawnRecord(world, 12), model: 'haiku', effort: 'low' }))
  seedHostRecord(world, unitSession, JSON.stringify(coordinatorHost))
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  await runTick(world)
  expect(await declareElsewhere($, world)).toContain('runs in session')
  expect(await judgeNestedVerify(world)).toBe('refused')
  options.parents = { 12: 30 }
  await runTick(world)
  expect(JSON.parse(world.files.get(scopeFile('sid')) ?? '{}')).not.toHaveProperty('admitted')
})

// contract: after one unit_prompt on a nested issue whose unit runs below the escalation target, its next Verify after two red ones is refused
test('a unit_prompt admits a nested unit below the target, so its Verify after two reds is refused', async ($, on) => {
  const { world } = await spawnUnadmitted($, on)
  await callModTool($, 'unit_prompt', { number: 12, text: 'go on' })
  expect(await judgeNestedVerify(world)).toBe('refused')
})

// contract: a unit_prompt whose admission cannot be written to the scope file is refused naming the file, and writes no mail
test('a unit_prompt whose admission cannot be written is refused naming the scope file, and sends nothing', async ($, on) => {
  const fault = { isOn: false }
  const { world } = await spawnUnadmitted($, on, { renameFails: target => fault.isOn && target === scopeFile('sid') })
  const before = readMail(world, 12).length
  fault.isOn = true
  expect(await callModTool($, 'unit_prompt', { number: 12, text: 'go on' })).toEqual({ text: expect.stringContaining(scopeFile('sid')), isError: true })
  expect(readMail(world, 12)).toHaveLength(before)
})

// contract: a unit tool call whose scope reads at the gate and not at the admission is refused naming the scope file, with nothing changed
test('a spawn whose scope cannot be read at the admission is refused naming the scope file, with nothing changed', async ($, on) => {
  const fault = { isOn: false }
  const world = arrangeCoordinator(on, { failRead: path => fault.isOn && path === scopeFile('sid'), beforeRun: argv => {
    if (argv.some(arg => arg.includes('{number parent{'))) fault.isOn = true
  } })
  await world.ready
  const before = { files: new Map(world.files), herdr: world.herdrCalls.length }
  const reply = await callModTool($, 'spawn', { number: 3 })
  expect(reply).toEqual({ text: expect.stringContaining(`admitting #3 in this coordinator's scope file ${scopeFile('sid')} failed: `), isError: true })
  expect(reply.text).toContain('nothing was changed')
  // why: the first layer hook of a load, this call, stamps the caller's own host record, which is the layer's housekeeping and no record of the refused call.
  const ownHost = `${records}/dhost/sid.json`
  expect([...world.files.keys()].filter(path => !before.files.has(path))).toEqual([ownHost])
  expect({ files: new Map([...world.files].filter(([path]) => path !== ownHost)), herdr: world.herdrCalls.length }).toEqual(before)
})

// contract: a unit tool call the scope gate proved covered and a later check refused still admits the nested issue
test('escalate_unit on a nested issue with no spawn record is refused past the gate, and still admits it', async ($, on) => {
  const world = arrangeCoordinator(on)
  await world.ready
  expect((await callModTool($, 'escalate_unit', { number: 3, reason: 'r' })).text).toContain('has no unit spawn started')
  expect(JSON.parse(world.files.get(scopeFile('sid')) ?? '{}')).toMatchObject({ issues: [1], admitted: [3] })
})

// contract: the descriptions of the scoped unit tools name only the refusals the scope gate makes
test('the scoped unit tools describe only the scope gate\'s refusals', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator })
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  for (const tool of scopedDescriptions) {
    expect(world.toolDescriptions.get(tool)).toContain('this coordinator delegates nothing, the issue has no ancestor in the scope, or the scope or the issue\'s ancestors cannot be read')
    expect(world.toolDescriptions.get(tool)).not.toContain('is only a sub-issue')
  }
})

// group: Plan and merge
// contract: plan lists the scope issue's nested ticket as able to start, and its container with spawn's refusal
test('plan lists a nested ticket and its container with the refusal', async ($, on) => {
  const checkout = repository()
  checkout.graph = { ...checkout.graph!, refs: { ...checkout.graph!.refs, 'chore/5-integrate': 'p1' } }
  const world = createSpawnWorld(on, [], { 5: { labels: [] }, 30: { parent: 5 }, 12: { parent: 30 } }, {}, checkout)
  await world.ready
  world.files.set(scopeFile('sid'), buildScope('sid', [5]))
  const plan = (await callModTool($, 'plan')).text
  expect(plan).toMatch(/^#12 [^\n]*can start now from chore\/5-integrate/m)
  expect(plan).toContain('#30 is a container: spawn its children: #12')
})

/**
 * Merges child `a` of issue 2 into the unit branch of issue 11, a nested holder two levels under scope issue 1 that no session declared.
 * @param $ - The test's engine.
 * @param on - The test's hook registration.
 * @returns The merge's outcome and the world.
 */
async function mergeIntoNested($: Engine, on: On): Promise<{ text: string; isError: boolean; par: string | undefined }> {
  const holder = 'feat/11-holder'
  const live = gatedCheckout(git => ({ ...git, refs: { ...git.refs, [holder]: 'p1' }, created: { a: holder } }))
  live.worktrees = { '/repo': { branch: 'main' }, '/holder': { branch: holder }, '/a': { branch: 'a' } }
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, parents: { 2: 11, 11: 10, 10: 1 } })
  await world.ready
  await seedUnit(world, 'child', { branch: 'a', issues: [2] }, { skips: coveredSkips(), base: 'p1', baseBranch: holder })
  markSpawned(world, [2], 'child')
  world.files.set(scopeFile('sid'), buildScope('sid', [1, 2]))
  for (const sha of ['a1', tipA]) world.files.set(delegatedFile(sha), JSON.stringify({ v: 1, key: sha, sha, branch: 'a' }))
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  return { ...merged, par: live.graph?.refs[holder] }
}

// contract: merge_child knows a nested holder's unit branch as a parent through the scope's live descendants
test('merge_child merges a child into a nested holder\'s branch', async ($, on) => {
  expect(await mergeIntoNested($, on)).toMatchObject({ isError: false, text: expect.stringContaining('Merged a into feat/11-holder'), par: mergeA })
})

// group: Composition with the produced-flow guards
// contract: a unit delegated through an ancestor keeps a delegated unit's strictness: its spec needs a Delegated decisions section
test('a nested delegated unit keeps its delegated strictness', async ($, on) => {
  const github = createIssueGithub({ issues: { 1: {}, 30: { parent: 1 }, 3: { parent: 30 } } })
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, isSleepInstant: true, gh: github.gh })
  seedDelegation(world, 'coord', [1], { spawned: [3] })
  await declareFlow($, 'small-feature', [3])
  expect((await callModTool($, 'issue_create', spec)).text).toContain('needs a Delegated decisions section')
})

// contract: the stall and dead-unit watchdog reaches a nested unit through the scope's admitted issues
test('the watchdog reports a dead nested unit the scope admitted', async ($, on) => {
  const agent: HerdrAgent = { status: 'blocked', name: 'issue-12' }
  const herdr: HerdrHost = { workspaces: [{ id: 'w1', label: 'wa-spawn:12', path: '/wt/12', agent }], screen: '' }
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, herdrEnv: { ...inside, CLAUDE_CONFIG_DIR: '/claude' }, herdrReply: createHerdr(herdr),
    parents: { 12: 30, 30: 1 } })
  world.files.set(scopeFile('sid'), JSON.stringify({ ...JSON.parse(buildScope('sid', [1])) as object, admitted: [12] }))
  markSpawned(world, [12], unitSession, () => '/wt/12')
  world.seedChat(unitSession, createEmptySession(unitSession))
  seedHostRecord(world, unitSession, JSON.stringify({ ...coordinatorHost, pid: 300, pidStart: '8000' }))
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  await world.clock.advance(tickMs * 3)
  await world.clock.settle()
  const box = mailBox('coordinator-sid')
  const reports = [...world.files.entries()].filter(([path]) => path.startsWith(`${box}/new/`) || path.startsWith(`${box}/cur/`))
    .map(([, text]) => JSON.parse(text) as { body: string; author: string }).filter(message => message.author === 'mod').map(message => message.body)
  expect(reports).toEqual(['#12 is dead: its session\'s process ended; `spawn 12` resumes it, unless a host restore is under way, which resumes it itself.'])
})

// contract: spawn's registered description states the holder rule: an issue with a holder starts from the holder's branch only once every open blocker that is not one of its ancestors is integrated there
test('spawn describes the holder rule', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator })
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  expect(world.toolDescriptions.get('spawn')).toContain('An issue with a holder (its nearest ancestor with a unit branch) starts from the holder\'s branch only once every open blocker that is not one of its ancestors is integrated there.')
})
