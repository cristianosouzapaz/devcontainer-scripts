import { formatErrorLine, settle } from '../lib/result'
import { removeFile } from '../lib/files'
import { executeProcess, isUncertainEnd } from '../lib/process'
import type { EnginePort } from './engine-port'
import { LostLockError, UnansweredLinkError, UnansweredRenameError } from './host-lock'
import type { HeldLock } from './host-lock'
import { UnwrittenError, LostFenceError } from './record-paths-pure'

/**
 * Describes repeated failures from the first observation through the latest attempt.
 */
export interface ErrorWindow { error: string; firstSeen: number; lastSeen: number; failures: number }

/** Where a record store keeps its record-error window: the caller's own memory, which the store reads and writes through it. */
export interface ErrorHolder { read: () => ErrorWindow | null; write: (window: ErrorWindow | null) => void }

/** What a fenced removal did: every path set aside and removed, or the paths it moved, the asides left behind, and why it stopped. */
export interface Removal { removed: string[]; leftovers: string[]; error?: { kind: 'lost' | 'unknown' | 'failed'; path: string; text: string } }

/** The store functions one record store answers with, over its own temporary names and its own error window. */
export interface RecordStore {
  temporaryPath: (port: EnginePort, directory: string) => Promise<string>
  atomicReplace: (port: EnginePort, path: string, text: string, signal?: AbortSignal, fence?: HeldLock, label?: string) => Promise<void>
  atomicCreate: (port: EnginePort, staging: string, path: string, text: string, fence?: HeldLock, label?: string) => Promise<boolean>
  removeFenced: (port: EnginePort, fence: HeldLock, paths: string[]) => Promise<Removal>
  listRecordNames: (port: EnginePort, directory: string) => Promise<string[]>
  isConfirmedAbsent: (port: EnginePort, path: string) => Promise<boolean>
  nextGeneration: (port: EnginePort) => Promise<string>
}

/** A record link a signal or a timeout ended whose path, read back, does not hold the intended text: whether it was created is unknown. */
export class UncertainCreationError extends Error {
  readonly observed: string

  /**
   * Names the record, why its link did not finish and what the path holds now.
   * @param path - The record.
   * @param reason - Why the link did not finish.
   * @param observed - The path as read back: absent, present with other content, or unreadable.
   */
  constructor(path: string, reason: string, observed: string) {
    super(`the link creating ${path} did not finish (${reason}) and the path now reads ${observed}, so whether it was created is unknown`)
    this.observed = observed
  }
}

/**
 * Retains the first failure time while recording the latest failure and attempt count.
 * @param previous - The current error window, if any.
 * @param error - The latest failure message.
 * @param now - The failure time.
 * @returns The replacement error window.
 */
export function holdError(previous: ErrorWindow | null, error: string, now: number): ErrorWindow {
  return { error, firstSeen: previous?.firstSeen ?? now, lastSeen: now, failures: (previous?.failures ?? 0) + 1 }
}

/**
 * Lists a record bucket, reading a bucket no record was ever written to as empty.
 * @param port - The engine calls.
 * @param directory - The bucket.
 * @returns The names in the bucket.
 * @throws When the bucket cannot be listed and its absence is not confirmed: a failed listing must not read as no records.
 */
async function listRecordNames(port: EnginePort, directory: string): Promise<string[]> {
  const entries = await port.files.list(directory).catch(async (error: unknown) => {
    // why: the bucket is created by its first record, so a missing one only means no record yet; a failed stat is no proof of absence.
    if (await isConfirmedAbsent(port, directory)) return []
    throw error
  })
  return entries.map(entry => entry.name)
}

/**
 * Tells whether a path is confirmed absent: the engine's failures carry no missing-file code, so only the listing of an ancestor that
 * holds no next part of the path proves it.
 * @param port - The engine calls.
 * @param path - The absolute path.
 * @returns Whether an ancestor's listing confirmed the path absent; false when no ancestor could be listed.
 */
async function isConfirmedAbsent(port: EnginePort, path: string): Promise<boolean> {
  const cut = path.lastIndexOf('/')
  if (cut < 0 || path === '/') return false
  // why: a machine may lack a path's very first directory, which only the listing of / proves.
  const parent = path.slice(0, cut) || '/'
  const names = await port.files.list(parent).then(entries => entries.map(entry => entry.name), () => null)
  return names ? !names.includes(path.slice(cut + 1)) : isConfirmedAbsent(port, parent)
}

/**
 * Builds a record store: its temporary names carry a nonce of its own, and its write failures are held in the caller's error window.
 * @param errors - The caller's memory holding its record-error window.
 * @returns The store functions.
 */
export function createRecordStore(errors: ErrorHolder): RecordStore {
  // why: two module loads of one process are live together after a reload, and their sequences start over independently, so each store names its own files.
  const temp = { nonce: crypto.randomUUID().replaceAll('-', '').slice(0, 12), sequence: 0 }

  /**
   * Allocates a temporary path shared by record writes and index captures.
   * @param port - The engine calls.
   * @param directory - The swept bucket holding the temporary file.
   * @returns A path no other store of any session names.
   */
  async function temporaryPath(port: EnginePort, directory: string): Promise<string> {
    return `${directory}/.tmp-${await port.readSessionId()}-${temp.nonce}-${++temp.sequence}`
  }

  /**
   * Atomically replaces a record, retrying one failed attempt with a fresh temporary name.
   * @param port - The engine calls.
   * @param path - The final file path.
   * @param text - The entire serialized record.
   * @param signal - The cancellation signal of a write the user may cancel; a failure after it aborts is not held.
   * @param fence - The lock the write runs under: the process that holds it renames, so no rename lands once the lock is lost.
   * @param label - What the record is, as the fence's ledger names the write; the path when absent.
   * @throws When the write fails twice, or the lock was lost before the rename; an UnwrittenError when an unfenced write's failure left the
   * record as it was.
   */
  async function atomicReplace(port: EnginePort, path: string, text: string, signal?: AbortSignal, fence?: HeldLock, label?: string): Promise<void> {
    // why: a rename whose process call rejected, as a cancelled call's does, may have landed, so no later failure proves the record unchanged.
    const renames = { isUnanswered: false }
    for (const attempt of [0, 1]) {
      const directory = path.slice(0, path.lastIndexOf('/'))
      const temporary = await temporaryPath(port, directory)
      try {
        await port.files.write(temporary, text)
        if (fence?.lost.aborted) throw new LostFenceError(path)
        // why: a rename asked for and left unanswered may have landed, so it is never taken for one refused before it was asked.
        if (fence) await fence.rename(temporary, path, label).catch((error: unknown) => { throw error instanceof UnansweredRenameError || !fence.lost.aborted ? error : new LostFenceError(path) })
        else {
          const run = await executeProcess(port.processes, ['mv', '-f', '--', temporary, path]).catch((error: unknown) => {
            renames.isUnanswered = true
            throw error
          })
          if (run.exitCode !== 0) throw new Error(run.stderr || 'atomic record replacement failed')
        }
        errors.write(null)
        return
      } catch (error) {
        // why: a .tmp- file this removal leaves behind is swept by pruneFiles, which covers every bucket of recordBuckets.
        await removeFile(port.processes, temporary)
        // why: a lost lock is no write failure to retry: the record is left to the load that holds the lock now.
        if (error instanceof LostFenceError || error instanceof UnansweredRenameError) throw error
        if (attempt === 1) {
          // why: the engine cuts a cancelled call's `$` calls, so their rejection is not a record failure.
          if (!signal?.aborted) errors.write(holdError(errors.read(), `${path}: ${error instanceof Error ? error.message : String(error)}`, await port.now()))
          // why: a fenced rename the holder answered as failed, like a write that failed before it, left the record as it was.
          throw renames.isUnanswered || signal?.aborted ? error : new UnwrittenError(error instanceof Error ? error.message : String(error))
        }
      }
    }
  }

  /**
   * Creates a file once, never over an existing one: writes it whole in a staging directory, then links it into place, so a reader
   * sees the complete file or none, and a second creation of the same path collides.
   * @param port - The engine calls.
   * @param staging - The directory the file is written in first, on the same file system as the path.
   * @param path - The final file path.
   * @param text - The entire file.
   * @param fence - The lock the creation runs under: the process that holds it links, so no file lands once the lock is lost.
   * @param label - What the file is, as the fence's ledger names the creation; the path when absent.
   * @returns Whether the file was created; false when the path already existed.
   * @throws A LostFenceError when the lock was lost before the link, an UnansweredLinkError when the holder never answered it, an
   *   UncertainCreationError when the link did not finish and the path read back does not hold the intended text.
   */
  async function atomicCreate(port: EnginePort, staging: string, path: string, text: string, fence?: HeldLock, label?: string): Promise<boolean> {
    const temporary = await temporaryPath(port, staging)
    try {
      await port.files.write(temporary, text)
      if (fence) {
        if (fence.lost.aborted) throw new LostFenceError(path)
        const isCreated = await fence.link(temporary, path, label).catch((error: unknown) => { throw error instanceof LostLockError ? new LostFenceError(path) : error })
        if (isCreated) errors.write(null)
        return isCreated
      }
      // why: a link fails when its target exists, where a rename would replace it.
      const run = await executeProcess(port.processes, ['ln', '--', temporary, path]).catch(async (error: unknown) => {
        if (!isUncertainEnd(error)) throw error
        // why: a link a signal or a timeout ended may have landed, so only the path read back with the intended text proves the creation.
        const seen = await port.files.read(path).then(found => found === text ? null : 'present with other content',
          async (readError: unknown) => await settle(port.files.exists(path)).then(exists => exists.isOk && !exists.value ? 'absent' : `unreadable (${formatErrorLine(readError)})`))
        if (seen === null) return null
        throw new UncertainCreationError(path, formatErrorLine(error), seen)
      })
      if (run === null || run.exitCode === 0) {
        errors.write(null)
        return true
      }
      if (await port.files.exists(path)) return false
      throw new Error(run.stderr || 'atomic record creation failed')
    } catch (error) {
      // why: a lost lock is no disk fault: the file is left to the load that holds the lock now.
      if (!(error instanceof LostFenceError || error instanceof UnansweredLinkError)) {
        errors.write(holdError(errors.read(), `${path}: ${error instanceof Error ? error.message : String(error)}`, await port.now()))
      }
      throw error
    } finally {
      // why: a crash before this leaves the file in staging, which pruning sweeps.
      await removeFile(port.processes, temporary)
    }
  }

  /**
   * Removes files or directories under a held lock: each one is renamed aside by the lock's holder, to a fresh `.tmp-` name in its own
   * directory that no reader lists, then that aside is removed; it stops at the first rename that is not done or not answered.
   * @param port - The engine calls.
   * @param fence - The held lock.
   * @param paths - What to remove.
   * @returns What was removed, the asides the removal could not delete, and the rename it stopped at.
   */
  async function removeFenced(port: EnginePort, fence: HeldLock, paths: string[]): Promise<Removal> {
    const removal: Removal = { removed: [], leftovers: [] }
    for (const path of paths) {
      const aside = await temporaryPath(port, path.slice(0, path.lastIndexOf('/')))
      const moved = await fence.rename(path, aside).then(() => null, (error: unknown) => error)
      // why: a path another process removed since the plan was read is as removed as one set aside here.
      // why: only an ancestor's listing proves the path gone; a failed or empty exists read after a failed rename proves nothing.
      const isGone = moved !== null && !(moved instanceof UnansweredRenameError || moved instanceof LostLockError) && await isConfirmedAbsent(port, path)
      if (isGone) { removal.removed.push(path); continue }
      if (moved !== null) {
        const kind = moved instanceof UnansweredRenameError ? 'unknown' : moved instanceof LostLockError || fence.lost.aborted ? 'lost' : 'failed'
        return { ...removal, error: { kind, path, text: formatErrorLine(moved) } }
      }
      removal.removed.push(path)
      // why: the aside's name is this load's own, so removing it races no other writer, with or without the lock.
      const removed = await settle(executeProcess(port.processes, ['rm', '-rf', '--', aside]))
      if (!removed.isOk || removed.value.exitCode !== 0) removal.leftovers.push(aside)
    }
    return removal
  }

  /**
   * Allocates a fresh declaration lifetime without consulting earlier chats' evidence.
   * @param port - The engine calls.
   * @returns A token unique to this session, time and local sequence.
   */
  async function nextGeneration(port: EnginePort): Promise<string> {
    return `${await port.readSessionId()}:${await port.now()}:${++temp.sequence}`
  }

  return { temporaryPath, atomicReplace, atomicCreate, removeFenced, listRecordNames, isConfirmedAbsent, nextGeneration }
}
