import { expect } from 'claude-code/testing'

import type { On } from 'claude-code'
import { withDecodeCache, traceObservation } from '../../hooks/core/progress-cache'
import { refreshProgress } from '../../hooks/core/progress-publish'
import { createSharingPort } from '../../hooks/core/sharing-port'
import { renewModuleState } from '../../hooks/lib/module-state'
import type { Read } from '../../hooks/lib/read'
import { layoutProgress } from '../../hooks/ui/progress-layout'
import { coordinator } from '../support/builders'
import { test } from '../support/kit'
import { seedUnit } from '../support/parallel-worktrees'
import { progressCases } from '../support/progress-fixtures'
import type { ProgressCase } from '../support/progress-fixtures'
import { buildCheckout, buildGithub, createProgressWorld, observeIn, projectModel } from '../support/progress-world'
import { createTestPort, createWorld, declarationFile, records } from '../support/world'
import type { Checkout, Options, World } from '../support/world'

/** The boundary reads an observation made, by key, while the probe was on. */
interface Probe { isOn: boolean; reads: Map<string, number>; lists: Map<string, number> }

/** An example world whose boundary calls are recorded, and whose GitHub can change or go down. */
interface Example { world: World; checkout: Checkout; runs: string[][]; reads: string[]; lists: string[]; github: { isChanged: boolean; isDown: boolean } }

/** The trunk the six-children case lands in. */
const trunk = 'chore/1-integrate'

/** Six open children of the roadmap, none with a unit, so each is drawn todo. */
const children = [2, 3, 4, 5, 6, 7]

/** Sessions whose units sit outside the tree: every node's judgement still reads their mirrors. */
const outsideSessions = [51, 52, 53, 54, 55]

/** A roadmap and its children over a trunk with no work. */
const sixChildren: ProgressCase = {
  name: 'a roadmap of six children',
  issues: { 1: { labels: ['roadmap'], milestone: '4.4.3' }, ...Object.fromEntries(children.map(number => [number, { parent: 1 }])) },
  graph: {
    commits: { m0: { parents: [], subject: 'root' }, T0: { parents: ['m0'], subject: 'trunk start' } },
    refs: { main: 'm0', [trunk]: 'T0' }, created: { [trunk]: 'main' }, moved: [trunk], cuts: { [trunk]: 'm0' },
  },
  expected: { roadmap: { kind: 'none' }, milestone: null, trunk: null, done: 0, total: 0, decisionsOpen: false, rows: [] },
}

/** The example case: merges on the trunk, two working units with inferred branches. */
const example = progressCases.find(each => each.name === 'the example graph') as ProgressCase

/** The backstop after which a full observation runs whatever the gate says. */
const backstopMs = 600000

/**
 * Counts one boundary read of a key.
 * @param counts - The counts by key.
 * @param key - The key read.
 */
function count(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1)
}

/**
 * Names a git call's subcommand, past its global options.
 * @param argv - The command line.
 * @returns The subcommand, undefined for another program.
 */
function gitCommand(argv: string[]): string | undefined {
  return argv[0] === 'git' ? argv.slice(1).find(arg => arg !== '--no-optional-locks') : undefined
}

/**
 * Tells a git read the cache keeps: ancestry, merge-base and first-parent log.
 * @param argv - The command line.
 * @returns Whether it is.
 */
function isCommitRead(argv: string[]): boolean {
  const command = gitCommand(argv)
  return command === 'merge-base' || command === 'log' && argv.includes('--first-parent')
}

/**
 * Tells a git read of the git phase the cache never keeps: a reflog read.
 * @param argv - The command line.
 * @returns Whether it is.
 */
function isReflogRead(argv: string[]): boolean {
  return gitCommand(argv) === 'log' && argv.includes('--walk-reflogs')
}

/**
 * Builds the six-children world with a session mirror and declaration for each outside session, its reads counted while the probe is on.
 * @param on - The test's hook registration.
 * @param probe - The read counts the world's boundary feeds.
 * @returns The world, ready.
 */
async function arrangeSix(on: On, probe: Probe): Promise<World> {
  const world = await createProgressWorld(on, sixChildren, {
    beforeRead: path => { if (probe.isOn) count(probe.reads, path) },
    beforeList: directory => { if (probe.isOn) count(probe.lists, directory) },
  })
  for (const issue of outsideSessions) await seedUnit(world, `unit-${issue}`, { branch: `feat/${issue}-outside`, issues: [issue] })
  return world
}

/**
 * Takes one observation with the probe on, counting from zero.
 * @param world - The world.
 * @param probe - The probe.
 * @returns The drawn rows, worded `#n state`.
 */
async function observeWithProbe(world: World, probe: Probe): Promise<string[]> {
  probe.reads.clear()
  probe.lists.clear()
  probe.isOn = true
  const model = await observeIn(world)
  probe.isOn = false
  return model ? projectModel(model).rows.map(row => `#${row.number} ${row.text}`) : []
}

/**
 * Builds the example's world, its records dated a second ago, recording every process call, file read and listing.
 * @param on - The test's hook registration.
 * @param options - World options laid over the example's.
 * @returns The world and what it records.
 */
async function arrangeExample(on: On, options: Options = {}): Promise<Example> {
  renewModuleState()
  const checkout = buildCheckout(example)
  const github = { isChanged: false, isDown: false }
  const answer = buildGithub(example)
  const changed = buildGithub({ ...example, issues: { ...example.issues, 810: { parent: 1, state: 'CLOSED' } } })
  const recorded = { runs: [] as string[][], reads: [] as string[], lists: [] as string[] }
  const world = createWorld(on, checkout, { session: coordinator, ...options,
    gh: args => github.isDown ? { exitCode: 1, stderr: 'HTTP 401: Bad credentials' } : (github.isChanged ? changed : answer)(args),
    beforeRun: argv => { recorded.runs.push([...argv]) }, beforeRead: path => { recorded.reads.push(path) }, beforeList: directory => { recorded.lists.push(directory) } })
  await world.ready
  // why: a file the world never stamped reads as written now, which no fingerprint can hold still.
  for (const path of world.files.keys()) if (path.startsWith(`${records}/`)) world.modified.set(path, world.clock.now() - 1000)
  return { world, checkout, github, ...recorded }
}

/**
 * Takes one observation, the recorded calls counted from it on.
 * @param example - The example world.
 * @returns The process calls the observation made.
 */
async function observeRecorded(example: Example): Promise<string[][]> {
  example.runs.length = 0
  example.reads.length = 0
  example.lists.length = 0
  await refreshProgress(createTestPort(example.world))
  return [...example.runs]
}

/**
 * Takes one observation, advancing the clock in 5 s steps until it ends, the recorded calls counted from it on.
 * @param example - The example world.
 * @param steps - The steps left.
 * @returns The process calls the observation made.
 */
async function observeAdvancing(example: Example, steps = 20): Promise<string[][]> {
  example.runs.length = 0
  const settled = { isDone: false }
  const outcome = refreshProgress(createTestPort(example.world)).finally(() => { settled.isDone = true })
  const advance = async (left: number): Promise<void> => {
    if (settled.isDone || left === 0) return
    await example.world.clock.advance(5000)
    await example.world.clock.settle()
    await advance(left - 1)
  }
  await advance(steps)
  await outcome
  return [...example.runs]
}

/**
 * Moves the example's `feat/807-g` to a new commit on top of it.
 * @param checkout - The world's checkout.
 */
function moveTip(checkout: Checkout): void {
  const graph = checkout.graph
  if (!graph) throw new Error('the example has a graph')
  checkout.graph = { ...graph, commits: { ...graph.commits, f807b: { parents: ['f807'], files: {}, subject: 'more 807' } }, refs: { ...graph.refs, 'feat/807-g': 'f807b' } }
}

// group: Shared reads
// contract: within one Progress observation each seeded record file and each session-records listing reach the boundary for at most one successful read, and the next observation reads them afresh
test('one observation reads each record and each records listing at most once, and the next reads afresh', async (_$, on) => {
  const probe: Probe = { isOn: false, reads: new Map(), lists: new Map() }
  const world = await arrangeSix(on, probe)
  const seeded = [...world.files.keys()].filter(path => path.startsWith(`${records}/`))
  const rows = await observeWithProbe(world, probe)
  const reread = [...seeded.map(path => [path, probe.reads.get(path) ?? 0] as const),
    ...[...probe.lists].filter(([directory]) => directory.startsWith(`${records}/s`))].filter(([, reads]) => reads > 1)
  await observeWithProbe(world, probe)
  const fresh = seeded.filter(path => path.startsWith(`${records}/s/`)).every(path => (probe.reads.get(path) ?? 0) >= 1)
  expect({ rows, reread, fresh }).toEqual({ rows: children.map(number => `#${number} todo`), reread: [], fresh: true })
})

// group: Commit cache
// contract: a full observation over unchanged commits runs none of the ancestry, merge-base or first-parent log reads again, and draws the same rows
test('a second full observation over unchanged commits reads no commit fact again', async (_$, on) => {
  const example = await arrangeExample(on)
  const first = await observeRecorded(example)
  const rows = (await createTestPort(example.world).readProgress())?.model?.nodes
  await example.world.clock.advance(backstopMs)
  const second = await observeRecorded(example)
  expect({ before: first.some(isCommitRead), again: second.filter(isCommitRead), rows: (await createTestPort(example.world).readProgress())?.model?.nodes })
    .toEqual({ before: true, again: [], rows })
})

// contract: over unchanged commits, a changed GitHub fact still changes its row: derived facts are recomputed on every observation
test('derived facts are recomputed over cached commit facts', async (_$, on) => {
  const example = await arrangeExample(on)
  await observeRecorded(example)
  const before = (await createTestPort(example.world).readProgress())?.model?.nodes.find(node => node.number === 810)?.state
  example.github.isChanged = true
  await example.world.clock.advance(backstopMs)
  const second = await observeRecorded(example)
  const after = (await createTestPort(example.world).readProgress())?.model?.nodes.find(node => node.number === 810)?.state
  expect({ again: second.filter(isCommitRead), isChanged: after !== before, after }).toEqual({ again: [], isChanged: true, after: 'closed' })
})

// contract: after a branch tip moves, the commit reads that name the new commit reach the boundary again
test('a moved tip reads the commit facts of the new commit', async (_$, on) => {
  const example = await arrangeExample(on)
  await observeRecorded(example)
  moveTip(example.checkout)
  const second = await observeRecorded(example)
  expect(second.filter(argv => isCommitRead(argv) && argv.includes('f807b')).length).toBeGreaterThan(0)
})

// contract: a record whose decoder, path and text are unchanged since an earlier observation is not decoded again, while one whose text changed is
test('an unchanged record is not decoded again, a changed one is', async (_$, on) => {
  renewModuleState()
  const world = createWorld(on, buildCheckout(example), { session: coordinator, gh: buildGithub(example) })
  await world.ready
  const path = `${records}/s/other.json`
  world.files.set(path, '{"a":1}')
  const decodes = { count: 0 }
  const decode = async (): Promise<Read<number>> => { decodes.count += 1; return { kind: 'found', value: 1 } }
  const read = async (): Promise<void> => {
    const trace = traceObservation(createTestPort(world), records)
    await withDecodeCache(createSharingPort(trace.port, records), trace).readDecoded?.(path, 'mirror', decode)
  }
  await read()
  await read()
  const unchanged = decodes.count
  world.files.set(path, '{"a":2}')
  await read()
  expect({ unchanged, changed: decodes.count }).toEqual({ unchanged: 1, changed: 2 })
})

// group: Gate
// contract: with the refs, the records and the GitHub tree unchanged since the last clean model, an observation runs no git-phase read and republishes the model with a fresh observed_at
test('an unchanged repository skips the git phase and republishes with a fresh age', async (_$, on) => {
  const example = await arrangeExample(on)
  await observeRecorded(example)
  const before = await createTestPort(example.world).readProgress()
  await example.world.clock.advance(1000)
  const second = await observeRecorded(example)
  const after = await createTestPort(example.world).readProgress()
  expect({ phase: second.filter(argv => isCommitRead(argv) || isReflogRead(argv)), nodes: after?.model?.nodes, isFresh: (after?.model?.observed_at ?? 0) > (before?.model?.observed_at ?? 0) })
    .toEqual({ phase: [], nodes: before?.model?.nodes, isFresh: true })
})

// contract: a moved tip, a changed GitHub tree, a record read by its exact path that changed, or the 10-minute backstop each make the next observation run the git phase
test('any one change, or the backstop, runs the git phase', async (_$, on) => {
  const changes: Record<string, (example: Example) => Promise<void>> = {
    tip: async example => { moveTip(example.checkout) },
    github: async example => { example.github.isChanged = true },
    record: async example => {
      // why: the declarations are found by listing their directory, so only that listing can show a new one appear.
      const directory = `${records}/u`
      if (!example.lists.includes(directory)) throw new Error(`the observation never listed ${directory}`)
      const identity = { branch: 'feat/810-x', issues: [810] }
      const path = await declarationFile(identity)
      example.world.files.set(path, JSON.stringify({ v: 1, identity, flow: 'small-feature' }))
      example.world.modified.set(path, example.world.clock.now())
    },
    backstop: async example => { await example.world.clock.advance(backstopMs) },
  }
  const ran: Record<string, boolean> = {}
  for (const [name, change] of Object.entries(changes)) {
    const example = await arrangeExample(on)
    await observeRecorded(example)
    await example.world.clock.advance(1000)
    await change(example)
    ran[name] = (await observeRecorded(example)).some(isReflogRead)
  }
  expect(ran).toEqual({ tip: true, github: true, record: true, backstop: true })
})

// group: Failures
// contract: a git read that failed or timed out reaches the boundary again on the next observation, which never skips its git phase after a model with a failure-derived unknown
test('a failed or timed-out commit read is read again, and no skip follows its unknown', async (_$, on) => {
  const outcomes: Record<string, unknown> = {}
  for (const [name, failure] of [['failed', { exitCode: 128, stderr: 'fatal: bad object' }], ['timed out', { isHung: true as const }]] as const) {
    const failing = { isOn: true }
    const example = await arrangeExample(on, { failRun: argv => failing.isOn && gitCommand(argv) === 'merge-base' ? failure : undefined })
    await observeAdvancing(example)
    const unknown = (await createTestPort(example.world).readProgress())?.model?.nodes.some(node => node.state === 'unknown')
    failing.isOn = false
    await example.world.clock.advance(1000)
    const second = await observeRecorded(example)
    outcomes[name] = { unknown, again: second.some(argv => gitCommand(argv) === 'merge-base'), phase: second.some(isReflogRead) }
  }
  expect(outcomes).toEqual({ failed: { unknown: true, again: true, phase: true }, 'timed out': { unknown: true, again: true, phase: true } })
})

// contract: a record that failed to decode is read again on the next observation, and once it decodes the observation succeeds
test('a record that failed to decode is read again', async (_$, on) => {
  const example = await arrangeExample(on)
  await seedUnit(example.world, 'unit-51', { branch: 'feat/51-outside', issues: [51] })
  const mirror = [...example.world.files.keys()].find(path => path.startsWith(`${records}/s/`) && path.includes('unit-51') && path.endsWith('.json'))
  if (!mirror) throw new Error('the example holds a session mirror')
  const text = example.world.files.get(mirror) ?? ''
  example.world.files.set(mirror, '{ not json')
  await observeRecorded(example)
  const failed = (await createTestPort(example.world).readProgress())?.readError?.source
  example.world.files.set(mirror, text)
  await example.world.clock.advance(1000)
  await observeRecorded(example)
  expect({ failed, isReadAgain: example.reads.includes(mirror), error: (await createTestPort(example.world).readProgress())?.readError }).toEqual({ failed: 'records', isReadAgain: true, error: null })
})

// contract: a failed observation is labelled by the source that failed: a gh failure as GitHub unreadable, a git failure as git unreadable, a record that fails to decode as records unreadable
test('each failure is labelled by its source', async (_$, on) => {
  const labels: Record<string, string | undefined> = {}
  const label = async (name: string, example: Example, breakIt: () => void): Promise<void> => {
    await observeRecorded(example)
    breakIt()
    await example.world.clock.advance(backstopMs)
    await observeRecorded(example)
    const snapshot = await createTestPort(example.world).readProgress()
    labels[name] = `${snapshot?.readError?.source ?? 'none'} ${layoutProgress(snapshot, 80).headers.find(header => header.key === 'Progress')?.value.split(' · ').at(-1) ?? ''}`
  }
  const gh = await arrangeExample(on)
  await label('gh', gh, () => { gh.github.isDown = true })
  const tipsDown = { isOn: false }
  const git = await arrangeExample(on, { failRun: argv => tipsDown.isOn && gitCommand(argv) === 'for-each-ref' ? { exitCode: 128, stderr: 'fatal: not a git repository' } : undefined })
  await label('git', git, () => { tipsDown.isOn = true })
  const record = await arrangeExample(on)
  await seedUnit(record.world, 'unit-51', { branch: 'feat/51-outside', issues: [51] })
  await label('records', record, () => {
    const mirror = [...record.world.files.keys()].find(path => path.startsWith(`${records}/s/`) && path.includes('unit-51') && path.endsWith('.json'))
    if (!mirror) throw new Error('the example holds a session mirror')
    record.world.files.set(mirror, '{ not json')
  })
  expect(labels).toEqual({ gh: 'gh GitHub unreadable', git: 'git git unreadable', records: 'records records unreadable' })
})
