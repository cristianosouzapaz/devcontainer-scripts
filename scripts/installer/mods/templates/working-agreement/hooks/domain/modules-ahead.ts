import { pluginName, skippedModule } from './plugin'

/**
 * Reads the hooks modules nested outside the mod from the list an engine build names, outermost first. The list is the whole set at a
 * load and the mod alone at its own reload, which keeps the order known before; a refresh that omits the mod may add a module anywhere.
 * The delegation layer is left out.
 * @param plugins - The modules the build names, in nesting order.
 * @param known - The modules ahead known before this build, or null when unknown.
 * @returns The modules ahead, or null when the order is unknown.
 */
export function readModulesAhead(plugins: readonly string[], known: readonly string[] | null): readonly string[] | null {
  const index = plugins.indexOf(pluginName)
  if (index < 0) return null
  // why: the delegation layer only adds to the core, so it overrides no guard of the core's though it nests outside it.
  return plugins.length === 1 && known ? known : plugins.slice(0, index).filter(name => name !== skippedModule)
}
