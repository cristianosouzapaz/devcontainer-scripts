import type { Next } from 'claude-code'
import { expect } from 'claude-code/testing'

import { tellMerger } from '../../hooks/core/delegation-coverage'
import { readMerger } from '../../.claude-plugin/types/working-agreement/hooks/core/merger'
import { temporaryExpiryMs } from '../../hooks/core/timing'
import { handleLayerPrompt } from '../../hooks/handlers/delegation'
import { renewModuleState } from '../../hooks/lib/module-state'
import { readFlowStatus, startSession } from '../support/helpers'
import { test } from '../support/kit'
import { listNotLive, placeMarker } from '../support/live-copy'
import { childCheckout, parChild } from '../support/parallel-worktrees'
import { createModuleHarness, newProcess } from '../support/reload'
import { createGate, createTestPort, createWorld, markSpawned, records, scopeFile, seedDelegation } from '../support/world'
import type { Options, World } from '../support/world'

/** What the core's Merge row says of a unit the user merges. */
const command = 'git -C /par merge --no-ff a'
/** What the core's Merge row says of a unit the layer told it the coordinator merges. */
const byCoordinator = 'merge by the coordinator'
const pass = (async () => ({})) as unknown as Next<'classic.UserPromptSubmit'>

/**
 * Builds child `a` at Integrate, its merge into `par` pending.
 * @param on - The test's hook registration.
 * @param isDelegated - Whether a live coordinator delegates it.
 * @param options - World options laid over the child's.
 * @returns The world.
 */
function arrangeChild(on: Parameters<typeof createWorld>[0], isDelegated: boolean, options: Options = {}): World {
  const world = createWorld(on, childCheckout(), { ...parChild(), ...options })
  if (isDelegated) seedDelegation(world, 'coord', [1])
  return world
}

// group: Who the layer tells the core merges the unit
// contract: the session start of a delegated unit tells the core that its coordinator merges it, so the core's /flow status names the coordinator and offers no command
test('the start of a delegated unit tells the core that its coordinator merges it', async ($, on) => {
  arrangeChild(on, true)
  await startSession($)
  const status = await readFlowStatus($)
  expect(status).toContain(byCoordinator)
  expect(status).not.toContain('merge --no-ff')
})

for (const [name, isUnread] of [['is not delegated', false], ['has a delegation that cannot be read', true]] as const) {
  // contract: a unit no coordinator is known to delegate, an unreadable delegation included, is told to the core as the user's to merge
  test(`the layer tells the core that the user merges a unit that ${name}`, async (_$, on) => {
    const told: (string | null)[] = []
    const world = arrangeChild(on, isUnread, isUnread ? { failRead: path => path === `${records}/spawn/1.json` } : {})
    const base = createTestPort(world)
    await newProcess(createModuleHarness(world, { applyUserStep: async args => {
      if (args.form === 'merger') told.push(args.by)
      return base.applyUserStep(args)
    } }))
    expect(told).toEqual([null])
  })
}

// contract: once the delegation ends, one tick of the layer withdraws who merges the unit, so the core's /flow status offers the command again
test('a delegation that ends is withdrawn from the core at the layer\'s next tick', async ($, on) => {
  const world = arrangeChild(on, true)
  await startSession($)
  expect(await readFlowStatus($)).toContain(byCoordinator)
  world.files.delete(scopeFile('coord'))
  await world.clock.advance(61_000)
  await world.clock.settle()
  const status = await readFlowStatus($)
  expect(status).toContain(command)
  expect(status).not.toContain(byCoordinator)
})

// group: When the core is told
// contract: the first prompt of a chat a /clear started tells the core who merges the unit it carries on
test('a prompt tells the core who merges the unit of a cleared chat', async (_$, on) => {
  renewModuleState()
  const world = arrangeChild(on, true)
  await world.ready
  const state = world.sessions.get('sid')
  if (!state) throw new Error('the world holds no session sid')
  world.seedChat('next', { ...structuredClone(state), sessionId: 'next' })
  world.chat.id = 'next'
  markSpawned(world, [1], 'next')
  const read = (): string | null => readMerger('next', 'a', world.clock.now())
  expect(read()).toBeNull()
  await handleLayerPrompt(createTestPort(world), { prompt: 'go on', permission_mode: 'default' } as never, pass)
  await world.clock.settle()
  expect(read()).toBe('the coordinator')
})

// contract: the layer tells the core at its start, at each tick and at each prompt, withdraws once the delegation ends, and tells nothing on a copy that is not live
test('the layer tells who merges the unit at the start, each tick and each prompt, and nothing on a not-live copy', async (_$, on) => {
  const told: (string | null)[] = []
  const world = arrangeChild(on, true)
  const base = createTestPort(world)
  const harness = createModuleHarness(world, { applyUserStep: async args => {
    if (args.form === 'merger') told.push(args.by)
    return base.applyUserStep(args)
  } })
  await newProcess(harness)
  await harness.ticks[1]?.()
  await handleLayerPrompt(harness.port, { prompt: 'go on', permission_mode: 'default' } as never, pass)
  // why: neither a tick nor the prompt awaits its call, so it settles before the scope it judges goes.
  await world.clock.settle()
  world.files.delete(scopeFile('coord'))
  await harness.ticks[1]?.()
  await world.clock.settle()
  expect(told).toEqual(['the coordinator', 'the coordinator', 'the coordinator', null])
  placeMarker(world, listNotLive().find(each => each.content !== null && !each.layout)?.content ?? null)
  await harness.ticks[1]?.()
  await world.clock.settle()
  expect(told).toHaveLength(4)
})

// contract: a call the core never answers holds back nothing else of that tick or of the ticks after it
test('a merger call that never answers leaves the next ticks their work', async (_$, on) => {
  const world = arrangeChild(on, true)
  const base = createTestPort(world)
  const hang = { isOn: false }
  const harness = createModuleHarness(world, { applyUserStep: args => hang.isOn && args.form === 'merger' ? new Promise(() => {}) : base.applyUserStep(args) })
  await newProcess(harness)
  hang.isOn = true
  const sweeps = async (name: string): Promise<boolean> => {
    const staged = `${records}/mail/unit-12-x/tmp/.tmp-${name}`
    world.files.set(staged, '{}')
    world.modified.set(staged, world.clock.now() - 2 * temporaryExpiryMs)
    // why: never awaited, so a tick the call holds back fails the assertion, not the test's timeout.
    void harness.ticks[1]?.()
    await world.clock.settle()
    return !world.files.has(staged)
  }
  expect([await sweeps('first'), await sweeps('second')]).toEqual([true, true])
})

// contract: a call judged while the unit was delegated and still on its way to the core never lands after a later one that found the delegation gone
test('overlapping calls reach the core in the order they were made', async (_$, on) => {
  renewModuleState()
  const world = arrangeChild(on, true)
  await world.ready
  const base = createTestPort(world)
  const reached = createGate()
  const held = createGate()
  const told: (string | null)[] = []
  const tell = (wait: () => Promise<void>): Promise<void> => tellMerger({ ...base, applyUserStep: async args => {
    await wait()
    if (args.form === 'merger') told.push(args.by)
    return base.applyUserStep(args)
  } })
  const first = tell(async () => {
    reached.open()
    await held.promise
  })
  await reached.promise
  world.files.delete(scopeFile('coord'))
  const second = tell(async () => {})
  await world.clock.settle()
  held.open()
  await Promise.all([first, second])
  expect(told).toEqual(['the coordinator', null])
  expect(readMerger('sid', 'a', world.clock.now())).toBeNull()
})

