import type { Args, EventResult, Frozen, Next } from 'claude-code'

import type { EnginePort } from '../../hooks/core/engine-port'
import { handleOwnPromptEntry } from '../../hooks/handlers/prompt'
import { handleClassicSessionStart, handleSessionStart } from '../../hooks/handlers/session'
import { handleTurnComplete, handleTurnStart } from '../../hooks/handlers/turn'
import { handleStop } from '../../hooks/handlers/worktree'
import { renewModuleState, replaceModuleState } from '../../hooks/lib/module-state'
import type { ModuleSnapshot } from '../../hooks/lib/module-state'
import { createTestPort, createWorld } from './world'
import type { World } from './world'

/** A plugin's own handler of an engine event, over the chain beneath it. */
type Handler<N extends 'session.start' | 'turn.start' | 'turn.complete' | 'classic.SessionStart' | 'classic.Stop' | 'classic.UserPromptSubmit'> =
  (port: EnginePort, event: Frozen<Args<N>>, next: Next<N>) => Promise<EventResult<N>>

/** One loaded plugin as a direct-dispatch harness drives it, since the kit can neither reload a plugin nor reach the memory of the one it loaded. */
export interface ModuleLoad {
  /** Builds the port its handlers run on. */
  createPort: (world: World) => EnginePort
  /** Starts its module state over, as a reload does, and gives back what the state held. */
  renew: () => ModuleSnapshot
  /** Puts a module state back, and gives back what the state held. */
  replace: (snapshot: ModuleSnapshot) => ModuleSnapshot
  start: Handler<'session.start'>
  classicStart: Handler<'classic.SessionStart'>
  turnStart: Handler<'turn.start'>
  turnComplete: Handler<'turn.complete'>
  stop: Handler<'classic.Stop'>
  enterPrompt: Handler<'classic.UserPromptSubmit'>
}

/** The plugin whose tests run, as the shared support builds its world and drives its module. */
interface UnderTest {
  createWorld: typeof createWorld
  load: ModuleLoad
  /** Puts around a unit's session what this plugin needs to act on it: nothing for the core, a coordinator's scope for the layer. */
  coverUnit: (world: World) => void
}

/** The core. A plugin around it puts its own world and load in here before a test runs, so every support file serves both. */
export const underTest: UnderTest = {
  createWorld,
  load: { createPort: createTestPort, renew: renewModuleState, replace: replaceModuleState, start: handleSessionStart, classicStart: handleClassicSessionStart, turnStart: handleTurnStart,
    turnComplete: handleTurnComplete, stop: handleStop, enterPrompt: handleOwnPromptEntry },
  coverUnit: () => {},
}
