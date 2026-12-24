import type { PluginState } from 'claude-code'
import type { EnginePort } from './engine-port'
import type { pluginName } from '../domain/plugin'

/** The layer's section as its slot holds it: its rows, or null once it has none. */
type Section = PluginState[typeof pluginName]['section']

/** A row of the layer's section in the Flow pane. */
export type SectionRow = NonNullable<Section>[number]

/** The layer's engine port: the engine port every plugin builds, plus the slot of its section, which only the layer draws. */
export interface LayerPort extends EnginePort {
  /** The section last written in this chat, undefined before the first write. */
  readSection: () => Promise<Section | undefined>
  writeSection: (rows: Section) => Promise<void>
}

/**
 * Tells whether a port carries the section's slot, as the layer's adapter and its test world build it.
 * @param port - The engine calls.
 * @returns Whether the port is the layer's.
 */
export function isLayerPort(port: EnginePort): port is LayerPort {
  return 'readSection' in port && 'writeSection' in port
}
