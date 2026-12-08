import type { Engine } from 'claude-code/testing'

import type { EnginePort } from '../../hooks/core/engine-port'
import { createFeaturePort } from '../../hooks/core/feature-port'
import type { HandoffPort } from '../../hooks/features/handoff'
import { armHandoffTurn, judgeAutoHandoff, noteHandoffPrompt, noteHandoffStop, startHandoff } from '../../hooks/features/handoff'
import type { HandoffState } from '../../types'
import { createModuleHarness, newProcess } from './reload'
import type { ModuleHarness } from './reload'
import type { World } from './world'
import { arrangeUnit, enterPrompt, quiet } from './auto-handoff'
import { transient, transientKinds, unknownYet } from './transient-handoff'
import { handoffTurnText } from './world'

/**
 * Builds the failed record a first attempt's /handoff turn leaves when it ends on an API error with prompt id P, as the turn end writes
 * it: worded as retried for a transient kind, as not known yet with no kind, and as a plain error end for any other kind.
 * @param kind - The StopFailure's kind attached before the error end, or undefined for none yet.
 * @param key - The handoff's key.
 * @returns The record's handoff.
 */
export function buildFirstFailure(kind?: string, key = 'sid:0'): HandoffState {
  const apiError = { key, promptId: 'P', ...kind === undefined ? {} : { kind } }
  if (kind === undefined) return { state: 'failed', reason: unknownYet, apiError }
  const isTransient = (transientKinds as readonly string[]).includes(kind)
  return { state: 'failed', reason: isTransient ? transient(kind) : 'turn ended with error', apiError }
}

/**
 * Builds a delegated long unit whose first automatic handoff already failed, its notice delivered, after an earlier prompt with id Q, so
 * a test drives only what follows the failure.
 * @param $ - The engine.
 * @param on - The test's hook registration.
 * @param failure - The failed record, as `buildFirstFailure` gives it.
 * @param changes - World options added to the unit's.
 * @returns The world.
 */
export async function arrangeFailed($: Engine, on: Parameters<typeof arrangeUnit>[0], failure: HandoffState,
  changes: Parameters<typeof arrangeUnit>[2] = {}): Promise<World> {
  const { world } = arrangeUnit(on, ['next', 'third'], { ...changes, session: { flow: 'fix', handoff: failure } })
  await enterPrompt($, 'work', 'Q')
  return world
}

/**
 * Writes a failed handoff onto the record of the chat a `/clear` moved to, at its current version, as its own failed first attempt
 * would leave it.
 * @param world - The world, in the chat a `/clear` moved to.
 * @param failure - The failed record.
 */
export async function writeFailure(world: World, failure: HandoffState): Promise<void> {
  const { value, version } = await world.directSessionState.readSessionState()
  if (!value) throw new Error(`no record for chat ${world.chat.id}`)
  if (!await world.directSessionState.writeSessionState({ ...value, handoff: failure }, version)) throw new Error(`the failure's write to chat ${world.chat.id} was refused`)
}

/**
 * Starts a delegated long unit's automatic handoff in a direct-dispatch module, after an earlier prompt Q, and enters its `/handoff`
 * prompt P and arms its turn h, with the world options and port calls given, so a test can hold a step its contract races.
 * @param on - The test's hook registration.
 * @param changes - World options added to the unit's.
 * @param overrides - Builds, from the world, the engine calls the harness's port replaces.
 * @returns The harness and its feature port.
 */
export async function startDirectWith(on: Parameters<typeof arrangeUnit>[0], changes: Parameters<typeof arrangeUnit>[2] = {},
  overrides: (world: World) => Partial<EnginePort> = () => ({})): Promise<{ harness: ModuleHarness; port: HandoffPort }> {
  const { world } = arrangeUnit(on, ['next'], changes)
  const harness = createModuleHarness(world, overrides(world))
  await newProcess(harness)
  const port = createFeaturePort(harness.port)
  await noteHandoffPrompt(port, 'work', 'Q')
  await startHandoff(port, true)
  await world.clock.settle()
  await noteHandoffPrompt(port, '/handoff args', 'P')
  armHandoffTurn('h', handoffTurnText(world))
  return { harness, port }
}

/**
 * Runs the direct-dispatch module's tick one minute on, as the engine's repeat would, and lets the work it deferred settle.
 * @param harness - The harness.
 */
export async function tickDirect(harness: ModuleHarness): Promise<void> {
  await harness.world.clock.advance(61000)
  await harness.tick()
}

/**
 * Judges a main-agent turn end's automatic handoff in a direct-dispatch module, the session long and the turn's Stop quiet, so only how
 * the turn ended and the handoff's own state can hold it.
 * @param port - The feature port.
 * @param turnId - The turn.
 * @param reason - How it ended.
 * @returns The outcome: started, or held with its gate.
 */
export async function judgeTurnEnd(port: HandoffPort, turnId: string, reason: string): Promise<string> {
  // why: the direct-dispatch port reads no context size, so the session is marked long as a turn end in the engine marks it.
  await port.withLock(() => port.updateSession(session => ({ ...session, isLong: true })))
  noteHandoffStop(turnId, quiet.tasks, quiet.crons)
  const outcome = await judgeAutoHandoff(port, turnId, reason)
  return outcome.kind === 'held' ? `held: ${outcome.gate}` : outcome.kind
}
