import { expect } from 'claude-code/testing'

import { test } from '../support/kit'
import { failRootRead, rootUnreadable } from '../support/helpers'
import { common, createWorld } from '../support/world'
import type { Checkout, Graph, World } from '../support/world'

/** The kit's schema marker under the default project root. */
const marker = '/workspace/.metadata/.schema-version'
/** Where the kit creates a worktree named oak for the world's repository, named after its common directory. */
const created = `/workspace/.worktrees/${common.split('/').pop()}/worktree-oak`
/** The lock reason that marks a worktree as the world chat's. */
const own = 'wa:sid'

/**
 * Builds main with `worktree-done` on its tip and `worktree-ahead` one commit past it.
 * @returns The history.
 */
const sweepGraph = (): Graph => ({
  commits: { m0: { parents: [], files: {} }, a1: { parents: ['m0'], files: { a: '1' } } },
  refs: { main: 'm0', 'origin/main': 'm0', 'worktree-done': 'm0', 'worktree-dirty': 'm0', 'worktree-ahead': 'a1', 'worktree-other': 'm0' },
})

/**
 * Places the chat on main with one kit worktree per case: clean and merged, dirty, ahead of the chat's HEAD, and another session's.
 * @returns The checkout.
 */
const sweepCheckout = (): Checkout => ({
  branch: 'main', graph: sweepGraph(),
  worktrees: { '/repo': { branch: 'main' }, '/wt/done': { branch: 'worktree-done', lockReason: own },
    '/wt/dirty': { branch: 'worktree-dirty', isDirty: true, lockReason: own }, '/wt/ahead': { branch: 'worktree-ahead', lockReason: own },
    '/wt/other': { branch: 'worktree-other', lockReason: 'wa:other' } },
})

/**
 * Lists the worktree removals and branch deletions the mod ran.
 * @param world - The world.
 * @returns Those runs, in order.
 */
const removals = (world: World): string[] => world.runs.filter(run => run.startsWith('git worktree remove') || run.startsWith('git branch -d'))

// contract: with the kit's schema marker a created worktree is <root>/.worktrees/<repo>/worktree-<name>, cut from HEAD on worktree-<name> and locked with this session's wa:<session-id>
test('with the marker a created worktree is under the project root, locked as this session\'s', async ($, on) => {
  const world = createWorld(on, { branch: 'main' })
  world.files.set(marker, '1\n')
  expect((await $.classic.WorktreeCreate({ name: 'oak', cwd: '/repo' } as never)).worktreePath).toBe(created)
  expect(world.runs).toContain(`git -C /repo worktree add -b worktree-oak ${created} HEAD`)
  expect(world.runs).toContain(`git -C /repo worktree lock --reason ${own} ${created}`)
})

// contract: with no schema marker the worktree creation is left to Claude Code's default creator
test('with no marker the worktree is left to Claude Code\'s default', async ($, on) => {
  const world = createWorld(on, { branch: 'main' })
  expect((await $.classic.WorktreeCreate({ name: 'oak', cwd: '/repo' } as never)).worktreePath).toBeUndefined()
  expect(world.runs.some(run => run.includes('worktree add'))).toBe(false)
})

// contract: with the marker a create whose git worktree add fails blocks, naming git worktree list, returns no path and runs no lock
test('a create whose git worktree add fails blocks, naming git worktree list, and locks nothing', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { failRun: argv => argv.includes('add') ? { exitCode: 128, stderr: 'fatal: busy' } : undefined })
  world.files.set(marker, '1\n')
  const result = await $.classic.WorktreeCreate({ name: 'oak', cwd: '/repo' } as never)
  expect(result.worktreePath).toBeUndefined()
  expect(String(result.block)).toContain(`git worktree add for oak at ${created} failed (`)
  expect(String(result.block)).toContain('check `git worktree list` before creating it again')
  expect(world.runs.some(run => run.includes('worktree lock'))).toBe(false)
})

// contract: with the marker a create whose lock fails blocks, naming the checkout made and its git worktree remove, and returns no path
test('a create whose lock fails blocks, naming git worktree remove for the checkout made', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { failRun: argv => argv.includes('lock') ? { exitCode: 128, stderr: 'fatal: busy' } : undefined })
  world.files.set(marker, '1\n')
  const result = await $.classic.WorktreeCreate({ name: 'oak', cwd: '/repo' } as never)
  expect(result.worktreePath).toBeUndefined()
  expect(String(result.block)).toContain(`${created} was created but not locked as this session's (`)
  expect(String(result.block)).toContain(`remove it with \`git worktree remove ${created}\` before creating it again`)
})

// contract: with the marker a create whose git common directory cannot be read blocks, naming the read, and adds no worktree
test('a create whose git common directory is unreadable blocks, naming the read', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { failing: 'git rev-parse --path-format=absolute --git-common-dir' })
  world.files.set(marker, '1\n')
  const result = await $.classic.WorktreeCreate({ name: 'oak', cwd: '/repo' } as never)
  expect(result.worktreePath).toBeUndefined()
  expect(String(result.block)).toMatch(/^the worktree oak was not created: \S/)
  expect(String(result.block)).not.toContain('no git repository')
  expect(world.runs.some(run => run.includes('worktree add'))).toBe(false)
})

// contract: with the marker a create outside any git repository blocks, saying so, and adds no worktree
test('a create outside a git repository blocks, saying the session is in none', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { isOutsideRepo: true })
  world.files.set(marker, '1\n')
  const result = await $.classic.WorktreeCreate({ name: 'oak', cwd: '/repo' } as never)
  expect(result.worktreePath).toBeUndefined()
  expect(result.block).toBe('the worktree oak was not created: this session is in no git repository')
  expect(world.runs.some(run => run.includes('worktree add'))).toBe(false)
})

// contract: a creator that throws blocks, naming the error and git worktree list, so Claude Code's default creator never runs in its place
test('a create whose creator throws blocks, naming git worktree list, and returns no path', async ($, on) => {
  createWorld(on, { branch: 'main' }, { envFails: name => name === 'PERSISTENT_DATA_PROJECT_ROOT' })
  const result = await $.classic.WorktreeCreate({ name: 'oak', cwd: '/repo' } as never)
  expect(result.worktreePath).toBeUndefined()
  expect(String(result.block)).toMatch(/^the worktree oak was not created \(.+\); check `git worktree list` before creating it again$/)
})

// contract: a worktree locked as this session's is removed with its merged branch; any other path is left to the chain
test('a worktree locked as this session\'s is removed, another one is not', async ($, on) => {
  const world = createWorld(on, sweepCheckout())
  expect(await $.classic.WorktreeRemove({ worktree_path: '/wt/done' } as never)).toEqual({})
  expect(await $.classic.WorktreeRemove({ worktree_path: '/wt/other' } as never)).toEqual({})
  expect(removals(world)).toEqual(['git worktree remove --force /wt/done', 'git branch -d worktree-done'])
})

// contract: a removal whose git worktree list cannot be read blocks, naming the path and the read, and removes nothing
test('a removal whose worktree list cannot be read blocks and removes nothing', async ($, on) => {
  const world = createWorld(on, sweepCheckout(), { failRun: argv => argv[0] === 'git' && argv.includes('worktree') && argv.includes('list') ? { exitCode: 128, stderr: 'fatal: busy' } : undefined })
  const result = await $.classic.WorktreeRemove({ worktree_path: '/wt/done' } as never)
  expect(String(result.block)).toContain('/wt/done was not removed: `git worktree list` cannot be read (')
  expect(removals(world)).toEqual([])
})

// contract: a removal of this session's worktree whose git worktree remove fails blocks, saying it may be partially removed and naming git worktree list
test('a removal whose git worktree remove fails blocks, saying it may be partial', async ($, on) => {
  createWorld(on, sweepCheckout(), { failRun: argv => argv[0] === 'git' && argv.includes('remove') ? { exitCode: 1, stderr: 'fatal: in use' } : undefined })
  const result = await $.classic.WorktreeRemove({ worktree_path: '/wt/done' } as never)
  expect(String(result.block)).toContain('/wt/done may be partially removed: git worktree remove failed (')
  expect(String(result.block)).toContain('check `git worktree list`')
})

// contract: the Stop sweep removes this session's clean worktree whose HEAD the chat's HEAD contains, with its branch, and keeps a dirty one, one ahead and another session's
test('the stop sweep removes only this session\'s idle worktrees', async ($, on) => {
  const world = createWorld(on, sweepCheckout())
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never)
  await world.clock.settle()
  expect(removals(world)).toEqual(['git worktree remove --force /wt/done', 'git branch -d worktree-done'])
})

// contract: a sweep that cannot read whether a clean worktree's HEAD is in the chat's HEAD removes nothing and deletes no branch
test('the stop sweep removes nothing when whether a worktree\'s HEAD is in the chat\'s history is unreadable', async ($, on) => {
  const world = createWorld(on, sweepCheckout(), {
    failRun: argv => argv.includes('--is-ancestor') && argv.at(-1) === 'HEAD' ? { exitCode: 128, stderr: 'fatal: bad object' } : undefined })
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never)
  await world.clock.settle()
  expect(removals(world)).toEqual([])
})

// contract: a sweep whose repository-root read fails removes nothing, so the session's own clean worktree never reaches removal, and logs the read
test('the stop sweep removes nothing and names the read when the repository root is unreadable in the session\'s own worktree', async ($, on) => {
  const checkout = sweepCheckout()
  checkout.worktrees = { ...checkout.worktrees, '/repo': { branch: 'main', lockReason: own } }
  const world = createWorld(on, checkout, { failRun: failRootRead })
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never)
  await world.clock.settle()
  expect(removals(world)).toEqual([])
  expect(world.logs.filter(log => log.to === 'debug' && log.text.startsWith(`working-agreement: worktree sweep failed: ${rootUnreadable}`)
    && log.text.endsWith('check git rev-parse --show-toplevel'))).toHaveLength(1)
})

// contract: no sweep runs at a Stop while a background subagent runs, since its worktree cannot be told apart
test('no sweep while a background subagent runs', async ($, on) => {
  const world = createWorld(on, sweepCheckout())
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [{ id: 'a1', type: 'subagent', status: 'running', description: 'x', agent_type: 'general-purpose' }] } as never)
  await world.clock.settle()
  expect(removals(world)).toEqual([])
})

// contract: a resumed session sweeps its idle worktrees at start
test('a resumed session sweeps its idle worktrees at start', async ($, on) => {
  const world = createWorld(on, sweepCheckout())
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await world.clock.settle()
  expect(removals(world)).toEqual(['git worktree remove --force /wt/done', 'git branch -d worktree-done'])
})
