import './world'
import { delegatedFile, markSpawned, records } from './world'
import type { Checkout, Options, World } from './world'
import { coveredSkips, gatedCheckout, gateOptions, seedDelegatedChild, seedUnit } from '../../.claude-plugin/types/working-agreement/tests/support/parallel-worktrees'
import { coordinator } from './builders'
export * from '../../.claude-plugin/types/working-agreement/tests/support/parallel-worktrees'

/** A gated checkout with two finished children, and the world options whose gate command fails on chosen trees. */
export interface TwoChildren { live: Checkout; options: Options }

/** The full SHA child `b`'s tip carries in the delegation workflow, the reference workflow's `b1`. */
export const tipB = `b1${'0'.repeat(38)}`

/**
 * Lists the delegated-commit records the mod wrote.
 * @param world - The world.
 * @returns The decoded records.
 */
export const readDelegated = (world: World): unknown[] =>
  [...world.files].filter(([path]) => path.startsWith(`${records}/delegated/`)).map(([, text]) => JSON.parse(text) as unknown)

/**
 * Seeds the delegated child and its parent as the unit sessions spawn started for issues 2 and 1, as a coordinator reads them.
 * @param world - The world.
 * @param issues - The issues the scope delegates.
 */
export async function seedSpawnedChild(world: World, issues?: number[]): Promise<void> {
  await seedDelegatedChild(world, issues)
  markSpawned(world, [1], 'parent')
  markSpawned(world, [2], 'child')
}

/**
 * Builds the gated delegation workflow with a second finished child, `b` (issue 3, cut from `par` at `p1`), in its own worktree.
 * @param redAt - The commits whose tree fails the gate's command when a gating Verify checks them out.
 * @returns The checkout, and the world options whose command fails on those trees.
 */
export function twoChildren(redAt: string[] = []): TwoChildren {
  const live = gatedCheckout()
  live.worktrees = { ...live.worktrees, '/b': { branch: 'b' } }
  const spawnCode = () => redAt.includes(live.worktrees?.['/par.verify']?.head ?? '') ? 1 : 0
  return { live, options: { session: coordinator, ...gateOptions, spawnCode, spawnOutput: 'check: 1 failing' } }
}

/**
 * Seeds both children of the two-children workflow as finished delegated units in this coordinator's scope.
 * @param world - The world.
 */
export async function seedTwoChildren(world: World): Promise<void> {
  await seedDelegatedChild(world, [1, 2, 3])
  await seedUnit(world, 'child-b', { branch: 'b', issues: [3] }, { skips: coveredSkips(), base: 'p1', baseBranch: 'par' })
  world.files.set(delegatedFile(tipB), JSON.stringify({ v: 1, key: tipB, sha: tipB, branch: 'b' }))
  markSpawned(world, [3], 'child-b')
  world.nativeParents[3] = 1
}
