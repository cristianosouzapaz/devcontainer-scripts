import { expect } from 'claude-code/testing'
import { pruneRecords } from '../../hooks/core/pruning'
import { temporaryExpiryMs } from '../../hooks/core/timing'
import { test } from '../support/kit'
import { coordinatorHost, createTestPort, createWorld, records } from '../support/world'

// contract: the core's pruning leaves the layer's buckets untouched: an expired temporary file in a layer bucket, an expired mail staging file and a gone session's layer records all stay
test('the core\'s pruning leaves every layer bucket untouched', async (_$, on) => {
  const world = createWorld(on, { branch: 'main' })
  await world.ready
  const kept = [`${records}/stalls/.tmp-gone-1`, `${records}/spawn/.tmp-gone-1`, `${records}/mail/unit-12-x/tmp/.tmp-gone-1`,
    `${records}/dhost/gone.json`, `${records}/dstop/gone.json`]
  for (const path of kept) {
    world.files.set(path, path.endsWith('.json') ? JSON.stringify({ ...coordinatorHost, pid: 999, pidStart: '1' }) : '{}')
    world.modified.set(path, world.clock.now() - 2 * temporaryExpiryMs)
  }
  await pruneRecords(createTestPort(world))
  expect(kept.filter(path => !world.files.has(path))).toEqual([])
})
