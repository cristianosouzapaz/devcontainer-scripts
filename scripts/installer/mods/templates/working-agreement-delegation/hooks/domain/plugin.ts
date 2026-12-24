// why: one file per plugin, never copied: every plugin keeps its own copy with its own values, so a copied file names its plugin through it.

/** The plugin's name, as the engine knows it and keys its state. */
export const pluginName = 'working-agreement-delegation'

/** The prefix the engine gives every tool this plugin registers. */
export const toolPrefix = 'mcp__working-agreement-delegation__'

/** The prefix the engine gives every tool the core plugin registers. */
export const coreToolPrefix = 'mcp__working-agreement__'

/** The id of the core's Flow pane, which the layer's section is drawn on. */
export const corePane = 'working-agreement'

/** The tag that marks the plugin's text the agent reads. */
export const tag = '[working-agreement-delegation]'
