import type { IssueComment } from '../../types'
import type { SessionRecord, UnitEntry } from '../../hooks/domain/records'
import { approvalComment, childRed, fixChild } from './child-merge'
import { records } from './world'
import type { World } from './world'

/** The approval `/flow approve` stores on the child's entry: the comment, and the red it pins, derived from the red as `approve.ts` derives it. */
const approvedChild: Pick<UnitEntry, 'approval' | 'approvedRed'> = {
  approval: approvalComment.url, approvedRed: { argv: childRed.argv, tree: childRed.tree, at: childRed.at, runId: childRed.runId },
}

/**
 * The child's entry fields in `t-cont1` after one real handoff from `sid` and its approval there, beyond its identity: the approval writes
 * the unit merged with `sid`'s evidence back onto the continuation's entry, so it holds the red, the skip and the /handoff skill too.
 */
const approvedContinuationFields: Partial<UnitEntry> = {
  base: 'p1', baseBranch: 'par', carriedFrom: 'sid', skills: ['handoff'], runs: [childRed], skips: [{ step: 'code', reason: 'covered' }],
  delegated: ['/flow approve'], ...approvedChild,
}

/**
 * Builds a session record of the child unit as a mirror holds it, from the world's own chat's record.
 * @param world - The world, whose own chat `sid` is the child's original session.
 * @param sessionId - The session.
 * @param entry - The child's entry fields beyond its identity and empty evidence.
 * @param comments - The issue comments the session caches for issue 2, none cached when absent.
 * @returns The record.
 */
function buildChildSession(world: World, sessionId: string, entry: Partial<UnitEntry>, comments?: IssueComment[]): SessionRecord {
  const own = world.sessions.get('sid')!
  const info = { 2: { ...own.info[2]!, ...comments ? { comments } : {} } }
  return { ...own, role: undefined, handoff: undefined, handoffNotice: undefined, sessionId, unit: fixChild, info,
    units: [{ identity: fixChild, skills: [], verifyRuns: [], runs: [], ...entry }] }
}

/**
 * Writes a session's mirror, as the mod publishes it, last modified at a clock time.
 * @param world - The world.
 * @param session - The session record.
 * @param at - The mirror's modification time, the clock's now when absent.
 */
function writeMirror(world: World, session: SessionRecord, at = world.clock.now()): void {
  const path = `${records}/s/${session.sessionId}.json`
  world.files.set(path, JSON.stringify(session))
  world.modified.set(path, at)
}

/**
 * Rebinds issue 2's spawn record to a session, naming its predecessors, as a handoff's rebind leaves it.
 * @param world - The world.
 * @param sessionId - The session the record names.
 * @param predecessors - The sessions it named before, oldest first.
 */
function rebindChild(world: World, sessionId: string, predecessors: string[]): void {
  const path = `${records}/spawn/2.json`
  world.files.set(path, JSON.stringify({ ...JSON.parse(world.files.get(path)!) as object, sessionId, predecessors }))
}

/**
 * Leaves the child as one real handoff from `sid` to `t-cont1` and its approval there leave it: `sid`'s mirror holds the red and no approval,
 * `t-cont1` holds the carried lifetime with the approval and its comments cache, and the spawn record names `t-cont1`; the world moves to
 * `t-cont1`, so its next call runs in that session.
 * @param world - A spawned-Fix world in its own chat `sid`.
 */
export function seedApprovedContinuation(world: World): void {
  const own = world.sessions.get('sid')!
  writeMirror(world, { ...own, sessionId: 'sid' })
  const continuation = buildChildSession(world, 't-cont1', approvedContinuationFields, [approvalComment])
  world.seedChat('t-cont1', continuation)
  writeMirror(world, continuation)
  rebindChild(world, 't-cont1', ['sid'])
  world.chat.id = 't-cont1'
}

/**
 * Leaves the child as a second real handoff, from `t-cont1` to `u-cont2`, leaves it: `u-cont2` holds only the carried lifetime and the
 * comments cache `t-cont1` held, and the spawn record names it, after `sid` and `t-cont1`.
 * @param world - The world after `seedApprovedContinuation` and the Verify in `t-cont1`.
 */
export function seedSecondContinuation(world: World): void {
  writeMirror(world, buildChildSession(world, 'u-cont2', { base: 'p1', baseBranch: 'par', carriedFrom: 't-cont1' }, [approvalComment]))
  rebindChild(world, 'u-cont2', ['sid', 't-cont1'])
}

/**
 * Leaves the child as an approval in `sid`, then a handoff to `a-cont1` whose cache later lost the approved comment, leave it: `sid`'s mirror,
 * the newer, holds the approval and a cache with the comment; `a-cont1`'s, which the spawn record names, holds the carried lifetime and a cache
 * without it.
 * @param world - A spawned-Fix world in its own chat `sid`.
 */
export function seedStaleAuthority(world: World): void {
  const own = world.sessions.get('sid')!
  const approved = { ...own, sessionId: 'sid', info: { 2: { ...own.info[2]!, comments: [approvalComment] } },
    units: own.units.map(entry => ({ ...entry, ...approvedChild })) }
  writeMirror(world, buildChildSession(world, 'a-cont1', { base: 'p1', baseBranch: 'par', carriedFrom: 'sid' }, []), world.clock.now() - 1)
  writeMirror(world, approved)
  rebindChild(world, 'a-cont1', ['sid'])
}

/**
 * Builds the child's entry `seedApprovedContinuation` writes in `t-cont1`, so a test of the real handoff and approval can pin it whole.
 * @param world - A spawned-Fix world in its own chat `sid`.
 * @returns The entry.
 */
export function buildApprovedContinuationEntry(world: World): UnitEntry {
  return buildChildSession(world, 't-cont1', approvedContinuationFields).units[0]!
}
