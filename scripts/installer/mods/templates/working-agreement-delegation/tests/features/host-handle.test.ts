import { expect } from 'claude-code/testing'
import { coordinator, guarded } from '../support/builders'
import { readScope } from '../support/delegation'
import { callModTool, inside, runFlowCommand } from '../support/helpers'
import { test } from '../support/kit'
import { createAgent, createSpawnWorld } from '../support/spawn'
import { createWorld } from '../support/world'

// contract: /flow delegate inside herdr records the coordinator's own host handle as an opaque hostHandle, never a herdr pane id field
test('/flow delegate inside herdr records an opaque hostHandle and no paneId', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, herdrEnv: inside, ...guarded() })
  expect((await runFlowCommand($, 'delegate #3')).text).toContain('Delegating #3')
  const scope = readScope(world) as Record<string, unknown>
  expect(scope).not.toHaveProperty('paneId')
  expect(typeof scope.hostHandle).toBe('string')
})

// contract: /flow delegate with no unit host records no host handle
test('/flow delegate with no unit host records no hostHandle', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, herdrEnv: {}, ...guarded() })
  expect((await runFlowCommand($, 'delegate #3')).text).toContain('Delegating #3')
  const scope = readScope(world) as Record<string, unknown>
  expect(scope).not.toHaveProperty('hostHandle')
  expect(scope).not.toHaveProperty('paneId')
})

// contract: a spawned unit's start assignment names its coordinator by session and mail address, never by a pane
test('the start assignment names the coordinator by session and mail address, not a pane', async ($, on) => {
  const agent = createAgent()
  createSpawnWorld(on, [], { 12: {} }, {}, undefined, agent)
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  const [assignment = ''] = agent.received
  expect(assignment).toContain('sid')
  expect(assignment).toContain('coordinator-sid')
  expect(assignment).not.toMatch(/pane/i)
})
