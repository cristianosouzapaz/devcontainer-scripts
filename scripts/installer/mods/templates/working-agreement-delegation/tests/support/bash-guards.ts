import './world'
import { buildScope, createWorld, markSpawned, root, scopeFile } from './world'
import type { Options } from './world'
export * from '../../.claude-plugin/types/working-agreement/tests/support/bash-guards'

/**
 * Arranges a unit session on `feat` for issue 3 at a Fix's start, delegated by the coordinator `coord` unless told otherwise; its flow is
 * seeded with no declared base, so a row whose commands reach the unit's branch checks gives the unit its own.
 * @param on - The hook registrar.
 * @param options - Further world options.
 * @param isDelegated - Whether a scope delegates issue 3.
 * @returns Once arranged.
 */
export async function arrangeUnit(on: Parameters<typeof createWorld>[0], options: Options = {}, isDelegated = true): Promise<void> {
  const world = createWorld(on, { branch: 'feat', graph: { commits: { a: { parents: [], files: { f: 'a' } } }, refs: { main: 'a', 'origin/main': 'a', feat: 'a' }, aliases: { pu: 'push' } } },
    { session: { flow: 'fix', issues: [3], info: { 3: { title: 'x', labels: ['ready-for-agent'] } } }, ...options })
  if (options.verifyFile !== undefined) world.files.set(`${root}/.claude/working-agreement.json`, options.verifyFile)
  markSpawned(world, [3])
  if (isDelegated) world.files.set(scopeFile('coord'), buildScope('coord', [3]))
  await world.ready
}
