import { expect } from 'claude-code/testing'

import { coordinator, noFlow, smallFeatureOn1 } from '../support/builders'
import { installCorePane, readSection } from '../support/display'
import { runFlowCommand, startSession } from '../support/helpers'
import { test } from '../support/kit'
import { createModuleHarness, newProcess, reloadModule } from '../support/reload'
import { createTestPort, createWorld } from '../support/world'

// contract: /flow coordinate, once the role is taken, has the core open its Flow pane, which shows the section, while the answer stays the layer's alone
test('/flow coordinate opens the Flow pane, and the answer stays the layer\'s', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  installCorePane(on, world)
  await startSession($)
  const answer = (await runFlowCommand($, 'coordinate')).text
  // why: neither the display nor the opening holds back the command that asked for it.
  await world.clock.settle()
  expect(world.opened).toHaveLength(1)
  expect(await readSection($)).toEqual(['Delegating  none'])
  expect(answer).toMatch(/^Coordinator: /)
  expect(answer).not.toContain('No flow declared')
})

// contract: the start or the resume of a session that holds the coordinator's role opens its Flow pane once, and a reload of the mod, which keeps what the pane showed, never opens one the user closed
test('a resume of a coordinator opens its pane once, and a reload never does', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator })
  // why: on this direct port the core's own start opens the pane too, so its call is left out and only what the layer asks of the core is counted.
  const harness = createModuleHarness(world, { openPane: async () => {} })
  const opened = async (start: typeof newProcess): Promise<number> => {
    await start(harness)
    // why: the start never awaits the opening.
    await world.clock.settle()
    return world.opened.length
  }
  expect([await opened(newProcess), await opened(reloadModule), await opened(newProcess)]).toEqual([1, 1, 2])
})

// contract: the start of a coordinator asks for its pane once and never waits for it: with a core that never answers, the start still ends
test('a coordinator\'s start ends although the core never answers the opening of its pane', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator })
  const port = createTestPort(world)
  const start = { asked: 0, isDone: false }
  const harness = createModuleHarness(world, { applyUserStep: args => {
    if (args.form !== 'open') return port.applyUserStep(args)
    start.asked += 1
    return new Promise(() => {})
  } })
  // why: never awaited, so a start the opening holds back fails the assertion, not the test's timeout.
  void newProcess(harness).then(() => { start.isDone = true })
  await world.clock.settle()
  expect(start).toEqual({ asked: 1, isDone: true })
})

// contract: preservation: the start of a session with no flow and no role opens no pane
test('a plain start opens nothing', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  await startSession($)
  expect(world.opened).toEqual([])
})

// contract: preservation: a /flow coordinate that is refused, as in a session with a declared flow, opens no pane
test('a refused /flow coordinate opens nothing', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, smallFeatureOn1(['ready-for-agent']))
  await startSession($)
  expect((await runFlowCommand($, 'coordinate')).text).toContain('declared flow')
  expect(world.opened).toEqual([])
})
