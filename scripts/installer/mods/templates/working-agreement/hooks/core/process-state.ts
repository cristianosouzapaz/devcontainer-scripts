import type { HandoffCarry, ProcessState } from '../../types'
import { formatError } from '../lib/result'
import { isNonEmptyString, isRecord, isStringArray } from '../lib/guards'
import { describeProcessStateFailure, unknownProcessShape as unknownShape } from '../domain/process-faults'
import type { EnginePort } from './engine-port'
import { clearFault, raiseFault, readFault } from './fault-registry'

/** How this module's process state began: kept across a reload of the mod, new with its process, or not known, as when its read failed. */
export type ProcessOrigin = 'reload' | 'process' | 'unknown'

/** Whether a read or a write of the process state failed, which the pane names apart. */
type FaultKind = 'read' | 'write'

/** What one run of a compare-and-set's step decided: the state it writes and its typed result. */
export interface Transaction<R> { state: ProcessState; result: R }

/** The process state of a process whose host holds none. */
const emptyProcessState: ProcessState = { shape: 'v2', generation: '', verifyAskedBlob: null, handoffCarry: null, inertSessions: [] }

/**
 * Decodes what the host holds into this module's shape, keeping only the fields this version reads.
 * @param value - The host's value.
 * @returns The state, or null when it is not a process state this module knows.
 */
function decodeProcessState(value: unknown): ProcessState | null {
  if (!isRecord(value) || value.shape !== 'v2' || typeof value.generation !== 'string'
    || !(value.verifyAskedBlob === null || typeof value.verifyAskedBlob === 'string')) return null
  // why: a value an older load wrote has no inert sessions; reading none at worst shows the inactive toast once more.
  return { shape: 'v2', generation: value.generation, verifyAskedBlob: value.verifyAskedBlob, handoffCarry: decodeCarry(value.handoffCarry),
    inertSessions: isStringArray(value.inertSessions) ? value.inertSessions : [] }
}

/**
 * Decodes a claimed handoff's carry-over intent, null when the field holds none.
 * @param value - The host's field.
 * @returns The intent, or null when absent or not one.
 */
function decodeCarry(value: unknown): HandoffCarry | null {
  if (!isRecord(value) || !isNonEmptyString(value.key) || !isNonEmptyString(value.document) || typeof value.isAutomatic !== 'boolean') return null
  return { key: value.key, document: value.document, isAutomatic: value.isAutomatic }
}

/**
 * Reads the process state at a decision point; it is never cached, since another module of this process, as the one a reload replaced,
 * may write it meanwhile.
 * @param port - The engine calls.
 * @returns The state, empty when the host holds none, or null when it cannot be read or holds a value this module does not know.
 */
export async function readProcessState(port: EnginePort): Promise<ProcessState | null> {
  try {
    const value: unknown = await port.readProcessState()
    if (value === undefined) {
      noteFault(port, 'read', null)
      return emptyProcessState
    }
    const state = decodeProcessState(value)
    noteFault(port, 'read', state ? null : unknownShape)
    return state
  } catch (error) {
    noteFault(port, 'read', `its read failed: ${formatError(error)}`)
    return null
  }
}

/**
 * Tells at a session start how this module's process state began: a state the host holds was kept across a reload of the mod in this
 * process; none means a new process.
 * @param port - The engine calls.
 * @returns The origin; unknown when the host cannot be read.
 */
export async function readProcessOrigin(port: EnginePort): Promise<ProcessOrigin> {
  return port.readProcessState().then(value => value === undefined ? 'process' : 'reload', (error: unknown) => {
    noteFault(port, 'read', `its read failed: ${formatError(error)}`)
    return 'unknown'
  })
}

/**
 * Changes the process state with a compare-and-set that the host retries on a miss; a value this module does not know is never
 * overwritten, and an absent one is seeded with a generation of its own.
 * @param port - The engine calls.
 * @param change - Maps the current state to the next; it may run more than once.
 * @returns The state written, which a caller uses in place of reading it again in the same dispatch.
 * @throws When the host holds a value this module does not know, or the write fails.
 */
export async function updateProcessState(port: EnginePort, change: (state: ProcessState) => ProcessState): Promise<ProcessState> {
  try {
    const state = await port.updateProcessState(current => {
      if (current === undefined) return change({ ...emptyProcessState, generation: crypto.randomUUID() })
      const held = decodeProcessState(current)
      if (!held) throw new Error(unknownShape)
      return change(held)
    })
    noteFault(port, 'write', null)
    return state
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    noteFault(port, 'write', message === unknownShape ? message : `its write failed: ${formatError(error)}`)
    throw error
  }
}

/**
 * Changes the process state with a compare-and-set whose step is pure: it maps the current state to the state it writes and a typed
 * result, may run more than once on stale and current values, and only the result of the run that was written is returned, so a
 * caller's memory effects follow the winning write alone.
 * @param port - The engine calls.
 * @param step - Decides on the current state, with no effect of its own.
 * @returns The written run's result.
 * @throws When the host holds a value this module does not know, or the write fails.
 */
export async function transactProcess<R>(port: EnginePort, step: (held: ProcessState) => Transaction<R>): Promise<R> {
  const runs: Transaction<R>[] = []
  await updateProcessState(port, held => {
    const run = step(held)
    runs.push(run)
    return run.state
  })
  // why: the host writes the state the last run returned, so that run's result is the one that took effect.
  const last = runs.at(-1)
  if (!last) throw new Error('the compare-and-set ran no step')
  return last.result
}

/**
 * Keeps why the process state cannot be read, or why the last change to it was not written, where the pane and `/flow status` show
 * it, and logs a new cause once. A read fault clears with the next good read; a write fault only with the next good write, since a
 * good read after it may show a state the failed change never reached.
 * @param port - The engine calls.
 * @param kind - Which operation.
 * @param cause - Why, or null once that operation succeeded.
 */
function noteFault(port: EnginePort, kind: FaultKind, cause: string | null): void {
  const key = kind === 'read' ? 'process-read' : 'process-write'
  if (cause !== null && cause !== readFault(key)) port.logDebug(`working-agreement: ${describeProcessStateFailure(kind, cause)}`)
  if (cause === null) clearFault(key)
  else raiseFault(key, { kind: cause === unknownShape ? 'process-unknown' : key, text: describeProcessStateFailure(kind, cause), cause })
}
