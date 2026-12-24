// why: one file per plugin, never copied: every plugin keeps its own copy with its own values, so a copied file names its plugin through it.

/** The plugin's name, as the engine knows it and keys its state. */
export const pluginName = 'working-agreement'

/** The prefix the engine gives every tool this plugin registers. */
export const toolPrefix = 'mcp__working-agreement__'

/** The prefix the engine gives every tool the core plugin registers; this plugin is the core, so it is its own prefix. */
export const coreToolPrefix = 'mcp__working-agreement__'

/** The tag that marks the plugin's text the agent reads. */
export const tag = '[working-agreement]'

/**
 * The one hooks module the modules-ahead check will skip: the delegation layer, the core's one naming of it.
 */
export const skippedModule = 'working-agreement-delegation'
