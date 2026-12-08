import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { coversUnit, freshParents, lookUpParents, recordedParents } from '../../hooks/core/delegation-coverage'
import { mergeIssue } from '../../hooks/core/github-sync'
import { fail, succeed } from '../../hooks/lib/result'
import { parseScope } from '../../hooks/domain/delegation'
import { createEmptySession } from '../../hooks/domain/records'
import { tickMs } from '../../hooks/core/timing'
import type { DelegationScope } from '../../hooks/domain/delegation'
import { coordinator, guarded, noFlow } from '../support/builders'
import { spec, typed } from '../support/delegation'
import { createIssueGithub } from '../support/issue-github'
import { mergeA } from '../support/child-merge'
import { mergeThroughGate } from '../support/gates'
import { createHerdr } from '../support/herdr'
import type { HerdrAgent, HerdrHost } from '../support/herdr'
import { callModTool, declareFlow, enterOwnPrompt, inside } from '../support/helpers'
import { test } from '../support/kit'
import { become, mailBox, mailNudge, readBox, unitSession } from '../support/mail'
import { coveredSkips, gatedCheckout, gateOptions, seedUnit, tipA } from '../support/parallel-worktrees'
import { createSpawnWorld, repository } from '../support/spawn'
import { buildScope, coordinatorHost, createTestPort, createWorld, delegatedFile, markSpawned, records, root, scopeFile, seedDelegation } from '../support/world'
import type { Options, World } from '../support/world'

/** Issue 3 two levels under scope issue 1, through the branchless spec 30. */
const grandchild = { 3: 30, 30: 1 }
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

// contract: a grandchild is covered through the ancestor chain the issue sync recorded, with no GitHub read, a cache-only observation included
test('a grandchild is covered through its recorded chain, reading nothing from GitHub, cache-only included', async (_$, on) => {
  const world = arrangeCoordinator(on)
  await world.ready
  const info = { 3: { title: 't', labels: [], ancestors: [30, 1] } }
  const before = countChainReads(world)
  expect(await coversUnit(scopeOf([1]), [3], lookUpParents(createTestPort(world), recordedParents('unreadable', info)))).toEqual({ kind: 'yes' })
  const cacheOnly = { ...createTestPort(world), isGithubCacheOnly: true as const }
  expect(await coversUnit(scopeOf([1]), [3], lookUpParents(cacheOnly, recordedParents('read', info)))).toEqual({ kind: 'yes' })
  expect(countChainReads(world)).toBe(before)
})

// contract: a failed refresh of a recorded chain keeps the last good chain beside the failure and reports the failure, and coverage takes that kept chain for no current evidence
test('a failed chain refresh is recorded and reported, and coverage never trusts the chain it kept', async (_$, on) => {
  const kept = mergeIssue({ title: 't', labels: [], ancestors: [40] }, { issue: succeed({ state: 'OPEN', title: 't', url: 'u', labels: [], parent: 50 }),
    comments: undefined, subIssues: undefined, ancestors: fail('the ancestor chain of #3 is unreadable (gh api graphql): HTTP 502') })
  expect(kept).toEqual({ info: expect.objectContaining({ parent: 50, ancestors: [40], ancestorsFailure: { error: 'the ancestor chain of #3 is unreadable (gh api graphql): HTTP 502' } }),
    error: 'the ancestor chain of #3 is unreadable (gh api graphql): HTTP 502' })
  const world = arrangeCoordinator(on)
  await world.ready
  expect(await coversUnit(scopeOf([40]), [3], lookUpParents(createTestPort(world), recordedParents('unreadable', { 3: kept.info })))).toEqual({ kind: 'unreadable',
    failure: { what: 'the ancestor chain of #3', error: 'the issue sync\'s last refresh failed: the ancestor chain of #3 is unreadable (gh api graphql): HTTP 502', check: '/flow status' } })
})

// contract: a failed issue read still takes the chain read beside it, so coverage judges the fresh chain, never the one it replaced; an outage failing both keeps the last good facts whole
test('a failed issue read beside a fresh chain takes that chain, never the old one', async (_$, on) => {
  const previous = { state: 'OPEN', title: 't', url: 'u', labels: [], parent: 40, ancestors: [40] }
  const moved = mergeIssue(previous, { issue: fail('HTTP 502'), comments: undefined, subIssues: undefined, ancestors: succeed([50]) })
  expect(moved.info).toEqual({ ...previous, ancestors: [50] })
  expect(mergeIssue(previous, { issue: fail('HTTP 502'), comments: undefined, subIssues: undefined, ancestors: fail('HTTP 503') }).info).toEqual(previous)
  const world = arrangeCoordinator(on)
  await world.ready
  expect(await coversUnit(scopeOf([40]), [3], lookUpParents(createTestPort(world), recordedParents('unreadable', { 3: moved.info })))).toEqual({ kind: 'no' })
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
  world.files.set(`${records}/host/unit.json`, JSON.stringify(coordinatorHost))
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [3] })).deny).toContain('runs in session unit')
  world.files.set(scopeFile('coord'), buildScope('coord', [1]))
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [3] })).deny).toBeUndefined()
})

// contract: the user-mail notification reaches a nested unit's forwarded question through the scope's admitted issues
test('a forwarded question of a nested admitted unit notifies the coordinator', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, herdrEnv: inside, parents: { 12: 30, 30: 1 },
    gh: args => args[0] === 'issue' && args[1] === 'comment' ? { stdout: `https://github.com/o/r/issues/${args[2]}#issuecomment-1\n` } : undefined })
  world.files.set(scopeFile('sid'), JSON.stringify({ ...JSON.parse(buildScope('sid', [1])) as object, admitted: [12] }))
  markSpawned(world, [12], unitSession)
  world.seedChat(unitSession, createEmptySession(unitSession))
  become(world, unitSession)
  expect((await callModTool($, 'send', { kind: 'question', body: 'Where does the store live?', options: ['a', 'b'] })).isError).toBe(false)
  const [question] = readBox(world, mailBox('coordinator-sid'), 'new')
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  expect((await callModTool($, 'send', { kind: 'question', to: 'user', forward: question!.id, body: 'yours' })).isError).toBe(false)
  await $.classic.FileChanged({ file_path: `${mailBox('user')}/new/${question!.id}.1.json`, event: 'add' } as never)
  expect(world.notifications).toEqual(['#12 asks you: Where does the store live? — /flow inbox'])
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

// contract: the coordinator's writes under a nested spec are never held to a produced flow's Tickets guard
test('the coordinator\'s edit under a nested spec is exempt from the Tickets guard', async ($, on) => {
  const github = createIssueGithub({ issues: { 1: {}, 30: { parent: 1 }, 5: { labels: ['ready-for-agent', ...typed] } } })
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, gh: github.gh, ...guarded() })
  world.files.set(scopeFile('sid'), buildScope('sid', [1]))
  const edited = await callModTool($, 'issue_edit', { number: 5, parent: 30 })
  expect(edited.text).not.toContain('/to-tickets')
  expect(github.issues.get(5)?.parent).toBe(30)
})

// contract: the stall and dead-unit watchdog reaches a nested unit through the scope's admitted issues
test('the watchdog reports a dead nested unit the scope admitted', async ($, on) => {
  const agent: HerdrAgent = { status: 'blocked', name: 'issue-12' }
  const herdr: HerdrHost = { workspaces: [{ id: 'w1', label: 'wa-spawn:12', path: '/wt/12', agent }], screen: '' }
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, herdrEnv: { ...inside, CLAUDE_CONFIG_DIR: '/claude' }, herdrReply: createHerdr(herdr) })
  world.files.set(scopeFile('sid'), JSON.stringify({ ...JSON.parse(buildScope('sid', [1])) as object, admitted: [12] }))
  markSpawned(world, [12], unitSession)
  world.seedChat(unitSession, createEmptySession(unitSession))
  world.files.set(`${records}/host/${unitSession}.json`, JSON.stringify({ ...coordinatorHost, pid: 300, pidStart: '8000' }))
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  await world.clock.advance(tickMs * 3)
  await world.clock.settle()
  const box = mailBox('coordinator-sid')
  const reports = [...world.files.entries()].filter(([path]) => path.startsWith(`${box}/new/`) || path.startsWith(`${box}/cur/`))
    .map(([, text]) => JSON.parse(text) as { body: string; author: string }).filter(message => message.author === 'mod').map(message => message.body)
  expect(reports).toEqual(['#12 is dead: its session\'s process ended; `spawn 12` resumes it.'])
})
