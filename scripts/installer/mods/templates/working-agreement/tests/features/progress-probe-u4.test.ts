import { expect } from 'claude-code/testing'

import { readMirrors } from '../../hooks/core/session-records'
import { readUnitState, resolveUnitBranch } from '../../hooks/core/unit-state'
import { readDefaultBase } from '../../hooks/core/unit-state-pure'
import { coordinator } from '../support/builders'
import { test } from '../support/kit'
import { gatedCheckout, gateOptions, seedDelegatedChild, withoutBranch } from '../support/parallel-worktrees'
import { createTestPort, createWorld } from '../support/world'

// contract: a unit whose parent branch holds the merge of its branch reads integrated; once its branch is deleted it reads none, whatever host the session runs in
test('a unit its parent holds reads integrated, then none once its branch is deleted', async (_$, on) => {
  // why: `ma` is the merge of `a` into `par`, so moving `par` onto it lands the child with its branch still there.
  const live = gatedCheckout(git => ({ ...git, refs: { ...git.refs, par: 'ma' } }))
  const world = createWorld(on, live, { session: coordinator, ...gateOptions })
  await seedDelegatedChild(world)
  const port = createTestPort(world)
  const base = await readDefaultBase(port)
  if (!base.isOk) throw new Error(base.error)
  expect(await readUnitState(port, 2, base.value, await readMirrors(port), await resolveUnitBranch(port, 2))).toEqual({ isOk: true, value: 'integrated' })
  live.graph = withoutBranch(live.graph!, 'a')
  live.worktrees = Object.fromEntries(Object.entries(live.worktrees ?? {}).filter(([, tree]) => tree.branch !== 'a'))
  expect(await readUnitState(port, 2, base.value, await readMirrors(port), await resolveUnitBranch(port, 2))).toEqual({ isOk: true, value: 'none' })
})
