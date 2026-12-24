/** A publish that waited past its deadline for its publish lock, held by another load of the session, an earlier publish of this load, or a session sharing that lock, with the command that lists the lock's queue. */
interface PublishTimeout { kind: 'timeout'; lock: string; waitedMs: number; check: string }

/** A publish whose hold ended, as its holder process did, before its rename. */
interface PublishLost { kind: 'lost'; lock: string }

/** A publish whose rename its lock holder was asked for and ended before answering, so whether the record was written is unknown. */
interface PublishUnknown { kind: 'unknown'; lock: string }

/** A publish that could not take its publish lock at all. */
interface PublishFailed { kind: 'failed'; lock: string; cause: string }

/** A publish whose write failed while it held its publish lock. */
interface PublishWriteFailed { kind: 'write'; lock: string; cause: string }

/** Why a publish of a session record wrote nothing. */
export type PublishFault = PublishTimeout | PublishLost | PublishUnknown | PublishFailed | PublishWriteFailed

/** Why a process state of a shape this module does not know cannot be used. */
export const unknownProcessShape = 'the host holds a value of a shape this module does not know, left as it is'

/**
 * Words a failed registration of the core's tools, as the unit's pane and `/flow status` show it.
 * @param cause - Why the registration failed.
 * @returns The words.
 */
export const describeToolsFailure = (cause: string): string => `the mod's core tools did not register: ${cause}; the agent cannot run Verify`

/**
 * Words a process state the mod cannot read, or a change to it the mod could not write, as the unit's pane and `/flow status` show it.
 * @param kind - Whether a read or a write failed.
 * @param cause - Why.
 * @returns The words.
 */
export function describeProcessStateFailure(kind: 'read' | 'write', cause: string): string {
  const what = 'the Verify config ask it keeps'
  if (cause === unknownProcessShape) {
    return `the mod cannot use its process state (${cause}), so ${what} is unknown; since it never overwrites a value it does not know, only a new process clears this row: restart the session`
  }
  return kind === 'read'
    ? `the mod cannot read its process state (${cause}), so ${what} is unknown until a read succeeds, which clears this row`
    : `the mod could not write a change to its process state (${cause}), so ${what} may predate that change until a write succeeds, which clears this row`
}

/**
 * Words a publish that wrote nothing, as the unit's pane and `/flow status` show it until a publish of that record runs to its end.
 * @param file - The record.
 * @param fault - Why nothing was written.
 * @returns The words.
 */
export function describePublishFault(file: string, fault: PublishFault): string {
  if (fault.kind === 'timeout') {
    return `the publish of ${file} waited ${Math.round(fault.waitedMs / 1000)} s for its publish lock (${fault.lock}), held by another load of this session, an earlier publish of this load that has not ended, or a session sharing that lock, so nothing was written; each tick tries again, and this row stays while the lock is held; a host lock is held exactly while its holder process lives: \`${fault.check}\` lists its queue, each hold named by its session`
  }
  if (fault.kind === 'unknown') return `the publish of ${file} asked its publish lock's holder (${fault.lock}) to rename it into place, and the holder ended before it answered, so whether ${file} was written is unknown: inspect it; each tick publishes it again`
  if (fault.kind === 'lost') return `the publish of ${file} lost its publish lock (${fault.lock}) before its rename, as its holder process ended, so nothing was written; each tick tries again`
  if (fault.kind === 'write') return `the publish of ${file} failed under its publish lock (${fault.lock}): ${fault.cause}; each tick tries again`
  return `the publish of ${file} could not take its publish lock (${fault.lock}): ${fault.cause}; nothing was written, and each tick tries again`
}
