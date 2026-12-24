import { expect } from 'claude-code/testing'

import { coordinator } from '../support/builders'
import { advancePar, bothChildren, mergeA, mergeB, markRetiring, dropEpoch, arrangeSubIssueParent } from '../support/child-merge'
import { mergeThroughGate, readGateFile, driveKitGate } from '../support/gates'
import { test } from '../support/kit'
import { callModTool } from '../support/helpers'
import { startNewLifetime } from '../support/mail'
import { coveredSkips, delegationCheckout, gatedCheckout, gateOptions, readDelegated, seedDelegatedChild, seedTwoChildren, seedUnit, tipA, tipB,
  twoChildren, seedSpawnedChild } from '../support/parallel-worktrees'
import type { TwoChildren } from '../support/parallel-worktrees'
import { buildScope, createTestPort, createWorld, declarationFile, delegatedFile, markSpawned, records, scopeFile } from '../support/world'
import type { Checkout, World } from '../support/world'
import { mergeChildren } from '../../hooks/core/child-merge'

/** Each change to a unit lifetime a merge judged, landing right before the parent's move: its name and how a test makes it. */
const lifetimeChanges: [string, (world: World) => void][] = [
  ['the child\'s retiring mark', world => { markRetiring(world, 2) }], ['the parent unit\'s retiring mark', world => { markRetiring(world, 1) }],
  ['the child\'s retirement and respawn', world => { startNewLifetime(world, 2) }], ['the parent unit\'s retirement and respawn', world => { startNewLifetime(world, 1) }],
  ['the child\'s spawn record removed', world => { world.files.delete(`${records}/spawn/2.json`) }], ['the child\'s mail epoch dropped', world => { dropEpoch(world, 2) }],
  ['the parent unit\'s mail epoch dropped', world => { dropEpoch(world, 1) }],
]

/** A commit cut from `c0` that child `a`'s history never reaches. */
const strayBase = `x1${'0'.repeat(38)}`

/** The full SHA child `c`'s tip carries, a third child cut from `par` at `p1`. */
const tipC = `c1${'0'.repeat(38)}`

/** The merge commit of child `c` the modelled merge names after its tip. */
const mergeC = `merge-${tipC}`

/** Children `a`, `b` and `c`, stacked in that order, each at its tip. */
const threeTips = [...bothChildren, { branch: 'c', tip: tipC }]

/**
 * Fails the compare-and-set of `par` with a lock error, optionally moving `par` first; optionally it fails every ref listing after the failure.
 * @param live - The checkout.
 * @param moveTo - The commit `par` is moved to before the failure, if any.
 * @param isUnreadable - Whether the read-back of the tips fails.
 * @returns The world's failRun option.
 */
const failFinalMove = (live: Checkout, moveTo?: string, isUnreadable = false) => {
  const state = { isFailed: false }
  return (argv: string[]) => {
    if (argv.includes('update-ref') && argv.includes('refs/heads/par')) {
      state.isFailed = true
      if (moveTo) live.graph = { ...live.graph!, refs: { ...live.graph!.refs, par: moveTo } }
      return { exitCode: 1, stderr: 'fatal: cannot lock ref \'refs/heads/par\'' }
    }
    return isUnreadable && state.isFailed && argv.includes('for-each-ref') ? { exitCode: 128, stderr: 'fatal: unreadable refs' } : undefined
  }
}

// contract: the command that brings a parent worktree along quotes its path, so a path with a space still runs
test('a parent worktree whose path holds a space is handed a quoted command to follow the moved parent', async ($, on) => {
  const live = gatedCheckout()
  live.worktrees = { ...Object.fromEntries(Object.entries(live.worktrees ?? {}).filter(([path]) => path !== '/par')), '/work/parent tree': { branch: 'par' } }
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, failRun: argv =>
    argv.includes('read-tree') ? { exitCode: 128, stderr: 'fatal: cannot merge' } : undefined })
  await seedDelegatedChild(world)
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.text).toContain('check with git -C \'/work/parent tree\' status, and once nothing there is anyone\'s own work, '
    + `bring it along with git -C '/work/parent tree' reset --hard ${mergeA}.`)
  expect(merged.text).not.toContain('git -C /work/parent tree')
})

// contract: a failed compare-and-set whose parent cannot be read back is unknown and names no tip it did not read
test('a parent move that fails and whose parent cannot be read back is unknown', async ($, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, failRun: failFinalMove(live, undefined, true) })
  await seedDelegatedChild(world)
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.text).toContain(`git update-ref refs/heads/par ${mergeA} p1 failed (exit 1: fatal: cannot lock ref 'refs/heads/par'), `
    + 'and par\'s tip could not be read back, so whether a was merged is unknown')
  expect(merged.text).toContain('check git log -1 par and plan')
})

// contract: a compare-and-set that exits nonzero with the parent read back at its old tip is unknown, naming git's error, since a nonzero exit may follow a landed write
test('a parent move that exits nonzero with the parent read back unchanged is unknown, naming git\'s error', async ($, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, failRun: failFinalMove(live) })
  await seedDelegatedChild(world)
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.isError).toBe(true)
  expect(merged.text).toContain(`git update-ref refs/heads/par ${mergeA} p1 failed (exit 1: fatal: cannot lock ref 'refs/heads/par'), and par now points at p1, `
    + 'which proves nothing about the write, so whether a was merged is unknown')
  expect(merged.text).not.toContain('nothing was merged')
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: regression: a compare-and-set that lands and then exits nonzero, its parent restored by another writer before the read-back, is unknown, never "nothing was merged"
test('a parent move that lands, exits nonzero and is restored before the read-back is unknown', async ($, on) => {
  const live = gatedCheckout()
  const state = { isLanded: false }
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, failRun: argv => {
    if (argv.includes('update-ref') && argv.includes('refs/heads/par')) {
      state.isLanded = true
      live.graph = { ...live.graph!, refs: { ...live.graph!.refs, par: mergeA } }
      return { exitCode: 1, stderr: 'error: cannot update the ref \'HEAD\'' }
    }
    if (state.isLanded && argv.includes('for-each-ref')) {
      state.isLanded = false
      live.graph = { ...live.graph!, refs: { ...live.graph!.refs, par: 'p1' } }
    }
    return undefined
  } })
  await seedDelegatedChild(world)
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.isError).toBe(true)
  expect(merged.text).toContain('and par now points at p1, which proves nothing about the write, so whether a was merged is unknown')
  expect(merged.text).not.toContain('nothing was merged')
})

// contract: a compare-and-set that exits nonzero on a tree whose gate pass is already recorded is unknown when the parent reads back at its old tip
test('a parent move that fails after a recorded gate pass is unknown', async ($, on) => {
  const live = gatedCheckout(advancePar({ 'src/par.ts': 'p3' }))
  const failing = { isOn: false }
  const failRun = failFinalMove(live)
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, failRun: argv => failing.isOn ? failRun(argv) : undefined })
  await seedDelegatedChild(world)
  expect((await mergeThroughGate($, world, { child: 'a', tip: tipA })).isError).toBe(false)
  live.graph = { ...live.graph!, refs: { ...live.graph!.refs, par: 'p3' } }
  failing.isOn = true
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.text).toContain(`git update-ref refs/heads/par ${mergeA} p3 failed (exit 1: fatal: cannot lock ref 'refs/heads/par'), and par now points at p3, `
    + 'which proves nothing about the write, so whether a was merged is unknown')
})

// contract: a compare-and-set that exits nonzero with the parent at the verified commit is a stop that records the merge as delegated
test('a parent move that exits nonzero with the parent at the verified commit is recorded as delegated and stopped', async ($, on) => {
  const live = gatedCheckout(advancePar({ 'src/par.ts': 'p3' }))
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, failRun: failFinalMove(live, mergeA) })
  await seedDelegatedChild(world)
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.text).toContain(`merge_child stopped: a was merged into par at ${mergeA} (the verified commit) and recorded as delegated, `
    + 'but git update-ref exited 1 (fatal: cannot lock ref \'refs/heads/par\'); check with git log -1 par.')
  expect(readDelegated(world)).toContainEqual(expect.objectContaining({ sha: mergeA, branch: 'par' }))
})

// contract: a compare-and-set that exits nonzero with the parent at the verified commit names a record write that failed
test('a parent move that exits nonzero with the parent at the verified commit names a failed record write', async ($, on) => {
  const live = gatedCheckout(advancePar({ 'src/par.ts': 'p3' }))
  const failMove = failFinalMove(live, mergeA)
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, failRun: argv =>
    argv[0] === 'mv' && (argv.at(-1) ?? '').includes('/delegated/') && live.graph?.refs.par === mergeA ? { exitCode: 1, stderr: 'disk full' } : failMove(argv) })
  await seedDelegatedChild(world)
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.text).toContain(`merge_child stopped: a was merged into par at ${mergeA} (the verified commit), but git update-ref exited 1 `
    + '(fatal: cannot lock ref \'refs/heads/par\') and the merge is not recorded as delegated (its record was not written (disk full)) — tell the user.')
  expect(readDelegated(world)).not.toContainEqual(expect.objectContaining({ sha: mergeA }))
})

// contract: merge_child refuses a child whose tip does not descend from its recorded base, naming the base and the tip, and moves no ref
test('a child whose tip does not descend from its recorded base is refused, naming both, and nothing is merged', async ($, on) => {
  const live = gatedCheckout(git => ({ ...git, commits: { ...git.commits, [strayBase]: { parents: ['c0'], files: {} } } }))
  const world = createWorld(on, live, { session: coordinator, ...gateOptions })
  await seedDelegatedChild(world)
  await seedUnit(world, 'child', { branch: 'a', issues: [2] }, { skips: coveredSkips(), base: strayBase, baseBranch: 'par' })
  const refused = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(refused.isError).toBe(true)
  expect(refused.text).toContain(`a's tip ${tipA} does not descend from its recorded base ${strayBase}`)
  expect(refused.text).toContain('nothing was merged')
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: merge_child refuses a child whose ancestry read fails as unreadable, naming the read, and moves no ref
test('a child whose ancestry cannot be read is refused as unreadable, naming the read, and nothing is merged', async ($, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, failRun: argv =>
    argv.join(' ').endsWith(`merge-base --is-ancestor p1 ${tipA}`) ? { exitCode: 128, stderr: 'fatal: bad object p1' } : undefined })
  await seedDelegatedChild(world)
  const refused = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(refused.isError).toBe(true)
  expect(refused.text).toContain(`merge_child refused: whether p1 is in ${tipA}'s history is unreadable: fatal: bad object p1`)
  expect(refused.text).toContain(`git merge-base --is-ancestor p1 ${tipA}`)
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a single child whose tip is a fast-forward of its parent lands as a merge commit whose second parent is the child's tip
test('a child that is a fast-forward of its parent lands as a merge commit whose second parent is its tip', async ($, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions })
  await seedDelegatedChild(world)
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.isError).toBe(false)
  expect(live.graph?.refs.par).toBe(mergeA)
  expect(live.graph?.commits[mergeA]?.parents).toEqual(['p1', tipA])
})

/**
 * Builds the two-children workflow with a third finished child, `c` (issue 4, cut from `par` at `p1`), in its own worktree.
 * @param redAt - The commits whose tree fails the gate's command.
 * @returns The checkout and the world options.
 */
function threeChildren(redAt: string[] = []): TwoChildren {
  const { live, options } = twoChildren(redAt)
  const graph = live.graph!
  live.graph = { ...graph, commits: { ...graph.commits, [tipC]: { parents: ['p1'], files: { ...graph.commits.p1!.files, 'src/c.ts': 'c1' } } },
    refs: { ...graph.refs, c: tipC }, created: { ...graph.created, c: 'par' } }
  live.worktrees = { ...live.worktrees, '/c': { branch: 'c' } }
  return { live, options }
}

/**
 * Seeds all three children of the three-children workflow as finished delegated units in this coordinator's scope.
 * @param world - The world.
 */
async function seedThreeChildren(world: World): Promise<void> {
  await seedTwoChildren(world)
  await seedUnit(world, 'child-c', { branch: 'c', issues: [4] }, { skips: coveredSkips(), base: 'p1', baseBranch: 'par' })
  markSpawned(world, [4], 'child-c')
  world.nativeParents[4] = 1
  world.files.set(scopeFile('sid'), buildScope('sid', [1, 2, 3, 4]))
  world.files.set(delegatedFile(tipC), JSON.stringify({ v: 1, key: tipC, sha: tipC, branch: 'c' }))
}

// contract: a stack of three children lands as three merge commits, each onto the one below it
test('a stack of three children lands as three merge commits', async ($, on) => {
  const { live, options } = threeChildren()
  const world = createWorld(on, live, options)
  await seedThreeChildren(world)
  const merged = await mergeThroughGate($, world, { children: threeTips })
  expect(merged.isError).toBe(false)
  expect(live.graph?.refs.par).toBe(mergeC)
  expect(live.graph?.commits[mergeA]?.parents).toEqual(['p1', tipA])
  expect(live.graph?.commits[mergeB]?.parents).toEqual([mergeA, tipB])
  expect(live.graph?.commits[mergeC]?.parents).toEqual([mergeB, tipC])
})

// contract: a red stack of three is bisected by prefix and the parent moves to the longest green prefix of merge commits
test('a stack of three red at its top moves the parent to the merge commit of the longest green prefix', async ($, on) => {
  const { live, options } = threeChildren([mergeC])
  const world = createWorld(on, live, options)
  await seedThreeChildren(world)
  const merged = await mergeThroughGate($, world, { children: threeTips })
  expect(merged.isError).toBe(false)
  expect(merged.text).toContain('Bisected: Verify passed with the children before c and failed once it was added')
  expect(live.graph?.refs.par).toBe(mergeB)
  expect(live.graph?.commits[mergeB]?.parents).toEqual([mergeA, tipB])
})

// contract: after a gated merge the answer keeps the gate's result and no longer asks for the merge it reports
test('the answer of a gated merge keeps the gate\'s result and asks for no merge of the child it merged', async ($, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions })
  await seedDelegatedChild(world)
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.text).toContain(`Merged a into par (merge ${mergeA}), recorded as delegated`)
  expect(merged.text).toContain('The last gate for par ended: ')
  expect(merged.text).toContain('Gate passed on tree ')
  expect(merged.text).not.toContain('call merge_child with')
})

// contract: a call that finds the gated child integrated keeps the gate's result and no longer asks for its merge
test('a call that finds the gated child integrated asks for no merge of it', async ($, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions })
  await seedDelegatedChild(world)
  expect((await callModTool($, 'merge_child', { child: 'a', tip: tipA })).text).toContain('gate queued for par')
  expect((await driveKitGate($, world))?.outcome?.end).toBe('pass')
  live.graph = { ...live.graph!, refs: { ...live.graph!.refs, par: tipA } }
  const again = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  expect(again.text).toContain('a is already integrated into par.')
  expect(again.text).toContain('Gate passed on tree ')
  expect(again.text).not.toContain('call merge_child with')
})

// contract: after the green prefix of a red stack is merged, the answer asks for no merge of it and keeps what the children left still need
test('the answer that merged a green prefix asks only for what the children left need', async ($, on) => {
  const { live, options } = threeChildren([mergeB, mergeC])
  const world = createWorld(on, live, options)
  await seedThreeChildren(world)
  const merged = await mergeThroughGate($, world, { children: threeTips })
  expect(merged.text).toContain(`Merged a into par (merge ${mergeA}), recorded as delegated`)
  expect(merged.text).toContain('Gate passed on the green prefix')
  expect(merged.text).toContain('Send this to b\'s unit')
  expect(merged.text).toContain(`c@${tipC} was not merged: call merge_child for it again.`)
  expect(merged.text).not.toContain('call merge_child with')
})

// contract: a call that finds the gated child integrated and queues a gate for another child asks for no merge of the integrated one
test('a call that queues a gate for one child asks for no merge of the gated child it finds integrated', async ($, on) => {
  const { live, options } = twoChildren()
  const world = createWorld(on, live, options)
  await seedTwoChildren(world)
  expect((await callModTool($, 'merge_child', { child: 'a', tip: tipA })).text).toContain('gate queued for par')
  expect((await driveKitGate($, world))?.outcome?.end).toBe('pass')
  live.graph = { ...live.graph!, refs: { ...live.graph!.refs, par: tipA } }
  const again = await callModTool($, 'merge_child', { children: bothChildren })
  expect(again.text).toContain('a is already integrated into par.')
  expect(again.text).toContain(`gate queued for par: b@${tipB}`)
  expect(again.text).toContain('Gate passed on tree ')
  expect(again.text).not.toContain('call merge_child with')
})

// contract: a move whose outcome is unknown merged nothing it can name, so the answer keeps the gate's request
test('an answer that cannot tell whether the child was merged keeps the gate\'s request to merge it', async ($, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, failRun: failFinalMove(live) })
  await seedDelegatedChild(world)
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.text).toContain('so whether a was merged is unknown')
  expect(merged.text).toContain(`Gate passed on tree tree:.claude: call merge_child with a@${tipA} to merge.`)
})

// contract: a merge whose record's name, the merge commit and its encoded parent branch, is longer than a file name may be is a stop naming that cause
test('a merge into a parent whose name does not fit a record\'s file name is a stop naming the name', async ($, on) => {
  const parent = `feat/${'x'.repeat(220)}`
  const live = JSON.parse(JSON.stringify(gatedCheckout()).replaceAll('"par"', JSON.stringify(parent))) as Checkout
  const world = createWorld(on, live, { session: coordinator, ...gateOptions })
  await seedDelegatedChild(world)
  await seedUnit(world, 'child', { branch: 'a', issues: [2] }, { skips: coveredSkips(), base: 'p1', baseBranch: parent })
  await seedUnit(world, 'parent', { branch: parent, issues: [1] }, { skips: coveredSkips() })
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(live.graph?.refs[parent]).toBe(mergeA)
  expect(merged.text).toContain(`merge_child stopped: a was merged into ${parent} at ${mergeA}, but the name ${parent} is too long for a record's file name, so it is not recorded as delegated`)
})

// contract: a parent moved by someone else during the gate is never moved by the recall: the recall rebuilds the stack on the new tip and queues a new gate on its tree
test('a parent moved by someone else during the gate is left where it moved, and the recall queues a gate on the new tree', async ($, on) => {
  const live = gatedCheckout(advancePar({ 'src/par.ts': 'p3' }))
  const moveTip = () => { live.graph = { ...live.graph!, commits: { ...live.graph!.commits, p4: { parents: ['p3'], files: { ...live.graph!.commits.p3!.files, 'src/other.ts': 'p4' } } }, refs: { ...live.graph!.refs, par: 'p4' } } }
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, afterSpawn: moveTip })
  await seedDelegatedChild(world)
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.isError).toBe(false)
  expect(merged.text).toContain(`gate queued for par: a@${tipA}`)
  expect(readGateFile(world)?.parentTip).toBe('p4')
  expect(live.graph?.refs.par).toBe('p4')
})

// contract: a parent worktree switched to another branch during the gate leaves that other branch untouched
test('a parent worktree switched to another branch during the gate leaves that branch untouched', async ($, on) => {
  const live = gatedCheckout(git => ({ ...git, refs: { ...git.refs, other: 'p1' } }))
  const switchBranch = () => { live.worktrees = { ...live.worktrees, '/par': { branch: 'other' } } }
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, afterSpawn: switchBranch })
  await seedDelegatedChild(world)
  await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(live.graph?.refs.other).toBe('p1')
})

// contract: a child whose declaration names another base branch than its reflog's origin is refused with the recreate remedy, and no ref moves
test('a child whose declaration names another unit\'s branch as its base branch is told to recreate it, and nothing is merged', async ($, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, parents: { 2: 1 } })
  await seedDelegatedChild(world)
  await seedUnit(world, 'child', { branch: 'a', issues: [2] }, { skips: coveredSkips(), base: 'p1', baseBranch: 'fix/9-blocker' })
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.isError).toBe(true)
  expect(merged.text).toContain('#2\'s declaration says its unit was cut from fix/9-blocker, but its reflog (`git reflog show a | tail -1`) says par; '
    + 'recreate the branch from par with an explicit start point')
  expect(merged.text).toContain('nothing was merged and no ref moved')
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a parent worktree dirtied while the gate runs refuses the recall, and no ref moves
test('a parent worktree dirtied during the gate refuses the move, and the parent stays where it was', async ($, on) => {
  const live = gatedCheckout()
  const dirty = () => { live.worktrees = { ...live.worktrees, '/par': { branch: 'par', isDirty: true } } }
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, afterSpawn: dirty })
  await seedDelegatedChild(world)
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.isError).toBe(true)
  expect(merged.text).toContain('/par has uncommitted changes; merging it is the user\'s')
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a parent worktree whose files cannot follow the moved parent is a stop naming the ref, its old and new commits and the command that brings the worktree along
test('a parent worktree that cannot follow the moved parent is a stop naming the ref, both commits and the command', async ($, on) => {
  const live = gatedCheckout(advancePar({ 'src/par.ts': 'p3' }))
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, failRun: argv =>
    argv.includes('read-tree') ? { exitCode: 128, stderr: 'fatal: Entry \'src/par.ts\' not uptodate. Cannot merge.' } : undefined })
  await seedDelegatedChild(world)
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.text).toContain(`merge_child stopped: `)
  expect(merged.text).toContain(`refs/heads/par moved from p3 to ${mergeA}, but /par's files were not brought along`)
  expect(merged.text).toContain(`git -C /par reset --hard ${mergeA}`)
  expect(live.graph?.refs.par).toBe(mergeA)
})

// contract: merge_child's no-branch refusal lists the delegated units' resolved branches and names each scope issue whose unit branch is unresolved, with the reason
test('a missing child is refused listing the resolved unit branches and naming each unresolved issue', async ($, on) => {
  const live = delegationCheckout(git => ({ ...git, refs: { ...git.refs, 'fix/2-the-child': 'a2', '9-a': 'p1', 'fix/9-b': 'p1' } }))
  const world = createWorld(on, live, { session: coordinator })
  await seedDelegatedChild(world, [1, 2, 9])
  world.files.delete(`${records}/spawn/2.json`)
  const merged = await mergeThroughGate($, world, { child: 'fix/2-the-chld', tip: tipA })
  expect(merged.isError).toBe(true)
  // why: with no spawn record, issue 2's unit branch is the branch its declaration names, whatever that branch is named.
  expect(merged.text).toContain('the delegated units\' branches are: par, a; ')
  expect(merged.text).toContain("#9's unit branch is unresolved (#9's unit branch is ambiguous: no spawn record or declaration names it, and 9-a, fix/9-b all match */9-*")
})

// contract: a stale branch named for an in-scope parent issue whose spawned unit declares another branch is not taken as that issue's unit branch, so no merge into it is allowed
test('a child cut from a stale branch of a spawned in-scope parent issue is no delegated pair, and nothing is merged', async ($, on) => {
  const round = 'chore/1-round'
  const stale = 'chore/1-a-stale'
  const live = gatedCheckout(git => ({ ...git, refs: { ...git.refs, [round]: 'p1', [stale]: 'p1' }, created: { a: stale } }))
  live.worktrees = { '/repo': { branch: 'main' }, '/round': { branch: round }, '/a': { branch: 'a' } }
  const world = createWorld(on, live, { session: coordinator, ...gateOptions })
  await world.ready
  await seedUnit(world, 'child', { branch: 'a', issues: [2] }, { skips: coveredSkips(), base: 'p1', baseBranch: stale })
  await seedUnit(world, 'parent', { branch: round, issues: [1] })
  markSpawned(world, [1], 'parent')
  world.files.set(scopeFile('sid'), buildScope('sid', [1, 2]))
  for (const sha of ['a1', tipA]) world.files.set(delegatedFile(sha), JSON.stringify({ v: 1, key: sha, sha, branch: 'a' }))
  expect(await mergeThroughGate($, world, { child: 'a', tip: tipA })).toEqual({ text: expect.stringContaining(`a → ${stale} is no delegated child/parent pair the mod knows`), isError: true })
  expect(live.graph?.refs[stale]).toBe('p1')
})

// contract: when a scope issue's unit branch cannot be resolved and nothing else covers the parent, merge_child refuses naming the read whatever the parent's name, and no ref moves
test('a child whose parent issue\'s unit branch is unreadable is refused naming the read, even for a parent named for no issue, and no ref moves', async ($, on) => {
  const round = 'round'
  const live = gatedCheckout(git => ({ ...git, refs: { ...git.refs, [round]: 'p1' }, created: { a: round } }))
  live.worktrees = { '/repo': { branch: 'main' }, '/round': { branch: round }, '/a': { branch: 'a' } }
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, failRead: path => path === `${records}/spawn/1.json` })
  await world.ready
  await seedUnit(world, 'child', { branch: 'a', issues: [2] }, { skips: coveredSkips(), base: 'p1', baseBranch: round })
  markSpawned(world, [1], 'parent')
  world.files.set(scopeFile('sid'), buildScope('sid', [1, 2]))
  for (const sha of ['a1', tipA]) world.files.set(delegatedFile(sha), JSON.stringify({ v: 1, key: sha, sha, branch: 'a' }))
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged).toEqual({ text: expect.stringContaining(`whether a → ${round} is a delegated child/parent pair is unknown, as a scope issue's unit branch is unresolved (#1: the spawn record ${records}/spawn/1.json is unreadable`), isError: true })
  expect(merged.text).toContain('Nothing was merged and no ref moved')
  expect(live.graph?.refs[round]).toBe('p1')
})

// contract: one merge_child call reads the scope once and resolves each scope issue's unit branch once, and every child of the stack is judged against that one reading
test('a stack of two children reads the scope once and resolves each scope issue\'s unit branch once for the whole call', async (_$, on) => {
  const { live, options } = twoChildren()
  const reads: string[] = []
  const world = createWorld(on, live, { ...options, failRead: path => { reads.push(path); return false } })
  await seedTwoChildren(world)
  for (const [issue, session] of [[1, 'parent'], [2, 'child'], [3, 'child-b']] as const) markSpawned(world, [issue], session)
  reads.length = 0
  expect(await mergeChildren(createTestPort(world), bothChildren, new AbortController().signal)).toEqual({ isOk: true, value: expect.stringContaining('gate queued for par') })
  expect(reads.filter(path => path === scopeFile('sid'))).toHaveLength(1)
  for (const issue of [1, 2, 3]) expect(reads.filter(path => path === `${records}/spawn/${issue}.json`)).toHaveLength(1)
})

// contract: a parent unit declaring a scope issue's sub-issue whose retiring mark lands right before the parent's compare-and-set leaves the parent at its tip
test('a parent declaring a scope issue\'s sub-issue marked right before the parent\'s move leaves the parent at its tip', async ($, on) => {
  const fault = { isArmed: false }
  const holder: { world?: World } = {}
  const { live, world } = await arrangeSubIssueParent(on, argv => {
    if (!fault.isArmed || !holder.world || argv[0] !== 'mkdir' || !argv.includes(`${records}/locks`)) return
    fault.isArmed = false
    markRetiring(holder.world, 11)
  })
  holder.world = world
  expect((await callModTool($, 'merge_child', { child: 'a', tip: tipA })).text).toContain('gate queued for par')
  await driveKitGate($, world)
  fault.isArmed = true
  const moved = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  expect(fault.isArmed).toBe(false)
  expect(moved).toEqual({ text: expect.stringContaining('so nothing was merged and par stays at p1'), isError: true })
  expect(live.graph?.refs.par).toBe('p1')
})

for (const fault of ['rejects', 'dies'] as const) {
  // contract: a parent compare-and-set that lands but whose call rejects, or that lands while the spawn lock's holder dies, is judged by the parent read back: the merge stands and is named, never "nothing was merged"
  test(`a parent move that lands while ${fault === 'rejects' ? 'its call rejects' : 'the lock\'s holder dies'} is read back as merged`, async ($, on) => {
    const fire = { isArmed: false }
    const holder: { world?: World } = {}
    const live = gatedCheckout()
    const world = createWorld(on, live, { session: coordinator, ...gateOptions, beforeRun: argv => {
      if (!fire.isArmed || !argv.includes('update-ref') || !argv.includes('refs/heads/par') || !live.graph) return
      fire.isArmed = false
      if (fault === 'dies') {
        holder.world?.hostLocks.kill(`${records}/locks/spawn`, 'sid')
        return
      }
      live.graph = { ...live.graph, refs: { ...live.graph.refs, par: mergeA } }
      throw new Error('the process call rejected')
    } })
    holder.world = world
    await seedSpawnedChild(world)
    expect((await callModTool($, 'merge_child', { child: 'a', tip: tipA })).text).toContain('gate queued for par')
    await driveKitGate($, world)
    fire.isArmed = true
    const moved = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
    expect(fire.isArmed).toBe(false)
    expect(moved).toEqual({ text: expect.stringContaining(`a was merged into par at ${mergeA}`), isError: true })
    expect(moved.text).not.toContain('nothing was merged')
    expect(live.graph?.refs.par).toBe(mergeA)
  })
}

for (const [name, change] of lifetimeChanges) {
  // contract: a unit lifetime that changes after merge_child judged it, by a retiring mark, a retirement and a respawn, or its spawn record or mail epoch gone, landing right before the parent's compare-and-set, leaves the parent at its tip
  test(`${name} landing right before the parent's move leaves the parent at its tip`, async ($, on) => {
    const fault = { isArmed: false }
    const holder: { world?: World } = {}
    const live = gatedCheckout()
    // why: the move takes the spawn lock, whose directory it makes first, so a change made there lands after every earlier read of the call.
    const world = createWorld(on, live, { session: coordinator, ...gateOptions, beforeRun: argv => {
      if (!fault.isArmed || !holder.world || argv[0] !== 'mkdir' || !argv.includes(`${records}/locks`)) return
      fault.isArmed = false
      change(holder.world)
    } })
    holder.world = world
    await seedSpawnedChild(world)
    const before = live.graph?.refs.par
    expect((await callModTool($, 'merge_child', { child: 'a', tip: tipA })).text).toContain('gate queued for par')
    await driveKitGate($, world)
    fault.isArmed = true
    const moved = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
    expect(fault.isArmed).toBe(false)
    expect(moved).toEqual({ text: expect.stringContaining(`so nothing was merged and par stays at ${before}`), isError: true })
    expect(live.graph?.refs.par).toBe(before)
  })
}

// contract: a child unit declared again under a new generation right before the parent's compare-and-set no longer owns the lifetime the merge bound, so the parent stays at its tip
test('a child unit declared again right before the parent\'s move leaves the parent at its tip', async ($, on) => {
  const fault = { isArmed: false }
  const holder: { world?: World } = {}
  const live = gatedCheckout()
  const identity = { branch: 'a', issues: [2] }
  const path = await declarationFile(identity)
  // why: the move takes the spawn lock, whose directory it makes first, so a change made there lands after every earlier read of the call.
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, beforeRun: argv => {
    if (!fault.isArmed || !holder.world || argv[0] !== 'mkdir' || !argv.includes(`${records}/locks`)) return
    fault.isArmed = false
    holder.world.files.set(path, JSON.stringify({ v: 1, identity, flow: 'small-feature', generation: 'redeclared' }))
  } })
  holder.world = world
  await seedSpawnedChild(world)
  expect((await callModTool($, 'merge_child', { child: 'a', tip: tipA })).text).toContain('gate queued for par')
  await driveKitGate($, world)
  fault.isArmed = true
  const moved = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  expect(fault.isArmed).toBe(false)
  expect(moved).toEqual({ text: expect.stringContaining('#2\'s unit was declared again since this call checked it, so nothing was merged and par stays at p1'), isError: true })
  expect(live.graph?.refs.par).toBe('p1')
})
