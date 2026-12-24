import './world'
import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { createEmptySession } from '../../hooks/domain/records'
import { arrangeUnit as arrangeSuccessionUnit, unitCheckout } from '../../.claude-plugin/types/working-agreement/tests/support/succession'
import { callModTool } from './helpers'
import { createAgent, herdrRuns, hostWaitMs, serveUnit } from './spawn'
import { buildScope, scopeFile } from './world'
import type { createWorld, Options, World } from './world'
export * from '../../.claude-plugin/types/working-agreement/tests/support/succession'

/** What a dependent's plan line and spawn say about it, both read before either is asserted. */
export interface Judged { plan: string; spawn: { text: string; isError: boolean }; started: string[] }

/** What a test expects of a dependent's judgement, each text a matcher. */
export interface ExpectedJudgement { plan: unknown; spawn: { text: unknown; isError: boolean }; started: unknown[] }

/** The coordinator chat that plans and spawns issue 12, blocked by issue 7. */
const coordinator = 'coord'

/** What plan and spawn say once issue 7's head judges it finished: plan blocks issue 12 on issue 7's finished unit, and spawn starts issue 12. */
export const dependentStarts = { plan: expect.stringContaining('blocked by #7 (finished)'), spawn: { text: expect.any(String), isError: false },
  started: [expect.stringContaining('issue-12')] }

/**
 * Moves the world to the coordinator chat, whose scope delegates the issues, and reads one issue's line of its plan.
 * @param $ - The engine.
 * @param world - The world.
 * @param issue - The issue whose line is read.
 * @param scope - The delegated issues.
 * @returns The plan's line for the issue, or the whole plan when it has none.
 */
export async function planDependent($: Engine, world: World, issue = 12, scope = [12]): Promise<string> {
  world.chat.id = coordinator
  if (!world.sessions.has(coordinator)) world.seedChat(coordinator, { ...createEmptySession(coordinator), role: 'coordinator' })
  world.files.set(scopeFile(coordinator), buildScope(coordinator, scope))
  const plan = await callModTool($, 'plan')
  return plan.text.split('\n').find(line => line.startsWith(`#${issue} `)) ?? plan.text
}

/**
 * Reads issue 12's plan line, then spawns it as the coordinator, past the host's start wait, and lists the sessions herdr started; nothing is
 * asserted, so one failure never hides the other's outcome.
 * @param $ - The engine.
 * @param world - The world.
 * @param scope - The delegated issues.
 * @returns The plan line, the spawn's outcome and herdr's agent starts.
 */
export async function judgeDependent($: Engine, world: World, scope = [12]): Promise<Judged> {
  const plan = await planDependent($, world, 12, scope)
  const spawning = callModTool($, 'spawn', { number: 12 })
  await world.clock.advance(hostWaitMs + 300000)
  return { plan, spawn: await spawning, started: herdrRuns(world, 'agent start') }
}

/**
 * Builds what plan and spawn say when issue 7's succession is a named unknown: both name it, and spawn starts nothing.
 * @param named - The text naming the sessions and the links.
 * @param paths - The records the recovery direction names for inspection, in order.
 * @returns The expected judgement.
 */
export function unknownSuccession(named: string, paths: string[]): ExpectedJudgement {
  const unknown = `#7's succession is unknown: ${named}; inspect ${paths.join(', ')} and report the conflict to the user; no authoritative head was selected`
  return { plan: expect.stringContaining(`blocked by #7 (unknown (${unknown}))`), spawn: { text: expect.stringContaining(unknown), isError: true }, started: [] }
}

/**
 * Builds issue 7's Fix unit as the core's support does, on a herdr that starts the unit a coordinator spawns.
 * @param on - The hook registrar.
 * @param ids - The chat id each `/clear` moves to, in order.
 * @param options - World options laid over the unit's.
 * @param checkout - The repository, which a test changes to move the chat's branch or commit.
 * @returns The world, in chat `sid`.
 */
export async function arrangeUnit(on: Parameters<typeof createWorld>[0], ids: string[], options: Options = {}, checkout = unitCheckout()): Promise<World> {
  const agent = createAgent()
  const world = await arrangeSuccessionUnit(on, ids, { herdrReply: serveUnit([], agent), ...options }, checkout)
  // why: the started unit takes its start mail, so spawn's acknowledgement wait ends.
  agent.world = world
  return world
}
