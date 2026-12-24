import { expect } from 'claude-code/testing'

import { coordinator } from '../support/builders'
import { bothChildren, mergeA, mergeB, usage } from '../support/child-merge'
import { callModTool, settleWhileClockRuns } from '../support/helpers'
import { driveKitGate, mergeThroughGate } from '../support/gates'
import { test } from '../support/kit'
import { coveredSkips, gatedCheckout, gateOptions, readDelegated, readObservedEndFile, seedDelegatedChild, seedGeneration, seedTwoChildren, seedUnit,
  tipA, tipB, twoChildren } from '../support/parallel-worktrees'
import { buildScope, createTestPort, createWorld, declarationFile, delegatedFile, listStrayRecords, markSpawned, records, scopeFile } from '../support/world'
import type { Checkout, Graph, Options, World } from '../support/world'
import { mergeChildren } from '../../hooks/core/child-merge'

/** The commit the reviewers' GO named on child `a`, one commit above `a2`. */
const goTip = `a3${'0'.repeat(38)}`

/** A commit child `a` made after the GO, on top of it. */
const laterTip = `a4${'0'.repeat(38)}`

/**
 * Moves child `a` past the GO: `goTip` above `a2`, then `laterTip` above it, the branch at `laterTip`.
 * @param git - The history before the call.
 * @returns The history with both commits.
 */
const commitAfterGo = (git: Graph): Graph => ({ ...git,
  commits: { ...git.commits, [goTip]: { parents: ['a2'], files: { 'src/par.ts': 'p1', 'src/a.ts': 'go' } },
    [laterTip]: { parents: [goTip], files: { 'src/par.ts': 'p1', 'src/a.ts': 'later' } } },
  refs: { ...git.refs, a: laterTip } })

/**
 * Builds the tip-differs refusal merge_child answers for a child whose branch moved.
 * @param child - The child branch.
 * @param live - The tip its branch holds.
 * @param given - The tip given.
 * @returns The refusal's text.
 */
const tipDiffers = (child: string, live: string, given: string): string => `merge_child refused: ${child}'s tip is ${live}, not the tip given, ${given}, `
  + `so nothing was merged and no ref moved. Check what changed with git log --oneline ${given}...${live} before calling merge_child with another tip.`

/**
 * Arranges a delegated decision-prose child `a` of issue 2, cut from `p1`, whose parent `par` is spawned, with the given refs moved.
 * @param on - The test's hooks.
 * @param refs - The refs to move.
 * @returns The live checkout.
 */
async function arrangeHeldProseChild(on: Parameters<typeof createWorld>[0], refs: Record<string, string>): Promise<Checkout> {
  const live = gatedCheckout(git => {
    const files = { ...git.commits.p1?.files, 'GLOSSARY.md': 'terms', 'docs/adr/0001-x.md': 'decision' }
    return { ...git, commits: { ...git.commits, a1: { parents: ['p1'], files }, a2: { parents: ['a1'], files } } }
  })
  live.graph = { ...live.graph!, refs: { ...live.graph!.refs, ...refs } }
  const world = createWorld(on, live, { session: coordinator, ...gateOptions })
  await world.ready
  await seedUnit(world, 'child', { branch: 'a', issues: [2] }, { skips: [{ step: 'triage', reason: 'covered' }], base: 'p1', baseBranch: 'par' }, 'fix')
  await seedUnit(world, 'parent', { branch: 'par', issues: [1] }, { skips: ['grill', 'spec', 'code', 'verify'].map(step => ({ step, reason: 'covered' })) })
  markSpawned(world, [1], 'parent')
  world.nativeParents[2] = 1
  world.files.set(scopeFile('sid'), buildScope('sid', [1, 2]))
  for (const sha of ['a1', tipA]) world.files.set(delegatedFile(sha), JSON.stringify({ v: 1, key: sha, sha, branch: 'a' }))
  return live
}

/**
 * Gives child `a`'s unit a lifetime, in its declaration and its session's mirror, so a slice read of it would cache its observed end,
 * and lets the writes the seeding started settle.
 * @param world - The world, seeded with the delegated child.
 */
async function giveLifetime(world: World): Promise<void> {
  await seedGeneration(world, { branch: 'a', issues: [2] }, 'child:a:1')
  const mirror = `${records}/s/child.json`
  const seeded = JSON.parse(world.files.get(mirror)!) as { units: object[] }
  world.files.set(mirror, JSON.stringify({ ...seeded, units: seeded.units.map(entry => ({ ...entry, generation: 'child:a:1' })) }))
  await world.clock.settle()
}

// contract: merge_child refuses a child whose branch is not at the tip given, before any Verify, ref write or record
test('a finished child that committed after the GO is refused for the GO\'s tip, naming both commits, and nothing moves', async ($, on) => {
  const live = gatedCheckout(commitAfterGo)
  const spawns = { count: 0 }
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, afterSpawn: () => { spawns.count += 1 } })
  await seedDelegatedChild(world)
  for (const sha of [goTip, laterTip]) world.files.set(delegatedFile(sha), JSON.stringify({ v: 1, key: sha, sha, branch: 'a' }))
  const merged = await mergeThroughGate($, world, { child: 'a', tip: goTip })
  expect(merged.isError).toBe(true)
  expect(merged.text).toContain(tipDiffers('a', laterTip, goTip))
  expect(live.graph?.refs.par).toBe('p1')
  expect(listStrayRecords(world)).toEqual([])
  expect(spawns.count).toBe(0)
  expect(readDelegated(world)).not.toContainEqual(expect.objectContaining({ branch: 'par' }))
})

// contract: a stack whose later child is not at its tip is refused whole: no earlier child merges and no gate runs
test('a stack whose second child moved is refused whole, the first child unmerged and no gate run', async ($, on) => {
  const { live, options } = twoChildren()
  const spawns = { count: 0 }
  const world = createWorld(on, live, { ...options, afterSpawn: () => { spawns.count += 1 } })
  await seedTwoChildren(world)
  const merged = await mergeThroughGate($, world, { children: [{ branch: 'a', tip: tipA }, { branch: 'b', tip: goTip }] })
  expect(merged.isError).toBe(true)
  expect(merged.text).toContain(tipDiffers('b', tipB, goTip))
  expect(live.graph?.refs.par).toBe('p1')
  expect(spawns.count).toBe(0)
  expect(listStrayRecords(world)).toEqual([])
})

for (const [name, input] of [
  ['a child without tip', { child: 'a' }],
  ['a children entry without tip', { children: [{ branch: 'a' }] }],
  ['an abbreviated tip', { child: 'a', tip: tipA.slice(0, 12) }],
  ['a branch name as tip', { child: 'a', tip: 'a' }],
  ['children as branch names', { children: ['a'] }],
] as const) {
  // contract: merge_child without a full 40-hex tip for every child is refused with its usage before any git read
  test(`merge_child with ${name} is refused with its usage before any git read`, async ($, on) => {
    const live = gatedCheckout()
    const world = createWorld(on, live, { session: coordinator, ...gateOptions })
    await seedDelegatedChild(world)
    const merged = await mergeThroughGate($, world, input)
    expect(merged).toEqual({ text: usage, isError: true })
    expect(live.graph?.refs.par).toBe('p1')
    expect(listStrayRecords(world)).toEqual([])
  })
}

// contract: a well-formed tip no branch points at is a tip that differs, and nothing changes
test('a full SHA that matches no branch tip is refused as a tip that differs', async ($, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions })
  await seedDelegatedChild(world)
  const merged = await mergeThroughGate($, world, { child: 'a', tip: 'f'.repeat(40) })
  expect(merged.isError).toBe(true)
  expect(merged.text).toContain(tipDiffers('a', tipA, 'f'.repeat(40)))
  expect(live.graph?.refs.par).toBe('p1')
  expect(listStrayRecords(world)).toEqual([])
})

// contract: a moved tip is refused before the uncommitted-changes hand-over, so no hand-over names a commit nobody reviewed
test('a moved tip with a dirty parent worktree is refused as a tip that differs, not handed over', async ($, on) => {
  const live = gatedCheckout(commitAfterGo)
  live.worktrees = { ...live.worktrees, '/par': { branch: 'par', isDirty: true } }
  const world = createWorld(on, live, { session: coordinator, ...gateOptions })
  await seedDelegatedChild(world)
  for (const sha of [goTip, laterTip]) world.files.set(delegatedFile(sha), JSON.stringify({ v: 1, key: sha, sha, branch: 'a' }))
  const merged = await mergeThroughGate($, world, { child: 'a', tip: goTip })
  expect(merged.text).toContain(tipDiffers('a', laterTip, goTip))
  expect(merged.text).not.toContain('uncommitted changes')
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a child its parent already holds is reported integrated whatever its tip, and the ready child after it merges
test('an integrated child with a moved tip is reported integrated and the ready child after it merges', async ($, on) => {
  const { live, options } = twoChildren()
  live.graph = { ...live.graph!, refs: { ...live.graph!.refs, par: tipA } }
  const world = createWorld(on, live, options)
  await seedTwoChildren(world)
  const first = await callModTool($, 'merge_child', { children: [{ branch: 'a', tip: goTip }, { branch: 'b', tip: tipB }] })
  expect(first.text).toContain('a is already integrated into par.')
  expect(first.text).toContain(`gate queued for par: b@${tipB}`)
  await driveKitGate($, world)
  const merged = await callModTool($, 'merge_child', { child: 'b', tip: tipB })
  expect(merged.isError).toBe(false)
  expect(merged.text).toContain(`Merged b into par (merge ${mergeB}), recorded as delegated`)
  expect(live.graph?.refs.par).toBe(mergeB)
})

// contract: a child at any step whose tip its parent already holds is reported integrated, and no gate is queued and no merge commit written
test('a decision-prose child its parent already holds is reported integrated, with no gate and no merge', async ($, on) => {
  const live = await arrangeHeldProseChild(on, { par: tipA })
  const merged = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  expect(merged.isError).toBe(false)
  expect(merged.text).toContain('a is already integrated into par.')
  expect(merged.text).not.toContain('gate queued')
  expect(live.graph?.refs.par).toBe(tipA)
})

// contract: whether the parent holds a child is judged on the tip the GO named: a child moved back to its base after the GO is refused as a tip that differs, naming both, never reported integrated
test('a child moved back to its base after the GO is refused naming both tips, never reported integrated', async ($, on) => {
  const live = await arrangeHeldProseChild(on, { par: tipA, a: 'p1' })
  const merged = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  expect(merged.isError).toBe(true)
  expect(merged.text).toContain(tipDiffers('a', 'p1', tipA))
  expect(live.graph?.refs.par).toBe(tipA)
})

// contract: merge_child reads a failed ref listing as unknown, never as a missing branch
test('a ref listing that fails is named as unknown tips, never as no branch', async ($, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions,
    failRun: argv => argv.includes('for-each-ref') || argv.includes('show-ref') ? { exitCode: 128, stderr: 'fatal: bad object' } : undefined })
  await seedDelegatedChild(world)
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.isError).toBe(true)
  expect(merged.text).toContain('the local branch tips could not be read, so whether a exists and where it points is unknown and nothing was merged; '
    + 'check with git for-each-ref refs/heads, then call merge_child again.')
  expect(merged.text).not.toContain('no branch named')
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a child is judged at the tip merge_child read, so a branch reset before its position is read never passes as already integrated
test('a child reset onto its parent\'s tip after the tips are read is judged at the tip read, never as already integrated', async (_$, on) => {
  const live = gatedCheckout(git => ({ ...git, refs: { ...git.refs, par: 'a1' } }))
  const reset = { isArmed: false, isDone: false }
  const world = createWorld(on, live, { session: coordinator, ...gateOptions,
    beforeRun: argv => {
      if (reset.isArmed && !reset.isDone) {
        reset.isDone = true
        live.graph = { ...live.graph!, refs: { ...live.graph!.refs, a: 'a1' } }
      }
      if (argv.includes('for-each-ref')) reset.isArmed = true
    } })
  await seedDelegatedChild(world)
  const merged = await mergeChildren(createTestPort(world), [{ branch: 'a', tip: tipA }], new AbortController().signal)
  const text = merged.isOk ? merged.value : merged.error
  expect(text).not.toContain('already integrated')
  expect(reset.isDone).toBe(true)
  expect(text).toContain(`gate queued for par: a@${tipA}`)
})

// contract: a refused merge_child writes no record, even the slice end a unit with a lifetime would otherwise cache
test('a tip-mismatch refusal of a unit with a lifetime leaves every record unchanged', async (_$, on) => {
  const live = gatedCheckout(commitAfterGo)
  const world = createWorld(on, live, { session: coordinator, ...gateOptions })
  await seedDelegatedChild(world)
  for (const sha of [goTip, laterTip]) world.files.set(delegatedFile(sha), JSON.stringify({ v: 1, key: sha, sha, branch: 'a' }))
  await giveLifetime(world)
  const before = new Map(world.files)
  const merged = await mergeChildren(createTestPort(world), [{ branch: 'a', tip: goTip }], new AbortController().signal)
  await world.clock.settle()
  expect(merged.isOk ? merged.value : merged.error).toContain(`a's tip is ${laterTip}, not the tip given, ${goTip}`)
  expect(await readObservedEndFile(world, { branch: 'a', issues: [2] }, 'sid')).toBeUndefined()
  expect(new Map(world.files)).toEqual(before)
})

// contract: a refusal because the children have different parents writes no record, even the slice ends their checks saw
test('a refusal for children of different parents leaves every record unchanged', async (_$, on) => {
  const { live, options } = twoChildren()
  live.graph = { ...live.graph!, refs: { ...live.graph!.refs, par2: 'p1' }, created: { ...live.graph!.created, b: 'par2' } }
  const world = createWorld(on, live, options)
  await seedDelegatedChild(world, [1, 2, 3, 4])
  await seedUnit(world, 'child-b', { branch: 'b', issues: [3] }, { skips: coveredSkips(), base: 'p1', baseBranch: 'par2' })
  markSpawned(world, [3], 'child-b')
  await seedUnit(world, 'parent-2', { branch: 'par2', issues: [4] }, { skips: coveredSkips() })
  markSpawned(world, [4], 'parent-2')
  world.nativeParents[3] = 4
  world.files.set(delegatedFile(tipB), JSON.stringify({ v: 1, key: tipB, sha: tipB, branch: 'b' }))
  await giveLifetime(world)
  const before = new Map(world.files)
  const merged = await mergeChildren(createTestPort(world), bothChildren, new AbortController().signal)
  await world.clock.settle()
  expect(merged.isOk ? merged.value : merged.error).toContain('the children of one merge_child call share one parent branch: a → par, b → par2.')
  expect(new Map(world.files)).toEqual(before)
})

// contract: a refusal for the parent's uncommitted changes writes no record, even the slice end its check saw
test('a refusal for a dirty parent worktree leaves every record unchanged', async (_$, on) => {
  const live = gatedCheckout()
  live.worktrees = { ...live.worktrees, '/par': { branch: 'par', isDirty: true } }
  const world = createWorld(on, live, { session: coordinator, ...gateOptions })
  await seedDelegatedChild(world)
  await giveLifetime(world)
  const before = new Map(world.files)
  const merged = await mergeChildren(createTestPort(world), [{ branch: 'a', tip: tipA }], new AbortController().signal)
  await world.clock.settle()
  expect(merged.isOk ? merged.value : merged.error).toContain('/par has uncommitted changes')
  expect(new Map(world.files)).toEqual(before)
})

// contract: a merge that goes through caches the slice end its check saw for a unit with a lifetime
test('a merged child with a lifetime has its slice end cached', async (_$, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions })
  await seedDelegatedChild(world)
  await giveLifetime(world)
  const merged = await mergeChildren(createTestPort(world), [{ branch: 'a', tip: tipA }], new AbortController().signal)
  await world.clock.settle()
  expect(merged.isOk).toBe(true)
  expect(await readObservedEndFile(world, { branch: 'a', issues: [2] }, 'sid')).toBe(tipA)
})

// contract: an integrated child whose observed-end read fails after the checks is still reported integrated, with a note naming the failed observe
test('an integrated child whose observe read fails is reported integrated, naming the unrecorded end', async (_$, on) => {
  const live = gatedCheckout()
  live.graph = { ...live.graph!, refs: { ...live.graph!.refs, par: tipA } }
  const world = createWorld(on, live, { session: coordinator, ...gateOptions })
  await seedDelegatedChild(world)
  await giveLifetime(world)
  const port = createTestPort(world)
  // why: only the observe's op-1 call names observe, so the fault is met after every check has read.
  const failing = { ...port, readFlow: (args: Parameters<typeof port.readFlow>[0]) => args.form !== 'list' && args.observe ? Promise.reject(new Error('the noun call failed')) : port.readFlow(args) }
  const merged = await mergeChildren(failing, [{ branch: 'a', tip: tipA }], new AbortController().signal)
  expect(merged.isOk).toBe(true)
  expect(merged.isOk ? merged.value : merged.error).toContain('a is already integrated into par.')
  expect(merged.isOk ? merged.value : merged.error).toContain(`a's observed end at ${tipA} was not recorded (the noun call failed`)
})

// contract: a parent worktree status that cannot be read is named as unknown, never as uncommitted changes
test('the parent worktree\'s status that cannot be read is named as unknown, never as uncommitted changes', async ($, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions,
    failRun: argv => argv.join(' ').includes('-C /par status') ? { exitCode: 128, stderr: 'fatal: unreadable' } : undefined })
  await seedDelegatedChild(world)
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.isError).toBe(true)
  expect(merged.text).toContain('the status of /par could not be read, so whether it has uncommitted changes is unknown and nothing was merged; '
    + 'check with git -C /par status, then call merge_child again.')
  expect(merged.text).not.toContain('/par has uncommitted changes')
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a worktree list that cannot be read is named as unknown, never as no worktree holding the parent
test('a worktree list that cannot be read is named as unknown, never as no worktree holding the parent', async (_$, on) => {
  const live = gatedCheckout()
  const failing = { isOn: false }
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, failRun: argv => {
    const command = argv.join(' ')
    // why: the child's own status is read after its position read the list, so the first list read it turns on for is merge_child's own.
    if (command.includes('-C /a status')) failing.isOn = true
    return failing.isOn && command.includes('worktree list') ? { exitCode: 128, stderr: 'fatal: unreadable' } : undefined
  } })
  await seedDelegatedChild(world)
  const port = createTestPort(world)
  const merged = await mergeChildren(port, [{ branch: 'a', tip: tipA }], new AbortController().signal)
  const text = merged.isOk ? merged.value : merged.error
  expect(text).toBe('the worktree list could not be read, so which worktree holds par is unknown and nothing was merged; '
    + 'check with git worktree list --porcelain, then call merge_child again.')
  expect(live.graph?.refs.par).toBe('p1')
})

/**
 * Ends the compare-and-set of `par` by a signal or by no answer at all, after moving `par` as the readback case says.
 * @param live - The checkout.
 * @param end - How the write ends.
 * @param readback - What `par` holds after it.
 * @returns The world's failRun option.
 */
const endFinalMove = (live: Checkout, end: 'signal' | 'timeout', readback: 'target' | 'old' | 'other' | 'absent' | 'unreadable') => {
  const state = { isEnded: false }
  return (argv: string[]): ReturnType<NonNullable<Options['failRun']>> => {
    if (!state.isEnded && argv.includes('update-ref') && argv.includes('refs/heads/par')) {
      state.isEnded = true
      const graph = live.graph!
      const others = Object.fromEntries(Object.entries(graph.refs).filter(([name]) => name !== 'par'))
      // why: old -> target -> old: the write landed and another writer restored the old tip before the read-back.
      live.graph = readback === 'target' ? { ...graph, refs: { ...graph.refs, par: mergeA } }
        : readback === 'other' ? { ...graph, commits: { ...graph.commits, p9: { parents: ['p1'], files: { 'src/par.ts': 'p9' } } }, refs: { ...graph.refs, par: 'p9' } }
          : readback === 'absent' ? { ...graph, refs: others } : graph
      return end === 'signal' ? { signal: 'SIGKILL' } : { isHung: true }
    }
    return readback === 'unreadable' && state.isEnded && argv.includes('for-each-ref') ? { exitCode: 128, stderr: 'fatal: unreadable refs' } : undefined
  }
}

for (const end of ['signal', 'timeout'] as const) {
  // contract: a compare-and-set a signal or a timeout ended, with the parent read back at the verified commit, is a merge that stands and is recorded as delegated
  test(`a parent move a ${end} ended, with the parent at the verified commit, stands and is recorded`, async ($, on) => {
    const live = gatedCheckout()
    const world = createWorld(on, live, { session: coordinator, ...gateOptions, failRun: endFinalMove(live, end, 'target') })
    await seedDelegatedChild(world)
    const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA }, call => settleWhileClockRuns(world, call))
    expect(merged.text).toContain(`a was merged into par at ${mergeA} (the verified commit) and recorded as delegated, but git update-ref failed (`)
    expect(merged.text).toContain(end === 'signal' ? 'SIGKILL' : 'timed out')
    expect(readDelegated(world)).toContainEqual(expect.objectContaining({ sha: mergeA, branch: 'par' }))
  })

  for (const readback of ['old', 'other', 'absent', 'unreadable'] as const) {
    // contract: a compare-and-set a signal or a timeout ended, with the parent read back anywhere but the verified commit, is unknown naming what it read, never "nothing was merged" or "no ref moved"
    test(`a parent move a ${end} ended, with the parent read back ${readback}, is unknown`, async ($, on) => {
      const live = gatedCheckout()
      const world = createWorld(on, live, { session: coordinator, ...gateOptions, failRun: endFinalMove(live, end, readback) })
      await seedDelegatedChild(world)
      const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA }, call => settleWhileClockRuns(world, call))
      expect(merged.text).toContain('merge_child did not finish (')
      expect(merged.text).toContain('whether a was merged is unknown')
      expect(merged.text).toContain(end === 'signal' ? 'SIGKILL' : 'timed out')
      if (readback === 'old') expect(merged.text).toContain('par now points at p1')
      if (readback === 'other') expect(merged.text).toContain('par now points at p9')
      if (readback === 'absent') expect(merged.text).toContain('par is no longer among the local branches')
      if (readback === 'unreadable') expect(merged.text).toContain("par's tip could not be read back")
      expect(merged.text).not.toMatch(/nothing was merged|no ref moved/i)
      expect(readDelegated(world)).not.toContainEqual(expect.objectContaining({ sha: mergeA }))
    })
  }

  // contract: a read-tree a signal or a timeout ended after the parent moved keeps the move and says whether the parent worktree's files followed is unknown
  test(`a bring-along a ${end} ended keeps the parent move and leaves whether the files followed unknown`, async ($, on) => {
    const live = gatedCheckout()
    const world = createWorld(on, live, { session: coordinator, ...gateOptions, failRun: argv => argv.includes('read-tree')
      ? end === 'signal' ? { signal: 'SIGKILL' } : { isHung: true } : undefined })
    await seedDelegatedChild(world)
    const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA }, call => settleWhileClockRuns(world, call))
    expect(merged.text).toContain(`Merged a into par (merge ${mergeA}), recorded as delegated.`)
    expect(merged.text).toContain(`refs/heads/par moved from p1 to ${mergeA}, but git read-tree did not finish (`)
    expect(merged.text).toContain("so whether /par's files followed is unknown; check with git -C /par status")
    expect(merged.text).toContain(end === 'signal' ? 'SIGKILL' : 'timed out')
    expect(merged.text).not.toContain('were not brought along')
    expect(live.graph?.refs.par).toBe(mergeA)
  })
}

// contract: merge_child whose merge-tree read of a child a signal ended merges nothing and never says the child conflicts
test('merge_child whose conflict read a signal ended merges nothing and names no conflict', async ($, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, failRun: argv => argv.includes('merge-tree') ? { signal: 'SIGKILL' } : undefined })
  await seedDelegatedChild(world)
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.isError).toBe(true)
  expect(merged.text).toContain('SIGKILL')
  expect(merged.text).not.toContain('conflicts with')
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a bring-along whose HEAD read a signal ended keeps the parent move and leaves whether the parent worktree's files followed unknown, never detached or not brought along
test('a bring-along whose HEAD read a signal ended keeps the parent move and leaves the files unknown', async ($, on) => {
  const live = gatedCheckout()
  const moved = { isMoved: false }
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, failRun: argv => {
    if (argv.includes('update-ref') && argv.includes('refs/heads/par')) moved.isMoved = true
    return moved.isMoved && argv.includes('symbolic-ref') && argv.includes('/par') ? { signal: 'SIGKILL' } : undefined
  } })
  await seedDelegatedChild(world)
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.text).toContain(`Merged a into par (merge ${mergeA}), recorded as delegated.`)
  expect(merged.text).toContain('but whether /par still holds it could not be read (')
  expect(merged.text).toContain('so whether its files followed is unknown')
  expect(merged.text).not.toContain('were not brought along')
  expect(live.graph?.refs.par).toBe(mergeA)
})

// contract: merge_child refuses a child whose unit records no base, naming it, as whether its tip descends from that base is unknown; nothing moves
test('a child whose unit records no base is refused, naming it, and nothing moves', async ($, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions })
  await seedDelegatedChild(world)
  const mirror = `${records}/s/child.json`
  const seeded = JSON.parse(world.files.get(mirror)!) as { units: { base?: string; baseBranch?: string }[] }
  world.files.set(mirror, JSON.stringify({ ...seeded, units: seeded.units.map(({ base: _base, baseBranch: _baseBranch, ...entry }) => entry) }))
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.isError).toBe(true)
  expect(merged.text).toContain('a\'s unit records no base, so whether its tip descends from it is unknown; nothing was merged and no ref moved.')
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: merge_child refuses a child whose own declaration is malformed, naming the read; nothing moves
test('a child whose own declaration is malformed is refused, naming it, and nothing moves', async ($, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions })
  await seedDelegatedChild(world)
  const identity = { branch: 'a', issues: [2] }
  const path = await declarationFile(identity)
  world.files.set(path, JSON.stringify({ identity }))
  const merged = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  expect(merged.isError).toBe(true)
  expect(merged.text).toContain(`is a delegated child/parent pair could not be read: the declaration ${path} `)
  expect(merged.text).toContain('Nothing was merged and no ref moved.')
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: another unit's malformed declaration leaves a child's unit base readable, so merge_child does not refuse the child on it
test('a child is not refused over another unit\'s malformed declaration', async ($, on) => {
  const world = createWorld(on, gatedCheckout(), { session: coordinator, ...gateOptions })
  await seedDelegatedChild(world)
  const identity = { branch: 'feat/9-z', issues: [9] }
  await seedUnit(world, 'z', identity)
  world.files.set(await declarationFile(identity), JSON.stringify({ identity }))
  const merged = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  expect(merged.isError).toBe(false)
  expect(merged.text).toContain('gate queued for par')
})
