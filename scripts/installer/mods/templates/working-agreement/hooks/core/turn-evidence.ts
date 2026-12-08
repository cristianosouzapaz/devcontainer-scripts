import { moduleState } from '../lib/module-state'

/** What a prompt that starts a turn hands it: whether it only delivered informs, or entered as a wake that found no mail. */
export interface EnteringFlags { isInformOnly: boolean; isEmptyDoorbell: boolean }

/**
 * What the running turn owes its Stop: whether it sent a message after the last mail it took, the exemptions its entering prompt handed
 * it, whether this load saw it start, and whether its turn end already asked for a message, once, as a turn this load did not see start.
 */
export interface TurnFlags extends EnteringFlags { id: string | null; hasSent: boolean; hasTakenMail: boolean; isVouched: boolean; isRepeatAsked: boolean }

// why: a new process hears its first prompt and turn start, so it never asks for a turn it did not see; a reload starts this module over in the middle of whatever runs, which its session start notes.
const memory = moduleState(() => ({ turn: null as TurnFlags | null, entering: null as EnteringFlags | null }))

/**
 * Builds the turn a load holds before it heard a turn start or end: one may run, of which it saw nothing.
 * @returns The turn.
 */
function unvouchedTurn(): TurnFlags {
  return { id: null, hasSent: false, hasTakenMail: false, isInformOnly: false, isEmptyDoorbell: false, isVouched: false, isRepeatAsked: false }
}

/** Notes that this module began by a reload of the mod, or cannot tell, so a turn may run of which it saw nothing until it hears a turn start or end. */
export function noteReload(): void {
  memory.turn ??= unvouchedTurn()
}

/**
 * Starts the main loop's turn, which takes the flags of the prompt that entered for it.
 * @param id - The turn's id.
 */
export function startTurn(id: string): void {
  memory.turn = { id, hasSent: false, hasTakenMail: false, isInformOnly: memory.entering?.isInformOnly ?? false, isEmptyDoorbell: memory.entering?.isEmptyDoorbell ?? false, isVouched: true, isRepeatAsked: false }
  memory.entering = null
}

/**
 * Ends the main loop's turn; an end that names another turn this load saw start is stale and ends nothing.
 * @param id - The turn's id.
 */
export function endTurn(id: string): void {
  memory.entering = null
  if (memory.turn?.isVouched && memory.turn.id !== id) return
  memory.turn = null
}

/**
 * Notes the flags a prompt starting a turn hands it, before its `turn.start`, or that the latest prompt hands none.
 * @param flags - The flags, or null for a prompt that starts no turn of its own.
 */
export function noteEnteringPrompt(flags: EnteringFlags | null): void {
  memory.entering = flags
}

/** Notes a message the agent sent in the running turn. */
export function noteSent(): void {
  if (memory.turn) memory.turn = { ...memory.turn, hasSent: true }
}

/**
 * Notes mail the running turn took: a message sent before it no longer reports on what the turn does next, unless every message
 * taken is an inform, which asks for nothing.
 * @param kinds - The kinds of the messages taken.
 */
export function noteMailTaken(kinds: readonly string[]): void {
  if (memory.turn && kinds.some(kind => kind !== 'inform')) memory.turn = { ...memory.turn, hasSent: false, hasTakenMail: true }
}

/** Notes work in the running turn, after which it no longer counts as an empty doorbell. */
export function noteWorked(): void {
  if (memory.turn) memory.turn = { ...memory.turn, isEmptyDoorbell: false }
}

/** Notes that the turn end of a turn this load did not see start asked for a message, which it then asks once only. */
export function noteRepeatAsked(): void {
  if (memory.turn) memory.turn = { ...memory.turn, isRepeatAsked: true }
}

/**
 * Tells whether a turn may be running: one this load saw start and not end, or one it cannot rule out, as after a reload.
 * @returns Whether one may.
 */
export const isTurnRunning = (): boolean => memory.turn !== null

/**
 * Reads what the running turn owes its Stop.
 * @returns The flags, or null between turns.
 */
export const readTurnFlags = (): TurnFlags | null => memory.turn
