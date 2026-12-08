import type { FlowRow } from '../../types'
import { toFlowRow } from '../domain/rows'
import { sessionMemory } from './session-memory'

/** The row kinds a fault is shown as, on the pane and in `/flow status`. */
type FaultKind = 'tools-failed' | 'tools-late' | 'process-read' | 'process-write' | 'process-unknown' | 'publish-fault' | 'mail-fault' | 'wake-off' | 'wake-unknown' | 'delegation-fault' | 'name-fault' | 'host-fault'

/**
 * A fault this load holds: the row kind it is shown as, recorded where it is raised since one fault key can mean two severities, its
 * words, and the cause its callers read.
 */
export interface FaultEntry { kind: FaultKind; text: string; cause: string }

/**
 * Holds a fault of this load under its key until it resolves: a newer fault of the same key replaces it. A fault clears as soon as the
 * operation it is about succeeds again, since it then no longer holds.
 * @param key - The fault, such as `process-write` or `publish:<file>`.
 * @param entry - Its row, words and cause.
 */
export function raiseFault(key: string, entry: FaultEntry): void {
  sessionMemory.faults.set(key, entry)
}

/**
 * Clears a fault once the operation it is about succeeded again.
 * @param key - The fault.
 */
export function clearFault(key: string): void {
  sessionMemory.faults.delete(key)
}

/**
 * Reads the cause of a fault this load holds.
 * @param key - The fault.
 * @returns Its cause, or null while none holds.
 */
export function readFault(key: string): string | null {
  return sessionMemory.faults.get(key)?.cause ?? null
}

/**
 * Reads the row kind of a fault this load holds, which tells a failure from a wait for its outcome.
 * @param key - The fault.
 * @returns Its kind, or null while none holds.
 */
export function readFaultKind(key: string): FaultEntry['kind'] | null {
  return sessionMemory.faults.get(key)?.kind ?? null
}

/**
 * Words the faults this load holds as the pane and `/flow status` show them, in the order of the prefixes given.
 * @param prefixes - The keys or key prefixes to show, in order.
 * @returns Each fault's row.
 */
export function describeFaultRows(prefixes: readonly string[]): FlowRow[] {
  return prefixes.flatMap(prefix => [...sessionMemory.faults].filter(([key]) => key.startsWith(prefix)).map(([, entry]) => toFaultRow(entry)))
}

/**
 * Publishes a fault as its kind's row.
 * @param entry - The fault.
 * @returns The row.
 */
function toFaultRow(entry: FaultEntry): FlowRow {
  return toFlowRow({ kind: entry.kind, value: entry.text })
}
