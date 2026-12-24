import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import type { SessionRecord } from '../../hooks/domain/records'
import { diagnosisComment, fixed } from './builders'
import { callModTool, inside } from './helpers'
import { createHerdr } from './herdr'
import { coveredSkips, repository } from './parallel-worktrees'
import { underTest } from './under-test'
import { records } from './world'
import type { Checkout, createWorld, Options, World } from './world'

/** The unit every succession case works: issue 7 on its own branch, which no spawn record names. */
export const unit = { branch: 'feat/7-parent-work', issues: [7] }

/**
 * Builds the repository checked out on issue 7's branch, in git's worktree listing too, so every chat of the world declares on it.
 * @returns The checkout.
 */
export const unitCheckout = (): Checkout => ({ ...repository(), branch: unit.branch, worktrees: { '/repo': { branch: unit.branch } } })

/**
 * Builds issue 7's Fix unit, past Code and Verify with its fix approved, in chat `sid` on its branch, inside herdr; each `/clear` moves the world to the next chat id.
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
  const world = underTest.createWorld(on, checkout, {
    session: { flow: 'fix', issues: [7], info: { 7: { title: 'x', labels: ['ready-for-agent'], comments: [] } } },
    unit: { ...fixed, skips: coveredSkips() }, issueLabels: { 7: ['ready-for-agent'], 12: ['ready-for-agent'] }, issues: { 7: 'OPEN', 12: 'OPEN' },
    comments: { 7: [{ ...diagnosisComment, url: fixed.approval! }] }, blockers: { 12: [7] }, herdrEnv: inside, herdrReply: createHerdr({ workspaces: [] }), ...options,
  })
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
