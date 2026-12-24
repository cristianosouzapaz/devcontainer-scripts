import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'
import { seedUnit } from '../support/parallel-worktrees'
import { callModTool, readRevision, settleWhileClockRuns } from '../support/helpers'
import type { HerdrWorkspace } from '../support/herdr'
import { test } from '../support/kit'
import { mailBox, readBox } from '../support/mail'
import { buildScope, markSpawned, records, scopeFile, testEpoch, makeUnitBoxes } from '../support/world'
import type { Checkout, Options, World } from '../support/world'
import { namedAgent, github, repository, createSpawnWorld, herdrRuns, readSpawnRecord, seedFinishedUnit, arrangeFinishedBeside } from '../support/spawn'
/** A stale branch of issue 12 whose name sorts before the unit's own `feat/12-spawn-a-unit`. */
const staleBranch = 'feat/12-a-stale-try'

/**
 * Adds local branches to a repository, as a user's earlier work leaves them.
 * @param checkout - The repository.
 * @param refs - The branches and the commits they point at.
 */
function addBranches(checkout: Checkout, refs: Record<string, string>): void {
  checkout.graph = { ...checkout.graph ?? { commits: {}, refs: {} }, refs: { ...checkout.graph?.refs, ...refs } }
}

/**
 * Tells whether a world read an issue's title from GitHub, as the exact-name step does.
 * @param world - The world.
 * @returns Whether it ran a title read.
 */
const hasReadTitle = (world: World): boolean => world.runs.some(run => /issue\(number:\d+\)\{title\}/.test(run))

// contract: spawn of a declared unit resumes on the branch its session declares, never on a stale branch of its issue whose name sorts first, and leaves that branch untouched
test('a spawned unit with a stale branch of its issue sorting first is reused on its own branch, and the stale branch is untouched', async ($, on) => {
  const checkout = repository()
  const world = createSpawnWorld(on, [], { 12: {} }, {}, checkout)
  await world.ready
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  await seedUnit(world, String(readSpawnRecord(world, 12).sessionId), { branch: 'feat/12-spawn-a-unit', issues: [12] })
  addBranches(checkout, { [staleBranch]: 'm0' })
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('#12 already runs on feat/12-spawn-a-unit'), isError: false })
  expect(await readRevision(world, staleBranch)).toBe('m0')
  expect(herdrRuns(world, 'worktree')).toHaveLength(1)
})

// contract: spawn starts and changes nothing while the unit host lists two units of the issue: both are named, never one picked
test('a spawned unit the host lists twice is refused, naming both, and nothing starts', async ($, on) => {
  const workspaces: HerdrWorkspace[] = [{ id: 'w1', label: 'wa-spawn:12', path: '/wt/a' }, { id: 'w2', label: 'wa-spawn:12', path: '/wt/a' }]
  const world = createSpawnWorld(on, workspaces, { 12: {} }, {}, repository({ '/wt/a': { branch: 'feat/12-spawn-a-unit' } }))
  await world.ready
  markSpawned(world, [12], 'unit-12', () => '/wt/a')
  const before = world.files.get(`${records}/spawn/12.json`)
  const outcome = await callModTool($, 'spawn', { number: 12 })
  expect(outcome).toEqual({ text: expect.stringContaining('two units of #12 are listed: `herdr workspace close w1`, `herdr workspace close w2`; close the stray one'), isError: true })
  expect(outcome.text).toContain('nothing started')
  expect(herdrRuns(world, 'agent start')).toEqual([])
  expect(world.files.get(`${records}/spawn/12.json`)).toBe(before)
})

// contract: plan never judges an issue's slot from one of two units the host lists for it: the slot reads unknown, naming both
test('plan reads the slot of an issue the host lists twice as unknown, naming both', async ($, on) => {
  const workspaces: HerdrWorkspace[] = [{ id: 'w1', label: 'wa-spawn:12', path: '/wt/a' }, { id: 'w2', label: 'wa-spawn:12', path: '/wt/a' }]
  const world = createSpawnWorld(on, workspaces, { 12: {} }, {}, repository({ '/wt/a': { branch: 'feat/12-spawn-a-unit' } }))
  await world.ready
  markSpawned(world, [12], 'unit-12', () => '/wt/a')
  const line = (await callModTool($, 'plan')).text.split('\n').find(entry => entry.startsWith('#12 '))
  expect(line).toContain('two units of #12 are listed: `herdr workspace close w1`, `herdr workspace close w2`; close the stray one')
  expect(line).not.toContain('retire')
})

// contract: a spawn record whose branch was deleted, its mirror still naming it, leaves no candidate, so spawn cuts a new branch without reading GitHub for the title
test('a spawn record whose unit branch was deleted cuts a new branch, and with no candidate branch GitHub is not read for the title', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: {} })
  await world.ready
  markSpawned(world, [12], 'unit-12')
  await seedUnit(world, 'unit-12', { branch: 'feat/12-spawn-a-unit', issues: [12] })
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('m0')
  expect(hasReadTitle(world)).toBe(false)
})

// contract: a spawned unit with no declaration and no workspace whose branch was renamed starts nothing, naming the exact name spawn gives it and the git branch -m fix
test('a spawned unit whose branch was renamed, with no declaration and no workspace, starts nothing and names the exact name and the rename', async ($, on) => {
  const checkout = repository()
  addBranches(checkout, { 'feat/12-old-name': 'm0' })
  const world = createSpawnWorld(on, [], { 12: {} }, {}, checkout)
  await world.ready
  markSpawned(world, [12], 'unit-12')
  const outcome = await callModTool($, 'spawn', { number: 12 })
  expect(outcome).toEqual({ text: expect.stringContaining('none of feat/12-old-name is the exact name spawn gives it, feat/12-spawn-a-unit'), isError: true })
  expect(outcome.text).toContain('`git branch -m feat/12-old-name feat/12-spawn-a-unit`')
  expect(herdrRuns(world, 'agent start')).toEqual([])
})

// contract: when the exact-name step cannot read the title from GitHub, spawn starts nothing and names the read
test('a spawned unit whose title GitHub cannot give at the exact-name step starts nothing, naming the read', async ($, on) => {
  const checkout = repository()
  addBranches(checkout, { 'feat/12-old-name': 'm0' })
  const issues = { 12: {} }
  const world = createSpawnWorld(on, [], issues, { gh: args => args.some(arg => /issue\(number:12\)\{title\}/.test(arg)) ? { exitCode: 1, stderr: 'gh: HTTP 502' } : github(issues)?.(args) }, checkout)
  await world.ready
  markSpawned(world, [12], 'unit-12')
  const outcome = await callModTool($, 'spawn', { number: 12 })
  expect(outcome).toEqual({ text: expect.stringContaining("#12's title is unreadable"), isError: true })
  expect(outcome.text).toContain('`gh issue view 12 --json title`')
  expect(herdrRuns(world, 'agent start')).toEqual([])
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('')
})

// contract: when the session record and the unit's workspace name different branches, the session record wins and spawn resumes in the workspace, naming both
test('a unit whose session record and workspace name different branches resumes in the workspace, naming both branches', async ($, on) => {
  const workspaces: HerdrWorkspace[] = [{ id: 'w5', label: 'wa-spawn:12', path: '/wt/12-other' }]
  const checkout = repository({ '/wt/12-other': { branch: 'fix/12-other' } })
  addBranches(checkout, { 'feat/12-spawn-a-unit': 'm0' })
  const world = createSpawnWorld(on, workspaces, { 12: {} }, {}, checkout)
  await world.ready
  markSpawned(world, [12], 'unit-12', () => '/wt/12-other')
  await seedUnit(world, 'unit-12', { branch: 'feat/12-spawn-a-unit', issues: [12] })
  const outcome = await callModTool($, 'spawn', { number: 12 })
  expect(outcome.text).toContain('on feat/12-spawn-a-unit')
  expect(outcome.text).toContain('its workspace checkout /wt/12-other is on fix/12-other, while its session record names feat/12-spawn-a-unit')
  expect(herdrRuns(world, 'agent start')[0]).toContain('--pane w5:p1')
})

// contract: a spawned unit that has not declared is found through its wa-spawn workspace's checkout, whatever the branch's slug
test('a spawned unit that has not declared is found through its workspace checkout, and a detached checkout finds nothing there', async ($, on) => {
  const workspaces: HerdrWorkspace[] = [{ id: 'w5', label: 'wa-spawn:12', path: '/wt/x' }]
  const checkout = repository({ '/wt/x': { branch: '12-renamed-by-hand' } })
  const world = createSpawnWorld(on, workspaces, { 12: {} }, {}, checkout)
  await world.ready
  markSpawned(world, [12], 'unit-12', () => '/wt/x')
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('on 12-renamed-by-hand'), isError: false })
  expect(herdrRuns(world, 'worktree')).toEqual([])
  workspaces.splice(0, workspaces.length, { id: 'w6', label: 'wa-spawn:12', path: '/wt/x' })
  checkout.worktrees = { ...checkout.worktrees, '/wt/x': { branch: 'HEAD', head: 'm0' } }
  // why: the detached checkout tells nothing, so the exact-name step judges the one candidate, which spawn never named so.
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('`git branch -m 12-renamed-by-hand feat/12-spawn-a-unit`'), isError: true })
})

// contract: a workspace checkout on a branch that is no unit branch of the issue makes the unit branch unknown, naming the checkout and its branch
test('a spawned unit whose workspace checkout is on another issue\'s branch is unknown, naming the checkout and its branch, and nothing starts', async ($, on) => {
  const world = createSpawnWorld(on, [{ id: 'w5', label: 'wa-spawn:12', path: '/wt/x' }], { 12: {} }, {}, repository({ '/wt/x': { branch: 'feat/7-parent-work' } }))
  await world.ready
  markSpawned(world, [12], 'unit-12', () => '/wt/x')
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('its workspace checkout /wt/x is on feat/7-parent-work, which is not a unit branch of #12'), isError: true })
  expect(herdrRuns(world, 'agent start')).toEqual([])
})

// contract: with no spawn record, two branches named for the issue are ambiguous: spawn refuses naming both and never picks one
test('an issue with no spawn record and two branches named for it is refused as ambiguous, naming both', async ($, on) => {
  const checkout = repository()
  addBranches(checkout, { '12-a': 'm0', 'fix/12-b': 'm0' })
  const world = createSpawnWorld(on, [], { 12: {} }, {}, checkout)
  const outcome = await callModTool($, 'spawn', { number: 12 })
  expect(outcome).toEqual({ text: expect.stringContaining("#12's unit branch is ambiguous: no spawn record or declaration names it, and 12-a, fix/12-b all match */12-*"), isError: true })
  expect(herdrRuns(world, 'worktree')).toEqual([])
})

// contract: a re-spawn after a retirement never adopts the restore branch its resume command names, which no unit lookup matches by name
test('a re-spawn after a retirement cuts a fresh branch beside the restored one, never ambiguous', async ($, on) => {
  const stamp = '19700101T000000Z'
  const restored = `restored/12/${stamp}`
  const checkout = repository()
  addBranches(checkout, { [restored]: 'p1' })
  const world = createSpawnWorld(on, [], { 12: {} }, {}, checkout)
  await world.ready
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('m0')
  expect(await readRevision(world, restored)).toBe('p1')
})

// contract: a cut that loses its create-only write adopts only the exact branch it named, found by show-ref, never another branch named for the issue
test('a cut that loses its write adopts only the exact branch it named, and a stale branch of the issue is never taken for it', async ($, on) => {
  const checkout = repository()
  const lose: Options['failRun'] = argv => {
    if (!argv.includes('update-ref') || !argv.includes('refs/heads/feat/12-spawn-a-unit')) return undefined
    // why: another branch named for the issue appears between this spawn's look and its create-only write, which still fails.
    addBranches(checkout, { [staleBranch]: 'm0' })
    return { exitCode: 1, stderr: 'fatal: cannot lock ref' }
  }
  const world = createSpawnWorld(on, [], { 12: {} }, { failRun: lose }, checkout)
  await world.ready
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining("#12's branch feat/12-spawn-a-unit could not be created (fatal: cannot lock ref)"), isError: true })
  expect(world.runs).toContain('git show-ref --verify --quiet refs/heads/feat/12-spawn-a-unit')
  expect(herdrRuns(world, 'agent start')).toEqual([])
})

// contract: the cap judges a finished unit from its own branch and session, never from a stale branch of its issue sorting first, so its slot is free
test('the cap counts a finished unit from its own branch and session beside a stale branch of its issue, so a new unit starts', async ($, on) => {
  const world = await arrangeFinishedBeside(on, [1, 2, 3], {}, { 'feat/7-a-stale-try': 'm0' })
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).not.toBe('')
})

// contract: an assign to a finished unit beside a stale branch of its issue is judged from the unit's own branch, so at the cap it is refused and nothing is sent
test('an assign to a finished unit at the cap beside a stale branch of its issue is refused, and nothing is sent', async ($, on) => {
  const world = await arrangeFinishedBeside(on, [1, 2, 3, 4], {}, { 'feat/7-a-stale-try': 'm0' })
  markSpawned(world, [1, 2, 3, 4], 'sid', issue => `/wt/${issue}`)
  expect(await callModTool($, 'unit_prompt', { number: 7, text: 'Run merge_parent.', kind: 'assign' })).toEqual({ text: expect.stringContaining('#7 is finished and holds no slot'), isError: true })
  expect(readBox(world, mailBox(7), 'new')).toEqual([])
})

// contract: an assign whose unit state is unknown refuses, naming the running units unknown with the reason, never treating the unit as finished or not
test('an assign to a unit whose branch is unknown is refused as running units unknown, and nothing is sent', async ($, on) => {
  const checkout = repository()
  addBranches(checkout, { '9-a': 'm0', 'fix/9-b': 'm0' })
  const world = createSpawnWorld(on, [{ id: 'w9', label: 'wa-spawn:9', path: '/wt/9', agent: namedAgent(9) }], { 9: {} }, {}, checkout)
  await world.ready
  markSpawned(world, [9], 'unit-9', () => '/wt/9')
  const outcome = await callModTool($, 'unit_prompt', { number: 9, text: 'Go on.', kind: 'assign' })
  expect(outcome).toEqual({ text: expect.stringContaining("running units unknown: #9's unit branch is unknown: "), isError: true })
  expect(outcome.text).toContain('nothing was sent or posted')
  expect(readBox(world, mailBox(9), 'new')).toEqual([])
})

// contract: a live workspace whose unit is unknown holds a slot and is named in the count, and never leaves the other issues' slots unknown
test('a live unit whose branch is unknown holds a slot, named, and the slot stays known for other issues', async ($, on) => {
  const checkout = repository()
  addBranches(checkout, { '9-a': 'm0', 'fix/9-b': 'm0' })
  const live = [1, 2, 9].map(issue => ({ id: `w${issue}`, label: `wa-spawn:${issue}`, path: `/wt/${issue}`, agent: namedAgent(issue) }))
  const world = createSpawnWorld(on, live, { 12: {} }, {}, checkout)
  await world.ready
  markSpawned(world, [1, 2, 3, 9], 'sid', issue => `/wt/${issue}`)
  expect((await callModTool($, 'plan')).text).toContain("3/4 units running, #9 (/wt/9; unit unknown: #9's unit branch is unknown: its spawn record names no declared session")
  live.push({ id: 'w3', label: 'wa-spawn:3', path: '/wt/3', agent: namedAgent(3) })
  const refused = await callModTool($, 'spawn', { number: 12 })
  expect(refused).toEqual({ text: expect.stringContaining("the cap is 4"), isError: true })
  expect(refused.text).toContain("#9 (/wt/9; unit unknown: #9's unit branch is unknown: its spawn record names no declared session")
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('')
})

// contract: plan shows a spawned unit's state from its own branch and session beside a stale branch, and an unresolved unit as unit unknown with the reason
test('plan shows a unit\'s state from its own branch beside a stale one, and an ambiguous unit as unit unknown with the reason', async ($, on) => {
  const world = await arrangeFinishedBeside(on, [], {}, { 'feat/7-a-stale-try': 'm0', '9-a': 'm0', 'fix/9-b': 'm0' })
  world.files.set(scopeFile('sid'), buildScope('sid', [7, 9]))
  const plan = (await callModTool($, 'plan')).text
  expect(plan).toMatch(/^#7 .* · unit finished · /m)
  expect(plan).toMatch(/^#9 .* · unit unknown \(#9's unit branch is ambiguous: no spawn record or declaration names it, and 9-a, fix\/9-b all match \*\/9-\*; rename or delete all but one\) · /m)
})

// contract: outside a unit host plan is refused, naming the missing host, never showing a spawned unit as none
test('outside a unit host plan is refused, naming the missing host', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: {} }, { herdrEnv: {} })
  await world.ready
  markSpawned(world, [12], 'unit-12')
  expect(await callModTool($, 'plan')).toEqual({ text: expect.stringContaining('plan refused: this session runs in no unit host'), isError: true })
})

// contract: a dependent waits on, or is cut from, its blocker's spawned unit branch, never a stale branch of the blocker sorting first
test('a blocked issue is cut from its dependency\'s spawned unit branch beside a stale branch of the dependency', async ($, on) => {
  const checkout = repository()
  addBranches(checkout, { 'feat/7-a-stale-try': 'm0' })
  const world = createSpawnWorld(on, [], { 12: { blockedBy: [{ number: 7, state: 'OPEN' }] } }, {}, checkout)
  await seedFinishedUnit(world, checkout, 'feat/7-parent-work', 7)
  markSpawned(world, [7], 'unit-7')
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('p1')
})

// contract: a blocker with no spawn record, worked in the user's own session and at Integrate, reads finished from the session matching its declaration, whatever older mirrors sort first
test('a blocker worked in the user\'s own session reads finished from its current declaration, however older mirrors sort, and its dependent is cut from it', async ($, on) => {
  const checkout = repository()
  const world = createSpawnWorld(on, [], { 12: { blockedBy: [{ number: 7, state: 'OPEN' }] } }, {}, checkout)
  await seedFinishedUnit(world, checkout, 'feat/7-parent-work', 7)
  const identity = { branch: 'feat/7-parent-work', issues: [7] }
  world.files.set(`${records}/s/a-earlier.json`, JSON.stringify({ ...world.sessions.get('sid'), role: undefined, sessionId: 'a-earlier', info: {},
    unit: identity, units: [{ identity, skills: [], verifyRuns: [], runs: [], generation: 'g-old' }] }))
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('p1')
})

// contract: a sub-issue whose parent has a manual integration branch and no spawn record is cut from it; two such branches refuse the spawn, naming both
test('a sub-issue is cut from its parent\'s manual integration branch, and two such branches refuse the spawn naming both', async ($, on) => {
  const checkout = repository()
  addBranches(checkout, { 'chore/5-integrate': 'p1' })
  const world = createSpawnWorld(on, [], { 12: { parent: 5 } }, {}, checkout)
  await world.ready
  addBranches(checkout, { 'feat/5-other': 'm0' })
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('chore/5-integrate, feat/5-other all match */5-*'), isError: true })
  expect(herdrRuns(world, 'worktree')).toEqual([])
  checkout.graph = { ...checkout.graph ?? { commits: {}, refs: {} }, refs: Object.fromEntries(Object.entries(checkout.graph?.refs ?? {}).filter(([name]) => name !== 'feat/5-other')) }
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('p1')
})

// contract: a dependency whose unit branch cannot be singled out keeps its dependent waiting with the reason, never as a dependency with no unit branch yet
test('a blocked issue whose dependency\'s branch is ambiguous waits, naming both branches, and starts nothing', async ($, on) => {
  const checkout = repository()
  addBranches(checkout, { '9-a': 'm0', 'fix/9-b': 'm0' })
  const world = createSpawnWorld(on, [], { 12: { blockedBy: [{ number: 9, state: 'OPEN' }] } }, {}, checkout)
  const outcome = await callModTool($, 'spawn', { number: 12 })
  expect(outcome).toEqual({ text: expect.stringContaining('#12 waits: #9\'s unit branch is ambiguous: no spawn record or declaration names it, and 9-a, fix/9-b all match */9-*'), isError: true })
  expect(outcome.text).not.toContain('no unit branch yet')
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('')
})

for (const [name, workspaces, extra, said] of [
  ['its workspace checkout on the default branch', [{ id: 'w5', label: 'wa-spawn:12', path: '/repo' }], {}, 'its workspace checkout /repo is on main, which is not a unit branch of #12'],
  ['two units on the host', [{ id: 'w5', label: 'wa-spawn:12', path: '/wt/a' }, { id: 'w6', label: 'wa-spawn:12', path: '/wt/a' }], {}, 'two units of #12 are listed: `herdr workspace close w5`, `herdr workspace close w6`; close the stray one'],
  ['a worktree list that fails', [{ id: 'w5', label: 'wa-spawn:12', path: '/wt/a' }],
    { failRun: (argv: readonly string[]) => argv.includes('worktree') && argv.includes('list') && argv.includes('--porcelain') ? { exitCode: 128, stderr: 'fatal: bad worktree' } : undefined },
    'the git worktrees are unreadable: fatal: bad worktree'],
] as const) {
  // contract: a declared unit whose workspace cannot be compared with its session's branch starts nothing, naming why; the session wins only over a workspace branch that was read
  test(`a declared unit with ${name} starts nothing, naming the failed comparison`, async ($, on) => {
    const checkout = repository()
    addBranches(checkout, { 'feat/12-spawn-a-unit': 'm0' })
    const world = createSpawnWorld(on, workspaces.map(each => ({ ...each })), { 12: {} }, extra, checkout)
    await world.ready
    markSpawned(world, [12], 'unit-12', () => workspaces[0]!.path)
    await seedUnit(world, 'unit-12', { branch: 'feat/12-spawn-a-unit', issues: [12] })
    const outcome = await callModTool($, 'spawn', { number: 12 })
    expect(outcome).toEqual({ text: expect.stringContaining(said), isError: true })
    expect(outcome.text).toContain('nothing started')
    expect(herdrRuns(world, 'agent start')).toEqual([])
  })
}

// contract: a unit whose collector cannot be read is unknown, never integrated: plan shows it unknown with the reason and the cap counts its live workspace, named
test('a unit whose reflog cannot be read is unknown in plan, never integrated, and holds its slot, named', async ($, on) => {
  const checkout = repository({ '/wt/7': { branch: 'feat/7-parent-work' } })
  checkout.graph = { ...checkout.graph ?? { commits: {}, refs: {} }, created: { 'feat/7-parent-work': 'main' }, moved: ['feat/7-parent-work'] }
  const live = [1, 2, 3, 7].map(issue => ({ id: `w${issue}`, label: `wa-spawn:${issue}`, path: `/wt/${issue}`, agent: namedAgent(issue) }))
  const world = createSpawnWorld(on, live, { 7: {}, 12: {} }, { failRun: argv => argv.includes('--walk-reflogs') && argv.includes('refs/heads/feat/7-parent-work')
    ? { exitCode: 128, stderr: 'fatal: lock held' } : undefined }, checkout)
  await world.ready
  markSpawned(world, [1, 2, 3, 7], 'sid', issue => `/wt/${issue}`)
  expect((await callModTool($, 'plan')).text).toMatch(/^#7 .* · unit unknown \(.*the reflog of feat\/7-parent-work is unreadable: fatal: lock held/m)
  const refused = await callModTool($, 'spawn', { number: 12 })
  expect(refused).toEqual({ text: expect.stringContaining('the cap is 4'), isError: true })
  expect(refused.text).toContain('#7 (/wt/7; unit unknown: ')
})

// contract: an unreadable spawned unit session holds a named slot beside readable units, which are still counted, and never leaves every slot unknown
test('an unreadable spawned unit session holds a named slot beside readable units, and the cap still counts them', async ($, on) => {
  const fault = { isArmed: () => false }
  const session = `${records}/s/unit-9.json`
  const live = [1, 2, 3, 9].map(issue => ({ id: `w${issue}`, label: `wa-spawn:${issue}`, path: `/wt/${issue}`, agent: namedAgent(issue) }))
  const world = createSpawnWorld(on, live, { 12: {} }, { failRead: path => path === session && fault.isArmed() })
  await world.ready
  markSpawned(world, [1, 2, 3], 'sid', issue => `/wt/${issue}`)
  markSpawned(world, [9], 'unit-9', () => '/wt/9')
  await seedUnit(world, 'unit-9', { branch: 'feat/9-other', issues: [9] })
  const before = world.herdrCalls.length
  // why: the session turns unreadable once the cap reads the counted workspaces' panes, after spawn's own declaring check.
  fault.isArmed = () => world.herdrCalls.slice(before).some(call => call.argv.slice(1).join(' ') === 'pane list --workspace w1')
  const outcome = await callModTool($, 'spawn', { number: 12 })
  expect(outcome).toEqual({ text: expect.stringContaining('the cap is 4'), isError: true })
  expect(outcome.text).toContain('#9 (/wt/9; unit unknown: ')
  for (const issue of [1, 2, 3]) expect(outcome.text).toContain(`#${issue} (/wt/${issue})`)
  expect(outcome.text).not.toContain('running units unknown')
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('')
})

/**
 * Builds issue 12 as a sub-issue of issue 5, whose manual integration branch holds issue 7's finished unit, blocked by issue 7, beside a
 * stale branch of issue 7 that sorts before its unit branch.
 * @param on - The test's hook registration.
 * @param options - Options replacing the coordinator defaults.
 * @returns The world.
 */
async function arrangeIntegratedBlocker(on: On, options: Options = {}): Promise<World> {
  const checkout = repository()
  checkout.graph = { ...checkout.graph ?? { commits: {}, refs: {} }, created: { 'feat/7-parent-work': 'main' }, moved: ['feat/7-parent-work'] }
  addBranches(checkout, { 'chore/5-integrate': 'p1', 'feat/7-a-stale-try': 'm0' })
  const world = createSpawnWorld(on, [], { 12: { parent: 5, blockedBy: [{ number: 7, state: 'OPEN' }] } }, options, checkout)
  await seedFinishedUnit(world, checkout, 'feat/7-parent-work', 7)
  markSpawned(world, [7], 'unit-7')
  return world
}

// contract: a sub-issue judges its blocker's integration into its parent's branch from the blocker's spawned unit branch, never a stale branch of the blocker sorting first
test('a sub-issue whose blocker is integrated into its parent\'s branch is cut from it, beside a stale branch of the blocker', async ($, on) => {
  const world = await arrangeIntegratedBlocker(on)
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('p1')
})

// contract: a sub-issue whose blocker's unit branch is unreadable waits naming the read, never as a blocker with no unit branch
test('a sub-issue whose blocker\'s spawn record is unreadable waits, naming the record, and starts nothing', async ($, on) => {
  const world = await arrangeIntegratedBlocker(on, { failRead: path => path === `${records}/spawn/7.json` })
  const outcome = await callModTool($, 'spawn', { number: 12 })
  expect(outcome).toEqual({ text: expect.stringContaining(`#12 waits: the spawn record ${records}/spawn/7.json is unreadable`), isError: true })
  expect(outcome.text).not.toContain('no unit branch yet')
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('')
})

// contract: a sub-issue whose container blocker has a descendant with an unreadable spawn record waits naming the record, never judging that descendant without it
test('a sub-issue whose container blocker\'s descendant has an unreadable spawn record waits, naming the record, and starts nothing', async ($, on) => {
  const checkout = repository()
  addBranches(checkout, { 'chore/5-integrate': 'p1' })
  const world = createSpawnWorld(on, [], { 12: { parent: 5, blockedBy: [{ number: 9, state: 'OPEN' }] }, 9: { labels: [] }, 10: { parent: 9, labels: [] } },
    { failRead: path => path === `${records}/spawn/10.json` }, checkout)
  // why: the world fails only a read of a file it holds, so the descendant's record must exist for its read to fail.
  markSpawned(world, [10], 'unit-10')
  await world.ready
  const outcome = await callModTool($, 'spawn', { number: 12 })
  expect({ isError: outcome.isError, text: outcome.text }).toEqual({ isError: true, text: expect.stringContaining('#12 waits: ') })
  expect(outcome.text).toContain(`spawn record ${records}/spawn/10.json is unreadable`)
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('')
})

// contract: plan's missing-base line names the spawned unit's own branch beside a stale one, and for an unresolved branch names none and gives the reason
test('plan\'s base-not-recorded line names the unit\'s own branch beside a stale one, and an unresolved branch gives the reason', async ($, on) => {
  const checkout = repository()
  addBranches(checkout, { 'feat/12-spawn-a-unit': 'm0', [staleBranch]: 'm0', '13-x': 'm0', 'fix/13-y': 'm0' })
  const world = createSpawnWorld(on, [], { 12: {}, 13: {} }, {}, checkout)
  await world.ready
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ mailEpoch: testEpoch(12), isStarted: true, mode: 'default', model: 'default', isPrompted: true, sessionId: 'unit-12' }))
  makeUnitBoxes(world, 12)
  world.files.set(`${records}/spawn/13.json`, JSON.stringify({ mailEpoch: testEpoch(13), isStarted: true, mode: 'default', model: 'default', isPrompted: true, sessionId: 'unit-13' }))
  makeUnitBoxes(world, 13)
  await seedUnit(world, 'unit-12', { branch: 'feat/12-spawn-a-unit', issues: [12] })
  const plan = (await callModTool($, 'plan')).text
  expect(plan).toContain(' · base not recorded: check with `git reflog show feat/12-spawn-a-unit | tail -1` (the entry may have expired) · ')
  expect(plan).toContain(' · base not recorded: check with `git reflog show <unit branch> | tail -1` (the entry may have expired) (#13\'s unit branch is unknown: '
    + 'its spawn record names no declared session and no workspace holds it, and none of 13-x, fix/13-y is the exact name spawn gives it')
})

for (const end of ['signal', 'timeout'] as const) {
  for (const readback of ['present', 'absent', 'unreadable'] as const) {
    // contract: a branch create a signal or a timeout ended keeps the cut pending: spawn did not finish, naming the ref as read back, never refused; absent included (absent -> created -> absent)
    test(`a branch create a ${end} ended, read back ${readback}, did not finish and names the ref as read`, async ($, on) => {
      const checkout = repository()
      const state = { isEnded: false }
      const failRun: Options['failRun'] = argv => {
        if (!state.isEnded && argv.includes('update-ref') && argv.includes('refs/heads/feat/12-spawn-a-unit')) {
          state.isEnded = true
          // why: a present ref is one the write created; an absent one may have been created and deleted since.
          if (readback === 'present') checkout.graph = { ...checkout.graph ?? { commits: {}, refs: {} }, refs: { ...checkout.graph?.refs, 'feat/12-spawn-a-unit': 'p1' } }
          return end === 'signal' ? { signal: 'SIGKILL' } : { isHung: true }
        }
        return readback === 'unreadable' && state.isEnded && argv.includes('rev-parse') && argv.includes('refs/heads/feat/12-spawn-a-unit')
          ? { exitCode: 128, stderr: 'fatal: unreadable' } : undefined
      }
      const world = createSpawnWorld(on, [], { 12: {} }, { failRun }, checkout)
      await world.ready
      const spawned = await settleWhileClockRuns(world, callModTool($, 'spawn', { number: 12 }))
      expect(spawned.isError).toBe(true)
      expect(spawned.text).toContain('spawn did not finish (')
      expect(spawned.text).not.toContain('spawn refused')
      expect(spawned.text).toContain(`refs/heads/feat/12-spawn-a-unit now reads ${readback === 'present' ? 'present at p1' : readback}`)
      expect(spawned.text).toContain('git rev-parse --verify feat/12-spawn-a-unit')
    })
  }
}
