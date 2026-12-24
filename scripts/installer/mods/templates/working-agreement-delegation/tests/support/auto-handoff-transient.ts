import './world'
import type { ModuleHarness } from '../../.claude-plugin/types/working-agreement/tests/support/reload'
export * from '../../.claude-plugin/types/working-agreement/tests/support/auto-handoff-transient'

/**
 * Runs the direct-dispatch module's tick one minute on, as the engine's repeat would, and lets the work it deferred settle.
 * @param harness - The harness.
 */
export async function tickDirect(harness: ModuleHarness): Promise<void> {
  await harness.world.clock.advance(61000)
  await harness.tick()
}
