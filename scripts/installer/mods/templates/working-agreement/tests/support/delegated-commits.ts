import { noFlow } from './builders'
import { buildScope, createWorld, markSpawned, scopeFile } from './world'
import type { Checkout, Graph, Options, World } from './world'

/** A delegation test's world and its live checkout. */
interface Arranged { world: World; checkout: Checkout }

/**
 * Builds a repository whose unit branch `feat` and side branch `other` start at the default branch, with the git alias `pu`.
 * @returns The history.
 */
const graph = (): Graph => ({
  commits: { a: { parents: [], files: { f: 'a' } } }, refs: { main: 'a', 'origin/main': 'a', feat: 'a', other: 'a' }, aliases: { pu: 'push' },
})

/**
 * Arranges a unit session on `feat` for issue 3, delegated by the coordinator `coord` unless told otherwise.
 * @param on - The hook registrar.
 * @param isDelegated - Whether a scope delegates issue 3.
 * @param options - Further world options.
 * @returns The world and the live checkout.
 */
export function arrange(on: Parameters<typeof createWorld>[0], isDelegated = true, options: Options = {}): Arranged {
  const checkout: Checkout = { branch: 'feat', graph: graph() }
  const world = createWorld(on, checkout, { session: noFlow, ...options })
  markSpawned(world, [3])
  if (isDelegated) world.files.set(scopeFile('coord'), buildScope('coord', [3]))
  return { world, checkout }
}
