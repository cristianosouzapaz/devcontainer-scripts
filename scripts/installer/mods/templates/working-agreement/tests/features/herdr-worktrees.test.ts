import { expect } from 'claude-code/testing'

import { createHerdr } from '../support/herdr'
import type { HerdrWorkspace } from '../support/herdr'
import { test } from '../support/kit'
import { failRootRead, inside, readFlowStatus, rootUnreadable } from '../support/helpers'
import { createWorld } from '../support/world'
import type { Checkout, Graph } from '../support/world'

/** Where herdr creates a branch's worktree for this repository. */
const worktreeRoot = '/workspace/.worktrees/repo'
const created = `${worktreeRoot}/worktree-oak`

const subagentWorkspaces: HerdrWorkspace[] = [
  { id: 'w2', label: 'claude-0a1b2c3d:done', path: '/wt/done' }, { id: 'w3', label: 'claude-0a1b2c3d:dirty', path: '/wt/dirty' },
  { id: 'w4', label: 'claude-0a1b2c3d:ahead', path: '/wt/ahead' }, { id: 'w5', label: 'claude-ffff0000:other', path: '/wt/other' },
]

/**
 * Builds main with `worktree-done` on its tip and `worktree-ahead` one commit past it.
 * @returns The history.
 */
const subagentGraph = (): Graph => ({
  commits: { m0: { parents: [], files: {} }, a1: { parents: ['m0'], files: { a: '1' } } },
  refs: { main: 'm0', 'origin/main': 'm0', 'worktree-done': 'm0', 'worktree-dirty': 'm0', 'worktree-ahead': 'a1', 'worktree-other': 'm0' },
})

/**
 * Places the chat on main with one subagent worktree per case.
 * @returns The checkout.
 */
const subagentCheckout = (): Checkout => ({
  branch: 'main', graph: subagentGraph(),
  worktrees: { '/repo': { branch: 'main' }, '/wt/done': { branch: 'worktree-done' }, '/wt/dirty': { branch: 'worktree-dirty', isDirty: true },
    '/wt/ahead': { branch: 'worktree-ahead' }, '/wt/other': { branch: 'worktree-other' } },
})

/**
 * Creates a world whose chat has a session id of the shape Claude Code gives, since a mod-created label carries its 8 hex characters.
 * @param args - The world's arguments.
 * @returns The world, its chat moved to that id.
 */
const createHexWorld = (...args: Parameters<typeof createWorld>): ReturnType<typeof createWorld> => {
  const world = createWorld(...args)
  world.chat.id = '0a1b2c3d-1111-4222-8333-444455556666'
  return world
}

test('inside herdr a created worktree is a herdr workspace in the volume', async ($, on) => {
  const world = createHexWorld(on, { branch: 'main' }, { herdrEnv: inside, herdrReply: createHerdr({ workspaces: [], worktreeRoot }) })
  const result = await $.classic.WorktreeCreate({ name: 'oak', cwd: '/repo' } as never)
  expect(result.worktreePath).toBe(created)
  expect(world.herdrCalls.map(call => call.argv)).toContainEqual(['herdr', 'worktree', 'create', '--cwd', '/repo', '--branch', 'worktree-oak',
    '--base', 'HEAD', '--label', 'claude-0a1b2c3d:oak', '--no-focus'])
})

for (const [name, options] of [['outside herdr', {}]] as const) {
  test(`${name} the worktree is left to Claude Code's git default`, async ($, on) => {
    createHexWorld(on, { branch: 'main' }, { ...options, herdrReply: createHerdr({ workspaces: [], worktreeRoot }) })
    expect((await $.classic.WorktreeCreate({ name: 'oak', cwd: '/repo' } as never)).worktreePath).toBeUndefined()
  })
}

test('a failed herdr worktree creation shows in the status', async ($, on) => {
  createHexWorld(on, { branch: 'main' }, { herdrEnv: inside, herdrResult: { exitCode: 1, stderr: 'no server' } })
  await $.classic.WorktreeCreate({ name: 'oak', cwd: '/repo' } as never)
  expect(await readFlowStatus($)).toContain('worktree create · ')
})

test('a mod-created worktree is removed through herdr, another one is not', async ($, on) => {
  const world = createHexWorld(on, subagentCheckout(), { herdrEnv: inside, herdrReply: createHerdr({ workspaces: [...subagentWorkspaces], worktreeRoot }) })
  await $.classic.WorktreeRemove({ worktree_path: '/wt/done' } as never)
  await $.classic.WorktreeRemove({ worktree_path: '/elsewhere' } as never)
  expect(world.herdrCalls.map(call => call.argv.join(' ')).filter(argv => argv.startsWith('herdr worktree remove'))).toEqual(['herdr worktree remove --workspace w2 --force'])
  expect(world.runs).toContain('git branch -d worktree-done')
})

test('the stop sweep removes only this session\'s idle worktrees', async ($, on) => {
  const world = createHexWorld(on, subagentCheckout(), { herdrEnv: inside, herdrReply: createHerdr({ workspaces: [...subagentWorkspaces], worktreeRoot }) })
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never)
  await world.clock.settle()
  expect(world.herdrCalls.map(call => call.argv.join(' ')).filter(argv => argv.startsWith('herdr worktree remove'))).toEqual(['herdr worktree remove --workspace w2'])
  expect(world.runs.filter(run => run.startsWith('git branch -d'))).toEqual(['git branch -d worktree-done'])
})

// contract: a sweep that cannot read whether a clean worktree's HEAD is in the chat's HEAD removes nothing and deletes no branch
test('the stop sweep removes nothing when whether a worktree\'s HEAD is in the chat\'s history is unreadable', async ($, on) => {
  const world = createHexWorld(on, subagentCheckout(), { herdrEnv: inside, herdrReply: createHerdr({ workspaces: [...subagentWorkspaces], worktreeRoot }),
    failRun: argv => argv.includes('--is-ancestor') && argv.at(-1) === 'HEAD' ? { exitCode: 128, stderr: 'fatal: bad object' } : undefined })
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never)
  await world.clock.settle()
  expect(world.herdrCalls.map(call => call.argv.join(' ')).filter(argv => argv.startsWith('herdr worktree remove'))).toEqual([])
  expect(world.runs.filter(run => run.startsWith('git branch -d'))).toEqual([])
})

// contract: a sweep whose repository-root read fails removes nothing, so the session's own clean worktree never reaches removal, and logs the read
test('the stop sweep removes nothing and names the read when the repository root is unreadable in the session\'s own worktree', async ($, on) => {
  const own: HerdrWorkspace = { id: 'w9', label: 'claude-0a1b2c3d:own', path: '/repo' }
  const world = createHexWorld(on, subagentCheckout(), { herdrEnv: inside, herdrReply: createHerdr({ workspaces: [...subagentWorkspaces, own], worktreeRoot }),
    failRun: failRootRead })
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never)
  await world.clock.settle()
  expect(world.herdrCalls.map(call => call.argv.join(' ')).filter(argv => argv.startsWith('herdr worktree remove'))).toEqual([])
  expect(world.runs.filter(run => run.startsWith('git branch -d'))).toEqual([])
  expect(world.logs.filter(log => log.to === 'debug' && log.text.startsWith(`working-agreement: worktree sweep failed: ${rootUnreadable}`)
    && log.text.endsWith('check git rev-parse --show-toplevel'))).toHaveLength(1)
})

test('no sweep while a background subagent runs', async ($, on) => {
  const world = createHexWorld(on, subagentCheckout(), { herdrEnv: inside, herdrReply: createHerdr({ workspaces: [...subagentWorkspaces], worktreeRoot }) })
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [{ id: 'a1', type: 'subagent', status: 'running', description: 'x' }] } as never)
  await world.clock.settle()
  expect(world.herdrCalls.some(call => call.argv.includes('remove'))).toBe(false)
})

test('EnterWorktree is refused inside herdr only', async ($, on) => {
  createHexWorld(on, { branch: 'main' }, { herdrEnv: inside })
  const reason = (await $.tool.call({ tool: 'EnterWorktree', name: 'oak' } as never)).deny ?? ''
  expect(reason).toContain('spawn tool')
})

test('EnterWorktree runs outside herdr', async ($, on) => {
  createHexWorld(on, { branch: 'main' })
  expect((await $.tool.call({ tool: 'EnterWorktree', name: 'oak' } as never)).deny).toBeUndefined()
})

test('a resumed session sweeps its idle worktrees at start', async ($, on) => {
  const world = createHexWorld(on, subagentCheckout(), { herdrEnv: inside, herdrReply: createHerdr({ workspaces: [...subagentWorkspaces], worktreeRoot }) })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await world.clock.settle()
  expect(world.herdrCalls.map(call => call.argv.join(' ')).filter(argv => argv.startsWith('herdr worktree remove'))).toEqual(['herdr worktree remove --workspace w2'])
})

// contract: a worktree removal whose herdr workspace list is JSON without a list removes nothing and never falls back to the default removal
test('a malformed herdr workspace list fails the worktree removal, removing nothing', async ($, on) => {
  const world = createHexWorld(on, subagentCheckout(), { herdrEnv: inside, herdrReply: args => args[0] === 'workspace' && args[1] === 'list' ? '{"result":{}}' : '{}' })
  expect(await $.classic.WorktreeRemove({ worktree_path: '/wt/done' } as never))
    .toEqual({ block: '/wt/done was not removed: herdr answered workspace list without a workspace list' })
  expect(world.runs.filter(run => run.includes('worktree remove') || run.startsWith('git branch -d'))).toEqual([])
})

// contract: outside herdr a worktree removal is left to Claude Code's default, with no herdr call
test('outside herdr the worktree removal is left to Claude Code\'s default', async ($, on) => {
  const world = createHexWorld(on, subagentCheckout(), { herdrReply: createHerdr({ workspaces: [...subagentWorkspaces], worktreeRoot }) })
  expect(await $.classic.WorktreeRemove({ worktree_path: '/wt/done' } as never)).toEqual({})
  expect(world.herdrCalls).toEqual([])
})

// contract: a plain herdr workspace whose label only starts with claude- is not taken for a mod-created worktree, so it blocks no removal
test('a plain claude- workspace with no worktree blocks no worktree removal', async ($, on) => {
  const plain = createHerdr({ workspaces: [...subagentWorkspaces], worktreeRoot })
  const world = createHexWorld(on, subagentCheckout(), { herdrEnv: inside, herdrReply: args => {
    if (args[0] !== 'workspace' || args[1] !== 'list') return plain(args)
    const listed = JSON.parse(String(plain(args))) as { result: { workspaces: unknown[] } }
    return JSON.stringify({ result: { workspaces: [{ workspace_id: 'w9', label: 'claude-notes' }, ...listed.result.workspaces] } })
  } })
  expect(await $.classic.WorktreeRemove({ worktree_path: '/wt/done' } as never)).toEqual({})
  expect(await $.classic.WorktreeRemove({ worktree_path: '/elsewhere' } as never)).toEqual({})
  expect(world.herdrCalls.map(call => call.argv.join(' ')).filter(argv => argv.startsWith('herdr worktree remove'))).toEqual(['herdr worktree remove --workspace w2 --force'])
})

// contract: a worktree removal whose herdr worktree remove fails blocks, saying the removal may be partial and what to check
test('a failed herdr worktree remove blocks saying the removal may be partial', async ($, on) => {
  const listing = createHerdr({ workspaces: [...subagentWorkspaces], worktreeRoot })
  createHexWorld(on, subagentCheckout(), { herdrEnv: inside, herdrReply: args => args[0] === 'worktree' && args[1] === 'remove' ? { exitCode: 1, stderr: 'busy' } : listing(args) })
  const result = await $.classic.WorktreeRemove({ worktree_path: '/wt/done' } as never)
  expect(result).toEqual({ block: expect.stringContaining('may be partial') })
  expect(result.block).toContain('herdr worktree remove: exit 1: busy')
  expect(result.block).toContain('`git worktree list`')
})

// contract: a user's own claude- workspace whose label only looks like the mod's, with no hex session prefix and no worktree, blocks no removal
test('a user\'s claude-code:scratch workspace is left alone and the removal proceeds', async ($, on) => {
  const listing = createHerdr({ workspaces: [...subagentWorkspaces], worktreeRoot })
  const world = createHexWorld(on, subagentCheckout(), { herdrEnv: inside, herdrReply: args => {
    if (args[0] !== 'workspace' || args[1] !== 'list') return listing(args)
    const listed = JSON.parse(String(listing(args))) as { result: { workspaces: unknown[] } }
    return JSON.stringify({ result: { workspaces: [{ workspace_id: 'w8', label: 'claude-code:scratch' }, ...listed.result.workspaces] } })
  } })
  expect(await $.classic.WorktreeRemove({ worktree_path: '/wt/done' } as never)).toEqual({})
  expect(world.herdrCalls.map(call => call.argv.join(' ')).filter(argv => argv.startsWith('herdr worktree remove'))).toEqual(['herdr worktree remove --workspace w2 --force'])
})
