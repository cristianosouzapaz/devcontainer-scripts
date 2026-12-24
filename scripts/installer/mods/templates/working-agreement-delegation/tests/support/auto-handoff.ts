import './world'
import { arrangeUnit as arrangeLongUnit, quiet } from '../../.claude-plugin/types/working-agreement/tests/support/auto-handoff'
import type { Unit } from '../../.claude-plugin/types/working-agreement/tests/support/auto-handoff'
import { mailBox, unitAt } from './mail'
import { markSpawned, records, seedDelegation } from './world'
import type { createWorld, Options, World } from './world'
export * from '../../.claude-plugin/types/working-agreement/tests/support/auto-handoff'

/** The mod's own mail-wake monitor as the engine lists it in a Stop's background tasks. */
export const modMonitor = quiet.tasks![0]!

/** The unit's spawn record. */
export const spawnFile = `${records}/spawn/1.json`

/** The unit's mailbox. */
export const unitBox = mailBox(1)

/**
 * Builds a delegated, long unit at Code of a Fix whose `/clear` moves to the chats given, one per `/clear`.
 * @param on - The test's hook registration.
 * @param ids - The chat id each `/clear` moves to.
 * @param changes - World options added to the unit's.
 * @param isDelegated - Whether a coordinator's scope covers the unit.
 * @returns The unit.
 */
export function arrangeUnit(on: Parameters<typeof createWorld>[0], ids: string[] = ['next'], changes: Options = {}, isDelegated = true): Unit {
  const unit = arrangeLongUnit(on, ids, changes)
  if (isDelegated) seedDelegation(unit.world, 'coord', [1])
  else markSpawned(unit.world, [1])
  return unit
}

/**
 * Delivers a coordinator's inform into the unit's mailbox, as its send leaves it.
 * @param world - The world.
 * @param id - The message's id.
 * @param body - Its text.
 * @param kind - Its kind.
 * @param directory - Where it lands: `new` unread, `cur` already taken.
 */
export function deliver(world: World, id: string, body: string, kind = 'inform', directory: 'new' | 'cur' = 'new'): void {
  world.files.set(`${unitBox}/${directory}/${id}.1.json`, JSON.stringify({ v: 2, id, kind, from: 'coordinator-coord', to: unitAt(1), issue: 1, in_reply_to: '', seq: 1,
    created_at: '2026-11-03T00:00:00.000Z', expects: '', attempt: 1, body, refs: [], author: 'agent', options: [] }))
}
