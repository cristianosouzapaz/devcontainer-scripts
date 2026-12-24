import { expect } from 'claude-code/testing'

import { coordinator } from '../support/builders'
import { inside, readFlowStatus, startSession } from '../support/helpers'
import { test } from '../support/kit'
import { createWorld } from '../support/world'
import { tickMs } from '../../hooks/core/timing'

// contract: beside the role record that makes the session a coordinator, the core draws no pane, reports an empty unit to the sidebar and answers /flow status with no flow declared, naming no coordinator
test('the core shows no coordinator on the pane, on the sidebar or in /flow status', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, herdrEnv: inside })
  // why: the pane and the sidebar redraw at the core's tick, which a session start registers.
  await startSession($)
  await world.clock.advance(tickMs)
  expect(world.views.at(-1) ?? null).toBeNull()
  expect(world.herdrCalls.filter(call => call.argv.some(arg => arg.startsWith('flow_unit='))).at(-1)?.argv).toContain('flow_unit=')
  const status = await readFlowStatus($)
  expect(status).toContain('No flow declared')
  expect(status).not.toMatch(/coordinator/i)
})
