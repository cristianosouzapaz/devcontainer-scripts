import type { FlowRow } from '../../types'
import { toFlowRow } from '../domain/rows'

/** The row kinds a fault is shown as, on its owner's surfaces. */
type FaultKind = 'tools-failed' | 'tools-late' | 'process-read' | 'process-write' | 'process-unknown' | 'publish-fault' | 'mail-fault' | 'wake-off' | 'wake-unknown' | 'resume-fault' | 'resume-unread' | 'host-fault' | 'record-write'

/**
 * A fault a load holds: the row kind it is shown as, recorded where it is raised since one fault key can mean two severities, its
 * words, and the cause its callers read.
 */
export interface FaultEntry { kind: FaultKind; text: string; cause: string }

/** A fault registry over one owner's faults. */
export interface FaultRegistry {
  /** Holds a fault under its key until it resolves: a newer fault of the same key replaces it. */
  raiseFault: (key: string, entry: FaultEntry) => void
  /** Clears a fault once the operation it is about succeeded again. */
  clearFault: (key: string) => void
  /** Reads the cause of a fault held now, or null while none holds. */
  readFault: (key: string) => string | null
  /** Reads the row kind of a fault held now, or null while none holds. */
  readFaultKind: (key: string) => FaultEntry['kind'] | null
  /** Lists the keys of the faults held now. */
  listFaultKeys: () => string[]
  /** Words the faults held now as their owner's surfaces show them, in the order of the key prefixes given. */
  describeFaultRows: (prefixes: readonly string[]) => FlowRow[]
}

/**
 * Builds a fault registry over the faults its owner keeps for one load, so the core and the delegation layer each hold their own. A fault
 * clears as soon as the operation it is about succeeds again, since it then no longer holds.
 * @param read - Reads the owner's faults, at each use, so a reload that renews them is seen.
 * @returns The registry.
 */
export function createFaultRegistry(read: () => Map<string, FaultEntry>): FaultRegistry {
  return {
    raiseFault: (key, entry) => { read().set(key, entry) },
    clearFault: key => { read().delete(key) },
    readFault: key => read().get(key)?.cause ?? null,
    readFaultKind: key => read().get(key)?.kind ?? null,
    listFaultKeys: () => [...read().keys()],
    describeFaultRows: prefixes => prefixes.flatMap(prefix => [...read()].filter(([key]) => key.startsWith(prefix)).map(([, entry]) => toFlowRow({ kind: entry.kind, value: entry.text }))),
  }
}
