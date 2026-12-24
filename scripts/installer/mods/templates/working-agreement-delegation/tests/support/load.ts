import type { Next } from 'claude-code'

import { underTest } from '../../.claude-plugin/types/working-agreement/tests/support/under-test'
import type { ModuleLoad } from '../../.claude-plugin/types/working-agreement/tests/support/under-test'
import type { EnginePort } from '../../hooks/core/engine-port'
import { handleLayerPrompt, handleLayerTurnComplete, handleLayerTurnStart } from '../../hooks/handlers/delegation'
import { handleDelegationStart } from '../../hooks/handlers/delegation-session'
import { handleLayerStop, handleMailboxStart } from '../../hooks/handlers/mail'
import { renewModuleState, replaceModuleState } from '../../hooks/lib/module-state'
import type { ModuleSnapshot } from '../../hooks/lib/module-state'

/** What both plugins' module state held at one moment. */
interface BothStates { layer: ModuleSnapshot; core: ModuleSnapshot }

/** A layer port's processes, with the runner the core's own code expects, whose errors are the core's classes. */
export interface LayerProcesses { runBeneath?: EnginePort['processes']['run'] }

/** The core's own load, taken before the layer's replaces it. */
const core = { ...underTest.load }

/**
 * Turns a layer port into the one the core's handlers beneath run on.
 * @param port - The layer's port.
 * @returns The port, whose commands fail with the core's error classes.
 */
function beneath(port: EnginePort): EnginePort {
  const { runBeneath } = port.processes as LayerProcesses
  return runBeneath ? { ...port, processes: { ...port.processes, run: runBeneath } } : port
}

/**
 * Builds the layer's load: each of its handlers around the core's on the same event, as the engine nests a dependent plugin, and both
 * plugins' module state renewed together, as a reload of every plugin does.
 * @param createPort - Builds the port the layer's handlers run on.
 * @returns The load.
 */
export function buildLayerLoad(createPort: ModuleLoad['createPort']): ModuleLoad {
  return {
    createPort,
    renew: () => [{ layer: renewModuleState(), core: core.renew() } satisfies BothStates],
    replace: ([held]) => {
      const { layer, core: coreState } = held as BothStates
      return [{ layer: replaceModuleState(layer), core: core.replace(coreState) } satisfies BothStates]
    },
    start: (port, event, next) => handleDelegationStart(port, event, passed => core.start(beneath(port), passed, next)),
    classicStart: (port, event, next) => handleMailboxStart(port, event, ((passed: typeof event) => core.classicStart(beneath(port), passed, next)) as unknown as Next<'classic.SessionStart'>),
    turnStart: (port, event, next) => handleLayerTurnStart(port, event, passed => core.turnStart(beneath(port), passed, next)),
    turnComplete: (port, event, next) => handleLayerTurnComplete(port, event, passed => core.turnComplete(beneath(port), passed, next)),
    stop: (port, event, next) => handleLayerStop(port, event, passed => core.stop(beneath(port), passed, next)),
    enterPrompt: (port, event, next) => handleLayerPrompt(port, event, ((passed: typeof event) => core.enterPrompt(beneath(port), passed, next)) as unknown as Next<'classic.UserPromptSubmit'>),
  }
}
