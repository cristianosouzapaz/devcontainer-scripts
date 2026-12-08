import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { createEmptySession } from '../../hooks/domain/records'
import type { SessionRecord } from '../../hooks/domain/records'
import { diagnosisComment, fixed } from './builders'
import { callModTool, inside } from './helpers'
import { coveredSkips } from './parallel-worktrees'
import { createAgent, herdrRuns, hostWaitMs, repository, serveUnit } from './spawn'
import { buildScope, createWorld, records, scopeFile } from './world'
import type { Checkout, Options, World } from './world'

/** What a dependent's plan line and spawn say about it, both read before either is asserted. */
export interface Judged { plan: string; spawn: { text: string; isError: boolean }; started: string[] }

/** What a test expects of a dependent's judgement, each text a matcher. */
export interface ExpectedJudgement { plan: unknown; spawn: { text: unknown; isError: boolean }; started: unknown[] }

/** The unit every succession case works: issue 7 on its own branch, which no spawn record names. */
export const unit = { branch: 'feat/7-parent-work', issues: [7] }

/** The coordinator chat that plans and spawns issue 12, blocked by issue 7. */
const coordinator = 'coord'

/** What plan and spawn say once issue 7's head judges it finished: plan blocks issue 12 on issue 7's finished unit, and spawn starts issue 12. */
export const dependentStarts = { plan: expect.stringContaining('blocked by #7 (finished)'), spawn: { text: expect.any(String), isError: false },
  started: [expect.stringContaining('issue-12')] }

/**
 * Builds the repository checked out on issue 7's branch, in git's worktree listing too, so every chat of the world declares on it.
 * @returns The checkout.
 */
export const unitCheckout = (): Checkout => ({ ...repository(), branch: unit.branch, worktrees: { '/repo': { branch: unit.branch } } })

/**
 * Builds issue 7's Fix unit, past Code and Verify with its fix approved, in chat `sid` on its branch, inside herdr so a coordinator's spawn reaches
 * its dependency verdict; each `/clear` moves the world to the next chat id.
 * @param on - The hook registrar.
 * @param ids - The chat id each `/clear` moves to, in order.
 * @param options - World options laid over the unit's.
 * @param checkout - The repository, which a test changes to move the chat's branch or commit.
 * @returns The world, in chat `sid`, whose cache of issue 7's comments predates the approval.
 */
export async function arrangeUnit(on: Parameters<typeof createWorld>[0], ids: string[], options: Options = {},
  checkout = unitCheckout()): Promise<World> {
  const queue = [...ids]
  // why: this probe precedes the world, whose command handler ends the chain.
  on('command.run', { command: 'clear' }, (_$, event, next) => { world.chat.id = queue.shift() ?? world.chat.id; return next(event) })
  const agent = createAgent()
  const world = createWorld(on, checkout, {
    session: { flow: 'fix', issues: [7], info: { 7: { title: 'x', labels: ['ready-for-agent'], comments: [] } } },
    unit: { ...fixed, skips: coveredSkips() }, issueLabels: { 7: ['ready-for-agent'], 12: ['ready-for-agent'] }, issues: { 7: 'OPEN', 12: 'OPEN' },
    comments: { 7: [{ ...diagnosisComment, url: fixed.approval! }] }, blockers: { 12: [7] }, herdrEnv: inside, herdrReply: serveUnit([], agent), ...options,
  })
  // why: the started unit takes its start mail, so spawn's acknowledgement wait ends.
  agent.world = world
  await world.ready
  return world
}

/**
 * Declares issue 7 again in chat `sid`, through declare_flow, so its record and declaration are on disk for another session to join.
 * @param $ - The engine.
 */
export async function declareInSid($: Engine): Promise<void> {
  expect(await callModTool($, 'declare_flow', { flow: 'fix', issues: [7] })).toEqual({ text: expect.stringContaining('Flow declared'), isError: false })
}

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
 * Names a session's mirror.
 * @param sessionId - The session.
 * @returns The mirror's path.
 */
export const mirrorFile = (sessionId: string): string => `${records}/s/${sessionId}.json`

/**
 * Reads a session's mirror as other sessions read it.
 * @param world - The world.
 * @param sessionId - The session.
 * @returns The mirrored record, undefined when it has none.
 */
export function readMirror(world: World, sessionId: string): SessionRecord | undefined {
  const text = world.files.get(mirrorFile(sessionId))
  return text === undefined ? undefined : JSON.parse(text) as SessionRecord
}

/**
 * Reads the link a session's entry of a unit records to the session it continues.
 * @param record - The session's record.
 * @param identity - The unit.
 * @returns The linked session, undefined when the entry records none or the record holds no entry of the unit.
 */
export function readLink(record: SessionRecord | undefined, identity = unit): string | undefined {
  const entry = record?.units.find(each => each.identity.branch === identity.branch && each.identity.issues.join() === identity.issues.join())
  return (entry as { carriedFrom?: string } | undefined)?.carriedFrom
}
