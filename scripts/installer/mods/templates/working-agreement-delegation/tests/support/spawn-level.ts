export { buildRedEntry } from './builders'
import { makeUnitBoxes, records, testEpoch } from './world'
import type { World } from './world'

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
