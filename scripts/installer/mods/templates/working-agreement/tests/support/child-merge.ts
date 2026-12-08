import type { Engine } from 'claude-code/testing'

import { createEmptySession } from '../../hooks/domain/records'
import type { RunRecord } from '../../types'
import { coordinator } from './builders'
import { endTurn, runFlowCommand, startSkill } from './helpers'
import { coveredSkips, gatedCheckout, gateOptions, seedUnit, tipA, tipB } from './parallel-worktrees'
import { buildScope, createWorld, delegatedFile, markSpawned, records, scopeFile } from './world'
import type { Checkout, Graph, Options, World } from './world'
import { handoffTurnText } from './world'

/** A Fix child `a` of `par` for issue 2 that is the world's own chat, spawned and delegated, and the coordinator's chat beside it. */
export interface SpawnedFix { live: Checkout; world: World; options: Options }

/** The child unit a spawned Fix runs: branch `a`, issue 2. */
export const fixChild = { branch: 'a', issues: [2] }

/** The diagnosis comment the child's Fix is approved on. */
export const approvalComment = { url: 'https://github.com/o/r/issues/2#issuecomment-1', createdAt: new Date(3).toISOString() }

/** The child's red run, recorded before the diagnosis comment. */
export const childRed: RunRecord = { argv: ['./check'], tree: 'red', outcome: { kind: 'fail', code: 1, signal: null }, runId: 'red', at: 1 }

/** The coordinator's chat in a spawned-Fix world. */
export const coordinatorChat = 'coord'

/** The stamp of a retirement that marks a unit. */
export const retiredStamp = '19700101T000000Z'

/** The merge commit of child `a` the modelled merge names after its tip. */
export const mergeA = `merge-${tipA}`

/** The merge commit of child `b` the modelled merge names after its tip. */
export const mergeB = `merge-${tipB}`

/** Children `a` and `b`, stacked in that order, each at its tip. */
export const bothChildren = [{ branch: 'a', tip: tipA }, { branch: 'b', tip: tipB }]

/** The usage merge_child answers a call without a full tip for each of 1 to 3 distinct children. */
export const usage = '[working-agreement] give child with tip, or children as 1 to 3 { branch, tip } entries; tip is the full 40-hex SHA from the review\'s GO, '
  + 'never an abbreviation or a branch name.'

/**
 * Moves `par` onto a new commit cut from `p1`.
 * @param files - The new commit's files.
 * @returns The history change.
 */
export const advancePar = (files: Record<string, string>) => (git: Graph): Graph =>
  ({ ...git, commits: { ...git.commits, p3: { parents: ['p1'], files } }, refs: { ...git.refs, par: 'p3' } })

/**
 * Writes the retiring mark on an issue's spawn record, as a retirement's first change does.
 * @param world - The world.
 * @param issue - The issue.
 */
export function markRetiring(world: World, issue: number): void {
  const path = `${records}/spawn/${issue}.json`
  world.files.set(path, JSON.stringify({ ...JSON.parse(world.files.get(path) ?? '{}') as object, retiring: retiredStamp, retiringBranch: issue === 2 ? 'a' : 'par' }))
}

/**
 * Removes the mail epoch from an issue's spawn record, leaving a record that names no unit lifetime.
 * @param world - The world.
 * @param issue - The issue.
 */
export function dropEpoch(world: World, issue: number): void {
  const path = `${records}/spawn/${issue}.json`
  world.files.set(path, JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(world.files.get(path) ?? '{}') as object).filter(([key]) => key !== 'mailEpoch'))))
}

/**
 * Arranges the spawned child `a` of `par`, whose unit declares sub-issue 11 of scope issue 1, so `par` is in scope only through that
 * declaration and is no scope issue's unit branch.
 * @param on - The hook registrar.
 * @param beforeRun - The probe the world runs before each process call.
 * @returns The live checkout and the world.
 */
export async function arrangeSubIssueParent(on: Parameters<typeof createWorld>[0], beforeRun?: Options['beforeRun']): Promise<{ live: Checkout; world: World }> {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, parents: { 11: 1, 2: 11 }, ...beforeRun ? { beforeRun } : {} })
  await world.ready
  await seedUnit(world, 'child', { branch: 'a', issues: [2] }, { skips: coveredSkips(), base: 'p1', baseBranch: 'par' })
  await seedUnit(world, 'parent', { branch: 'par', issues: [11] }, { skips: coveredSkips() })
  markSpawned(world, [2], 'child')
  markSpawned(world, [11], 'parent')
  world.files.set(scopeFile('sid'), buildScope('sid', [1, 2]))
  for (const sha of ['a1', tipA]) world.files.set(delegatedFile(sha), JSON.stringify({ v: 1, key: sha, sha, branch: 'a' }))
  return { live, world }
}

/**
 * Arranges the spawned Fix child `a` of `par` (issue 2) as the world's own chat, `sid`, with its red run and Code covered, delegated by
 * the coordinator chat `coord`, whose scope also holds the spawned parent unit `par` (issue 1); each `/clear` a handoff runs moves the
 * world to the next chat id given.
 * @param on - The hook registrar.
 * @param ids - The chat id each `/clear` moves to, in order.
 * @param changes - World options laid over the child's, such as the comments GitHub answers.
 * @returns The live checkout, the world and its options, which a test changes to change what GitHub answers.
 */
export async function arrangeSpawnedFix(on: Parameters<typeof createWorld>[0], ids: string[], changes: Options = {}): Promise<SpawnedFix> {
  const queue = [...ids]
  // why: this probe precedes the world, whose command handler ends the chain.
  on('command.run', { command: 'clear' }, (_$, event, next) => { world.chat.id = queue.shift() ?? world.chat.id; return next(event) })
  const checkout = gatedCheckout()
  const others = Object.fromEntries(Object.entries(checkout.worktrees ?? {}).filter(([path]) => path !== '/a'))
  // why: the child's chat is the world's own, so its worktree is the session's.
  const live: Checkout = { ...checkout, branch: 'a', worktrees: { ...others, '/repo': { branch: 'a' } } }
  const options: Options = Object.assign(changes, { ...gateOptions, session: { flow: 'fix', issues: [2], info: { 2: { title: 'a', labels: ['ready-for-agent'] } } },
    unit: { base: 'p1', baseBranch: 'par', skips: [{ step: 'code', reason: 'covered' }], runs: [childRed] }, issueLabels: { 2: ['ready-for-agent'] }, ...changes })
  const world = createWorld(on, live, options)
  await world.ready
  await seedUnit(world, 'parent', { branch: 'par', issues: [1] }, { skips: coveredSkips() })
  markSpawned(world, [1], 'parent')
  markSpawned(world, [2], 'sid')
  world.nativeParents[2] = 1
  world.files.set(scopeFile(coordinatorChat), buildScope(coordinatorChat, [1, 2]))
  world.seedChat(coordinatorChat, { ...createEmptySession(coordinatorChat), role: 'coordinator' })
  for (const sha of ['a1', tipA]) world.files.set(delegatedFile(sha), JSON.stringify({ v: 1, key: sha, sha, branch: 'a' }))
  return { live, world, options }
}

/**
 * Runs `/flow handoff` in the world's chat through its /handoff turn, its `/clear` and the carry-over and rebind.
 * @param $ - The engine.
 * @param world - The world.
 */
export async function handOffChat($: Engine, world: World): Promise<void> {
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  await startSkill($, 'handoff')
  await $.turn.start({ text: handoffTurnText(world), turnId: 't' })
  await $.tool.call({ tool: 'Write', file_path: '/tmp/handoff.md', content: 'Continue.' })
  await endTurn($)
  await world.clock.settle()
}

/**
 * Refreshes the world's chat's issue facts through `/flow status`, which syncs them with GitHub.
 * @param $ - The engine.
 */
export async function syncIssues($: Engine): Promise<void> {
  await runFlowCommand($, 'status')
}
