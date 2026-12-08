import { buildVerifyRun } from './builders'
import { makeUnitBoxes, records, testEpoch } from './world'
import type { Options, World } from './world'

/**
 * Writes an issue's started spawn record for the session `sid` at a spawn level, with its unit's boxes, as spawn leaves them.
 * @param world - The world.
 * @param level - The record's model, effort and reason.
 * @param issue - The issue, 1 by default.
 */
export function seedSpawnLevel(world: Pick<World, 'files' | 'directories'>, level: Record<string, string>, issue = 1): void {
  world.files.set(`${records}/spawn/${issue}.json`, JSON.stringify({ mailEpoch: testEpoch(issue), isStarted: true, isPrompted: true, mode: 'default', model: 'default', sessionId: 'sid', ...level }))
  makeUnitBoxes(world, issue)
}

/**
 * Builds the unit entry a run of red Verifies leaves: the count the escalation check reads, and the session's own latest run, red on `t1`.
 * @param count - How many consecutive red Verifies the count holds.
 * @returns The entry fields, fresh for each call.
 */
export function buildRedEntry(count: number): Options['unit'] {
  return { verifyRuns: [buildVerifyRun({ tree: 't1', runId: 't1', at: 2, outcome: { kind: 'fail', code: 1, signal: null } })], redVerifies: count }
}
