import { moduleState } from '../lib/module-state'
import type { EnginePort } from './engine-port'
import { readSeededState } from './session-records'

/** Who merges this session's unit when the user does not, as last told, with the unit branch it was told for and when. */
interface MergerFact { by: string; session: string; branch: string; at: number }

/** What a note did: refused with no unit, kept when the same fact still stood, or changed who the Merge row names. */
export type MergerNote = 'refused' | 'kept' | 'changed'

/** How long a fact stands after its last renewal: two and a half of its teller's ticks, so one late tick never drops it. */
const mergerTtlMs = 150_000

/** The fact and how many calls were made, in memory only: a reload drops the fact, and its teller renews it. */
const told = moduleState(() => ({ fact: null as MergerFact | null, calls: 0 }))

/**
 * Notes who merges this session's unit, or that the user does again; of calls that overlap, the last one made wins.
 * @param port - The engine calls.
 * @param by - Who merges it, null for the user.
 * @returns What the note did; refused in a session with no unit, whose merge no one can take.
 */
export async function noteMerger(port: EnginePort, by: string | null): Promise<MergerNote> {
  const call = ++told.calls
  if (by === null) {
    const isHeld = told.fact !== null
    told.fact = null
    return isHeld ? 'changed' : 'kept'
  }
  const held = await readSeededState(port)
  const unit = held.kind === 'found' ? held.value.unit : null
  if (held.kind !== 'found' || !unit) return 'refused'
  const { sessionId } = held.value
  const at = await port.now()
  // why: a withdrawal made while this call read the session is newer, so this call never writes over it.
  if (told.calls !== call) return 'kept'
  const isSame = readMerger(sessionId, unit.branch, at) === by
  told.fact = { by, session: sessionId, branch: unit.branch, at }
  return isSame ? 'kept' : 'changed'
}

/**
 * Reads who merges a unit when the user does not.
 * @param session - The session.
 * @param branch - Its unit branch.
 * @param now - The time now, in epoch ms.
 * @returns Who, or null when the user does: none was told, it was told for another session or branch, or it was not renewed in time.
 */
export function readMerger(session: string, branch: string, now: number): string | null {
  const { fact } = told
  return fact?.session === session && fact.branch === branch && now - fact.at <= mergerTtlMs ? fact.by : null
}
