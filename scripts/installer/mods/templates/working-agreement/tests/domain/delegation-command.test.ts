import { expect } from 'claude-code/testing'

import { noFlow } from '../support/builders'
import { declareFlow, inside, readFlowStatus } from '../support/helpers'
import { nameAgent } from '../support/herdr'
import { test } from '../support/kit'
import { createWorld, seedDelegation } from '../support/world'

// contract: in the session a spawn record names, its issue covered by a running coordinator's scope, the core's /flow status, its pane and its sidebar report each show the unit and name no delegation, and no word of the delegation layer is reported
test('the core shows a delegated unit in /flow status, on the pane and on the sidebar, and names no delegation there', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, herdrEnv: inside, herdrReply: nameAgent() })
  seedDelegation(world, 'coord', [3, 7], { spawned: [1, 3, 7] })
  await declareFlow($, 'fix', [3])
  const status = await readFlowStatus($)
  expect(status).toContain('Fix')
  expect(status).not.toContain('Delegation')
  const view = world.views.at(-1)
  const rows = [...view?.meta ?? [], ...view?.notes ?? []].map(row => row.key)
  expect(rows).toContain('Branch')
  expect(rows).not.toContain('Delegation')
  const sidebar = world.herdrCalls.filter(call => call.argv.some(arg => arg.startsWith('flow_unit='))).at(-1)?.argv.join(' ')
  expect(sidebar).toContain('flow_unit=#3')
  expect(sidebar).not.toContain('delegat')
  expect(world.herdrCalls.flatMap(call => call.argv).join(' ')).not.toContain('flow_delegation')
})
