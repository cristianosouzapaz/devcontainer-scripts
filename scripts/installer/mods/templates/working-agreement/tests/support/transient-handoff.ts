import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { createFeaturePort } from '../../hooks/core/feature-port'
import type { HandoffPort } from '../../hooks/features/handoff'
import { armHandoffTurn, judgeAutoHandoff, noteHandoffPrompt, noteHandoffStop, startHandoff } from '../../hooks/features/handoff'
import { mailBox, readBox } from './mail'
import { createModuleHarness, newProcess } from './reload'
import type { ModuleHarness } from './reload'
import { readFlowStatus } from './helpers'
import type { World } from './world'
import { arrangeUnit, enterPrompt, handoffRuns, quiet, turn } from './auto-handoff'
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
 * Reads the coordinator mail about the unit's handoff failures, in the order it arrived.
 * @param world - The world.
 * @returns The bodies.
 */
export const failureNotices = (world: World): string[] => readBox(world, mailBox('coordinator-coord'), 'new').map(mail => mail.body).filter(body => body.includes('handoff fail'))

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
 * Runs a delegated long unit to its first automatic handoff, queued after an earlier prompt with id Q.
 * @param $ - The engine.
 * @param on - The test's hook registration.
 * @param changes - World options added to the unit's.
 * @returns The world.
 */
export async function queueHandoff($: Engine, on: Parameters<typeof arrangeUnit>[0], changes: Parameters<typeof arrangeUnit>[2] = {}): Promise<World> {
  const { world } = arrangeUnit(on, ['next', 'third'], changes)
  await enterPrompt($, 'work', 'Q')
  await turn($, world, 'w')
  expect(handoffRuns(world)).toBe(1)
  return world
}

/**
 * Expects a quiet answer turn to start no handoff, after a failure notice worded as held.
 * @param $ - The engine.
 * @param world - The world.
 */
export async function expectHeld($: Engine, world: World): Promise<void> {
  expect(readFailure(world)).toBeDefined()
  expect(failureNotices(world).at(-1)).toContain(held)
  const runs = handoffRuns(world)
  await turn($, world, 'later')
  expect(handoffRuns(world)).toBe(runs)
}

/**
 * Starts a delegated long unit's automatic handoff in a direct-dispatch module, after an earlier prompt Q, and enters its `/handoff`
 * prompt P, so a reload can replace the module's memory while the records stay.
 * @param on - The test's hook registration.
 * @param isRetry - Whether the handoff retries a failed one.
 * @returns The harness and its feature port.
 */
export async function startDirect(on: Parameters<typeof arrangeUnit>[0], isRetry = false): Promise<{ harness: ModuleHarness; port: HandoffPort }> {
  const { world } = arrangeUnit(on)
  const harness = createModuleHarness(world)
  await newProcess(harness)
  const port = createFeaturePort(harness.port)
  await noteHandoffPrompt(port, 'work', 'Q')
  await startHandoff(port, true, isRetry)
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
  noteHandoffStop('later', quiet.tasks, quiet.crons)
  const outcome = await judgeAutoHandoff(port, 'later', 'answer')
  return outcome.kind === 'held' ? `held: ${outcome.gate}` : outcome.kind
}
