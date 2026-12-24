import type { EnginePort } from './engine-port'
import type { HeldLock } from './host-lock'
import { sessionMemory } from './session-memory'
import { moduleState } from '../lib/module-state'
import { recordsPath } from './record-paths'
import type { RecordBucket } from './record-paths'
import { createRecordStore } from './record-io'

// why: two module loads of one process are live together after a reload, and their sequences start over independently, so each load builds its own store.
const store = moduleState(() => createRecordStore({ read: () => sessionMemory.recordError, write: window => { sessionMemory.recordError = window } }))

/**
 * Allocates a temporary path shared by record writes and index captures.
 * @param port - The engine calls.
 * @param directory - The swept bucket holding the temporary file.
 * @returns A path no other module load of any session names.
 */
export function temporaryPath(port: EnginePort, directory: string): Promise<string> {
  return store.temporaryPath(port, directory)
}

/**
 * Atomically replaces a core record, retrying one failed attempt with a fresh temporary name.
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
 * Creates a core file once, never over an existing one, through a staging directory.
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

/**
 * Sweeps every file of a record bucket in listing order.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param bucket - The bucket.
 * @param sweep - Judges one file by its name and removes it when it is stale.
 * @returns Once every file was swept.
 */
export async function sweepBucket(port: EnginePort, common: string, bucket: RecordBucket, sweep: (name: string) => Promise<void>): Promise<void> {
  // why: the bucket may not exist yet.
  for (const { name } of await port.files.list(recordsPath(common, bucket)).catch(() => [])) await sweep(name)
}

/**
 * Allocates a fresh declaration lifetime without consulting earlier chats' evidence.
 * @param port - The engine calls.
 * @returns A token unique to this session, time and local sequence.
 */
export function nextGeneration(port: EnginePort): Promise<string> {
  return store.nextGeneration(port)
}
