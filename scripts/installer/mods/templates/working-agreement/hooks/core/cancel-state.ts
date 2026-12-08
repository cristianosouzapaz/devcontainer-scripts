import type { Envelope } from '../domain/mail'
import type { Read } from '../lib/read'
import { formatErrorLine } from '../lib/result'
import type { EnginePort } from './engine-port'
import { readOwedCancels } from './mailbox'
import { readSeededState } from './session-records'

/**
 * Reads the cancels that gate this unit's tools: owed a done and not lifted by the user, the lifted ids coming from the same raw engine
 * snapshot as the declared issues. It never throws: a read that failed is unreadable.
 * @param port - The engine calls.
 * @returns The gating cancels; absent outside a unit session; unreadable when whether one is owed cannot be known.
 */
export async function readGatingCancels(port: EnginePort): Promise<Read<Envelope[]>> {
  try {
    const held = await readSeededState(port)
    if (held.kind !== 'found') return held
    const owed = await readOwedCancels(port, held.value)
    if (owed.kind !== 'found') return owed
    const lifted = held.value.liftedCancels ?? []
    return { kind: 'found', value: owed.value.filter(envelope => !lifted.includes(envelope.id)) }
  } catch (error) {
    return { kind: 'unreadable', failure: { what: "this unit's owed cancels", error: formatErrorLine(error), check: '`git rev-parse --git-common-dir` and the unit\'s mailbox under it' } }
  }
}

/**
 * Tells whether a cancel gates this unit's tools; an unknown cancel state counts as gating, so nothing that the gate would deny starts.
 * @param port - The engine calls.
 * @returns Whether one gates them.
 */
export async function isCancelGating(port: EnginePort): Promise<boolean> {
  const read = await readGatingCancels(port)
  return read.kind === 'unreadable' || (read.kind === 'found' && read.value.length > 0)
}
