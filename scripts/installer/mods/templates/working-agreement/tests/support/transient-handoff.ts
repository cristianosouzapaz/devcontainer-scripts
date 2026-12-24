import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { createFeaturePort } from '../../hooks/core/feature-port'
import type { HandoffPort } from '../../hooks/features/handoff'
import { armHandoffTurn, judgeAutoHandoff, noteHandoffPrompt, startHandoff } from '../../hooks/features/handoff'
import { createModuleHarness, newProcess } from './reload'
import type { ModuleHarness } from './reload'
import { readFlowStatus, startSession } from './helpers'
import type { World } from './world'
import { arrangeUnit, enterPrompt, handoffRuns, turn } from './auto-handoff'
import { callNoun } from './noun-caller'
import { underTest } from './under-test'
import { handoffTurnText } from './world'

/** The tail of a wording that holds every later automatic handoff. */
const held = 'automatic handoffs stop in this session until /flow handoff'

/** The kinds the engine names as API errors that may clear on their own. */
export const transientKinds = ['rate_limit', 'overloaded', 'server_error'] as const

/** Words a first attempt whose API error's kind is not known yet. */
export const unknownYet = `the /handoff turn ended on an API error whose kind is not known yet; ${held}, unless the error proves transient`

/**
 * Words a first attempt a transient API error failed.
 * @param kind - The error's kind.
 * @returns The reason.
 */
export const transient = (kind: string): string => `the /handoff turn ended on an API error (${kind}); automatic handoff retries at the next quiet turn that answers`

/**
 * Words a retry an API error failed.
 * @param kind - The error's kind, as the reason names it.
 * @returns The reason.
 */
export const onRetry = (kind: string): string => `the /handoff turn ended on an API error on its retry (${kind}); ${held}`

/**
 * Reads the failed handoff the chat shows.
 * @param world - The world.
 * @returns Its reason, or undefined when the chat shows none.
 */
export const readFailure = (world: World): string | undefined => {
  const handoff = world.sessions.get(world.chat.id)?.handoff
  return handoff?.state === 'failed' ? handoff.reason : undefined
}

/**
 * Reads the Handoff row of the Flow pane.
 * @param $ - The engine.
 * @returns The row.
 */
export const readHandoffRow = async ($: Engine): Promise<string | undefined> => ((await readFlowStatus($)) ?? '').split('\n').find(line => line.startsWith('Handoff'))

/**
 * Asks the core's noun for an automatic handoff at a turn's end, as the delegation layer asks once its own gates passed. The test loads
 * `nounCaller`.
 * @param $ - The engine.
 * @param turnId - The turn that ended.
 * @param reason - How it ended.
 * @returns The noun's answer.
 */
export const askAutomatic = ($: Engine, turnId: string, reason = 'answer'): Promise<unknown> => callNoun($, 'step', { form: 'automatic', turnId, reason })

/**
 * Runs a long unit to its first automatic handoff, asked for through the noun and queued after an earlier prompt with id Q. The test
 * loads `nounCaller`.
 * @param $ - The engine.
 * @param on - The test's hook registration.
 * @param changes - World options added to the unit's.
 * @returns The world.
 */
export async function queueHandoff($: Engine, on: Parameters<typeof arrangeUnit>[0], changes: Parameters<typeof arrangeUnit>[2] = {}): Promise<World> {
  const { world } = arrangeUnit(on, ['next', 'third'], changes)
  // why: the tick, which retries what a turn end could not do, is armed at the session's start.
  await startSession($)
  await enterPrompt($, 'work', 'Q')
  await turn($, world, 'w')
  expect(await askAutomatic($, 'w')).toEqual({ kind: 'started' })
  await world.clock.settle()
  expect(handoffRuns(world)).toBe(1)
  return world
}

/**
 * Starts a long unit's handoff in a direct-dispatch module, after an earlier prompt Q, and enters its `/handoff`
 * prompt P, so a reload can replace the module's memory while the records stay.
 * @param on - The test's hook registration.
 * @param isRetry - Whether the handoff retries a failed one.
 * @param isAutomatic - Whether the mod starts it by itself, as opposed to a typed /flow handoff.
 * @returns The harness and its feature port.
 */
export async function startDirect(on: Parameters<typeof arrangeUnit>[0], isRetry = false, isAutomatic = true): Promise<{ harness: ModuleHarness; port: HandoffPort }> {
  const { world } = arrangeUnit(on)
  underTest.coverUnit(world)
  const harness = createModuleHarness(world)
  await newProcess(harness)
  const port = createFeaturePort(harness.port)
  await noteHandoffPrompt(port, 'work', 'Q')
  await startHandoff(port, isAutomatic, isRetry)
  await world.clock.settle()
  await noteHandoffPrompt(port, '/handoff args', 'P')
  armHandoffTurn('h', handoffTurnText(world))
  return { harness, port }
}

/**
 * Judges a quiet answer turn's automatic handoff in a direct-dispatch module, the session long.
 * @param port - The feature port.
 * @returns The outcome: started, or held with its gate.
 */
export async function judgeQuietAnswer(port: HandoffPort): Promise<string> {
  // why: the direct-dispatch port reads no context size, so the session is marked long as a turn end in the engine marks it.
  await port.withLock(() => port.updateSession(session => ({ ...session, isLong: true })))
  const outcome = await judgeAutoHandoff(port, 'later', 'answer')
  return outcome.kind === 'held' ? `held: ${outcome.gate}` : outcome.kind
}

/**
 * Expects a failed handoff to hold: asked for at a later quiet answer turn's end, the noun starts none. The test loads `nounCaller`.
 * @param $ - The engine.
 * @param world - The world.
 */
export async function expectHeld($: Engine, world: World): Promise<void> {
  expect(readFailure(world)).toBeDefined()
  const runs = handoffRuns(world)
  await turn($, world, 'later')
  expect(await askAutomatic($, 'later')).toMatchObject({ kind: 'held', gate: 'handoff recorded' })
  expect(handoffRuns(world)).toBe(runs)
}
