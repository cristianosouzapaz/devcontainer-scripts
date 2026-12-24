import type { EnginePort } from './engine-port'
import type { HeldLock } from './host-lock'
import { delegationMemory } from './delegation-memory'
import { moduleState } from '../lib/module-state'
import { createRecordStore } from './record-io'
import type { ErrorWindow, Removal } from './record-io'
import { clearFault, raiseFault } from './delegation-faults'

/** The layer fault a failed layer record write is shown under, on the prompt's lines and in /flow report. */
const recordFault = 'records'

// why: two module loads of one process are live together after a reload, and their sequences start over independently, so each load builds its own store, apart from the core's, so a layer write failure is held in the layer's own window.
const store = moduleState(() => createRecordStore({ read: () => delegationMemory.recordError, write: holdLayerError }))

/**
 * Holds the layer's record-write failures in the layer's own window, and shows them as its fault until a write succeeds.
 * @param window - The failures held now, or null once a write succeeded.
 */
function holdLayerError(window: ErrorWindow | null): void {
  delegationMemory.recordError = window
  if (window) raiseFault(recordFault, { kind: 'record-write', state: 'write failed', cause: window.error, text: `layer record write failed ×${window.failures}: ${window.error}` })
  else clearFault(recordFault)
}

/**
 * Atomically replaces a layer record, retrying one failed attempt with a fresh temporary name.
 * @param port - The engine calls.
 * @param path - The final file path.
 * @param text - The entire serialized record.
 * @param signal - The cancellation signal of a write the user may cancel; a failure after it aborts is not held.
 * @param fence - The lock the write runs under: the process that holds it renames, so no rename lands once the lock is lost.
 * @param label - What the record is, as the fence's ledger names the write; the path when absent.
 * @returns Once the record is replaced.
 * @throws When the write fails twice, or the lock was lost before the rename; an UnwrittenError when an unfenced write's failure left the
 * record as it was.
 */
export function atomicReplace(port: EnginePort, path: string, text: string, signal?: AbortSignal, fence?: HeldLock, label?: string): Promise<void> {
  return store.atomicReplace(port, path, text, signal, fence, label)
}

/**
 * Creates a layer file once, never over an existing one, through a staging directory.
 * @param port - The engine calls.
 * @param staging - The directory the file is written in first, on the same file system as the path.
 * @param path - The final file path.
 * @param text - The entire file.
 * @param fence - The lock the creation runs under: the process that holds it links, so no file lands once the lock is lost.
 * @param label - What the file is, as the fence's ledger names the creation; the path when absent.
 * @returns Whether the file was created; false when the path already existed.
 */
export function atomicCreate(port: EnginePort, staging: string, path: string, text: string, fence?: HeldLock, label?: string): Promise<boolean> {
  return store.atomicCreate(port, staging, path, text, fence, label)
}

/**
 * Removes files or directories under a held lock, each renamed aside by the lock's holder, then removed.
 * @param port - The engine calls.
 * @param fence - The held lock.
 * @param paths - What to remove.
 * @returns What was removed, the asides the removal could not delete, and the rename it stopped at.
 */
export function removeFenced(port: EnginePort, fence: HeldLock, paths: string[]): Promise<Removal> {
  return store.removeFenced(port, fence, paths)
}

/**
 * Lists a record bucket, reading a bucket no record was ever written to as empty.
 * @param port - The engine calls.
 * @param directory - The bucket.
 * @returns The names in the bucket.
 */
export function listRecordNames(port: EnginePort, directory: string): Promise<string[]> {
  return store.listRecordNames(port, directory)
}

/**
 * Tells whether a path is confirmed absent by an ancestor's listing.
 * @param port - The engine calls.
 * @param path - The absolute path.
 * @returns Whether an ancestor's listing confirmed the path absent; false when no ancestor could be listed.
 */
export function isConfirmedAbsent(port: EnginePort, path: string): Promise<boolean> {
  return store.isConfirmedAbsent(port, path)
}
