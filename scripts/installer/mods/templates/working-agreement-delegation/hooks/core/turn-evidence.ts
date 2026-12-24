import { moduleState } from '../lib/module-state'
import { delegationMemory } from './delegation-memory'
import type { LayerTurn } from './delegation-memory'

/** What a prompt that starts a turn hands it: whether it only delivered informs, or entered as a wake that found no mail. */
export interface EnteringFlags { isInformOnly: boolean; isEmptyDoorbell: boolean }

/** What the running turn owes its Stop, besides the core's turn: whether it sent a message after the last mail it took, the exemptions its entering prompt handed it, and whether its turn end already asked for a message, once, as a turn this load did not see start. */
interface OwedFlags extends EnteringFlags { hasSent: boolean; hasTakenMail: boolean; isRepeatAsked: boolean }

/** The running turn with what it owes its Stop. */
export type TurnFlags = LayerTurn & OwedFlags

// why: these flags belong to the turn they were taken under, as the layer's turn start and end know it, and a new turn starts them over.
const memory = moduleState(() => ({ owed: null as (OwedFlags & { of: LayerTurn }) | null, entering: null as EnteringFlags | null }))

/**
 * Notes that this load began by a reload of the mod, so a turn may run of which it saw nothing until it hears a turn start or end.
 */
export function noteLayerReload(): void {
  delegationMemory.turn ??= { id: null, isVouched: false }
}

/**
 * Starts the main loop's turn, as the layer's turn start hears it.
 * @param id - The turn's id.
 */
export function startLayerTurn(id: string): void {
  delegationMemory.turn = { id, isVouched: true }
}

/**
 * Ends the main loop's turn; an end that names another turn this load saw start is stale and ends nothing.
 * @param id - The turn's id.
 */
export function endLayerTurn(id: string): void {
  if (delegationMemory.turn?.isVouched && delegationMemory.turn.id !== id) return
  delegationMemory.turn = null
}

/**
 * Tells whether a turn may be running: one this load saw start and not end, or one it cannot rule out, as after a reload.
 * @returns Whether one may.
 */
export const isLayerTurnRunning = (): boolean => delegationMemory.turn !== null

/**
 * Settles the flags of the running turn: a turn this load saw start takes the entering prompt's flags, once; one it did not starts with none.
 * @returns The flags, or null between turns.
 */
function settleOwed(): (OwedFlags & { of: LayerTurn }) | null {
  const turn = delegationMemory.turn
  if (!turn) return null
  if (memory.owed?.of === turn) return memory.owed
  const entering = turn.isVouched ? memory.entering : null
  if (turn.isVouched) memory.entering = null
  memory.owed = { of: turn, hasSent: false, hasTakenMail: false, isRepeatAsked: false, isInformOnly: entering?.isInformOnly ?? false, isEmptyDoorbell: entering?.isEmptyDoorbell ?? false }
  return memory.owed
}

/**
 * Replaces some of the running turn's flags; between turns nothing changes.
 * @param change - The flags to set.
 */
function updateOwed(change: Partial<OwedFlags>): void {
  const owed = settleOwed()
  if (owed) memory.owed = { ...owed, ...change }
}

/**
 * Notes the flags a prompt starting a turn hands it, before its `turn.start`, or that the latest prompt hands none.
 * @param flags - The flags, or null for a prompt that starts no turn of its own.
 */
export function noteEnteringPrompt(flags: EnteringFlags | null): void {
  // why: a prompt during a turn must not take away the flags that turn's own entering prompt handed it.
  settleOwed()
  memory.entering = flags
}

/** Notes a message the agent sent in the running turn. */
export function noteSent(): void {
  updateOwed({ hasSent: true })
}

/**
 * Notes mail the running turn took: a message sent before it no longer reports on what the turn does next, unless every message
 * taken is an inform, which asks for nothing.
 * @param kinds - The kinds of the messages taken.
 */
export function noteMailTaken(kinds: readonly string[]): void {
  if (kinds.some(kind => kind !== 'inform')) updateOwed({ hasSent: false, hasTakenMail: true })
}

/** Notes work in the running turn, after which it no longer counts as an empty doorbell. */
export function noteWorked(): void {
  updateOwed({ isEmptyDoorbell: false })
}

/** Notes that the turn end of a turn this load did not see start asked for a message, which it then asks once only. */
export function noteRepeatAsked(): void {
  updateOwed({ isRepeatAsked: true })
}

/**
 * Reads what the running turn owes its Stop.
 * @returns The flags, or null between turns.
 */
export function readTurnFlags(): TurnFlags | null {
  const owed = settleOwed()
  if (!owed) return null
  const { of, ...flags } = owed
  return { ...of, ...flags }
}
