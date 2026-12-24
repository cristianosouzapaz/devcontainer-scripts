import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { buildChangedCheckout, verifyFile } from '../support/builders'
import { buildRedEntry, seedSpawnLevel } from '../support/spawn-level'
import { readFlowReport, readStatusRow } from '../support/helpers'
import { test } from '../support/kit'
import { buildScope, coordinatorHost, createWorld, records, scopeFile, seedDelegation } from '../support/world'
import type { Checkout, Options, World } from '../support/world'

/** A Verify call's outcome. */
type VerifyKind = 'pass' | 'fail'

/** A delegated unit's world, with the checkout and options a test moves. */
interface UnitWorld { world: World; checkout: Checkout; options: Options }

const verify = { tool: 'mcp__working-agreement__verify' } as const
const cheap = { model: 'sonnet', effort: 'medium', reason: 'routine typing' }
const escalated = { model: 'default', effort: 'high', reason: 'escalated: two consecutive red Verifies' }

/**
 * Starts the world's session as the delegated unit of issue 1 at a spawn level, optionally with two red Verifies already recorded.
 * @param on - The test's hook registration.
 * @param level - The spawn record's level fields.
 * @param reds - How many red Verifies the unit's own session already ran, the latest on `t1`, after which it moved to tree `next`; none by default.
 * @returns The world, its checkout and its options.
 */
function startUnit(on: On, level: Record<string, string>, reds = 0): UnitWorld {
  const checkout = { ...buildChangedCheckout(), ...reds ? { tree: 'next' } : {} }
  const options: Options = { verifyFile, approvedConfig: verifyFile, ...reds ? { unit: buildRedEntry(reds) } : {} }
  const world = createWorld(on, checkout, options)
  seedDelegation(world, 'coord', [1])
  seedSpawnLevel(world, level)
  return { world, checkout, options }
}

/**
 * Calls Verify once per outcome, each on a new tree, oldest first.
 * @param $ - The test's engine.
 * @param unit - The unit's world.
 * @param outcomes - Each call's outcome.
 */
async function runVerifies($: Engine, unit: UnitWorld, outcomes: VerifyKind[]): Promise<void> {
  for (const [index, kind] of outcomes.entries()) {
    unit.checkout.tree = `t${index}`
    unit.options.spawnCode = kind === 'pass' ? 0 : 1
    expect((await $.tool.call(verify)).result).toContain(kind === 'pass' ? 'Verify passed' : 'Verify failed')
  }
  unit.checkout.tree = 'next'
  unit.options.spawnCode = 0
}

/**
 * Reads the tree of the unit's latest recorded Verify run.
 * @param world - The world.
 * @returns The tree, or undefined without a run.
 */
const readLatestTree = (world: World): string | undefined => world.sessions.get('sid')?.units[0]?.verifyRuns[0]?.tree

// contract: a unit below its live coordinator's stamped target is refused its third Verify after two reds, with the reason and the move, and may end its turn
test('two red Verifies on a unit below the escalation target refuse the next Verify with the reason, and its stop is not blocked', async ($, on) => {
  const unit = startUnit(on, cheap)
  // why: only a turn the layer saw start is asked for its message at its Stop.
  await $.turn.start({ text: 'go on', turnId: 't' })
  await runVerifies($, unit, ['fail', 'fail'])
  const refused = await $.tool.call(verify)
  expect(refused.result).toContain("two consecutive red Verifies below the escalation target (the account's default model, effort high)")
  expect(refused.result).toContain('End the turn now')
  expect(refused.result).toContain("the coordinator's mod will try to resume this session on that model")
  expect(refused.result).toContain('If it cannot, the coordinator is told, not this session: while this session stays below the target and that coordinator runs, '
    + 'its next Verify is refused again.')
  expect(refused.result).not.toContain('the mod resumes this session')
  expect(readLatestTree(unit.world)).toBe('t1')
  expect((await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never)).block).toBeUndefined()
})

// contract: a unit whose recorded model is its live coordinator's stamped target, at the target's effort high, runs its Verify after two reds
test('a unit at the escalation target with effort high is not refused Verify after two reds', async ($, on) => {
  const unit = startUnit(on, { model: 'default', effort: 'high', reason: 'hard' }, 2)
  const ran = String((await $.tool.call(verify)).result)
  expect(ran).toContain('Verify passed')
  expect(ran).not.toContain('Note:')
  expect(readLatestTree(unit.world)).toBe('next')
})

// contract: a unit on its live coordinator's stamped target model with no effort override counts as below the target, so its Verify after two reds is refused naming the target's effort
test('a unit on the escalation target model with no effort override is refused Verify after two reds', async ($, on) => {
  const unit = startUnit(on, { model: 'default' }, 2)
  expect((await $.tool.call(verify)).result).toContain("Verify refused: two consecutive red Verifies below the escalation target (the account's default model, effort high)")
  expect(readLatestTree(unit.world)).toBe('t1')
})

// contract: the unit judges against the target stamped in its live coordinator's scope, never its own model or the account's default
test('a unit below the stamped target is refused Verify after two reds, and one at it runs', async ($, on) => {
  const unit = startUnit(on, { model: 'haiku', effort: 'low' }, 2)
  unit.world.files.set(scopeFile('coord'), buildScope('coord', [1], coordinatorHost, { model: 'opus' }))
  expect((await $.tool.call(verify)).result).toContain('Verify refused: two consecutive red Verifies below the escalation target (model opus, effort high)')
  seedSpawnLevel(unit.world, { model: 'opus', effort: 'high' })
  expect((await $.tool.call(verify)).result).toContain('Verify passed')
})

for (const [label, target, why] of [
  ['publishes no target', null, 'no escalation target is published in its delegation scope'],
  ['could not read its target', { unknown: 'config unreadable' }, 'the escalation target could not be read (config unreadable)'],
] as const) {
  // contract: a live coordinator whose target is missing or unknown never refuses Verify: it runs with a note naming why
  test(`two red Verifies on a unit whose live coordinator ${label} run the next Verify with a note naming why`, async ($, on) => {
    const unit = startUnit(on, cheap, 2)
    unit.world.files.set(scopeFile('coord'), buildScope('coord', [1], coordinatorHost, target))
    const ran = String((await $.tool.call(verify)).result)
    expect(ran).toContain('Verify passed')
    expect(ran).toContain(`Note: two consecutive red Verifies, but whether this session runs below its coordinator's escalation target is unknown (#1: ${why}), `
      + 'so it does not wait for an escalation.')
    expect(ran).not.toContain('End the turn now')
  })
}

// contract: two live coordinators covering the unit with different targets count as unknown: Verify runs with a note naming the conflict
test('two red Verifies on a unit covered by two live coordinators with conflicting targets run the next Verify naming the conflict', async ($, on) => {
  const unit = startUnit(on, cheap, 2)
  unit.world.files.set(scopeFile('coord'), buildScope('coord', [1], coordinatorHost, { model: 'opus' }))
  unit.world.files.set(scopeFile('other'), buildScope('other', [1], coordinatorHost, { model: 'sonnet' }))
  const ran = String((await $.tool.call(verify)).result)
  expect(ran).toContain('Verify passed')
  expect(ran).toContain('the live coordinators covering it publish conflicting escalation targets (coord: opus, other: sonnet)')
})

for (const [fault, seed, why] of [
  ['a covering coordinator of unknown liveness', (world: World) => { world.files.set(scopeFile('other'), buildScope('other', [1], null, { model: 'sonnet' })) }, 'coordinator other: '],
  ['an unreadable scope', (world: World) => { world.files.set(scopeFile('bad'), '{') }, 'the delegation scopes cannot be read: '],
] as const) {
  // contract: a live covering coordinator's target is unknown beside a scope that cannot be read or a covering coordinator of unknown liveness: Verify runs with a note naming it, never refused
  test(`two red Verifies on a unit below its live coordinator's target, beside ${fault}, run the next Verify with a note naming it`, async ($, on) => {
    const unit = startUnit(on, cheap, 2)
    seed(unit.world)
    const ran = String((await $.tool.call(verify)).result)
    expect(ran).toContain('Verify passed')
    expect(ran).toContain(`Note: two consecutive red Verifies, but whether this session runs below its coordinator's escalation target is unknown (#1: ${why}`)
  })
}

for (const [model, words] of [['sonnet', 'model sonnet'], ['default', 'the account\'s default model']] as const) {
  // contract: /flow report names a unit's pinned model and that it has no effort override
  test(`/flow report names a unit pinned to ${model} with no effort override`, async ($, on) => {
    startUnit(on, { model })
    expect(readStatusRow(await readFlowReport($), 'Spawned')).toMatch(new RegExp(`^Spawned\\s+in default mode, ${words}, no effort override$`))
  })
}

// contract: once the escalation raises the unit, its next Verify runs
test('after the sweep escalates the unit, its next Verify is accepted', async ($, on) => {
  const unit = startUnit(on, cheap, 2)
  expect((await $.tool.call(verify)).result).toContain('two consecutive red Verifies')
  seedSpawnLevel(unit.world, escalated)
  expect((await $.tool.call(verify)).result).toContain('Verify passed')
  expect(readLatestTree(unit.world)).toBe('next')
})

// contract: one red Verify, as a pass between two reds leaves the core's count, waits for no escalation: a unit below its live coordinator's target runs its next Verify, whose answer carries no note
test('a unit below the escalation target with one red Verify runs the next one with no note', async ($, on) => {
  const unit = startUnit(on, cheap, 1)
  const ran = String((await $.tool.call(verify)).result)
  expect(ran).toContain('Verify passed')
  expect(ran).not.toContain('Note:')
  expect(readLatestTree(unit.world)).toBe('next')
})

for (const [label, unseat] of [
  ['whose coordinator is gone', (world: World) => world.files.delete(`/proc/${coordinatorHost.pid}/stat`)],
  ['with no scope', (world: World) => world.files.delete(scopeFile('coord'))],
] as const) {
  // contract: a unit below the escalation target with two reds and no live coordinator to escalate it runs Verify, told to ask the user
  test(`two red Verifies on a unit ${label} run the next Verify and tell it to ask the user`, async ($, on) => {
    const unit = startUnit(on, cheap, 2)
    unseat(unit.world)
    const ran = (await $.tool.call(verify)).result
    expect(ran).toContain('Verify passed')
    expect(ran).toContain('no live coordinator can escalate this session')
    expect(ran).toContain('Tell the user, who can run `/flow coordinate`, then `/flow delegate 1` there, then `escalate_unit 1`')
    expect(ran).not.toContain('End the turn now')
    expect(readLatestTree(unit.world)).toBe('next')
  })
}

// contract: a unit below the escalation target with two reds whose coordinator's liveness cannot be judged runs Verify, with why no escalation is awaited
test('two red Verifies on a unit whose coordinator cannot be judged run the next Verify with the cannot-tell note', async ($, on) => {
  const unit = startUnit(on, cheap, 2)
  unit.world.files.set(scopeFile('coord'), buildScope('coord', [1], null))
  const ran = (await $.tool.call(verify)).result
  expect(ran).toContain('Verify passed')
  expect(ran).toContain('the mod cannot tell whether a coordinator is running (coordinator coord: no process is recorded for it), so it does not wait for an escalation')
  expect(ran).not.toContain('End the turn now')
  expect(readLatestTree(unit.world)).toBe('next')
})

// contract: a unit below the escalation target with two reds whose scope cannot be read runs Verify with the cannot-tell note, never the tell-the-user one
test('two red Verifies on a unit whose scope cannot be read run the next Verify with the cannot-tell note naming the read', async ($, on) => {
  const unit = startUnit(on, cheap, 2)
  unit.options.failRead = path => path === scopeFile('coord')
  const ran = (await $.tool.call(verify)).result
  expect(ran).toContain('Verify passed')
  expect(ran).toContain('the mod cannot tell whether a coordinator is running (the delegation scopes cannot be read: ')
  expect(ran).not.toContain('no live coordinator')
})

// contract: a scope bucket whose listing and stat both fail is unreadable, never absent: Verify runs with the cannot-tell note, not the no-coordinator one
test('two red Verifies on a unit whose scope bucket can be neither listed nor stat-ed run the next Verify with the cannot-tell note', async ($, on) => {
  const unit = startUnit(on, cheap, 2)
  const bucket = `${records}/delegation`
  unit.options.listFails = directory => directory === bucket
  unit.options.statFails = path => path === bucket
  const ran = (await $.tool.call(verify)).result
  expect(ran).toContain('Verify passed')
  expect(ran).toMatch(/the mod cannot tell whether a coordinator is running \(the delegation scopes cannot be read: [^)]+\), so it does not wait for an escalation/)
  expect(ran).not.toContain('no live coordinator')
})

// contract: a unit refused Verify for its live coordinator's escalation must end its turn for the sweep to raise it, so the layer holds none of its Stops to ask for a message to the coordinator; once it is raised, a silent turn's Stop is asked for one
test('the layer holds no Stop of a unit refused Verify for a live coordinator\'s escalation, and asks for a message once it is raised', async ($, on) => {
  const unit = startUnit(on, cheap, 2)
  await $.turn.start({ text: 'go on', turnId: 't' })
  await $.tool.call({ tool: 'Read', file_path: '/repo/src/a.ts' } as never)
  expect((await $.tool.call(verify)).result).toContain("the coordinator's mod will try to resume this session")
  expect((await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never)).block).toBeUndefined()
  expect((await $.classic.Stop({ stop_hook_active: true, background_tasks: [] } as never)).block).toBeUndefined()
  seedSpawnLevel(unit.world, escalated)
  expect((await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never)).block).toContain('with no message to its coordinator')
})

// contract: a red unit whose spawn record cannot be read runs Verify, and the answer leads with the fact the mod could not read
test('two red Verifies on a unit whose spawn record cannot be read run the next Verify, its answer leading with the unknown fact', async ($, on) => {
  const unit = startUnit(on, cheap, 2)
  // why: the records gate reads the record first and denies every tool on a failed read, so only the escalation check's read, the 2nd, fails.
  const reads = { count: 0 }
  unit.options.failRead = path => path === `${records}/spawn/1.json` && ++reads.count === 2
  const ran = String((await $.tool.call(verify)).result)
  expect(ran).toMatch(new RegExp(`^(\\[working-agreement\\] )?Note: whether #1 runs below the escalation target is unknown — the spawn record ${records}/spawn/1\\.json is unreadable: `
    + 'the read failed \\(.*\\); check \\S+\\.\\n'))
  expect(ran).toContain('Verify passed')
})

// contract: /flow report shows a unit whose spawn record cannot be read as Spawned unreadable, with the record to check
test('the report of a unit whose spawn record cannot be read shows Spawned unreadable with the record', async ($, on) => {
  const unit = startUnit(on, cheap)
  await unit.world.ready
  unit.world.files.set(`${records}/spawn/1.json`, '[]')
  expect(readStatusRow(await readFlowReport($), 'Spawned')).toMatch(new RegExp(`^Spawned\\s+unreadable \\(${records}/spawn/1\\.json\\)$`))
})

// contract: /flow report shows a unit whose started spawn record names no permission mode as Spawned unreadable, with the record to check
test('the report of a unit whose started spawn record names no mode shows Spawned unreadable with the record', async ($, on) => {
  const unit = startUnit(on, cheap)
  await unit.world.ready
  unit.world.files.set(`${records}/spawn/1.json`, JSON.stringify({ isStarted: true, isPrompted: true, sessionId: 'sid' }))
  expect(readStatusRow(await readFlowReport($), 'Spawned')).toMatch(new RegExp(`^Spawned\\s+unreadable \\(${records}/spawn/1\\.json\\)$`))
})

// contract: a Verify refused for a live coordinator's escalation still leads with the fact the mod could not read about another of the unit's issues
test('a Verify refused for an escalation keeps the note on an issue whose spawn record cannot be read', async ($, on) => {
  const checkout = { ...buildChangedCheckout(), tree: 'next' }
  const options: Options = { verifyFile, approvedConfig: verifyFile, unit: buildRedEntry(2), session: { issues: [1, 2],
    info: { 1: { title: 'feat', labels: ['ready-for-agent'] }, 2: { title: 'more', labels: ['ready-for-agent'] } } } }
  const unit: UnitWorld = { checkout, options, world: createWorld(on, checkout, options) }
  seedDelegation(unit.world, 'coord', [1, 2])
  seedSpawnLevel(unit.world, cheap, 2)
  // why: the records gate reads the record first and denies every tool on a failed read, so only the escalation check's read, the 2nd, fails.
  const reads = { count: 0 }
  unit.options.failRead = path => path === `${records}/spawn/1.json` && ++reads.count === 2
  const refused = String((await $.tool.call(verify)).result)
  expect(refused).toContain(`Note: whether #1 runs below the escalation target is unknown — the spawn record ${records}/spawn/1.json is unreadable`)
  expect(refused).toContain('Verify refused: two consecutive red Verifies below the escalation target')
})
