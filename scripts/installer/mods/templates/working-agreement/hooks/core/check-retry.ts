import { moduleState } from '../lib/module-state'
import { createGuardMeasure } from './guard-measure'
import { sessionMemory } from './session-memory'

/**
 * The calls the core's guards passed on, by event, since the engine's `next.called` reads false in the `.catch` even after the guard
 * called next, and by guard and tool use id, for an engine that hands the `.catch` a copy of the event.
 */
const passed = moduleState(() => ({ events: new WeakSet<object>(), ids: new Set<string>() }))

/** The core's guard measure, over its own measurements and passed calls. */
export const { measureGuard, guardCatch, describeGuardChecks } = createGuardMeasure(() => ({ guards: sessionMemory.guards, passed }))
