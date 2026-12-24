import type { PluginState } from 'claude-code'
import type { EnginePort } from './engine-port'
import type { pluginName } from '../domain/plugin'

/** The content currently drawn inside the persistent Flow pane. */
export type PaneView = PluginState[typeof pluginName]['paneView']

/** The core's engine port: the engine port every plugin builds, plus the Flow pane's view, which only the core draws. */
export interface CorePort extends EnginePort {
  readPaneView: () => Promise<PaneView>
  writePaneView: (view: PaneView) => Promise<void>
}

/**
 * Tells whether a port carries the Flow pane's view, as the core's adapter and the test world build it.
 * @param port - The engine calls.
 * @returns Whether the port is the core's.
 */
export function isCorePort(port: EnginePort): port is CorePort {
  return 'readPaneView' in port && 'writePaneView' in port
}
