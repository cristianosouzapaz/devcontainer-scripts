import type { ToolSpec } from 'claude-code'
import type { ToolClass } from './engine-port'

/** The class each of the layer's tools declared at its registration, by its name without the mod's prefix; the layer's only list of tool classes. */
export const toolClasses = new Map<string, ToolClass>()

/**
 * Registers one of the layer's tools with the class it declares, which the layer's map records first, so every registration names its class.
 * @param register - Registers one tool with its class through the engine.
 * @param toolClass - The tool's class, read or write.
 * @param spec - The tool as the engine takes it.
 * @returns Once the engine registered it; rejects, registering nothing, for a class other than read or write or one that changes.
 */
export async function registerDelegationTool(register: (toolClass: ToolClass, spec: ToolSpec) => Promise<void>, toolClass: ToolClass, spec: ToolSpec): Promise<void> {
  const held = toolClasses.get(spec.name)
  // why: the class decides what a copy that is not live refuses, so a value the type cannot stop at run time refuses the registration.
  if (toolClass !== 'read' && toolClass !== 'write') throw new Error(`tool ${spec.name} declares the class ${String(toolClass)}, not read or write`)
  if (held && held !== toolClass) throw new Error(`tool ${spec.name} declares the class ${toolClass} after ${held}`)
  toolClasses.set(spec.name, toolClass)
  await register(toolClass, spec)
}
