import type { HookFailure } from 'claude-code'

import { describeHookError } from '../domain/messages'
import { describeUnknown } from '../domain/outcome'

/** The stops of the long tool dispatches in flight, by call, since the engine never aborts a hook beneath a guard it dropped. */
export type StoppableCalls = Map<string, Set<AbortController>>

/** Why a call the engine dropped got no answer from its own hook. */
export const dropCause = "the engine dropped this call after the mod's hooks ran past their time budget"

/**
 * Names a call for its stop handle: its tool use id, which the guard above reads on the same call, or its tool when the engine gave none.
 * @param event - The call.
 * @returns The key.
 */
export function callKey(event: { tool: string; tool_use_id?: string }): string {
  return event.tool_use_id || event.tool
}

/**
 * Runs a long tool dispatch that the guard above it can stop once the engine dropped its call; the stop is registered before the
 * dispatch awaits anything, so a drop at any point finds it.
 * @param calls - The caller's own dispatches in flight.
 * @param call - The call's key, from callKey.
 * @param signal - The dispatch's cancellation signal.
 * @param work - The dispatch, given a signal that also aborts when the guard stops it.
 * @returns What the dispatch returns.
 */
export async function runStoppable<T>(calls: StoppableCalls, call: string, signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const control = new AbortController()
  const controls = calls.get(call) ?? new Set<AbortController>()
  controls.add(control)
  calls.set(call, controls)
  try { return await work(AbortSignal.any([signal, control.signal])) }
  finally {
    controls.delete(control)
    if (!controls.size && calls.get(call) === controls) calls.delete(call)
  }
}

/**
 * Stops the dispatches registered under a call's key.
 * @param calls - The caller's own dispatches in flight.
 * @param call - The call's key, from callKey.
 * @returns How many dispatches it stopped.
 */
export function stopCalls(calls: StoppableCalls, call: string): number {
  const controls = [...calls.get(call) ?? []]
  for (const control of controls) control.abort()
  return controls.length
}

/**
 * Words the answer of a mod tool's call the guard had passed on when its hooks failed: one that threw names its error and that whether it
 * took effect is unknown; one the engine dropped is stopped where the guard can stop it, or said to maybe still run.
 * @param tool - The tool's name, without the mod's prefix.
 * @param error - How the hooks failed.
 * @param stop - Stops the call's dispatches and tells how many it stopped.
 * @returns The answer's text.
 */
export function describeDropped(tool: string, error: HookFailure, stop: () => number): string {
  if (error.kind !== 'timeout') return describeUnknown(tool, describeHookError(error), 'its effect')
  if (!stop()) return `${tool} may still be running: ${dropCause}, and the mod cannot stop it; wait, check its effect, and only then call it again.`
  return `${tool} stopped: ${dropCause}; the mod stopped it, and it may have done part of its work, so read the parent branch before anything else; call it again.`
}
