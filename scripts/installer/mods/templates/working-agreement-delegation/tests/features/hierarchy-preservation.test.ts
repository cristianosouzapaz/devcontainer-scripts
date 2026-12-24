import { expect } from 'claude-code/testing'

import { coversUnit, freshParents, lookUpParents } from '../../hooks/core/delegation-coverage'
import { parseScope } from '../../hooks/domain/delegation'
import { noFlow } from '../support/builders'
import { callModTool, readRevision } from '../support/helpers'
import { test } from '../support/kit'
import { createSpawnWorld, repository, seedFinishedUnit } from '../support/spawn'
import { buildScope, createTestPort, createWorld } from '../support/world'
// group: Depth 1
// contract: an issue direct under the integration issue starts from its unit branch, as today
test('an issue direct under the integration issue starts from its unit branch', async ($, on) => {
  const checkout = repository()
  checkout.graph = { ...checkout.graph!, refs: { ...checkout.graph!.refs, 'chore/799-integrate': 'p1' } }
  const world = createSpawnWorld(on, [], { 799: { labels: ['roadmap'] }, 12: { parent: 799 } }, {}, checkout)
  await world.ready
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('p1')
})

// contract: an issue direct under an integration issue with no unit branch is held, as today
test('an issue direct under a branchless integration issue is held', async ($, on) => {
  const world = createSpawnWorld(on, [], { 799: { labels: ['roadmap'] }, 12: { parent: 799 } })
  await world.ready
  const held = await callModTool($, 'spawn', { number: 12 })
  expect(held).toEqual({ text: expect.stringContaining('#799'), isError: true })
  expect(held.text).toContain('has no unit branch')
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('')
})

// contract: a unit of an issue direct under a delegated integration issue is delegated through its native parent, as today
test('an issue direct under a delegated integration issue is covered', async (_$, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: noFlow, parents: { 12: 799 } })
  await world.ready
  const scope = parseScope(JSON.parse(buildScope('sid', [799])))
  expect(scope && await coversUnit(scope, [12], lookUpParents(createTestPort(world), freshParents(true)))).toEqual({ kind: 'yes' })
})

// group: Blockers without a holder
// contract: with no holder, one finished blocker gives its branch as the base, and several are refused, as today
test('with no holder, one finished blocker is the base and two are refused', async ($, on) => {
  const checkout = repository()
  const world = createSpawnWorld(on, [], { 12: { blockedBy: [{ number: 7, state: 'OPEN' }] }, 13: { blockedBy: [{ number: 7, state: 'OPEN' }, { number: 8, state: 'OPEN' }] } }, {}, checkout)
  await seedFinishedUnit(world, checkout, 'feat/7-parent-work', 7)
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('p1')
  expect(await callModTool($, 'spawn', { number: 13 })).toEqual({ text: expect.stringContaining('it is blocked by #7, #8, and a child unit has one parent'), isError: true })
})
