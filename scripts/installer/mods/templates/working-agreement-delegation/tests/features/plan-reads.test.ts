import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'
import { buildParentGraph, buildPullRequest } from '../support/builders'
import { listCoreReads } from '../support/core-noun'
import { callModTool, coreTickNone, readFoundGit } from '../support/helpers'
import { test } from '../support/kit'
import { coveredSkips, readObservedEndFile, withCommit, seedGeneration, seedObservedEnd, seedUnit } from '../support/parallel-worktrees'
import { createSpawnWorld, namedAgent, repository, seedFinishedUnit } from '../support/spawn'
import { createGate, createTestPort, declarationFile, markSpawned, records } from '../support/world'
import type { Checkout, Options, World } from '../support/world'
import { recordObservedEnd } from '../../.claude-plugin/types/working-agreement/hooks/core/child-end'
import { recordBuckets } from '../../.claude-plugin/types/working-agreement/hooks/core/record-paths'
import type { UnitEntry } from '../../hooks/domain/records'
import type { UnitSlice } from '../../hooks/domain/step-states'

/** The boundary reads one plan call made, by key, while the probe was on. */
interface Probe { isOn: boolean; reads: Map<string, number>; lists: Map<string, number> }

/**
 * The most successful reads a plan call makes of a key two of its ports read: the layer's per-call port, and the core's port of each of
 * its op-1 calls, the resolutions', the starts' and then the units'.
 */
const twoPorts = 2

/** The most successful reads of a key all three op-1 calls read. */
const everyPort = 3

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

/** The record buckets that are the core's alone; `locks` holds each plugin's own host locks. */
const coreBuckets: readonly string[] = [...recordBuckets.filter(bucket => bucket !== 'locks'), 'log', 'end']

/**
 * Tells whether a path is a record bucket of the core's alone, or lies in one.
 * @param path - The path.
 * @returns Whether it does.
 */
const isCoreRecord = (path: string): boolean => path.startsWith(`${records}/`) && coreBuckets.includes(path.slice(records.length + 1).split('/')[0] ?? '')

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
    markSpawned(world, [issue], `unit-${issue}`, isHosted && issue === 111 ? () => `/wt/${branch(111)}` : undefined)
  }
  if (isHosted) {
    await seedUnit(world, 'declaring-131', { branch: branch(131), issues: [131] })
    markSpawned(world, [132], 'ghost-132', () => `/wt/${branch(132)}`)
  }
  return world
}

/**
 * Runs one plan call with the probe on.
 * @param world - The world.
 * @param probe - The probe.
 * @param call - The plan call.
 * @returns The plan's text, the records present when it started, how often the branch-tip listing ran, and how often the core's own ports
 * read or listed each path.
 */
async function planWithProbe(world: World, probe: Probe, call: () => Promise<{ text: string }>): Promise<{ text: string; seeded: string[]; tips: number; byCore: Map<string, number> }> {
  const seeded = [...world.files.keys()].filter(path => path.startsWith(`${records}/`))
  const before = world.runs.length
  const noted = listCoreReads(world).length
  probe.isOn = true
  const { text } = await call()
  probe.isOn = false
  const byCore = new Map<string, number>()
  for (const path of listCoreReads(world).slice(noted)) count(byCore, path)
  return { text, seeded, tips: world.runs.slice(before).filter(run => run === tipListing).length, byCore }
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
    coreTickNone,
    ...[121, 122, 123, 124, 125].map(issue => free(issue)), free(127, '#111 (finished)', 'feat/111-unit'), free(130, '#112 (finished)', 'feat/112-unit'),
    ...Array.from({ length: units }, (_, index) => own(101 + index, 'working')), ...Array.from({ length: units }, (_, index) => own(111 + index, 'finished')),
    '#126 feat(mod): spawn a unit · unit none · blocked by #101 (working) · #126 waits: #101\'s unit is working',
    '#128 feat(mod): spawn a unit · unit none · blocked by #121 (none) · #128 waits: its dependency #121 has no unit branch yet',
    '#129 feat(mod): spawn a unit · unit none · blocked by #102 (working) · #129 waits: #102\'s unit is working',
  ]
}

// contract: within one plan call each record file, each records listing and the branch-tip listing reach the boundary for at most one successful read on the layer's side and one in each of plan's three op-1 calls; every read of a record in a bucket of the core's is made by the port of an op-1 call, none by the layer's own
test('one plan call reads each record, each records listing and the branch-tip listing at most once on the layer\'s side and once per op-1 call', async ($, on) => {
  const probe: Probe = { isOn: false, reads: new Map(), lists: new Map() }
  const world = await arrangeScope(on, probe)
  const { text, seeded, tips, byCore } = await planWithProbe(world, probe, () => callModTool($, 'plan'))
  const reread = [...seeded.map(path => [path, probe.reads.get(path) ?? 0] as const),
    ...[...probe.lists].filter(([directory]) => directory.startsWith(`${records}/`)), [tipListing, tips] as const].filter(([, reads]) => reads > 1)
  // why: the coordinator role record is read twice, once by the layer's guard and once by plan itself, which answers above the core's guard; the resolutions' op-1 call reads each unit's mirror and declaration, lists the declarations once and reads the branch tips the layer reads too; the starts' op-1 call lists and reads the mirrors, and the declarations of the four blockers with a unit; the units' op-1 call lists and reads both.
  const units = Array.from({ length: 20 }, (_, index) => 101 + index)
  const again = [[`${records}/delegation/sid.coordinator.json`, twoPorts],
    ...(await Promise.all(units.map(async issue => [[`${records}/s/unit-${issue}.json`, everyPort],
      [await declarationFile({ branch: `feat/${issue}-unit`, issues: [issue] }), [101, 102, 111, 112].includes(issue) ? everyPort : twoPorts]]))).flat(),
    [`${records}/u`, twoPorts], [`${records}/s`, twoPorts], [tipListing, twoPorts]]
  const byLayer = [...probe.reads, ...probe.lists].filter(([path, times]) => isCoreRecord(path) && times > (byCore.get(path) ?? 0)).map(([path]) => path)
  expect({ text: text.split('\n'), reread, byLayer }).toEqual({ text: expectedScopePlan(), reread: again, byLayer: [] })
})

// contract: within one plan call an unshared read reaches the boundary each time it runs and drops no shared read, and plan makes three op-1 calls, so the live unit's mirror is read once in each and never on the layer's side
test('unshared reads in a plan call reach the boundary each time, and a record read around them once per port', async ($, on) => {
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
  // why: the live-copy marker is read once, for the layer's guard: the layer answers plan without next, so the core's guard never sees the call, in the engine too.
  // why: the git state is read once per port that needs it, the layer's for the declaring sessions and the core's of each op-1 call, as no two share a cache.
  // why: an absent file is read again each time, so each of the 11 issues with no spawn record costs one read more to ask the resolutions' op-1 call; ghost-132's absent mirror is part of an op-1 answer, which is kept.
  // why: a unit's identity is hashed once per port that reads its declaration: issue 131's in the resolutions' op-1 call, the 4 blockers' in the starts', and all 8 units' in the third, issue 132's undeclared one included.
  // why: issue 111's unit is live, so capacity counts it: from plan's third op-1 call, so its mirror is read once in each op-1 call, and a fourth call, such as a count of its own, reads it a fourth time.
  // why: issue 111's unit is live, so plan asks whether it waits for its restore: one more look for its absent host record, pid-namespace readlink and boot id read.
  // why: plan is the layer's first hook of this load, so the layer stamps its own host record once: one more pid-namespace readlink, boot id and own stat read.
  expect({ classes: Object.fromEntries(classes), mirror: probe.reads.get(`${records}/s/unit-111.json`), tips }).toEqual({ classes: {
    'files.exists': 82, 'files.stat': 82, 'exact ref': 251, upstream: 57, 'symbolic-ref': 114, reflog: 12, 'ls-tree': 18, 'hash-object': 13, realpath: 14,
    readlink: 3, 'herdr listing': 3, 'host lock listing': 18, 'read /workspace/.devkit/live.json': 1, 'read /proc/sys/kernel/random/boot_id': 3, 'read /proc/self/stat': 1,
  }, mirror: everyPort, tips: twoPorts })
})

// contract: a read that failed in a plan call is never reused: the resolution that needs it asks the core again, so failures that pass leave the plan as if none came, at one successful read per key in each op-1 call
test('a failed record read, records listing or branch-tip listing is read again, and the plan reads as if none failed', async ($, on) => {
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
    .toEqual({ text: expectedScopePlan(3), failed: { [declaration.path]: 1, [`${records}/u`]: 1, [tipListing]: 2 }, retried: [],
      // why: the four failures leave issues 121 to 124 unanswered by the resolutions' op-1 call, so each is asked in a call of its own; the units' call reads the records again, and the layer the branch tips.
      reread: [[declaration.path, twoPorts + 4], [`${records}/u`, twoPorts + 4], [tipListing, twoPorts + 4]] })
})

// contract: a declaration that stays unreadable leaves the unit branch of an issue with no spawn record unknown, named with the file on that issue's line, and spawn starts nothing for it
test('a declaration that stays unreadable is named on the line of an issue with no unit', async ($, on) => {
  const probe: Probe = { isOn: false, reads: new Map(), lists: new Map() }
  const declaration = { path: '' }
  const world = await arrangeScope(on, probe, { failRead: path => probe.isOn && path === declaration.path }, false, 3)
  declaration.path = [...world.files.keys()].find(path => path.startsWith(`${records}/u/`) && world.files.get(path)?.includes('feat/103-unit')) ?? ''
  const { text } = await planWithProbe(world, probe, () => callModTool($, 'plan'))
  const unread = `the declaration ${declaration.path} is unreadable: the read failed (EIO: i/o error, read '${declaration.path}'); check ${declaration.path}`
  expect(text.split('\n')).toContain(`#121 feat(mod): spawn a unit · unit unknown (#121's unit branch is unknown: the declaration records cannot be read (${unread})) · blocked by none · spawn starts nothing until its unit branch is known`)
})

for (const [name, options, reason] of [
  ['the branch-tip listing', (probe: Probe): Options => ({ failRun: argv => probe.isOn && argv.filter(arg => arg !== '--no-optional-locks').join(' ') === tipListing ? { isUnstartable: true } : undefined }),
    'the local branches are unreadable: git cannot list the refs; check `git for-each-ref refs/heads`'],
  ['the declarations listing', (probe: Probe): Options => ({ listFails: directory => probe.isOn && directory === `${records}/u` }),
    '#121\'s unit branch is unknown: the declaration records cannot be read (listing failed)'],
] as const) {
  // contract: a listing that stays unreadable leaves the unit branch of an issue with no spawn record unknown, the failed read named on that issue's line
  test(`${name} that stays unreadable is named on the line of an issue with no unit`, async ($, on) => {
    const probe: Probe = { isOn: false, reads: new Map(), lists: new Map() }
    const world = await arrangeScope(on, probe, options(probe), false, 3)
    const { text } = await planWithProbe(world, probe, () => callModTool($, 'plan'))
    expect(text.split('\n').find(line => line.startsWith('#121 ')) ?? text).toContain(`unit unknown (${reason})`)
  })
}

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

// contract: plan judges a unit on a PR list at most a minute old: a second plan within the minute reads the branch's PRs no second time, and one over a minute later, with no other call between, shows the unit integrated once its PR merged
test('a plan over a minute after the last one shows a unit whose PR merged meanwhile', async ($, on) => {
  const checkout = repository()
  const prs: Record<string, unknown>[] = []
  const world = createSpawnWorld(on, [], { 7: {} }, { prs }, checkout)
  await seedFinishedUnit(world, checkout, 'feat/7-parent-work', 7)
  const plan = async (): Promise<string> => /^#7 .* · unit (\w+) · /m.exec((await callModTool($, 'plan')).text)?.[1] ?? 'no line'
  const countReads = (): number => world.runs.filter(run => run.startsWith('gh api graphql') && run.includes('-f head=feat/7-parent-work')).length
  const states = [await plan(), await plan()]
  const reads = countReads()
  prs.push(buildPullRequest({ state: 'MERGED', headRefName: 'feat/7-parent-work', headRefOid: 'p1' }))
  await world.clock.advance(61000)
  expect({ states: [...states, await plan()], reads }).toEqual({ states: ['finished', 'finished', 'integrated'], reads: 1 })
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
