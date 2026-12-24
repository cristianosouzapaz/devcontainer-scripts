import { expect } from 'claude-code/testing'

import type { ProgressSnapshot } from '../../types'
import type { CorePort } from '../../hooks/core/core-port'
import { openProgressView, refreshProgress, requestObservation } from '../../hooks/core/progress-publish'
import { renewModuleState } from '../../hooks/lib/module-state'
import { tickMs } from '../../hooks/core/timing'
import { layoutProgress } from '../../hooks/ui/progress-layout'
import { coordinator } from '../support/builders'
import { inside, runFlowCommand, startSession } from '../support/helpers'
import { createHerdr } from '../support/herdr'
import { test } from '../support/kit'
import { buildScaledCase, progressCases } from '../support/progress-fixtures'
import type { ProgressCase } from '../support/progress-fixtures'
import { buildCheckout, buildGithub, observeIn } from '../support/progress-world'
import { createTestPort, createWorld, markSpawned, records } from '../support/world'
import type { Options, World } from '../support/world'

/** What a world's GitHub answers: how many roadmap reads, when each was answered, whether it is down, and how long a roadmap read takes. */
interface Github { reads: number; startedAt: number[]; isDown: boolean; delayMs: number }

/** The first frame of an open: the slot, and the process calls and records reads made, when the view is switched to Progress. */
interface Frame { slot: ProgressSnapshot | null; runs: string[][]; records: string[] }

/** The example case. */
const example = progressCases.find(each => each.name === 'the example graph') as ProgressCase

/**
 * Creates a coordinator's world of the example case whose GitHub counts its roadmap reads and can go down.
 * @param on - The test's hook registration.
 * @param options - World options laid over the case's.
 * @returns The world and its GitHub.
 */
async function arrange(on: Parameters<typeof createWorld>[0], options: Options = {}): Promise<{ world: World; github: Github }> {
  renewModuleState()
  const github: Github = { reads: 0, startedAt: [], isDown: false, delayMs: 0 }
  const answer = buildGithub(example)
  const isRoadmapRead = (args: string[]): boolean => args.some(arg => arg.includes('labels:["roadmap"]'))
  const world = createWorld(on, buildCheckout(example), { session: coordinator, ghDelayMs: args => isRoadmapRead(args) ? github.delayMs : 0, ...options, gh: args => {
    if (isRoadmapRead(args)) {
      github.reads += 1
      github.startedAt.push(world.clock.now())
    }
    return github.isDown ? { exitCode: 1, stderr: 'HTTP 401: Bad credentials' } : answer(args)
  } })
  await world.ready
  return { world, github }
}

/**
 * Records every snapshot the session writes into the pane's slot.
 * @param on - The test's hook registration.
 * @returns The snapshots, oldest first.
 */
function captureSlots(on: Parameters<typeof createWorld>[0]): (ProgressSnapshot | null)[] {
  const slots: (ProgressSnapshot | null)[] = []
  on('state.set', { plugin: 'working-agreement', key: 'progress' }, (_$, e, next) => { slots.push(e.value as ProgressSnapshot | null); return next(e) })
  return slots
}

/**
 * Opens the view through a direct port, recording the slot, the process calls and the records reads made by the time the view is switched
 * to Progress, which an open pane draws at once.
 * @param world - The world.
 * @returns The first frame.
 */
async function openRecorded(world: World): Promise<Frame> {
  const base = createTestPort(world)
  const runs: string[][] = []
  const touched: string[] = []
  const frame: Frame = { slot: null, runs: [], records: [] }
  const note = (path: string): void => { if (path.startsWith(`${records}/`)) touched.push(path) }
  const port: CorePort = { ...base, processes: { ...base.processes, run: (argv, options) => { runs.push([...argv]); return base.processes.run(argv, options) } },
    files: { ...base.files, read: path => { note(path); return base.files.read(path) }, list: path => { note(path); return base.files.list(path) },
      exists: path => { note(path); return base.files.exists(path) }, stat: path => { note(path); return base.files.stat(path) } },
    writePaneView: async view => {
      if (view === 'progress' && frame.slot === null) {
        frame.slot = await base.readProgress()
        frame.runs = [...runs]
        frame.records = [...touched]
      }
      await base.writePaneView(view)
    } }
  await openProgressView(port)
  return frame
}

/**
 * Reads the Progress header line of a snapshot.
 * @param snapshot - The pane's slot.
 * @returns The line.
 */
function progressLine(snapshot: ProgressSnapshot | null): string {
  return layoutProgress(snapshot, 80).headers.find(header => header.key === 'Progress')?.value ?? ''
}

/**
 * Advances the clock in steps of 5 s, settling after each, until a condition holds or the steps run out.
 * @param world - The world.
 * @param isDone - The condition.
 * @param steps - The steps left.
 */
async function advanceUntil(world: World, isDone: () => boolean, steps: number): Promise<void> {
  if (isDone() || steps === 0) return
  await world.clock.advance(5000)
  await world.clock.settle()
  await advanceUntil(world, isDone, steps - 1)
}

// group: Opening
// contract: opening the view with a model in the pane's slot draws it on the first frame with no gh, git or records call, and starts the background refresh
test('a warm open draws the slot at once and refreshes in the background', async (_$, on) => {
  const { world, github } = await arrange(on)
  const port = createTestPort(world)
  await refreshProgress(port)
  const held = (await port.readProgress())?.model
  const reads = github.reads
  const frame = await openRecorded(world)
  await world.clock.settle()
  expect({ nodes: frame.slot?.model?.nodes, runs: frame.runs, records: frame.records, refreshed: github.reads }).toEqual({ nodes: held?.nodes, runs: [], records: [], refreshed: reads + 1 })
})

// contract: a cold open, its slot empty and the module new, draws the model persisted for the repository on the first frame the view is switched to, with no gh read and no git call but the common-directory lookup; a model from an earlier day reads dated and stale
test('a cold open draws the persisted model at once, dated and stale when old', async (_$, on) => {
  const { world } = await arrange(on)
  await refreshProgress(createTestPort(world))
  const persisted = world.files.get(`${records}/progress/model.json`)
  world.progress.value = null
  renewModuleState()
  await world.clock.advance(2 * 24 * 3600 * 1000)
  const frame = await openRecorded(world)
  const header = progressLine(frame.slot)
  expect({ isPersisted: persisted !== undefined, done: frame.slot?.model?.done, runs: frame.runs.map(argv => argv.filter(arg => arg !== '--no-optional-locks').slice(0, 2).join(' ')), header: header.replace(/\d/g, '0') })
    .toEqual({ isPersisted: true, done: 3, runs: ['git rev-parse'], header: expect.stringMatching(/^0 of 0 done · 0000-00-00 00:00 [+-]00:00 \(stale\)/) as unknown })
})

// contract: a persisted model from after the reference time, the clock having moved back, reads in the dated form and is not stale
test('a persisted model from after now reads dated and not stale', async (_$, on) => {
  const { world } = await arrange(on)
  await refreshProgress(createTestPort(world))
  const path = `${records}/progress/model.json`
  const model = JSON.parse(world.files.get(path) ?? '{}') as Record<string, unknown>
  const ahead = world.clock.now() + 3600000
  world.files.set(path, JSON.stringify({ ...model, observed_at: ahead, completed_at: ahead }))
  world.progress.value = null
  renewModuleState()
  const header = progressLine((await openRecorded(world)).slot)
  expect({ form: header.replace(/\d/g, '0'), isStale: header.includes('(stale)') }).toEqual({ form: expect.stringMatching(/^0 of 0 done · 0000-00-00 00:00 [+-]00:00/) as unknown, isStale: false })
})

// contract: an observation slower than the stale threshold is not stale when it is published: its age is judged from its completion
test('a slow observation is published fresh', async (_$, on) => {
  const slow = { isOn: false }
  const attempts = new Map<string, number>()
  // why: gh times out at 15 s, so each read times out twice and answers just under the timeout on its last attempt
  const { world } = await arrange(on, { ghDelayMs: args => {
    if (!slow.isOn) return 0
    const seen = attempts.get(args.join(' ')) ?? 0
    attempts.set(args.join(' '), seen + 1)
    return seen % 3 < 2 ? 20000 : 14000
  } })
  const port = createTestPort(world)
  slow.isOn = true
  const startedAt = world.clock.now()
  const outcome = refreshProgress(port)
  const settled = { isDone: false }
  void outcome.finally(() => { settled.isDone = true })
  await advanceUntil(world, () => settled.isDone, 100)
  const header = progressLine(await port.readProgress())
  expect({ isDone: settled.isDone, isSlow: world.clock.now() - startedAt > 120000, isStale: header.includes('(stale)'), header })
    .toMatchObject({ isDone: true, isSlow: true, isStale: false, header: expect.stringMatching(/^3 of 9 done/) as unknown })
})

// contract: a persisted model that cannot be decoded shows a labelled records warning and first observation in progress, and the open never throws
test('a corrupt persisted model reads first observation in progress with a records warning', async (_$, on) => {
  const { world } = await arrange(on)
  world.files.set(`${records}/progress/model.json`, '{ not json')
  const frame = await openRecorded(world)
  expect(layoutProgress(frame.slot, 80).headers.find(header => header.key === 'Progress')).toEqual({ key: 'Progress',
    value: 'first observation in progress · records unreadable: persisted model is not a JSON object', isWarning: true })
})

// contract: a persisted model whose file exists but cannot be read shows a labelled records warning and first observation in progress
test('an unreadable persisted model reads first observation in progress with a records warning', async (_$, on) => {
  const path = `${records}/progress/model.json`
  const { world } = await arrange(on, { failRead: read => read === path })
  world.files.set(path, '{}')
  const frame = await openRecorded(world)
  expect(progressLine(frame.slot)).toMatch(/^first observation in progress · records unreadable: persisted model cannot be read \(.*EIO/)
})

// contract: opening the view with no model in the slot draws the persisted model and keeps the failure the slot already shows
test('an open keeps the read error the slot holds', async (_$, on) => {
  const { world } = await arrange(on)
  await refreshProgress(createTestPort(world))
  world.progress.value = { model: null, attempt: 1, readError: { source: 'gh', reason: 'HTTP 401' }, publishError: null, updating: null, checkedAt: 0 }
  const frame = await openRecorded(world)
  expect({ done: frame.slot?.model?.done, readError: frame.slot?.readError }).toEqual({ done: 3, readError: { source: 'gh', reason: 'HTTP 401' } })
})

// contract: a persisted model from after the observation, the clock having moved back, is replaced by the new observation
test('a future-dated persisted model is replaced', async (_$, on) => {
  const { world } = await arrange(on)
  const port = createTestPort(world)
  await refreshProgress(port)
  const path = `${records}/progress/model.json`
  const model = JSON.parse(world.files.get(path) ?? '{}') as Record<string, unknown>
  const ahead = world.clock.now() + 3600000
  world.files.set(path, JSON.stringify({ ...model, observed_at: ahead, completed_at: ahead }))
  const outcome = await refreshProgress(port)
  expect((JSON.parse(world.files.get(path) ?? '{}') as { observed_at?: number }).observed_at).toBe(outcome.startedAt)
})

// group: Flight
// contract: triggers that arrive while an observation runs give exactly one follow-up, which starts no earlier than the minimum gap after the first ends
test('triggers during a run give one follow-up after the gap', async (_$, on) => {
  const { world, github } = await arrange(on)
  github.delayMs = 3000
  const port = createTestPort(world)
  await requestObservation(port)
  await world.clock.advance(1000)
  await requestObservation(port)
  await openProgressView(port)
  await requestObservation(port)
  await world.clock.advance(2000)
  await world.clock.settle()
  const firstEnd = world.clock.now()
  await world.clock.advance(60000)
  await world.clock.settle()
  expect({ reads: github.reads, gap: (github.startedAt[1] ?? 0) - firstEnd >= 5000 }).toEqual({ reads: 2, gap: true })
})

// contract: a scheduled observation whose timer never fires is taken for lost a tick after it was due, and the next trigger starts one
test('a lost timer never leaves the flight stuck', async (_$, on) => {
  const { world, github } = await arrange(on)
  const base = createTestPort(world)
  await requestObservation({ ...base, defer: () => undefined })
  await world.clock.advance(tickMs + 1000)
  await requestObservation(base)
  await world.clock.settle()
  expect(github.reads).toBe(1)
})

// contract: a timer taken for lost that fires late, after the next trigger started an observation, starts no second one
test('a lost timer firing late starts no second observation', async (_$, on) => {
  const { world, github } = await arrange(on)
  const base = createTestPort(world)
  const lost: (() => void)[] = []
  await requestObservation({ ...base, defer: callback => { lost.push(callback) } })
  await world.clock.advance(tickMs + 1000)
  await requestObservation(base)
  lost.forEach(callback => { callback() })
  await world.clock.settle()
  expect(github.reads).toBe(1)
})

// contract: an observation whose GitHub reads together outlast the old 18 s compute deadline still completes and puts its model into the slot
test('a deadline never discards a running observation', async (_$, on) => {
  const slow = { isOn: false }
  const { world } = await arrange(on, { ghDelayMs: args => slow.isOn && args.some(arg => arg.includes('labels:["roadmap"]') || arg.includes('subIssues')) ? 10000 : 0 })
  const port = createTestPort(world)
  slow.isOn = true
  const startedAt = world.clock.now()
  const outcome = refreshProgress(port)
  const settled = { isDone: false }
  void outcome.finally(() => { settled.isDone = true })
  await advanceUntil(world, () => settled.isDone, 30)
  expect({ outcome: settled.isDone ? await outcome : 'still running', isPastDeadline: world.clock.now() - startedAt > 18000, done: (await port.readProgress())?.model?.done })
    .toMatchObject({ outcome: { kind: 'observed' }, isPastDeadline: true, done: 3 })
})

// contract: while an observation runs, the view draws the last model with its age and updating done/total, never an unreadable label
test('the view while updating shows the model, its age and the count', async (_$, on) => {
  const { world, github } = await arrange(on)
  const port = createTestPort(world)
  await refreshProgress(port)
  github.isDown = true
  await refreshProgress(port)
  github.isDown = false
  github.delayMs = 3000
  const outcome = refreshProgress(port)
  await world.clock.advance(1000)
  const header = layoutProgress(await port.readProgress(), 80).headers.find(header => header.key === 'Progress')?.value ?? ''
  await world.clock.advance(2000)
  await outcome
  expect(header).toMatch(/^3 of 9 done · \d\d:\d\d · updating 0\/\?$/)
})

for (const [name, options] of [['a coordinator', {}], ['a unit session', { session: { flow: 'fix', issues: [809] } }]] satisfies [string, Options][]) {
  // group: Ticks
  // contract: while a session's pane shows the Progress view, each core tick takes an observation into the pane's slot, whatever the session's role, and opening the view already took one
  test(`each tick refreshes the view ${name} shows`, async ($, on) => {
    const { world } = await arrange(on, options)
    const slots = captureSlots(on)
    await startSession($)
    await runFlowCommand($, 'progress')
    await world.clock.settle()
    const opened = slots.at(-1)?.model?.observed_at
    expect(opened).toBeDefined()
    await world.clock.advance(tickMs)
    await world.clock.settle()
    const first = slots.at(-1)?.model?.observed_at
    expect(first).toBeGreaterThan(opened ?? Infinity)
    await world.clock.advance(tickMs)
    await world.clock.settle()
    expect(slots.at(-1)?.model?.observed_at).toBeGreaterThan(first ?? Infinity)
  })
}

for (const [name, options] of [['a coordinator', {}], ['a unit session', { session: { flow: 'fix', issues: [809] } }]] satisfies [string, Options][]) {
  // contract: a session whose pane does not show the Progress view never observes at its ticks, a coordinator included
  test(`${name} that does not show the view ticks without observing`, async ($, on) => {
    const { world } = await arrange(on, options)
    const slots = captureSlots(on)
    await startSession($)
    await world.clock.advance(tickMs)
    await world.clock.settle()
    await world.clock.advance(tickMs)
    await world.clock.settle()
    expect(slots).toEqual([])
  })
}

// group: Snapshot
// contract: an older observation that finishes after a newer one never replaces the newer snapshot
test('a slow older read finishing after a newer one leaves the newer snapshot', async (_$, on) => {
  const { world } = await arrange(on)
  const base = createTestPort(world)
  const now = world.clock.now()
  const reads = { count: 0 }
  const slow: CorePort = { ...base, now: async () => reads.count++ === 0 ? now - 1000 : now,
    processes: { ...base.processes, run: async (argv, options) => {
      await Array.from({ length: 50 }).reduce<Promise<void>>(async previous => { await previous }, Promise.resolve())
      return base.processes.run(argv, options)
    } } }
  const older = refreshProgress(slow)
  await refreshProgress(base)
  expect(await older).toMatchObject({ kind: 'observed', startedAt: now - 1000 })
  expect((await base.readProgress())?.model?.observed_at).toBe(now)
})

// contract: after a mod reload, whose attempt count restarts while the pane's slot survives, the next observation still replaces the held snapshot
test('a reload keeps the snapshot refreshing', async (_$, on) => {
  const { world } = await arrange(on)
  world.progress.value = { model: null, attempt: 500, readError: null, publishError: null, updating: null, checkedAt: 0 }
  await refreshProgress(createTestPort(world))
  expect(world.progress.value?.model?.done).toBe(3)
})

// contract: a failed read keeps the last snapshot with GitHub unreadable, and the next successful read clears it
test('a failed read keeps the last snapshot with the warning, and recovers', async (_$, on) => {
  const { world, github } = await arrange(on)
  const port = createTestPort(world)
  await refreshProgress(port)
  github.isDown = true
  await world.clock.advance(1000)
  await refreshProgress(port)
  const kept = await port.readProgress()
  expect(kept?.readError).toMatchObject({ source: 'gh', reason: expect.stringContaining('HTTP 401') as unknown })
  expect(layoutProgress(kept, 80).headers.find(header => header.key === 'Progress')).toMatchObject({ value: expect.stringContaining('3 of 9 done') as unknown, isWarning: true })
  expect(layoutProgress(kept, 80).rows).toHaveLength(9)
  github.isDown = false
  await world.clock.advance(1000)
  await refreshProgress(port)
  expect((await port.readProgress())?.readError).toBeNull()
})

// contract: before any observation the view reads `Progress first observation in progress`, not warned, and names no source
test('before any observation the view says the first observation is in progress', () => {
  expect(layoutProgress(null, 80)).toEqual({ headers: [{ key: 'Progress', value: 'first observation in progress', isWarning: false }], rows: [] })
})

// group: Scale
// contract: a tick of a coordinator that shows the view, over spawned units with neither a declared session nor a workspace lands a model, reading their titles in one batch, never once per node
test('a tick over spawned units with slow title reads lands a model and the view draws it', async ($, on) => {
  const world = createWorld(on, buildCheckout(example), { session: coordinator, gh: buildGithub(example), herdrEnv: inside,
    herdrReply: createHerdr({ workspaces: [] }), ghDelayMs: args => args.some(arg => arg.includes('){title}')) ? 10000 : 0 })
  await world.ready
  markSpawned(world, [801, 802, 803, 807, 808, 809, 810, 811, 812])
  const slots = captureSlots(on)
  await startSession($)
  // why: only a session that shows the view observes at its ticks.
  await runFlowCommand($, 'progress')
  await world.clock.advance(tickMs)
  await world.clock.advance(30000)
  await world.clock.settle()
  const landed = slots.at(-1) ?? null
  expect(landed?.model?.root).toBe(1)
  expect(landed?.readError).toBeNull()
  expect(layoutProgress(landed, 80).rows).toHaveLength(9)
})

// contract: one observation makes as many gh reads for a tree five times larger, so no node, unit or blocker reads GitHub on its own, and asks no unit host
test('an observation reads gh as often for 45 nodes as for 9, and never herdr', async (_$, on) => {
  const small = buildScaledCase(1)
  const large = buildScaledCase(5)
  const github = { answer: buildGithub(small), calls: 0 }
  const world = createWorld(on, buildCheckout(large), { session: coordinator, herdrEnv: inside, herdrReply: createHerdr({ workspaces: [] }),
    gh: args => { github.calls += 1; return github.answer(args) } })
  await world.ready
  markSpawned(world, large.units)
  const count = async (): Promise<{ rows: number | undefined; gh: number; herdr: number }> => {
    const before = { gh: github.calls, herdr: world.herdrCalls.length }
    const model = await observeIn(world)
    return { rows: model?.nodes.length, gh: github.calls - before.gh, herdr: world.herdrCalls.length - before.herdr }
  }
  const nine = await count()
  github.answer = buildGithub(large)
  const fortyFive = await count()
  expect([nine.rows, fortyFive.rows]).toEqual([9, 45])
  expect(fortyFive.gh).toBe(nine.gh)
  expect([nine.herdr, fortyFive.herdr]).toEqual([0, 0])
})
