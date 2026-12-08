import { expect } from 'claude-code/testing'

import { coordinator } from '../support/builders'
import { callModTool, inside } from '../support/helpers'
import { test } from '../support/kit'
import { buildScope, createWorld, markSpawned, records, scopeFile } from '../support/world'
import type { Options, World } from '../support/world'
import { mailBox } from '../support/mail'

/** The unit's spawn record. */
const record = `${records}/spawn/12.json`

/**
 * Builds a coordinator world whose issue 12 has a spawned unit.
 * @param on - The test's hook registration.
 * @param extra - More world options.
 * @returns The world.
 */
function arrange(on: Parameters<typeof createWorld>[0], extra: Options = {}): World {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, herdrEnv: inside, herdrReply: () => '{}', ...extra })
  world.files.set(scopeFile('sid'), buildScope('sid', [12, 13]))
  markSpawned(world, [12], 'unit-12')
  return world
}

for (const [name, options, text] of [
  ['whose read fails', { readFailurePrefix: record }, null],
  ['that is no object', {}, '[]'],
  ['with a known field of the wrong type', {}, JSON.stringify({ isStarted: true, sessionId: 7 })],
] as const) {
  test(`unit_prompt on a spawn record ${name} names the record and sends nothing, never "no unit spawn started"`, async ($, on) => {
    const world = arrange(on, options)
    if (text !== null) world.files.set(record, text)
    const before = world.files.get(record)
    const result = await callModTool($, 'unit_prompt', { number: 12, text: 'x' })
    expect(result.isError).toBe(true)
    expect(result.text).not.toContain('no unit spawn started')
    expect(result.text).toContain(record)
    expect(result.text).toContain('nothing sent')
    expect(world.files.get(record)).toBe(before)
  })
}

// contract: unit_prompt on an issue whose spawn record is proven missing keeps today's negative and sends nothing
test('unit_prompt on an issue never spawned still says no unit spawn started and sends nothing', async ($, on) => {
  const world = arrange(on)
  const result = await callModTool($, 'unit_prompt', { number: 13, text: 'x' })
  expect(result.isError).toBe(true)
  expect(result.text).toContain('#13 has no unit spawn started')
  expect([...world.files.keys()].filter(path => path.startsWith(`${mailBox(13)}/`))).toEqual([])
})
