import { modToolPrefix } from '../domain/messages'
import { moduleState } from '../lib/module-state'

/** The main loop's turn as this load knows it: its id, null for one it did not see start, and whether it saw it start. */
export interface Turn { id: string | null; isVouched: boolean }

// why: a new process hears its first prompt and turn start, so it never asks for a turn it did not see; a reload starts this module over in the middle of whatever runs, which its session start notes.
const memory = moduleState(() => ({ turn: null as Turn | null, called: null as Turn | null }))

/** Notes that this module began by a reload of the mod, or cannot tell, so a turn may run of which it saw nothing until it hears a turn start or end. */
export function noteReload(): void {
  memory.turn ??= { id: null, isVouched: false }
}

/**
 * Starts the main loop's turn.
 * @param id - The turn's id.
 */
export function startTurn(id: string): void {
  memory.turn = { id, isVouched: true }
}

/**
 * Ends the main loop's turn; an end that names another turn this load saw start is stale and ends nothing.
 * @param id - The turn's id.
 */
export function endTurn(id: string): void {
  if (memory.turn?.isVouched && memory.turn.id !== id) return
  memory.turn = null
}

/**
 * Tells whether a turn may be running: one this load saw start and not end, or one it cannot rule out, as after a reload.
 * @returns Whether one may.
 */
export const isTurnRunning = (): boolean => memory.turn !== null

/**
 * Reads the running turn; a new turn is a new object, so a reader can tell it from the one it last saw.
 * @returns The turn, or null between turns.
 */
export const readTurn = (): Turn | null => memory.turn

/**
 * Notes a main-agent call of a tool outside the mod's own in the running turn; a subagent's call and a mod tool's do not count, so the
 * note means the same whichever guard answers the mod's tools.
 * @param event - The tool call, with the subagent that made it, if any.
 */
export function noteToolCall(event: { readonly tool: string; readonly agentId?: string }): void {
  if (!event.agentId && !event.tool.startsWith(modToolPrefix)) memory.called = memory.turn
}

/**
 * Tells whether the running turn made a call noteToolCall counts; a reload mid-turn forgets it.
 * @returns Whether it did.
 */
export const hasTurnCalledTool = (): boolean => memory.turn !== null && memory.called === memory.turn
