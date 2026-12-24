import { expect } from 'claude-code/testing'

import { pruneLayerRecords } from '../../hooks/core/delegation-pruning'
import { failRootRead } from '../support/helpers'
import { test } from '../support/kit'
import { createTestPort, createWorld, records } from '../support/world'

// contract: preservation: with the repository root unreadable, the layer's pruning still removes a settled gate claim whose gate is gone
test('the layer\'s pruning with the repository root unreadable still cleans an orphaned gate claim', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat' }, { failRun: failRootRead })
  const claim = `${records}/merge-gates/gone.g-old.settled`
  world.files.set(claim, 'g-old')
  await pruneLayerRecords(createTestPort(world))
  expect(world.files.has(claim)).toBe(false)
})
