import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { outputCapUnits } from '../../hooks/lib/process'
import { createHerdr } from '../support/herdr'
import type { HerdrWorkspace } from '../support/herdr'
import { inside, readFlowStatus, settleWhileClockRuns } from '../support/helpers'
import { test } from '../support/kit'
import { createWorld } from '../support/world'
import type { Options, World } from '../support/world'

/** The label this session's worktree `oak` carries. */
const label = 'claude-0a1b2c3d:oak'
/** The checkout herdr lists for it, possibly still being made. */
const listed: HerdrWorkspace = { id: 'w9', label, path: '/wt/oak' }

/** The ends of a `herdr worktree create` that may have acted, each as the host answers it. */
const uncertainEnds: [string, NonNullable<ReturnType<NonNullable<Options['failRun']>>>][] = [
  ['timeout', { isHung: true }],
  ['signal', { signal: 'SIGKILL' }],
  ['stream end', { streamError: 'pipe broke' }],
  ['exit 1', { exitCode: 1, stderr: 'busy' }],
  ['cut reply', { exitCode: 0, stdout: 'x'.repeat(outputCapUnits + 1) }],
  ['exit 0 naming no path', { exitCode: 0, stdout: '{"result":{}}' }],
]

/** How the workspace list reads after the create. */
const listings: [string, HerdrWorkspace[] | 'unreadable' | 'cut'][] = [['the label listed', [listed]], ['the label not listed', []],
  ['the list unreadable', 'unreadable'], ['the list cut', 'cut']]

/**
 * Tells one herdr command.
 * @param argv - A command.
 * @param noun - The herdr noun, such as `worktree`.
 * @param verb - The herdr verb, such as `create`.
 * @returns Whether it is that command.
 */
const isHerdr = (argv: string[], noun: string, verb: string): boolean => argv[0] === 'herdr' && argv[1] === noun && argv[2] === verb

/**
 * Builds a world inside herdr whose chat has a Claude-shaped session id, with this create answer and this workspace list.
 * @param on - The test's hook registration.
 * @param create - How `herdr worktree create` ends, or undefined for the fake's own answer.
 * @param listing - The workspaces listed, or how the list fails.
 * @param options - More world options.
 * @returns The world.
 */
function createHerdrWorld(on: Parameters<typeof createWorld>[0], create: ReturnType<NonNullable<Options['failRun']>>, listing: HerdrWorkspace[] | 'unreadable' | 'cut',
  options: Options = {}): World {
  const workspaces = Array.isArray(listing) ? listing : []
  const world = createWorld(on, { branch: 'main' }, { herdrEnv: inside, herdrReply: createHerdr({ workspaces, worktreeRoot: '/wt' }), ...options,
    failRun: argv => {
      if (isHerdr(argv, 'worktree', 'create')) return create
      if (!isHerdr(argv, 'workspace', 'list')) return undefined
      if (listing === 'unreadable') return { exitCode: 1, stderr: 'no server' }
      return listing === 'cut' ? { exitCode: 0, stdout: `{"result":{"workspaces":[${'x'.repeat(outputCapUnits)}` } : undefined
    } })
  world.chat.id = '0a1b2c3d-1111-4222-8333-444455556666'
  return world
}

/**
 * Asks the engine for the worktree, moving the clock until the call settles.
 * @param $ - The test's engine.
 * @param world - The world.
 * @returns The hook chain's answer.
 */
const createWorktree = ($: Engine, world: World): ReturnType<Engine['classic']['WorktreeCreate']> =>
  settleWhileClockRuns(world, $.classic.WorktreeCreate({ name: 'oak', cwd: '/repo' } as never))

// group: herdr reports the checkout
// contract: herdr exiting 0 with a checkout path returns that path, and Claude Code's default creator does not run
test('a create that names its checkout returns that path', async ($, on) => {
  const world = createHerdrWorld(on, undefined, [])
  const result = await createWorktree($, world)
  expect(result.worktreePath).toBe('/wt/worktree-oak')
  expect(result.block).toBeUndefined()
})

for (const [end, create] of uncertainEnds) {
  for (const [name, listing] of listings) {
    // contract: a create that may have acted blocks with its reason, its exact label and both checks, returns no path and runs no default creator; it names the listed checkout, or says none is listed now, never that none was created
    test(`a ${end} with ${name} blocks`, async ($, on) => {
      const world = createHerdrWorld(on, create, listing)
      const result = await createWorktree($, world)
      expect(result.worktreePath).toBeUndefined()
      const block = String(result.block ?? '').slice(0, 2000)
      expect(block).toContain(`herdr worktree create for oak, labelled ${label}, did not finish`)
      expect(block).toContain('herdr workspace list')
      expect(block).toContain('git worktree list')
      expect(block).not.toContain('was not created')
      if (name === 'the label listed') expect(block).toContain(`${label} is listed at /wt/oak, but herdr did not report the checkout finished`)
      if (name === 'the label not listed') expect(block).toContain(`no workspace labelled ${label} is listed now, and herdr may still complete it`)
    })
  }
}

// group: herdr never started
// contract: a herdr that could not start, with its label proven absent, leaves the worktree to Claude Code's default creator
test('a herdr that could not start with the label absent runs the default creator', async ($, on) => {
  const world = createHerdrWorld(on, undefined, [], { failing: 'herdr worktree create' })
  const result = await createWorktree($, world)
  expect(result.worktreePath).toBeUndefined()
  expect(result.block).toBeUndefined()
})

for (const [name, listing] of [['the label listed', [listed]], ['the list unreadable', 'unreadable']] as [string, HerdrWorkspace[] | 'unreadable'][]) {
  // contract: a herdr that could not start blocks when its label is listed or the list cannot be read, since nothing proves it never ran before
  test(`a herdr that could not start with ${name} blocks`, async ($, on) => {
    const world = createHerdrWorld(on, undefined, listing, { failing: 'herdr worktree create' })
    const result = await createWorktree($, world)
    expect(result.worktreePath).toBeUndefined()
    expect(String(result.block ?? '')).toContain('git worktree list')
  })
}

// contract: a blocked create stays in the worktree error window, which /flow status shows
test('a blocked create shows in the status', async ($, on) => {
  const world = createHerdrWorld(on, { exitCode: 1, stderr: 'busy' }, [])
  await createWorktree($, world)
  expect(await readFlowStatus($)).toContain('worktree create · ')
})
