import { expect } from 'claude-code/testing'

import { coordinator } from '../support/builders'
import { mergeA } from '../support/child-merge'
import { mergeThroughGate } from '../support/gates'
import { test } from '../support/kit'
import { gatedCheckout, gateOptions, readDelegated, seedDelegatedChild, tipA } from '../support/parallel-worktrees'
import { createWorld } from '../support/world'

// contract: merge_child on a child whose gate passed moves the parent onto the merge commit and records that commit as delegated on the parent's branch
test('a child merged through its gate lands in its parent, recorded as delegated', async ($, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions })
  await seedDelegatedChild(world)
  expect((await mergeThroughGate($, world, { child: 'a', tip: tipA })).text).toContain(`Merged a into par (merge ${mergeA})`)
  expect(live.graph?.refs.par).toBe(mergeA)
  expect(readDelegated(world)).toContainEqual(expect.objectContaining({ sha: mergeA, branch: 'par' }))
})
