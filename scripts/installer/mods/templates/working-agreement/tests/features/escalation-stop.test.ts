import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { buildChangedCheckout, buildVerifyRun, verifyFile, buildRedEntry } from '../support/builders'
import { test } from '../support/kit'
import { callNoun, nounCaller } from '../support/noun-caller'
import { seedUnit } from '../support/parallel-worktrees'
import { createWorld } from '../support/world'
import type { Checkout, Options, World } from '../support/world'

/** A Verify call's outcome. */
type VerifyKind = 'pass' | 'fail'

/** A declared unit's world, with the checkout and options a test moves. */
interface UnitWorld { world: World; checkout: Checkout; options: Options }

const verify = { tool: 'mcp__working-agreement__verify' } as const

/**
 * Starts the world's session as the declared unit of issue 1 with an approved Verify config, optionally with red Verifies already recorded.
 * @param on - The test's hook registration.
 * @param reds - How many red Verifies the unit's own session already ran, the latest on `t1`, after which it moved to tree `next`; none by default.
 * @returns The world, its checkout and its options.
 */
function startUnit(on: On, reds = 0): UnitWorld {
  const checkout = { ...buildChangedCheckout(), ...reds ? { tree: 'next' } : {} }
  const options: Options = { verifyFile, approvedConfig: verifyFile, ...reds ? { unit: buildRedEntry(reds) } : {} }
  return { world: createWorld(on, checkout, options), checkout, options }
}

/**
 * Calls Verify once per outcome, each on a new tree, oldest first.
 * @param $ - The test's engine.
 * @param unit - The unit's world.
 * @param outcomes - Each call's outcome.
 */
async function runVerifies($: Engine, unit: UnitWorld, outcomes: readonly VerifyKind[]): Promise<void> {
  for (const [index, kind] of outcomes.entries()) {
    unit.checkout.tree = `t${index}`
    unit.options.spawnCode = kind === 'pass' ? 0 : 1
    expect((await $.tool.call(verify)).result).toContain(kind === 'pass' ? 'Verify passed' : 'Verify failed')
  }
}

/**
 * Starts a unit whose earlier session passed Verify on t0 and whose own session holds two reds on a moved tree, so that pass is stale and
 * the newest run is red.
 * @param on - The test's hook registration.
 * @returns Once the earlier session is seeded.
 */
async function startStaleRedUnit(on: On): Promise<void> {
  const { world } = startUnit(on, 2)
  await world.ready
  const identity = world.sessions.get('sid')?.unit
  if (!identity) throw new Error('the world declares no unit')
  // why: each session keeps only its own latest run, so the pass comes from an earlier session of the unit, before the reds.
  await seedUnit(world, 'earlier', identity, { verifyRuns: [buildVerifyRun({ tree: 't0', runId: 'earlier', at: -1 })] })
}

// why: a pass between two reds needs three runs, so its first red is seeded; the pass that starts the count over and the red after it are real.
for (const [title, seeded, outcomes, count] of [
  ['two red Verifies in a row are counted as two', 0, ['fail', 'fail'], 2],
  ['a pass between two red Verifies starts the count over', 1, ['pass', 'fail'], 1],
] as const) {
  // contract: op 1's unit.redVerifies answers how many of the session's latest Verify calls in a row ran red: each red adds one, and a pass starts the count over
  test(title, { plugins: [nounCaller] }, async ($, on) => {
    await runVerifies($, startUnit(on, seeded), outcomes)
    expect(await callNoun($, 'flow', { form: 'session', fields: ['unit.redVerifies'] })).toMatchObject({ 'unit.redVerifies': { kind: 'found', value: count } })
  })
}

// contract: a unit whose newest Verify ran red and whose last pass, an earlier session's, no longer matches its tree is held at its Stop, once: the Stop that goes on from that block ends the turn
test('a unit whose stale pass is followed by two reds is held at its Stop once, and its next Stop ends the turn', async ($, on) => {
  await startStaleRedUnit(on)
  await $.turn.start({ text: 'go on', turnId: 't' })
  await $.tool.call({ tool: 'Read', file_path: '/repo/src/a.ts' } as never)
  expect((await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never)).block).toContain('Verify is stale')
  expect((await $.classic.Stop({ stop_hook_active: true, background_tasks: [] } as never)).block ?? '').not.toContain('Verify is stale')
})
