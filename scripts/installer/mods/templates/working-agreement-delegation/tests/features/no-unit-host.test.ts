import { expect } from 'claude-code/testing'
import { callModTool } from '../support/helpers'
import { test } from '../support/kit'
import { createSpawnWorld } from '../support/spawn'
import { markSpawned, records } from '../support/world'

/** The host tools, each with arguments that pass every check before the host read. */
const hostTools: [string, object][] = [['spawn', { number: 7 }], ['plan', {}], ['unit_read', { number: 7 }],
  ['retire_unit', { number: 7, reason: 'redo it', cost: 'low' }]]

for (const [tool, args] of hostTools) {
  // contract: with no unit host, each host tool refuses naming the missing unit host and never herdr, and writes no file but the caller's own layer host record, which the first layer hook of a load stamps
  test(`with no unit host ${tool} refuses naming the missing unit host, and nothing is recorded`, async ($, on) => {
    const world = createSpawnWorld(on, [], { 7: {} }, { herdrEnv: {} })
    await world.ready
    markSpawned(world, [7], 'unit-7')
    const before = new Map(world.files)
    const outcome = await callModTool($, tool, args)
    expect(outcome.isError).toBe(true)
    expect(outcome.text).toContain('unit host')
    expect(outcome.text).not.toMatch(/herdr/i)
    // why: the first layer hook of a load, this call, stamps the caller's own host record, which is the layer's housekeeping and no record of the refused call.
    const ownHost = `${records}/dhost/sid.json`
    expect([...world.files.keys()].filter(path => !before.has(path))).toEqual([ownHost])
    expect(new Map([...world.files].filter(([path]) => path !== ownHost))).toEqual(before)
  })
}
