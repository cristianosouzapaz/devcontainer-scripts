import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { test } from '../support/kit'
import { verifyFile } from '../support/builders'
import { approveVerify } from '../support/helpers'
import { createWorld, records } from '../support/world'
import type { Checkout } from '../support/world'
import { changed } from '../support/verify-step'

/**
 * Passes Verify on the unit's tree, then changes the tree, so its passing Verify is stale.
 * @param $ - The test's engine.
 * @param checkout - The checkout.
 */
async function staleVerify($: Engine, checkout: Checkout): Promise<void> {
  expect((await $.tool.call({ tool: 'mcp__working-agreement__verify' })).result).toContain('Verify passed')
  checkout.tree = 'two'
}

/**
 * Stops the main turn.
 * @param $ - The test's engine.
 * @param isActive - Whether the stop continues from a block.
 * @returns The stop's block, if any.
 */
async function stop($: Engine, isActive = false): Promise<string | undefined> {
  return (await $.classic.Stop({ stop_hook_active: isActive, background_tasks: [] } as never)).block
}

// contract: a turn that called no tool is not held for a stale Verify, in a user's unit too
test('a user\'s unit with a stale Verify whose turn called no tool ends without a block', async ($, on) => {
  const checkout: Checkout = { ...changed }
  const world = createWorld(on, checkout, { verifyFile })
  approveVerify(world)
  await staleVerify($, checkout)
  await $.turn.start({ text: 'what changed?', turnId: 't' })
  expect(await stop($)).toBeUndefined()
})

// contract: a turn whose only call is one of the core's own tools is not held for a stale Verify
test('a turn whose only call is a tool of the core ends without a stale-Verify block', async ($, on) => {
  const checkout: Checkout = { ...changed }
  const world = createWorld(on, checkout, { verifyFile })
  approveVerify(world)
  await staleVerify($, checkout)
  await $.turn.start({ text: 'report', turnId: 't' })
  await $.tool.call({ tool: 'mcp__working-agreement__issue_comment', number: 1, body: 'Working on it.' } as never)
  expect(await stop($)).toBeUndefined()
})

// contract: a turn whose one call outside the mod's own is an Agent call is held once for a stale Verify, and its next Stop passes
test('a turn whose only call is an Agent call is held once for a stale Verify, and its next Stop passes', async ($, on) => {
  const checkout: Checkout = { ...changed }
  const world = createWorld(on, checkout, { verifyFile })
  approveVerify(world)
  await staleVerify($, checkout)
  await $.turn.start({ text: 'look', turnId: 't' })
  await $.tool.call({ tool: 'Agent', description: 'help', prompt: 'help' } as never)
  expect(await stop($)).toContain('Verify is stale: the tree changed after it')
  expect(await stop($, true)).toBeUndefined()
})

// contract: a call outside the mod's own that passes on doubt after its guard failed still makes the turn's Stop hold a stale Verify
test('a turn whose only call passed on doubt is held once for a stale Verify', async ($, on) => {
  const checkout: Checkout = { ...changed }
  const fault = { isArmed: false }
  // why: the core's Bash guard reads the caller's own herdr socket before it judges the command, so that failed read fails the guard itself.
  const world = createWorld(on, checkout, { verifyFile, envFails: name => fault.isArmed && name === 'HERDR_SOCKET_PATH' })
  approveVerify(world)
  await staleVerify($, checkout)
  await $.turn.start({ text: 'run it', turnId: 't' })
  fault.isArmed = true
  expect((await $.tool.call({ tool: 'Bash', command: 'bash x.sh' })).deny).toBeUndefined()
  fault.isArmed = false
  await world.clock.settle()
  const log = [...world.files].filter(([path]) => path.startsWith(`${records}/log/`)).map(([, text]) => text).join('')
  expect(log).toContain('"tool":"Bash","isPassed":true')
  expect(await stop($)).toContain('Verify is stale: the tree changed after it')
  expect(await stop($, true)).toBeUndefined()
})
