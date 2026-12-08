import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'
import { buildParentGraph } from '../support/builders'
import { callModTool, readFoundGit } from '../support/helpers'
import { test } from '../support/kit'
import { coveredSkips, readObservedEndFile, withCommit, seedGeneration, seedObservedEnd, seedUnit } from '../support/parallel-worktrees'
import { createSpawnWorld, namedAgent, repository, seedFinishedUnit } from '../support/spawn'
import { createGate, createTestPort, markSpawned, records } from '../support/world'
import type { Checkout, Options, World } from '../support/world'
import { recordObservedEnd } from '../../hooks/core/child-end'
import type { UnitEntry } from '../../hooks/domain/records'
import type { UnitSlice } from '../../hooks/domain/step-states'

/** The boundary reads one plan call made, by key, while the probe was on. */
interface Probe { isOn: boolean; reads: Map<string, number>; lists: Map<string, number> }

/** The branch-tip listing as the world records it. */
const tipListing = 'git for-each-ref --format=%(refname) %(objectname)'

/** The unshared process reads D0 inventories, named, with the shape the world records each in. */
const unsharedRuns: [string, RegExp][] = [
  ['exact ref', /^git for-each-ref --format=%\(refname\) %\(objectname\) %\(symref\) /],
  ['upstream', /^git for-each-ref --format=%\(refname\) %\(upstream\) /],
  ['symbolic-ref', /^git symbolic-ref -q \S+$/],
  ['reflog', /^git log --walk-reflogs /],
  ['ls-tree', /^git ls-tree /],
  ['hash-object', /^git hash-object --stdin$/],
  ['realpath', /^realpath -m -- /],
  ['readlink', /^readlink /],
  ['pathspec diff', /^git diff --name-only -z --no-renames --no-ext-diff \S+ \S+ -- :\(top,glob\)/],
  ['herdr listing', /^herdr (workspace|pane) list\b/],
  ['host lock listing', /^perl \S+\/host-lock\.pl list /],
]

/**
 * Counts one boundary read of a key.
 * @param counts - The counts by key.
 * @param key - The key read.
 */
function count(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1)
}

/**
 * Builds a coordinator world of `units` working units and as many finished ones, each with its session mirror, declaration and spawn
 * record, 5 issues with no unit and 5 blocked by the others; its session state is seeded and no unit is a child unit.
 * @param on - The test's hook registration.
 * @param probe - The read counts the world's boundary feeds.
 * @param options - Options beside the probe's.
 * @param isHosted - Whether issue 111's unit also has an open herdr workspace, issue 131 is declared by a session spawn never recorded,
 * and issue 132's spawn record names a session that never declared it while its workspace holds its branch, so plan also reads the host,
 * the declaring session's process and the workspace's checkout.
 * @param units - How many working units, and finished ones, it holds: 3 to 10, as the blockers are issues 101, 102, 111 and 112.
 * @returns The world, ready.
 */
async function arrangeScope(on: On, probe: Probe, options: Options = {}, isHosted = false, units = 10): Promise<World> {
  const working = Array.from({ length: units }, (_, index) => 101 + index)
  const finished = Array.from({ length: units }, (_, index) => 111 + index)
  const bare = Array.from({ length: 5 }, (_, index) => 121 + index)
  const blocked = Array.from({ length: 5 }, (_, index) => 126 + index)
  const checkout = repository()
  const branch = (issue: number): string => `feat/${issue}-unit`
  const hosted = isHosted ? [131, 132] : []
  checkout.graph = { ...checkout.graph!, refs: { ...checkout.graph!.refs, ...Object.fromEntries([...working, ...finished, ...hosted].map(issue => [branch(issue), 'p1'])) } }
  if (isHosted) checkout.worktrees = { ...checkout.worktrees, [`/wt/${branch(132)}`]: { branch: branch(132) } }
  const blockers = [101, 111, 121, 102, 112]
  const issues = Object.fromEntries([...working, ...finished, ...bare, ...blocked, ...hosted].map(issue => [issue,
    blocked.includes(issue) ? { blockedBy: [{ number: blockers[issue - 126]!, state: 'OPEN' }] } : {}]))
  const workspaces = isHosted ? [{ id: 'w1', label: 'wa-spawn:111', path: `/wt/${branch(111)}`, agent: namedAgent(111) },
    { id: 'w2', label: 'wa-spawn:132', path: `/wt/${branch(132)}` }] : []
  const world = createSpawnWorld(on, workspaces, issues, {
    beforeRead: path => { if (probe.isOn) count(probe.reads, path) },
    beforeList: directory => { if (probe.isOn) count(probe.lists, directory) },
    ...options,
  }, checkout)
  await world.ready
  for (const issue of working) {
    await seedUnit(world, `unit-${issue}`, { branch: branch(issue), issues: [issue] })
    markSpawned(world, [issue], `unit-${issue}`)
  }
  for (const issue of finished) {
    await seedFinishedUnit(world, checkout, branch(issue), issue)
    markSpawned(world, [issue], `unit-${issue}`)
  }
  if (isHosted) {
    await seedUnit(world, 'declaring-131', { branch: branch(131), issues: [131] })
    markSpawned(world, [132], 'ghost-132')
  }
  return world
}

/**
 * Runs one plan call with the probe on.
 * @param world - The world.
 * @param probe - The probe.
 * @param call - The plan call.
 * @returns The plan's text, the records present when it started, and how often the branch-tip listing ran.
 */
async function planWithProbe(world: World, probe: Probe, call: () => Promise<{ text: string }>): Promise<{ text: string; seeded: string[]; tips: number }> {
  const seeded = [...world.files.keys()].filter(path => path.startsWith(`${records}/`))
  const before = world.runs.length
  probe.isOn = true
  const { text } = await call()
  probe.isOn = false
  return { text, seeded, tips: world.runs.slice(before).filter(run => run === tipListing).length }
}

/**
 * Builds the plan the scope world gives before any read is shared.
 * @param units - The world's working units, and finished ones.
 * @returns The plan's lines.
 */
function expectedScopePlan(units = 10): string[] {
  const slot = '(0/4 units running; spawn rechecks under its lock)'
  const own = (issue: number, state: string): string => `#${issue} feat(mod): spawn a unit · unit ${state} · the account's default model, no effort override · base not recorded: `
    + `check with \`git reflog show feat/${issue}-unit | tail -1\` (the entry may have expired) · blocked by none · has its unit, its workspace closed: spawn resumes it ${slot}`
  const free = (issue: number, blocker = 'none', from = 'main'): string => `#${issue} feat(mod): spawn a unit · unit none · blocked by ${blocker} · can start now from ${from} ${slot}`
  return [
    ...[121, 122, 123, 124, 125].map(issue => free(issue)), free(127, '#111 (finished)', 'feat/111-unit'), free(130, '#112 (finished)', 'feat/112-unit'),
    ...Array.from({ length: units }, (_, index) => own(101 + index, 'working')), ...Array.from({ length: units }, (_, index) => own(111 + index, 'finished')),
    '#126 feat(mod): spawn a unit · unit none · blocked by #101 (working) · #126 waits: #101\'s unit is working',
    '#128 feat(mod): spawn a unit · unit none · blocked by #121 (none) · #128 waits: its dependency #121 has no unit branch yet',
    '#129 feat(mod): spawn a unit · unit none · blocked by #102 (working) · #129 waits: #102\'s unit is working',
  ]
}

/**
 * Builds the plan the 3-unit scope world gives when its first branch-tip listing fails and its first read of issue 103's declaration
 * fails, which issue 102's judgement reaches first, each named as before any read is shared.
 * @param declaration - The declaration whose read fails.
 * @returns The plan's lines.
 */
function expectedFailedPlan(declaration: string): string[] {
  const tips = 'the local branches are unreadable: git cannot list the refs; check `git for-each-ref refs/heads`'
  const unread = `the declaration ${declaration} is unreadable: the read failed (no implementation for fs.read); check ${declaration}`
  const unknown = (issue: number, why: string, branch: string, suffix = ''): string => `#${issue} feat(mod): spawn a unit · unit unknown (${why}) · the account's default model, `
    + `no effort override · base not recorded: check with \`git reflog show ${branch} | tail -1\` (the entry may have expired)${suffix} · blocked by none · spawn starts nothing until its unit branch is known`
  const changed: Record<number, string> = {
    101: unknown(101, tips, '<unit branch>', ` (${tips})`),
    102: unknown(102, unread, 'feat/102-unit'),
    126: `#126 feat(mod): spawn a unit · unit none · blocked by #101 (unknown (${tips})) · #126 waits: #101's unit is working`,
    129: `#129 feat(mod): spawn a unit · unit none · blocked by #102 (unknown (${unread})) · #129 waits: #102's unit is working`,
  }
  return expectedScopePlan(3).map(line => changed[Number(line.slice(1, line.indexOf(' ')))] ?? line)
}

// contract: within one plan call each record file, each records listing and the branch-tip listing reach the boundary for at most one successful read
test('one plan call reads each record, each records listing and the branch-tip listing at most once', async ($, on) => {
  const probe: Probe = { isOn: false, reads: new Map(), lists: new Map() }
  const world = await arrangeScope(on, probe)
  const { text, seeded, tips } = await planWithProbe(world, probe, () => callModTool($, 'plan'))
  const reread = [...seeded.map(path => [path, probe.reads.get(path) ?? 0] as const),
    ...[...probe.lists].filter(([directory]) => directory.startsWith(`${records}/`)), [tipListing, tips] as const].filter(([, reads]) => reads > 1)
  expect({ text: text.split('\n'), reread }).toEqual({ text: expectedScopePlan(), reread: [] })
})

// contract: within one plan call an unshared read reaches the boundary each time it runs and drops no shared read
test('unshared reads in a plan call reach the boundary each time, and a record read around them once', async ($, on) => {
  const probe: Probe = { isOn: false, reads: new Map(), lists: new Map() }
  const classes = new Map<string, number>()
  const world = await arrangeScope(on, probe, { existsFault: () => { if (probe.isOn) count(classes, 'files.exists'); return undefined },
    statFails: () => { if (probe.isOn) count(classes, 'files.stat'); return false } }, true, 3)
  const before = world.runs.length
  const { tips } = await planWithProbe(world, probe, () => callModTool($, 'plan'))
  for (const run of world.runs.slice(before)) {
    const shape = unsharedRuns.find(([, pattern]) => pattern.test(run))
    if (shape) count(classes, shape[0])
  }
  for (const [path, reads] of probe.reads) if (!path.startsWith(`${records}/`)) classes.set(`read ${path.replace(/\/proc\/\d+\//, '/proc/<pid>/')}`, reads)
  expect({ classes: Object.fromEntries(classes), mirror: probe.reads.get(`${records}/s/unit-111.json`), tips }).toEqual({ classes: {
    'files.exists': 59, 'files.stat': 59, 'exact ref': 152, upstream: 34, 'symbolic-ref': 68, reflog: 9, 'ls-tree': 12, 'hash-object': 7, realpath: 12,
    readlink: 1, 'herdr listing': 3, 'host lock listing': 12, 'read /proc/sys/kernel/random/boot_id': 1,
  }, mirror: 1, tips: 1 })
})

// contract: a read that failed in a plan call is never reused: the next attempt reaches the boundary, the failure is named as before, and successful reads stay at one per key
test('a failed record read, records listing or branch-tip listing is read again, and named as before', async ($, on) => {
  const probe: Probe = { isOn: false, reads: new Map(), lists: new Map() }
  const failed = new Map<string, number>()
  const failOnce = (key: string, times = 1): boolean => {
    if (!probe.isOn || (failed.get(key) ?? 0) >= times) return false
    count(failed, key)
    return true
  }
  const declaration = { path: '' }
  const world = await arrangeScope(on, probe, {
    failRead: path => path === declaration.path && failOnce(path),
    listFails: directory => directory === `${records}/u` && failOnce(directory),
    failRun: argv => {
      if (argv.filter(arg => arg !== '--no-optional-locks').join(' ') !== tipListing || !failOnce(tipListing, 2)) return undefined
      return failed.get(tipListing) === 1 ? { isUnstartable: true } : { exitCode: 128, stderr: 'fatal: the ref listing failed' }
    },
  }, false, 3)
  declaration.path = [...world.files.keys()].find(path => path.startsWith(`${records}/u/`) && world.files.get(path)?.includes('feat/103-unit')) ?? ''
  const { text, tips } = await planWithProbe(world, probe, () => callModTool($, 'plan'))
  const attempts = { [declaration.path]: probe.reads.get(declaration.path) ?? 0, [`${records}/u`]: probe.lists.get(`${records}/u`) ?? 0, [tipListing]: tips }
  const successes = Object.entries(attempts).map(([key, made]) => [key, made - (failed.get(key) ?? 0)] as const)
  expect({ text: text.split('\n'), failed: Object.fromEntries(failed), retried: successes.filter(([, made]) => made < 1), reread: successes.filter(([, made]) => made > 1) })
    .toEqual({ text: expectedFailedPlan(declaration.path), failed: { [declaration.path]: 1, [`${records}/u`]: 1, [tipListing]: 2 }, retried: [], reread: [] })
})

// contract: the observed-end writer plan's slice read starts reads its guard inputs fresh, so an older observation never replaces a newer stored end
test('a queued observed-end write held past plan\'s answer keeps the newer end stored meanwhile', async ($, on) => {
  const identity = { branch: 'a', issues: [2] }
  const generation = 'g-child'
  const child: UnitEntry = { identity, base: 'p1', baseBranch: 'par', skills: [], verifyRuns: [], runs: [], skips: coveredSkips(), generation }
  const checkout: Checkout = { branch: 'main', graph: buildParentGraph(), worktrees: { '/repo': { branch: 'main' }, '/par': { branch: 'par' }, '/a': { branch: 'a' } } }
  const release = createGate()
  const held = { path: '', isHeld: false }
  const world = createSpawnWorld(on, [], { 1: {}, 2: { parent: 1 } }, {
    beforeRead: async path => {
      if (path !== held.path || held.isHeld) return
      held.isHeld = true
      await release.promise
    },
  }, checkout)
  await world.ready
  await seedUnit(world, 'child', identity, child)
  await seedGeneration(world, identity, generation)
  await seedUnit(world, 'parent', { branch: 'par', issues: [1] }, { skips: coveredSkips() })
  markSpawned(world, [2], 'child')
  markSpawned(world, [1], 'parent')
  world.nativeParents[2] = 1
  held.path = await seedObservedEnd(world, identity, 'sid', 'a1', generation)
  const plan = await callModTool($, 'plan')
  checkout.graph = withCommit(checkout.graph!, 'a3', ['a2'], 'a')
  await seedObservedEnd(world, identity, 'sid', 'a3', generation)
  release.open()
  const port = createTestPort(world)
  const slice: UnitSlice = { base: 'p1', end: 'a2', tree: '', baseTree: null, commits: 2, isClean: true, isFrozen: false, isRewritten: false, isShared: false }
  await recordObservedEnd(port, identity, child, await readFoundGit(port), slice, false)
  expect({ isHeld: held.isHeld, isAnswered: !plan.isError, end: await readObservedEndFile(world, identity, 'sid') }).toEqual({ isHeld: true, isAnswered: true, end: 'a3' })
})

// contract: plan reuses no read across calls: unchanged records give the same text, and a mirror changed between two calls changes the second answer
test('a second plan call reads its records afresh', async ($, on) => {
  const probe: Probe = { isOn: false, reads: new Map(), lists: new Map() }
  const world = await arrangeScope(on, probe, {}, false, 3)
  const first = (await callModTool($, 'plan')).text
  expect((await callModTool($, 'plan')).text).toBe(first)
  world.files.set(`${records}/s/unit-101.json`, '{')
  expect((await callModTool($, 'plan')).text).toContain(`no plan: the session mirror ${records}/s/unit-101.json is unreadable: not JSON`)
})

// contract: plan refuses on another session's mirror that holds a removed violation shape, naming the file and its jq check
test('plan refuses on a mirror holding a removed commit violation', async ($, on) => {
  const probe: Probe = { isOn: false, reads: new Map(), lists: new Map() }
  const world = await arrangeScope(on, probe, {}, false, 3)
  const path = `${records}/s/unit-101.json`
  const commit = { kind: 'commit', fact: { shas: ['c1'] }, factId: 'a'.repeat(40), toolUseIds: ['turn t1'], start: 1, end: 2, sessionId: 'unit-101' }
  world.files.set(path, JSON.stringify({ ...JSON.parse(world.files.get(path)!), violations: [commit] }))
  const text = (await callModTool($, 'plan')).text
  expect(text).toContain(`no plan: the session mirror ${path} is unreadable`)
  expect(text).toContain(`\`jq . ${path}\``)
})
