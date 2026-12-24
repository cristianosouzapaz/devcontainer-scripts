import './world'
import { registerDelegationSurface } from '../../hooks/delegation-catalog'
import { registerDelegationTool, toolClasses } from '../../hooks/core/delegation-tools'
import type { ToolClass } from '../../hooks/core/engine-port'
export * from '../../.claude-plugin/types/working-agreement/tests/support/live-copy'

/**
 * Fills the layer's class map by registering its tools against an engine that only records, since the kit loads its own copy of the plugin,
 * and answers the names of one class.
 * @param toolClass - The class.
 * @returns The names the map classes so, in registration order.
 */
export async function listToolsOfClass(toolClass: ToolClass): Promise<string[]> {
  await registerDelegationSurface((declared, spec) => registerDelegationTool(async () => undefined, declared, spec))
  return [...toolClasses].filter(([, declared]) => declared === toolClass).map(([name]) => name)
}
