import { expect } from 'claude-code/testing'

import { mergeChildren } from '../../hooks/core/child-merge'
import { gatePath } from '../../hooks/core/gate-record'
import { tickMergeGates } from '../../hooks/core/gate-runner'
import { sendMail } from '../../hooks/core/mailbox'
import { pruneRecords } from '../../hooks/core/pruning'
import { tickMs } from '../../hooks/core/timing'
import type { MergeGateRecord, ProcessHost } from '../../types'
import { coordinator } from '../support/builders'
import { driveDirectGate, driveKitGate, mergeThroughGate, readGateFile } from '../support/gates'
import { callModTool, startSession } from '../support/helpers'
import type { ToolOutcome } from '../support/helpers'
import { test } from '../support/kit'
import { gatedCheckout, gateOptions, seedDelegatedChild, seedTwoChildren, tipA, tipB, twoChildren } from '../support/parallel-worktrees'
import { createModuleHarness, newProcess, reloadModule, unloadModule } from '../support/reload'
import type { ModuleHarness } from '../support/reload'
import { buildStat, common, coordinatorHost, createGate, createTestPort, createWorld, records } from '../support/world'
import type { Options, World } from '../support/world'
import { unitAt } from '../support/mail'

/** How many clock settles a race waits for the gate's command before it reads as never spawned. */
const settleRounds = 50
/** The coordinator's own mailbox. */
const ownMailbox = `${records}/mail/coordinator-sid`
/** This kit process's identity, as a stamp names it once the world serves its /proc/self/stat. */
const ownHost: ProcessHost = { pidns: coordinatorHost.pidns, pid: 300, pidStart: '3000', bootId: coordinatorHost.bootId }

/**
 * Counts the gate commands the world spawned.
 * @param world - The world.
 * @returns How many.
 */
const countCommands = (world: World): number => world.runs.filter(run => run.startsWith('["./check"')).length

/**
 * Resolves once the gate's command has spawned, settling the world's clock between looks; never resolves when it does not spawn.
 * @param world - The world.
 * @param left - How many more settles to look through.
 * @returns Once a gate command is spawned.
 */
async function commandSpawned(world: World, left = settleRounds): Promise<void> {
  if (countCommands(world)) return
  if (!left) return new Promise<void>(() => {})
  await world.clock.settle()
  return commandSpawned(world, left - 1)
}

/**
 * Settles the world's clock until a condition holds or the settles run out.
 * @param world - The world.
 * @param check - The condition.
 * @param left - How many more settles to look through.
 * @returns Whether the condition held.
 */
async function settleUntil(world: World, check: () => boolean, left = settleRounds): Promise<boolean> {
  if (check() || !left) return check()
  await world.clock.settle()
  return settleUntil(world, check, left - 1)
}

/**
 * Races a call against the gate's command spawning, so a call held by its gate fails by assertion, never by a timeout.
 * @param world - The world.
 * @param call - The tool call.
 * @returns The call's outcome when it answered first, else that the command spawned first.
 */
async function raceCall(world: World, call: Promise<ToolOutcome>): Promise<{ kind: 'answered'; outcome: ToolOutcome } | { kind: 'spawned' }> {
  return Promise.race([call.then(outcome => ({ kind: 'answered' as const, outcome })), commandSpawned(world).then(() => ({ kind: 'spawned' as const }))])
}

/**
 * Counts the attempts of a message in the coordinator's mailbox, delivered or read.
 * @param world - The world.
 * @param id - The message's id.
 * @returns How many files carry it.
 */
const countMail = (world: World, id: string): number => [...world.files.keys()].filter(path => /\/(new|cur)\//.test(path) && path.startsWith(`${ownMailbox}/`) && path.includes(`/${id}.`)).length

/**
 * Seeds a parent's gate record as another session or load left it.
 * @param world - The world.
 * @param change - The fields that differ from a queued gate of child `a` owned by another load of this process.
 * @returns The record.
 */
function seedGate(world: World, change: Partial<MergeGateRecord> = {}): MergeGateRecord {
  const record: MergeGateRecord = { v: 1, gateId: 'g-seeded', parent: 'par', parentTip: 'p1', root: '/par', session: 'other-sid', issue: 2, startedAt: 0, beat: 0,
    mailId: 'm-seeded', state: 'queued', owner: { load: 'another-load', host: ownHost },
    children: [{ branch: 'a', tip: tipA, unit: { branch: 'a', issues: [2] }, target: `merge-${tipA}`, tree: 'tree-seeded-top' }], ...change }
  world.files.set(gatePath(common, record.parent), JSON.stringify(record))
  return record
}

/**
 * Builds a coordinator world with child `a` ready to merge into `par` and its process identity served.
 * @param on - The hook registrar.
 * @param extra - Further world options.
 * @returns The world and its live checkout.
 */
async function arrange(on: Parameters<typeof createWorld>[0], extra: Options = {}): Promise<{ world: World; live: ReturnType<typeof gatedCheckout> }> {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, ...extra })
  await seedDelegatedChild(world)
  world.files.set('/proc/self/stat', buildStat(ownHost.pid, ownHost.pidStart))
  return { world, live }
}

/**
 * Starts a module harness on the world, its session started so its tick is registered.
 * @param world - The world.
 * @returns The harness.
 */
async function startHarness(world: World): Promise<ModuleHarness> {
  const harness = createModuleHarness(world)
  await newProcess(harness)
  return harness
}

// contract: merge_child answers that it queued the gate within the call, before any gate command runs, and leaves the parent where it was
test('merge_child answers gate queued before the gate\'s command runs', async ($, on) => {
  const gate = createGate()
  const { world, live } = await arrange(on, { spawnGate: gate.promise })
  try {
    const first = await raceCall(world, callModTool($, 'merge_child', { child: 'a', tip: tipA }))
    expect(first.kind).toBe('answered')
    expect(first.kind === 'answered' ? first.outcome.text : '').toContain(`gate queued for par: a@${tipA}`)
    expect(live.graph?.refs.par).toBe('p1')
  } finally {
    gate.open()
  }
})

// contract: while the tick's runner holds the gate's command, mail sent to the coordinator reaches its next prompt
test('mail sent while the gate runs reaches the coordinator\'s next prompt', async ($, on) => {
  const gate = createGate()
  const { world } = await arrange(on, { spawnGate: gate.promise })
  try {
    expect((await callModTool($, 'merge_child', { child: 'a', tip: tipA })).text).toContain('gate queued for par')
    await startSession($)
    await world.clock.advance(tickMs)
    await commandSpawned(world)
    expect(readGateFile(world)?.state).toBe('running')
    expect((await sendMail(createTestPort(world), { kind: 'inform', to: 'coordinator-sid', from: unitAt(2), issue: 2, body: 'unit 2 asks while the gate runs' })).isOk).toBe(true)
    const entered = await $.classic.UserPromptSubmit({ prompt: 'go on', permission_mode: 'default' } as never) as { additionalContext?: string[] }
    expect(entered.additionalContext?.join('\n')).toContain('unit 2 asks while the gate runs')
  } finally {
    gate.open()
  }
})

// contract: a green gate settles delivered with one self-inform, never moves the parent itself, and the recall moves it with no new command, although the rebuilt merge commit has another SHA
test('a green gate sends one outcome and the recall moves the parent with no new command', async ($, on) => {
  const live = gatedCheckout(git => ({ ...git, isMergeFresh: true }))
  const world = createWorld(on, live, { session: coordinator, ...gateOptions })
  await seedDelegatedChild(world)
  await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  const settled = await driveKitGate($, world)
  expect(settled?.state).toBe('delivered')
  expect(settled?.outcome?.text).toContain('Gate passed on tree ')
  expect(settled?.outcome?.text).toContain(`call merge_child with a@${tipA} to merge`)
  expect(countMail(world, settled?.mailId ?? '')).toBe(1)
  expect(live.graph?.refs.par).toBe('p1')
  await world.clock.advance(tickMs)
  expect(countMail(world, settled?.mailId ?? '')).toBe(1)
  const recall = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  const merged = /Merged a into par \(merge (\S+)\), recorded as delegated/.exec(recall.text)?.[1]
  expect(merged).toBeDefined()
  expect(merged).not.toBe(settled?.children[0]?.target)
  expect(recall.text).toMatch(/Verify \S+ already passed on tree/)
  expect(countCommands(world)).toBe(1)
  expect(live.graph?.refs.par).toBe(merged)
  expect(readGateFile(world)).toBeUndefined()
})

// contract: only the top tree of a stack counts: a pass on a lower merge's tree never moves the parent to the top, a pass on the top lets the recall move it
test('a pass on the top tree counts for the recall, a pass on a lower tree does not', async ($, on) => {
  const { live, options } = twoChildren()
  const world = createWorld(on, live, options)
  await seedTwoChildren(world)
  const both = [{ branch: 'a', tip: tipA }, { branch: 'b', tip: tipB }]
  await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  await driveKitGate($, world)
  expect((await callModTool($, 'merge_child', { children: both })).text).toContain(`gate queued for par: a@${tipA}, b@${tipB}`)
  expect(live.graph?.refs.par).toBe('p1')
  await driveKitGate($, world)
  expect((await callModTool($, 'merge_child', { children: both })).text).toContain('Merged a (merge ')
  expect(live.graph?.refs.par).toBe(`merge-${tipB}`)
})

// contract: one gate is pending per parent: the same call queues nothing, another stack is refused with nothing changed, a gate on another parent does not hold this one, and the fast path still moves the parent while a gate is pending
test('one pending gate per parent: same call, other stack, other parent and the fast path', async ($, on) => {
  const gate = createGate()
  const { live, options } = twoChildren()
  const world = createWorld(on, live, { ...options, spawnGate: gate.promise })
  await seedTwoChildren(world)
  seedGate(world, { parent: 'other', gateId: 'g-other', owner: { load: 'x', host: coordinatorHost } })
  gate.open()
  await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  await driveKitGate($, world)
  const both = [{ branch: 'a', tip: tipA }, { branch: 'b', tip: tipB }]
  expect((await callModTool($, 'merge_child', { children: both })).text).toContain('gate queued for par')
  const before = readGateFile(world)
  expect((await callModTool($, 'merge_child', { children: both })).text).toContain(`a gate for par is already queued (a@${tipA}, b@${tipB}`)
  const other = await callModTool($, 'merge_child', { child: 'b', tip: tipB })
  expect(other.isError).toBe(true)
  expect(other.text).toContain(`a gate for par is pending (a@${tipA}, b@${tipB}`)
  expect(other.text).toContain(`recall the gated children first once its outcome arrives, then call with b@${tipB}`)
  expect(readGateFile(world)).toEqual(before)
  const fast = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  expect(fast.text).toContain(`Merged a into par (merge merge-${tipA}), recorded as delegated`)
  expect(live.graph?.refs.par).toBe(`merge-${tipA}`)
  expect(readGateFile(world, 'other')?.gateId).toBe('g-other')
})

// contract: of two admissions racing for one parent exactly one creates the gate record, and the other answers the gate that won
test('two racing admissions for one parent create exactly one record', async ($, on) => {
  const { live, options } = twoChildren()
  const world = createWorld(on, live, options)
  await seedTwoChildren(world)
  const answers = await Promise.all([callModTool($, 'merge_child', { child: 'a', tip: tipA }), callModTool($, 'merge_child', { child: 'b', tip: tipB })])
  expect(answers.filter(answer => answer.text.includes('gate queued for par'))).toHaveLength(1)
  expect(answers.filter(answer => answer.text.includes('a gate for par is pending'))).toHaveLength(1)
  expect([...world.files.keys()].filter(path => path.startsWith(`${records}/merge-gates/`) && path.endsWith('.json'))).toHaveLength(1)
})

// contract: a finished gate never refuses: the next call answers its outcome, consumes it and goes on
test('a finished gate whose message is owed is answered and consumed by the next call', async ($, on) => {
  const { world } = await arrange(on)
  seedGate(world, { state: 'finished', owner: { load: 'x', host: coordinatorHost }, sendError: 'disk full', outcome: { end: 'red', text: 'the seeded red outcome', to: 'coordinator-sid' } })
  const next = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  expect(next.isError).toBe(false)
  expect(next.text).toContain('gate queued for par')
  expect(next.text).toContain('The last gate for par ended: the seeded red outcome')
  expect(readGateFile(world)?.gateId).not.toBe('g-seeded')
})

for (const [name, unreadable, expected] of [
  ['lands but reports a failure', false, 'gate queued for par'],
  ['lands, reports a failure and cannot be read back', true, 'whether a gate was queued is unknown'],
] as const) {
  // contract: a gate record whose creation fails after the file landed is answered queued; one that cannot be read back is unknown, never nothing queued
  test(`an admission whose record creation ${name} answers as the record stands`, async ($, on) => {
    const phase = { hasLanded: false }
    const { world } = await arrange(on, {
      failRead: path => unreadable && phase.hasLanded && path.endsWith('/merge-gates/par.json'),
      failRun: argv => {
        if (argv[0] !== 'ln' || !argv[3]?.endsWith('/merge-gates/par.json')) return undefined
        world.files.set(argv[3], world.files.get(argv[2] ?? '') ?? '')
        phase.hasLanded = true
        return { exitCode: 1, stderr: 'ln: lost answer' }
      } })
    const answer = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
    expect(phase.hasLanded).toBe(true)
    expect(answer.text).toContain(expected)
    expect(answer.text).not.toContain('nothing was queued')
  })
}

// contract: ticks driven right after admission neither orphan nor settle the gate twice: exactly one runner starts and one outcome is sent
test('ticks right after admission start exactly one runner and send one outcome', async ($, on) => {
  const { world } = await arrange(on)
  await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  await startSession($)
  await world.clock.advance(tickMs)
  await world.clock.advance(tickMs)
  const settled = await driveKitGate($, world)
  expect(countCommands(world)).toBe(1)
  expect(settled?.outcome?.end).toBe('pass')
  expect(countMail(world, settled?.mailId ?? '')).toBe(1)
})

// contract: a runner whose record now carries another gate id writes, removes and sends nothing
test('a runner whose record now carries another gate writes and sends nothing', async (_$, on) => {
  const gate = createGate()
  const { world, live } = await arrange(on, { spawnGate: gate.promise })
  const port = createTestPort(world)
  await mergeChildren(port, [{ branch: 'a', tip: tipA }], new AbortController().signal)
  await tickMergeGates(port)
  await commandSpawned(world)
  const replaced = { ...readGateFile(world)!, gateId: 'g-replaced' }
  world.files.set(gatePath(common, 'par'), JSON.stringify(replaced))
  gate.open()
  await world.clock.advance(tickMs)
  expect(readGateFile(world)).toEqual(replaced)
  expect([...world.files.keys()].filter(path => path.startsWith(`${ownMailbox}/new/`))).toEqual([])
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: an orphan settlement and a late runner continuation race for one gate: exactly one claim wins and exactly one outcome is sent
test('an orphan settlement racing a late runner sends one outcome', async (_$, on) => {
  const gate = createGate()
  const { world } = await arrange(on, { spawnGate: gate.promise })
  const port = createTestPort(world)
  await mergeChildren(port, [{ branch: 'a', tip: tipA }], new AbortController().signal)
  await tickMergeGates(port)
  await commandSpawned(world)
  const running = readGateFile(world)!
  world.files.set(gatePath(common, 'par'), JSON.stringify({ ...running, owner: { load: 'replaced-load', host: ownHost }, beat: 0 }))
  await world.clock.advance(4 * tickMs)
  await tickMergeGates(port)
  gate.open()
  await world.clock.advance(tickMs)
  expect(readGateFile(world)?.outcome?.end).toBe('orphaned')
  expect(countMail(world, running.mailId)).toBe(1)
})

// contract: a send that landed but reported failure is never sent twice: the retry finds the record's mail id in the mailbox
test('a send that landed but reported failure is delivered once', async (_$, on) => {
  const lost = { isArmed: true }
  const { world } = await arrange(on, { failRun: argv => {
    if (!lost.isArmed || argv[0] !== 'ln' || !argv[3]?.startsWith(`${ownMailbox}/new/`)) return undefined
    lost.isArmed = false
    world.files.set(argv[3], world.files.get(argv[2] ?? '') ?? '')
    return { exitCode: 1, stderr: 'ln: lost answer' }
  } })
  const port = createTestPort(world)
  await mergeChildren(port, [{ branch: 'a', tip: tipA }], new AbortController().signal)
  const owed = await driveDirectGate(world, port)
  expect(owed?.state).toBe('finished')
  expect(owed?.sendError).toBeDefined()
  await tickMergeGates(port)
  expect(readGateFile(world)?.state).toBe('delivered')
  expect(countMail(world, owed?.mailId ?? '')).toBe(1)
})

// contract: a record write that fails after the send leaves a finished outcome plan shows and the next call consumes, never a refusal
test('a record write that fails after the send leaves an outcome the next call consumes', async ($, on) => {
  const writes = { isFailing: false }
  const { world } = await arrange(on, { renameFails: target => writes.isFailing && target.endsWith('/merge-gates/par.json'),
    afterWrite: path => { if (path.startsWith(`${ownMailbox}/tmp/`)) writes.isFailing = true } })
  await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  const finished = await driveKitGate($, world)
  expect(finished?.state).toBe('finished')
  expect(countMail(world, finished?.mailId ?? '')).toBe(1)
  expect((await callModTool($, 'plan')).text).toContain('finished (pass), its message is owed')
  writes.isFailing = false
  const next = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  expect(next.isError).toBe(false)
  expect(next.text).toContain('Merged a into par')
})

// contract: a runner that throws settles an outcome worded by describeUnknown, sent like any other
test('a runner that throws settles an unknown outcome', async (_$, on) => {
  const phase = { isQueued: false }
  // why: a run log directory that cannot be made throws out of the gate, past every outcome it words itself.
  const { world } = await arrange(on, { failRun: argv => phase.isQueued && argv[0] === 'mkdir' && argv.at(-1)?.endsWith('/working-agreement/runs')
    ? { exitCode: 1, stderr: 'mkdir: read-only file system' } : undefined })
  const port = createTestPort(world)
  await mergeChildren(port, [{ branch: 'a', tip: tipA }], new AbortController().signal)
  phase.isQueued = true
  const settled = await driveDirectGate(world, port)
  expect(settled?.outcome?.end).toBe('unknown')
  expect(settled?.outcome?.text).toContain('merge_child did not finish (mkdir: read-only file system)')
  expect(settled?.outcome?.text).toContain('check plan and git worktree list before retrying')
  expect(countMail(world, settled?.mailId ?? '')).toBe(1)
})

// contract: after a modelled unload kills the old load's runner, the new load settles its gate once its heartbeat is stale, as a plugin reload, and moves nothing
test('a gate whose load was unloaded is settled once as a plugin reload', async (_$, on) => {
  const gate = createGate()
  const { world, live } = await arrange(on, { spawnGate: gate.promise })
  const harness = await startHarness(world)
  await mergeChildren(harness.port, [{ branch: 'a', tip: tipA }], new AbortController().signal)
  await harness.tick()
  await commandSpawned(world)
  await unloadModule(harness)
  await harness.tick()
  expect(readGateFile(world)?.state).toBe('running')
  await world.clock.advance(4 * tickMs)
  await harness.tick()
  const settled = readGateFile(world)
  expect(settled?.outcome?.text).toContain('The gate for par did not finish (a plugin reload); nothing was merged and no ref moved; '
    + `call merge_child again with a@${tipA}, and a gate pass already recorded counts`)
  await harness.tick()
  expect(countMail(world, settled?.mailId ?? '')).toBe(1)
  expect(live.graph?.refs.par).toBe('p1')
  gate.open()
})

// contract: a queued gate of a load an unload replaced is settled the same way once its heartbeat is stale
test('a queued gate of an unloaded load is settled as a plugin reload', async (_$, on) => {
  const { world } = await arrange(on)
  const harness = await startHarness(world)
  await mergeChildren(harness.port, [{ branch: 'a', tip: tipA }], new AbortController().signal)
  await unloadModule(harness)
  await world.clock.advance(4 * tickMs)
  await harness.tick()
  expect(readGateFile(world)?.outcome?.text).toContain('did not finish (a plugin reload)')
  expect(countCommands(world)).toBe(0)
})

// contract: a reload that leaves the old runner alive and heartbeating is not settled; once the heartbeat goes stale it is settled exactly once
test('a live old runner is left alone while its heartbeat is fresh and settled once when stale', async (_$, on) => {
  const gate = createGate()
  const { world } = await arrange(on, { spawnGate: gate.promise })
  const harness = await startHarness(world)
  await mergeChildren(harness.port, [{ branch: 'a', tip: tipA }], new AbortController().signal)
  await harness.tick()
  await commandSpawned(world)
  await reloadModule(harness)
  await world.clock.advance(2 * tickMs)
  await harness.asOldModule(() => tickMergeGates(harness.port))
  await harness.tick()
  expect(readGateFile(world)?.state).toBe('running')
  await world.clock.advance(4 * tickMs)
  await harness.tick()
  await harness.tick()
  gate.open()
  await world.clock.advance(tickMs)
  const settled = readGateFile(world)
  expect(settled?.outcome?.end).toBe('orphaned')
  expect(countMail(world, settled?.mailId ?? '')).toBe(1)
})

// contract: orphans are judged from the record's own stamp: another boot has ended and goes to the settling coordinator's own mailbox; a live process is left alone and shown as run by that session
test('a gate is judged by its stamp: an ended process is settled, a live one left alone', async ($, on) => {
  const { world } = await arrange(on)
  seedGate(world, { owner: { load: 'x', host: { ...ownHost, bootId: 'earlier-boot' } } })
  await startSession($)
  await world.clock.advance(tickMs)
  await world.clock.settle()
  const ended = readGateFile(world)
  expect(ended?.outcome?.text).toContain('did not finish (its process ended)')
  expect(ended?.outcome?.to).toBe('coordinator-sid')
  expect(countMail(world, 'm-seeded')).toBe(1)
  seedGate(world, { gateId: 'g-live', owner: { load: 'x', host: coordinatorHost } })
  await world.clock.advance(tickMs)
  expect(readGateFile(world)?.state).toBe('queued')
  expect((await callModTool($, 'plan')).text).toContain('queued, run by session other-sid')
})

// contract: a gate of unknown liveness is left alone and never pruned, shown with why and its path in plan and named in merge_child's refusal; once the user removes it, a new gate is admitted
test('a gate of unknown liveness is left alone until the user removes its record', async ($, on) => {
  const { world } = await arrange(on)
  seedGate(world, { owner: { load: 'x', host: { ...ownHost, pidns: 'pid:[9]' } } })
  await startSession($)
  await world.clock.advance(tickMs)
  await pruneRecords(createTestPort(world))
  const path = gatePath(common, 'par')
  expect(readGateFile(world)?.state).toBe('queued')
  const plan = (await callModTool($, 'plan')).text
  expect(plan).toContain(`liveness unknown (its process runs in another pid namespace on this boot); only the user may remove ${path}, once they know the process that owns it has ended`)
  const refused = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  expect(refused.isError).toBe(true)
  expect(refused.text).toContain(`only the user may remove ${path}, once they know the process that owns it has ended; merge_child then admits a new gate`)
  world.files.delete(path)
  expect((await callModTool($, 'merge_child', { child: 'a', tip: tipA })).text).toContain('gate queued for par')
})

// contract: a runner whose record the user removed writes and sends nothing
test('a runner whose record was removed writes and sends nothing', async (_$, on) => {
  const gate = createGate()
  const { world } = await arrange(on, { spawnGate: gate.promise })
  const port = createTestPort(world)
  await mergeChildren(port, [{ branch: 'a', tip: tipA }], new AbortController().signal)
  await tickMergeGates(port)
  await commandSpawned(world)
  world.files.delete(gatePath(common, 'par'))
  gate.open()
  await world.clock.advance(tickMs)
  expect(readGateFile(world)).toBeUndefined()
  expect([...world.files.keys()].filter(file => file.startsWith(`${ownMailbox}/new/`))).toEqual([])
})

// contract: plan shows every gate state: queued and running with whose they are, finished with its send state, delivered with its outcome
test('plan shows each gate\'s state', async ($, on) => {
  const { world } = await arrange(on)
  seedGate(world, { parent: 'p-queued', gateId: 'g1', owner: { load: 'x', host: coordinatorHost } })
  seedGate(world, { parent: 'p-running', gateId: 'g2', state: 'running', beat: 0, owner: { load: 'old', host: ownHost } })
  seedGate(world, { parent: 'p-finished', gateId: 'g3', state: 'finished', sendError: 'mailbox unreadable', outcome: { end: 'pass', text: 'passed outcome', to: 'coordinator-sid' } })
  seedGate(world, { parent: 'p-delivered', gateId: 'g4', state: 'delivered', outcome: { end: 'orphaned', text: 'orphan outcome', to: 'coordinator-sid' } })
  await world.clock.advance(4 * tickMs)
  const plan = (await callModTool($, 'plan')).text
  expect(plan).toContain('Merge gates:')
  expect(plan).toContain(`- p-queued: a@${tipA}, tree tree-seeded-, started 1970-01-01T00:00:00.000Z · queued, run by session other-sid`)
  expect(plan).toContain('running, orphaned (a plugin reload); the next tick settles it')
  expect(plan).toContain('finished (pass), its message is owed (mailbox unreadable)')
  expect(plan).toContain('finished (orphaned), its message was delivered; the next merge_child on p-delivered answers it:\n  orphan outcome')
})

// contract: a gate whose outcome write fails after its claim landed is completed from the claim by a later tick, and its outcome is sent once
test('a gate whose outcome write fails after the claim is completed by the next tick', async (_$, on) => {
  const fault = { left: 2 }
  const { world } = await arrange(on, { renameFails: target => {
    if (!fault.left || !target.endsWith('/merge-gates/par.json') || ![...world.files.keys()].some(path => path.endsWith('.settled'))) return false
    fault.left -= 1
    return true
  } })
  const port = createTestPort(world)
  await mergeChildren(port, [{ branch: 'a', tip: tipA }], new AbortController().signal)
  await tickMergeGates(port)
  await world.clock.advance(tickMs)
  expect(fault.left).toBe(0)
  expect(readGateFile(world)?.state).toBe('running')
  await tickMergeGates(port)
  const settled = readGateFile(world)
  expect(settled?.state).toBe('delivered')
  expect(settled?.outcome?.end).toBe('pass')
  expect(countMail(world, settled?.mailId ?? '')).toBe(1)
})

// contract: a call that consumes a gate while its delivery writes the record waits for that write, so no consumed record comes back
test('a call consuming a gate during its delivery write leaves no record behind', async (_$, on) => {
  const pause = createGate()
  const phase = { isArmed: true, isPaused: false }
  const files: { value: Map<string, string> } = { value: new Map() }
  const { world } = await arrange(on, { beforeRun: async argv => {
    if (!phase.isArmed || argv[0] !== 'mv' || !argv.at(-1)?.endsWith('/merge-gates/par.json') || !files.value.get(argv[3] ?? '')?.includes('"state":"delivered"')) return
    phase.isArmed = false
    phase.isPaused = true
    await pause.promise
  } })
  files.value = world.files
  const port = createTestPort(world)
  await mergeChildren(port, [{ branch: 'a', tip: tipA }], new AbortController().signal)
  await tickMergeGates(port)
  expect(await settleUntil(world, () => phase.isPaused)).toBe(true)
  const recall = mergeChildren(port, [{ branch: 'a', tip: tipA }], new AbortController().signal)
  await world.clock.settle()
  pause.open()
  const answer = await recall
  expect(answer.isOk ? answer.value : answer.error).toContain('Merged a into par')
  expect(readGateFile(world)).toBeUndefined()
})

// contract: a gate whose record names no process is never blocked for good: it is settled once its owner's heartbeat is stale
test('a gate whose record names no process is settled once its heartbeat is stale', async (_$, on) => {
  const { world } = await arrange(on)
  seedGate(world, { owner: { load: 'x', host: null } })
  await world.clock.advance(4 * tickMs)
  await tickMergeGates(createTestPort(world))
  expect(readGateFile(world)?.outcome?.end).toBe('orphaned')
})

// contract: pruning removes a gate's settled claim once its record is gone, and keeps the claim of a record that stands
test('pruning removes a settled claim whose gate record is gone', async (_$, on) => {
  const { world } = await arrange(on)
  world.files.set(`${records}/merge-gates/gone.g-old.settled`, 'g-old')
  seedGate(world, { gateId: 'g-kept' })
  world.files.set(`${records}/merge-gates/par.g-kept.settled`, 'g-kept')
  await pruneRecords(createTestPort(world))
  expect(world.files.has(`${records}/merge-gates/gone.g-old.settled`)).toBe(false)
  expect(world.files.has(`${records}/merge-gates/par.g-kept.settled`)).toBe(true)
})

// contract: a finished gate whose children are all integrated is consumed by the call that reports them integrated, so its outcome never rides on a later call
test('a finished gate of children already integrated is consumed by the call that reports them integrated', async ($, on) => {
  const { world } = await arrange(on)
  expect((await mergeThroughGate($, world, { child: 'a', tip: tipA })).text).toContain('Merged a into par')
  seedGate(world, { state: 'delivered', owner: { load: 'x', host: coordinatorHost }, outcome: { end: 'pass', text: 'the stale outcome', to: 'coordinator-sid' } })
  expect((await callModTool($, 'merge_child', { child: 'a', tip: tipA })).text).toContain('a is already integrated into par.')
  expect(readGateFile(world)).toBeUndefined()
})

// contract: the coordinator's tick starts a queued gate before its other work, so a slow GitHub read never delays the start
test('a queued gate starts at the next tick even while GitHub answers slowly', async (_$, on) => {
  const phase = { isSlow: false }
  const { world } = await arrange(on, { ghDelayMs: () => phase.isSlow ? 10 * tickMs : 0, herdrDelayMs: () => phase.isSlow ? 10 * tickMs : 0 })
  const harness = await startHarness(world)
  await mergeChildren(harness.port, [{ branch: 'a', tip: tipA }], new AbortController().signal)
  // why: past the GitHub cache's life the tick's other work reads GitHub again, which now answers slowly.
  await world.clock.advance(2 * tickMs)
  phase.isSlow = true
  void harness.tick()
  expect(await settleUntil(world, () => readGateFile(world)?.state !== 'queued')).toBe(true)
})

// contract: a finished gate another writer leaves on the parent between a call's read and its create is consumed and a new gate queued, never answered as pending
test('a delivered gate found at creation is consumed and the new gate queued', async (_$, on) => {
  const phase = { isArmed: true }
  const { world } = await arrange(on, { beforeRun: argv => {
    if (!phase.isArmed || argv[0] !== 'ln' || !argv[3]?.endsWith('/merge-gates/par.json')) return
    phase.isArmed = false
    seedGate(world, { state: 'delivered', owner: { load: 'x', host: coordinatorHost }, outcome: { end: 'red', text: 'the outcome another delivery left', to: 'coordinator-sid' } })
  } })
  const answer = await mergeChildren(createTestPort(world), [{ branch: 'a', tip: tipA }], new AbortController().signal)
  const text = answer.isOk ? answer.value : answer.error
  expect(phase.isArmed).toBe(false)
  expect(text).toContain(`gate queued for par: a@${tipA}`)
  expect(text).toContain('The last gate for par ended: the outcome another delivery left')
  expect(readGateFile(world)?.state).toBe('queued')
  expect(readGateFile(world)?.gateId).not.toBe('g-seeded')
})

// contract: a delivery whose outcome a call consumed before its send writes no mail, so the coordinator never gets the outcome twice
test('a delivery whose outcome a call consumed before its send sends nothing', async (_$, on) => {
  const pause = createGate()
  const phase = { isArmed: false, isPaused: false }
  const { world } = await arrange(on, { beforeRun: async argv => {
    if (!phase.isArmed || argv[0] !== 'mkdir' || !argv.some(arg => arg.includes('/mail/coordinator-sid/'))) return
    phase.isArmed = false
    phase.isPaused = true
    await pause.promise
  } })
  const port = createTestPort(world)
  await mergeChildren(port, [{ branch: 'a', tip: tipA }], new AbortController().signal)
  phase.isArmed = true
  await tickMergeGates(port)
  expect(await settleUntil(world, () => phase.isPaused)).toBe(true)
  const finished = readGateFile(world)
  expect(finished?.state).toBe('finished')
  const recall = await mergeChildren(port, [{ branch: 'a', tip: tipA }], new AbortController().signal)
  expect(recall.isOk ? recall.value : recall.error).toContain('Merged a into par')
  pause.open()
  await world.clock.advance(tickMs)
  expect(countMail(world, finished?.mailId ?? '')).toBe(0)
})

// contract: a gate whose claim landed but whose record write failed is shown settled, with its outcome, by plan and by merge_child
test('a claimed gate whose record write failed is shown settled', async ($, on) => {
  const { world } = await arrange(on)
  seedGate(world, { state: 'running', owner: { load: 'x', host: coordinatorHost } })
  world.files.set(`${records}/merge-gates/par.g-seeded.settled`, JSON.stringify({ end: 'pass', text: 'the claimed outcome', to: 'coordinator-sid' }))
  const settled = 'settled (the claimed outcome); its record write completes at the next tick'
  expect((await callModTool($, 'plan')).text).toContain(settled)
  expect((await callModTool($, 'merge_child', { child: 'a', tip: tipA })).text).toContain(settled)
})

// contract: an unreadable claim is never judged over: the tick leaves the gate as it is and plan shows the claim unreadable
test('an unreadable claim is shown in plan and the tick leaves its gate alone', async ($, on) => {
  const { world } = await arrange(on)
  seedGate(world, { state: 'running', owner: { load: 'x', host: { ...ownHost, bootId: 'earlier-boot' } } })
  world.files.set(`${records}/merge-gates/par.g-seeded.settled`, 'not json')
  await tickMergeGates(createTestPort(world))
  expect(readGateFile(world)?.state).toBe('running')
  expect((await callModTool($, 'plan')).text).toContain('claimed; the claim is unreadable (')
})

// contract: a claim whose name is not valid encoding never stops pruning: the other claims are still pruned
test('pruning skips a claim name that is not valid encoding and prunes the others', async (_$, on) => {
  const { world } = await arrange(on)
  world.files.set(`${records}/merge-gates/%E0%A4%A.g1.settled`, 'x')
  world.files.set(`${records}/merge-gates/gone.g-old.settled`, 'x')
  const pruned = await pruneRecords(createTestPort(world)).then(() => 'pruned', (error: unknown) => `threw: ${String(error)}`)
  expect(pruned).toBe('pruned')
  expect(world.files.has(`${records}/merge-gates/gone.g-old.settled`)).toBe(false)
})
