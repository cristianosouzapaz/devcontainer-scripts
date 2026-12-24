import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { test } from '../../support/kit'
import { declareFlow, readFlowStatus, readPromptContext, readStepStates } from '../../support/helpers'
import { noFlow } from '../../support/builders'
import { readUnitSlice } from '../../../hooks/core/unit-slice'
import { createTestPort, createWorld } from '../../support/world'
import type { Checkout, World } from '../../support/world'

/** The unit every test here declares: issue 1 on feat. */
const identity = { branch: 'feat', issues: [1] }

/**
 * Checks out feat at b1, which main also holds, on m1, where b1 adds src/b.ts; the unit declared there records b1 as its base.
 * @returns The checkout.
 */
const checkout = (): Checkout => ({ branch: 'feat', graph: {
  commits: { m1: { parents: [], files: { 'src/a.ts': 'a0' } }, b1: { parents: ['m1'], files: { 'src/a.ts': 'a0', 'src/b.ts': 'b' } } },
  refs: { main: 'b1', 'origin/main': 'b1', feat: 'b1' },
} })

/**
 * Declares issue 1 as a Small feature on feat and checks that it recorded b1 as its base.
 * @param $ - The test's engine.
 * @param world - The world.
 * @returns Nothing.
 */
async function declare($: Engine, world: World): Promise<void> {
  expect((await declareFlow($, 'small-feature', [1])).deny).toBeUndefined()
  expect(world.sessions.get('sid')?.units[0]?.base).toBe('b1')
}

/**
 * Tells whether the Flow pane and the prompt context read the unit's history as rewritten.
 * @param $ - The test's engine.
 * @returns Whether either says so.
 */
async function readsRewritten($: Engine): Promise<boolean> {
  return (await readFlowStatus($) ?? '').includes('rewritten') || (await readPromptContext($) ?? '').includes('history rewritten')
}

// contract: a recorded base re-created on the same trees, with the branch moved onto the copy, is followed to the copy for every unit, with no delegation record, so the slice reads from the new commit and never asks for a re-declare
test('an undelegated unit whose base is re-created on the same trees reads its slice from the copy, never rewritten', async ($, on) => {
  const out = checkout()
  const world = createWorld(on, out, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] } })
  await declare($, world)
  out.graph!.commits.copy = { parents: ['m1'], files: { 'src/a.ts': 'a0', 'src/b.ts': 'b' } }
  out.graph!.commits.c = { parents: ['copy'], files: { 'src/a.ts': 'a1', 'src/b.ts': 'b' } }
  out.graph!.refs.feat = 'c'
  expect(await readsRewritten($)).toBe(false)
  expect((await readStepStates(world)).Commit).toBe('done')
  const slice = await readUnitSlice(createTestPort(world), identity, world.sessions.get('sid')!.units[0]!, { root: '/repo', branch: 'feat', head: 'c', base: 'main', isUpToDate: true })
  expect(slice).toEqual({ isOk: true, value: expect.objectContaining({ base: 'copy', commits: 1, isRewritten: false }) })
})

// contract: a follow never guesses: two commits above the gone base carrying its change read as rewritten
test('a gone base whose change two commits in the range carry reads rewritten', async ($, on) => {
  const out = checkout()
  const world = createWorld(on, out, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] } })
  await declare($, world)
  out.graph!.commits.x1 = { parents: ['m1'], files: { 'src/a.ts': 'a0', 'src/b.ts': 'b' } }
  out.graph!.commits.x2 = { parents: ['x1'], files: { 'src/a.ts': 'a0' } }
  out.graph!.commits.x3 = { parents: ['x2'], files: { 'src/a.ts': 'a0', 'src/b.ts': 'b' } }
  out.graph!.refs.feat = 'x3'
  expect(await readsRewritten($)).toBe(true)
})

// contract: a gone base whose change no commit in the range carries reads as rewritten
test('a gone base whose change no commit in the range carries reads rewritten', async ($, on) => {
  const out = checkout()
  const world = createWorld(on, out, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] } })
  await declare($, world)
  out.graph!.commits.other = { parents: ['m1'], files: { 'src/a.ts': 'a0', 'src/b.ts': 'other' } }
  out.graph!.refs.feat = 'other'
  expect(await readsRewritten($)).toBe(true)
})

// contract: a recorded base git no longer holds reads as rewritten, never failing the slice
test('a unit whose old base object is absent reads rewritten', async ($, on) => {
  const out = checkout()
  const world = createWorld(on, out, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] } })
  await declare($, world)
  out.graph!.commits.n1 = { parents: ['m1'], files: { 'src/a.ts': 'a0', 'src/n.ts': 'n' } }
  out.graph!.commits.r = { parents: ['n1'], files: { 'src/a.ts': 'a1', 'src/n.ts': 'n' } }
  out.graph!.refs = { main: 'n1', 'origin/main': 'n1', feat: 'r' }
  delete out.graph!.commits.b1
  expect(await readsRewritten($)).toBe(true)
})

// contract: a base whose change is empty is never followed, even to another empty commit, and reads as rewritten
test('a base whose change is empty is not followed to another empty commit', async ($, on) => {
  const out = checkout()
  out.graph!.commits.e1 = { parents: ['b1'], files: { 'src/a.ts': 'a0', 'src/b.ts': 'b' } }
  out.graph!.refs.feat = 'e1'
  const world = createWorld(on, out, { session: noFlow, issueLabels: { 1: ['ready-for-agent'], 2: ['ready-for-agent'] } })
  await declareFlow($, 'small-feature', [1])
  // why: a later unit's base is the declaration tip, here the empty commit e1.
  world.chat.id = 'second'
  expect((await declareFlow($, 'small-feature', [2])).deny).toBeUndefined()
  expect(world.sessions.get('second')?.units[0]?.base).toBe('e1')
  out.graph!.commits.e2 = { parents: ['b1'], files: { 'src/a.ts': 'a0', 'src/b.ts': 'b' } }
  out.graph!.commits.c = { parents: ['e2'], files: { 'src/a.ts': 'a1', 'src/b.ts': 'b' } }
  out.graph!.refs.feat = 'c'
  expect(await readsRewritten($)).toBe(true)
})

// contract: a commit in the range whose change cannot be read fails the slice as its follow read, naming the read
test('a failed diff-tree on a commit in the range fails the slice, naming the read', async ($, on) => {
  const out = checkout()
  const world = createWorld(on, out, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] },
    failRun: argv => argv.join(' ').endsWith('diff-tree -r --no-commit-id -m c2') ? { exitCode: 128, stderr: 'fatal: bad object' } : undefined })
  await declare($, world)
  out.graph!.commits.copy = { parents: ['m1'], files: { 'src/a.ts': 'a0', 'src/b.ts': 'b' } }
  out.graph!.commits.c2 = { parents: ['copy'], files: { 'src/a.ts': 'a1', 'src/b.ts': 'b' } }
  out.graph!.refs.feat = 'c2'
  const slice = await readUnitSlice(createTestPort(world), identity, world.sessions.get('sid')!.units[0]!, { root: '/repo', branch: 'feat', head: 'c2', base: 'main', isUpToDate: true })
  expect(slice).toEqual(expect.objectContaining({ isOk: false, read: 'follow', error: expect.stringContaining('git diff-tree -r --no-commit-id -m c2') }))
})
