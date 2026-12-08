import { expect } from 'claude-code/testing'

import { coordinator } from '../support/builders'
import { mergeA } from '../support/child-merge'
import { mergeThroughGate } from '../support/gates'
import { test } from '../support/kit'
import { readDelegated, seedDelegatedChild, tipA, gatedCheckout, gateOptions } from '../support/parallel-worktrees'
import { createTestPort, createWorld } from '../support/world'
import { readDefaultBase, readUnitState } from '../../hooks/core/unit-state'
import { readMirrors } from '../../hooks/core/session-records'

// contract: a unit merge_child integrated reads integrated; once its branch is deleted it reads none where herdr proves no workspace, unknown with no host outside herdr
test('a unit integrated by merge_child reads integrated, then none or unknown once its branch is deleted', async ($, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions })
  await seedDelegatedChild(world)
  expect((await mergeThroughGate($, world, { child: 'a', tip: tipA })).text).toContain(`Merged a into par (merge ${mergeA})`)
  expect(readDelegated(world)).toContainEqual(expect.objectContaining({ sha: mergeA, branch: 'par' }))
  const port = createTestPort(world)
  const base = await readDefaultBase(port)
  if (!base.isOk) throw new Error(base.error)
  const before = await readUnitState(port, 2, base.value, await readMirrors(port))
  live.graph = { ...live.graph!, refs: Object.fromEntries(Object.entries(live.graph!.refs).filter(([name]) => name !== 'a')) }
  live.worktrees = Object.fromEntries(Object.entries(live.worktrees ?? {}).filter(([, tree]) => tree.branch !== 'a'))
  const after = await readUnitState(port, 2, base.value, await readMirrors(port))
  const hosted = await readUnitState(port, 2, base.value, await readMirrors(port), { workspaces: [] })
  expect(before).toEqual({ isOk: true, value: 'integrated' })
  expect(after).toEqual({ isOk: false, error: expect.stringContaining('(no host)') })
  expect(hosted).toEqual({ isOk: true, value: 'none' })
})
