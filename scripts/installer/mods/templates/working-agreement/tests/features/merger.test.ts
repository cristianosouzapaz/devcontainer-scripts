import { expect } from 'claude-code/testing'

import type { EnginePort } from '../../hooks/core/engine-port'
import { refreshView } from '../../hooks/core/pane-view'
import { renewModuleState } from '../../hooks/lib/module-state'
import { inside, readFlowStatus, startSession } from '../support/helpers'
import { test } from '../support/kit'
import { callNoun, nounCaller } from '../support/noun-caller'
import { childCheckout, parChild } from '../support/parallel-worktrees'
import { createModuleHarness, newProcess } from '../support/reload'
import { createTestPort, createWorld, seedDelegation } from '../support/world'
import type { Options, World } from '../support/world'

/** The Merge row of a unit the user merges. */
const command = 'git -C /par merge --no-ff a'
/** The Merge row of a unit whose merge the delegation layer told the core its coordinator makes. */
const byCoordinator = 'merge by the coordinator'

/**
 * Builds child `a` at Integrate, its merge into `par` pending.
 * @param on - The test's hook registration.
 * @param options - World options laid over the child's.
 * @returns The world.
 */
const arrangeChild = (on: Parameters<typeof createWorld>[0], options: Options = {}): World => createWorld(on, childCheckout(), { ...parChild(), ...options })

/**
 * Reads the Merge rows of the view last painted.
 * @param world - The world.
 * @returns Their values.
 */
const readMergeRows = (world: World): string[] => (world.views.at(-1)?.notes ?? []).filter(note => note.key === 'Merge').map(note => note.value)

// group: Who the Merge row names
// contract: once another plugin told the core through op 4 who merges the unit, the Merge row names them and offers no command, in the pane and in /flow status
test('a unit whose merger the core was told names the merger and no command', { plugins: [nounCaller] }, async ($, on) => {
  const world = arrangeChild(on)
  await startSession($)
  expect(await callNoun($, 'step', { form: 'merger', by: 'the coordinator' })).toMatchObject({ kind: 'applied' })
  const status = await readFlowStatus($)
  expect(world.views.at(-1)?.notes.filter(note => note.key === 'Merge')).toEqual([{ kind: 'merge-other', key: 'Merge', value: byCoordinator, severity: 'info' }])
  expect(status).toContain(byCoordinator)
  expect(status).not.toContain('merge --no-ff')
})

// contract: once op 4 withdraws who merges the unit, the pane shows the command again at once, with no refresh of its own
test('a withdrawn merger brings the command back with no refresh', async (_$, on) => {
  renewModuleState()
  const world = arrangeChild(on)
  await world.ready
  const port: EnginePort = createTestPort(world)
  await refreshView(port)
  await port.applyUserStep({ form: 'merger', by: 'the coordinator' })
  await world.clock.settle()
  expect(readMergeRows(world)).toEqual([byCoordinator])
  await port.applyUserStep({ form: 'merger', by: null })
  await world.clock.settle()
  expect(readMergeRows(world)).toEqual([command])
})

// contract: a layer that stops telling the core who merges the unit brings the command back at the core's own tick, once the fact is older than its bound
test('a layer that stops renewing brings the command back at the core\'s tick', async (_$, on) => {
  const world = arrangeChild(on)
  const harness = createModuleHarness(world)
  await newProcess(harness)
  await harness.port.applyUserStep({ form: 'merger', by: 'the coordinator' })
  await world.clock.settle()
  expect(readMergeRows(world)).toEqual([byCoordinator])
  await world.clock.advance(150_001)
  await harness.tick()
  expect(readMergeRows(world)).toEqual([command])
})

// contract: the pane with the core alone, which nobody tells who merges the unit, shows the command although a scope delegates the unit
test('the core alone shows the command of a delegated unit', async (_$, on) => {
  renewModuleState()
  const world = arrangeChild(on)
  seedDelegation(world, 'coord', [1])
  await world.ready
  await refreshView(createTestPort(world))
  expect(readMergeRows(world)).toEqual([command])
})

// contract: op 4's merger form repaints the pane and the sidebar when who merges the unit changed, and only then
test('a change of who merges the unit repaints once, and a renewal repaints nothing', async (_$, on) => {
  renewModuleState()
  const world = arrangeChild(on, { herdrEnv: inside })
  await world.ready
  const port: EnginePort = createTestPort(world)
  await refreshView(port)
  const reports = async (by: string | null): Promise<number> => {
    const before = world.herdrCalls.length
    await port.applyUserStep({ form: 'merger', by })
    await world.clock.settle()
    return world.herdrCalls.length - before
  }
  expect([await reports('the coordinator'), await reports('the coordinator'), await reports(null), await reports(null)]).toEqual([1, 0, 1, 0])
})
