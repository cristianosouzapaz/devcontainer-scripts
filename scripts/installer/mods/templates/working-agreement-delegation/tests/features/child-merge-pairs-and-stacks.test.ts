import { expect } from 'claude-code/testing'

import { coordinator, noFlow } from '../support/builders'
import { bothChildren, mergeA, mergeB, usage, retiredStamp, markRetiring, dropEpoch, arrangeSubIssueParent } from '../support/child-merge'
import { callModTool } from '../support/helpers'
import { driveKitGate, mergeThroughGate, readGateFile } from '../support/gates'
import { test } from '../support/kit'
import { delegationCheckout, readDelegated, seedDelegatedChild, seedTwoChildren, tipA, tipB, twoChildren, seedSpawnedChild, gatedCheckout, gateOptions, seedUnit, coveredSkips } from '../support/parallel-worktrees'
import { createWorld, records, markSpawned, buildScope, scopeFile, delegatedFile, declarationFile } from '../support/world'
import type { Graph, World } from '../support/world'

// why: a child with no spawn record is a declared unit, merged through its declaration's succession, so it is no missing lifetime.
/** Unit lifetimes a merge cannot bind to, as found before it queues a gate: what is missing, how it is made, and the refusal's words. */
const missingLifetimes: [string, (world: World) => void, string][] = [
  ['a child whose spawn record holds no mail epoch', world => { dropEpoch(world, 2) }, '#2\'s spawn record holds no mail epoch'],
  ['a unit-branch parent whose spawn record holds no mail epoch', world => { dropEpoch(world, 1) }, '#1\'s spawn record holds no mail epoch'],
  ['a declared parent with no spawn record', world => { world.files.delete(`${records}/spawn/1.json`) }, '#1 has no spawn record'],
]

for (const [name, change, issues, worktrees, refusal] of [
  ['a child cut from the default branch', (git: Graph) => ({ ...git, created: { a: 'main' } }), [1, 2], {}, 'a merge into main is always the user\'s'],
  ['a child with no known start point', (git: Graph) => ({ ...git, created: {} }), [1, 2], {}, 'no parent branch the mod knows'],
  ['a pair outside the scope', (git: Graph) => git, [2], {}, 'no delegated child/parent pair the mod knows'],
  ['an unfinished child', (git: Graph) => git, [1, 2], { '/a': { branch: 'a', isDirty: true } }, 'a is not finished'],
] as const) {
  test(`${name} is refused and no ref moves`, async ($, on) => {
    const live = delegationCheckout(change)
    live.worktrees = { ...live.worktrees, ...worktrees }
    const world = createWorld(on, live, { session: coordinator, parents: {} })
    await seedDelegatedChild(world, [...issues])
    const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
    expect(merged.isError).toBe(true)
    expect(merged.text).toContain(refusal)
    expect(live.graph?.refs.par).toBe('p1')
  })
}

for (const [name, change, child] of [
  ['a child with no reflog start point', (git: Graph) => ({ ...git, created: {} }), 'a'],
  ['a child whose parent branch was deleted', (git: Graph) => ({ ...git, created: { a: 'gone' } }), 'a'],
  ['a missing child', (git: Graph) => git, 'nope'],
] as const) {
  test(`${name} is refused without calling it a merge into main`, async ($, on) => {
    const live = delegationCheckout(change)
    const world = createWorld(on, live, { session: coordinator })
    await seedDelegatedChild(world)
    const merged = await mergeThroughGate($, world, { child, tip: tipA })
    expect(merged.isError).toBe(true)
    expect(merged.text).not.toContain('merge into main')
    expect(live.graph?.refs.par).toBe('p1')
  })
}

test('a missing child is named as no branch, listing the delegated units\' real branches', async ($, on) => {
  const live = delegationCheckout(git => ({ ...git, refs: { ...git.refs, 'fix/2-the-child': 'a2' } }))
  const world = createWorld(on, live, { session: coordinator })
  await seedDelegatedChild(world)
  // why: with no spawn record and no declaration naming the child's branch, its unit branch is the one its issue number names.
  world.files.delete(`${records}/spawn/2.json`)
  world.files.delete(await declarationFile({ branch: 'a', issues: [2] }))
  const merged = await mergeThroughGate($, world, { child: 'fix/2-the-chld', tip: tipA })
  expect(merged.isError).toBe(true)
  expect(merged.text).toContain('no branch named fix/2-the-chld')
  expect(merged.text).toContain('fix/2-the-child')
})

test('children stacked in one call move the parent to the top of the stack after one Verify of that tree', async ($, on) => {
  const { live, options } = twoChildren()
  const spawns = { count: 0 }
  const world = createWorld(on, live, { ...options, afterSpawn: () => { spawns.count += 1 } })
  await seedTwoChildren(world)
  const merged = await mergeThroughGate($, world, { children: bothChildren })
  expect(merged).toEqual({ text: expect.stringContaining(`Merged a (merge ${mergeA}), b (merge ${mergeB}) into par, recorded as delegated`), isError: false })
  expect(live.graph?.refs.par).toBe(mergeB)
  expect(live.graph?.commits[mergeB]?.parents).toEqual([mergeA, tipB])
  expect(spawns.count).toBe(1)
  expect(readDelegated(world)).toContainEqual(expect.objectContaining({ sha: mergeB, branch: 'par' }))
})

test('a red stack is bisected by prefix: the parent moves to the green prefix and the child that broke it is named', async ($, on) => {
  const { live, options } = twoChildren([mergeB])
  const world = createWorld(on, live, options)
  await seedTwoChildren(world)
  expect((await callModTool($, 'merge_child', { children: bothChildren })).text).toContain('gate queued for par')
  const outcome = (await driveKitGate($, world))?.outcome
  expect(outcome?.end).toBe('red')
  expect(outcome?.text).toContain('check: 1 failing')
  expect(outcome?.text).toContain('Bisected: Verify passed with the children before b and failed once it was added')
  expect(outcome?.text).toContain(`call merge_child with a@${tipA} to merge it`)
  expect(outcome?.text).toContain('Send this to b\'s unit')
  expect(live.graph?.refs.par).toBe('p1')
  const recalled = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  expect(recalled.text).toContain(`Merged a into par (merge ${mergeA}), recorded as delegated`)
  expect(recalled.text).toContain('The last gate for par ended: ')
  expect(live.graph?.refs.par).toBe(mergeA)
})

test('a stack red from its first child moves nothing and hands the later children back for another call', async ($, on) => {
  const { live, options } = twoChildren([mergeA, mergeB])
  const world = createWorld(on, live, options)
  await seedTwoChildren(world)
  expect((await callModTool($, 'merge_child', { children: bothChildren })).text).toContain('gate queued for par')
  const outcome = (await driveKitGate($, world))?.outcome
  expect(outcome?.end).toBe('red')
  expect(outcome?.text).toContain('Bisected: Verify failed with only a')
  expect(outcome?.text).toContain('Nothing was merged: this gate did not move par')
  expect(outcome?.text).not.toContain('stays at')
  expect(outcome?.text).toContain('Send this to a\'s unit')
  expect(outcome?.text).toContain(`b@${tipB} was not merged: call merge_child for it again`)
  expect(live.graph?.refs.par).toBe('p1')
})

for (const [name, parentWorktree, handOver] of [
  ['no worktree holds the parent', null, `git switch par && git merge --no-ff -m "Merge branch 'a' into par" ${tipA} && git merge --no-ff -m "Merge branch 'b' into par" ${tipB}`],
  ['the parent\'s worktree has uncommitted changes', { branch: 'par', isDirty: true },
    `git -C /par merge --no-ff -m "Merge branch 'a' into par" ${tipA} && git -C /par merge --no-ff -m "Merge branch 'b' into par" ${tipB}`],
] as const) {
  // contract: a stack the mod cannot merge hands the user one valid merge command per child, in stack order, each merging the commit the call bound.
  test(`children stacked in one call when ${name} are handed over as one merge per child, in stack order`, async ($, on) => {
    const { live, options } = twoChildren()
    const others = Object.fromEntries(Object.entries(live.worktrees ?? {}).filter(([path]) => path !== '/par'))
    live.worktrees = parentWorktree ? { ...others, '/par': parentWorktree } : others
    const world = createWorld(on, live, options)
    await seedTwoChildren(world)
    const merged = await mergeThroughGate($, world, { children: bothChildren })
    expect(merged.isError).toBe(true)
    expect(merged.text).toContain(`merging it is the user's: ${handOver}. Run it as one line: a conflict stops it at that child, and the children after it are not merged.`)
    expect(live.graph?.refs.par).toBe('p1')
  })
}

for (const [name, input] of [
  ['both child and children', { child: 'a', tip: tipA, children: [{ branch: 'b', tip: tipB }] }],
  ['neither child nor children', {}],
  ['a repeated child', { children: [{ branch: 'a', tip: tipA }, { branch: 'a', tip: tipA }] }],
  ['more than three children', { children: [...bothChildren, { branch: 'c', tip: tipA }, { branch: 'd', tip: tipB }] }],
  ['no children', { children: [] }],
] as const) {
  // contract: a malformed batch gets merge_child's usage from the handler before dispatch, so no read the merge makes can answer it
  test(`merge_child with ${name} is refused with its usage before dispatch and no ref moves`, async ($, on) => {
    const { live, options } = twoChildren()
    const world = createWorld(on, live, options)
    await seedTwoChildren(world)
    const merged = await mergeThroughGate($, world, input)
    expect(merged).toEqual({ text: usage, isError: true })
    expect(live.graph?.refs.par).toBe('p1')
  })
}

test('a session that is not the coordinator cannot merge a child', async ($, on) => {
  const live = delegationCheckout()
  const world = createWorld(on, live, { session: noFlow })
  await seedDelegatedChild(world)
  expect((await mergeThroughGate($, world, { child: 'a', tip: tipA })).text).toContain('only a coordinator merges a child into its parent')
  expect(live.graph?.refs.par).toBe('p1')
})

for (const [name, issue] of [['child', 2], ['unit-branch parent', 1]] as const) {
  // contract: merge_child refuses a child whose unit a retirement marks, or whose unit-branch parent's unit it marks, before any merge or gate is queued
  test(`a ${name} whose unit a retirement marks is refused before any merge or gate, and the parent stays`, async ($, on) => {
    const live = gatedCheckout()
    const world = createWorld(on, live, { session: coordinator, ...gateOptions })
    await seedSpawnedChild(world)
    markRetiring(world, issue)
    const before = live.graph?.refs.par
    expect(await callModTool($, 'merge_child', { child: 'a', tip: tipA }))
      .toEqual({ text: expect.stringContaining(`#${issue}'s unit is being retired (retirement ${retiredStamp} is unfinished`), isError: true })
    expect(live.graph?.refs.par).toBe(before)
    expect(readGateFile(world)).toBeUndefined()
  })
}

for (const [name, change, words] of missingLifetimes) {
  // contract: merge_child refuses a child with no spawn record or no mail epoch, or a declared parent with no spawn record or no mail epoch, before any merge or gate is queued
  test(`${name} is refused before any merge or gate, and the parent stays`, async ($, on) => {
    const live = gatedCheckout()
    const world = createWorld(on, live, { session: coordinator, ...gateOptions })
    await seedSpawnedChild(world)
    change(world)
    const before = live.graph?.refs.par
    const outcome = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
    expect(outcome).toEqual({ text: expect.stringContaining(words), isError: true })
    expect(outcome.text).toContain('nothing was merged and no ref moved')
    expect(live.graph?.refs.par).toBe(before)
    expect(readGateFile(world)).toBeUndefined()
  })
}

for (const [name, change, words] of [
  ['marked by a retirement', (world: World) => { markRetiring(world, 11) }, `#11's unit is being retired (retirement ${retiredStamp} is unfinished`],
  ['with no spawn record', (world: World) => { world.files.delete(`${records}/spawn/11.json`) }, '#11 has no spawn record'],
] as const) {
  // contract: merge_child binds a parent unit that declares a sub-issue of a scope issue like any declared parent: one a retirement marks, or one with no spawn record, is refused before any gate
  test(`a parent declaring a scope issue's sub-issue ${name} is refused before any merge or gate`, async ($, on) => {
    const { live, world } = await arrangeSubIssueParent(on)
    change(world)
    const outcome = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
    expect(outcome).toEqual({ text: expect.stringContaining(words), isError: true })
    expect(outcome.text).toContain('nothing was merged and no ref moved')
    expect(live.graph?.refs.par).toBe('p1')
    expect(readGateFile(world)).toBeUndefined()
  })
}

// contract: a child unit spawned for any one of its declared issues binds to that issue's lifetime, whatever its position in the sorted declaration
test('a child spawned for its second declared issue is merged', async ($, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, parents: { 2: 1, 21: 2 } })
  await world.ready
  await seedUnit(world, 'child', { branch: 'a', issues: [2, 21] }, { skips: coveredSkips(), base: 'p1', baseBranch: 'par' })
  await seedUnit(world, 'parent', { branch: 'par', issues: [1] }, { skips: coveredSkips() })
  markSpawned(world, [21], 'child')
  markSpawned(world, [1], 'parent')
  world.files.set(scopeFile('sid'), buildScope('sid', [1, 2]))
  for (const sha of ['a1', tipA]) world.files.set(delegatedFile(sha), JSON.stringify({ v: 1, key: sha, sha, branch: 'a' }))
  expect((await mergeThroughGate($, world, { child: 'a', tip: tipA })).text).toContain(`Merged a into par (merge ${mergeA}), recorded as delegated`)
  expect(live.graph?.refs.par).toBe(mergeA)
})

// contract: a child unit whose declared issue's spawn record names a session of another unit is refused before any gate as no known pair, naming that session
test('a child whose declared issue\'s spawn record names another session is refused before any merge or gate', async ($, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, parents: { 2: 1, 21: 2 } })
  await world.ready
  await seedUnit(world, 'child', { branch: 'a', issues: [2, 21] }, { skips: coveredSkips(), base: 'p1', baseBranch: 'par' })
  await seedUnit(world, 'parent', { branch: 'par', issues: [1] }, { skips: coveredSkips() })
  await seedUnit(world, 'other', { branch: 'b', issues: [21] }, { skips: coveredSkips() })
  markSpawned(world, [21], 'other')
  markSpawned(world, [1], 'parent')
  world.files.set(scopeFile('sid'), buildScope('sid', [1, 2]))
  for (const sha of ['a1', tipA]) world.files.set(delegatedFile(sha), JSON.stringify({ v: 1, key: sha, sha, branch: 'a' }))
  const outcome = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('a → par is no delegated child/parent pair the mod knows: #21\'s spawned unit session other')
  expect(live.graph?.refs.par).toBe('p1')
  expect(readGateFile(world)).toBeUndefined()
})

// contract: a session whose unit entry belongs to an earlier declaration of the same unit never owns the unit's current lifetime, so its spawn record cannot authorize a merge of the newly declared generation
test('a child whose spawn record names a session of an earlier declaration of its unit is refused before any merge or gate', async ($, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions })
  await world.ready
  const identity = { branch: 'a', issues: [2] }
  await seedUnit(world, 'child', identity, { skips: coveredSkips(), base: 'p1', baseBranch: 'par', generation: 'old' })
  await seedUnit(world, 'redeclared', identity, { skips: coveredSkips(), base: 'p1', baseBranch: 'par', generation: 'new' })
  world.files.set(await declarationFile(identity), JSON.stringify({ v: 1, identity, flow: 'small-feature', generation: 'new' }))
  await seedUnit(world, 'parent', { branch: 'par', issues: [1] }, { skips: coveredSkips() })
  markSpawned(world, [2], 'child')
  markSpawned(world, [1], 'parent')
  world.files.set(scopeFile('sid'), buildScope('sid', [1, 2]))
  for (const sha of ['a1', tipA]) world.files.set(delegatedFile(sha), JSON.stringify({ v: 1, key: sha, sha, branch: 'a' }))
  const outcome = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  expect(outcome).toEqual({ text: expect.stringContaining('#2 has no spawn record naming its unit\'s session'), isError: true })
  expect(live.graph?.refs.par).toBe('p1')
  expect(readGateFile(world)).toBeUndefined()
})
