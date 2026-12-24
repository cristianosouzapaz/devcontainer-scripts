import type { ProgressModel, ProgressSnapshot } from '../../types'
import { decodePersistedModel } from '../domain/progress-model'
import { describeReadFailure } from '../domain/read-direction'
import { moduleState } from '../lib/module-state'
import { executeProcess } from '../lib/process'
import { formatErrorLine, settle } from '../lib/result'
import type { EnginePort } from './engine-port'
import { isCorePort } from './core-port'
import { fingerprintRecords, keepOnly, traceObservation, withDecodeCache } from './progress-cache'
import type { RecordsFingerprint } from './progress-cache'
import { observeProgress } from './progress-observe'
import { originalPort } from './read-port'
import { createSharingPort } from './sharing-port'
import { atomicReplace } from './record-store'
import { readCommonDir, recordsPath } from './record-paths'
import { tickMs } from './timing'

/** How a refresh ended: the model observed, or the reason the observation failed. */
type RefreshOutcome = { kind: 'observed'; startedAt: number } | { kind: 'failed'; startedAt: number; reason: string }

/** The one observation of this module: none, one waiting on its timer, or one running, with a trigger that arrived meanwhile. */
interface Flight { state: 'idle' | 'scheduled' | 'running'; isPending: boolean; lastCompletedAt: number | null; dueAt: number; generation: number }

/** What the last clean full observation read, which lets the next skip its git phase when nothing changed. */
interface Gate { treeKey: string; directories: string[]; records: RecordsFingerprint; fullAt: number; model: ProgressModel }

/** The least time between one observation's end and the next one's start. */
const gapMs = 5000
/** How long the gate may skip the git phase after a full observation, for the GitHub facts the tree key leaves out. */
const backstopMs = 600000
/** How often a running observation writes its step count to the pane's slot. */
const counterMs = 5000

/** The attempts taken in this process, so an older observation that ends later never replaces a newer one in the pane's slot. */
const attempts = moduleState(() => ({ next: 0 }))
/** The single flight; a reload starts a new module, whose timers end with the old one. */
const flight = moduleState((): Flight => ({ state: 'idle', isPending: false, lastCompletedAt: null, dueAt: 0, generation: 0 }))
/** The gate of the last clean full observation, null when the next observation must be full. */
const memory = moduleState((): { gate: Gate | null } => ({ gate: null }))

/**
 * Asks for an observation, never waiting on it: idle, one starts once the gap since the last one's end has passed; already scheduled,
 * nothing more, unless its timer never fired; running, exactly one follow-up starts the gap after it ends.
 * @param port - The engine calls.
 * @returns Once the request is taken, never the observation.
 */
export async function requestObservation(port: EnginePort): Promise<void> {
  const original = originalPort(port)
  if (flight.state === 'running') flight.isPending = true
  if (flight.state === 'scheduled') {
    const now = await settle(original.now())
    // why: a timer the host refused or never fired would leave the flight scheduled for good, so one a tick overdue is taken for lost.
    if (now.isOk && flight.state === 'scheduled' && now.value - flight.dueAt > tickMs) flight.state = 'idle'
  }
  if (flight.state === 'idle') await schedule(original)
}

/**
 * Asks for an observation while the session's pane shows the Progress view; a session that does not show it never observes.
 * @param port - The engine calls of the core's tick.
 * @returns Once the request is taken, never the observation.
 */
export async function refreshShownProgress(port: EnginePort): Promise<void> {
  if (isCorePort(port) && await port.readPaneView() === 'progress') await requestObservation(port)
}

/**
 * Opens the Progress view at once: the model in the pane's slot, else the last complete model persisted for the repository, then asks
 * for a refresh in the background.
 * @param port - The engine calls, the core's own.
 * @returns Once the view is shown.
 * @throws When the port does not carry the Flow pane's view.
 */
export async function openProgressView(port: EnginePort): Promise<void> {
  const original = originalPort(port)
  // why: /flow progress reaches here on the engine port the layer also builds, so the Flow pane's view is checked, never assumed.
  if (!isCorePort(original)) throw new Error('openProgressView needs a CorePort, the core\'s engine port with the Flow pane view; it was given a port without one')
  const now = await original.now()
  if ((await original.readProgress())?.model) await original.updateProgress(current => current && { ...current, checkedAt: now })
  else await loadPersisted(original, now)
  // why: an open pane draws the view the moment it is switched, so the slot is filled first.
  await original.writePaneView('progress')
  await original.openPane(true)
  void requestObservation(original)
}

/**
 * Takes one observation and puts it into the pane's slot, unless a newer attempt already filled it, and persists it for the repository.
 * The git phase is skipped, and the last model kept with a fresh age, when the tree, the branch tips and the records are unchanged since
 * the last clean full observation, within the backstop. A failed read keeps the last model with the failure, labelled by its source.
 * @param port - The engine calls.
 * @returns How it ended.
 */
export async function refreshProgress(port: EnginePort): Promise<RefreshOutcome> {
  const original = originalPort(port)
  // why: a reload restarts this module's count while the host keeps the pane's slot, so the count resumes above the slot's attempt.
  const held = (await original.readProgress())?.attempt ?? 0
  const attempt = attempts.next = Math.max(attempts.next, held) + 1
  const startedAt = await original.now()
  const put = async (change: Partial<ProgressSnapshot>): Promise<void> => {
    const checkedAt = await original.now()
    await original.updateProgress(current => current && current.attempt > attempt ? current
      : { model: null, readError: null, publishError: null, updating: null, ...current, attempt: current?.attempt ?? attempt, checkedAt, ...change })
  }
  await put({ updating: { startedAt, done: 0, total: 0 } })
  const common = await readCommonDir(original)
  if (common.kind !== 'found') {
    const reason = common.kind === 'unreadable' ? describeReadFailure(common.failure) : 'the session is in no repository'
    await put({ readError: { source: 'git', reason }, updating: null })
    return { kind: 'failed', startedAt, reason }
  }
  const records = recordsPath(common.value)
  const trace = traceObservation(original, records)
  const view = withDecodeCache(createSharingPort(trace.port, records), trace)
  const written = { at: startedAt }
  const onProgress = async (done: number, total: number): Promise<void> => {
    const now = await original.now()
    if (now - written.at < counterMs) return
    written.at = now
    await put({ updating: { startedAt, done, total } })
  }
  const isUnchanged = async (treeKey: string): Promise<boolean> => {
    const gate = memory.gate
    if (!gate || gate.treeKey !== treeKey || startedAt - gate.fullAt >= backstopMs) return false
    return (await fingerprintRecords(original, gate.directories)).key === gate.records.key
  }
  const observed = await settle(observeProgress(view, startedAt, { onProgress, isUnchanged }))
  const result = observed.isOk ? observed.value : { isOk: false as const, error: observed.error }
  if (!result.isOk) {
    memory.gate = null
    await put({ readError: { source: trace.failure() ?? 'records', reason: result.error }, updating: null })
    return { kind: 'failed', startedAt, reason: result.error }
  }
  const found = result.value
  const model = found.kind === 'unchanged' && memory.gate ? { ...memory.gate.model, observed_at: startedAt, completed_at: await original.now() } : found.kind === 'model' ? found.model : null
  if (!model) return { kind: 'failed', startedAt, reason: 'the gate skipped with no model kept' }
  if (found.kind === 'model') {
    memory.gate = found.treeKey !== null && isClean(model) ? await takeGate(view, found.treeKey, [...trace.directories], startedAt, model) : null
    keepOnly(trace.used)
  }
  const publishError = await persistModel(original, common.value, model)
  await put({ model, attempt, readError: null, publishError, updating: null })
  return { kind: 'observed', startedAt }
}

/**
 * Starts the flight's next observation on a timer, once the gap since the last one's end has passed.
 * @param port - The engine calls, never a sharing port.
 */
async function schedule(port: EnginePort): Promise<void> {
  // why: the due time is unknown until now is read, and a request meanwhile must not take this flight for lost.
  flight.dueAt = Number.POSITIVE_INFINITY
  flight.state = 'scheduled'
  const generation = flight.generation += 1
  const now = await settle(port.now())
  const last = flight.lastCompletedAt
  const delayMs = last === null || !now.isOk ? 0 : Math.max(0, last + gapMs - now.value)
  flight.dueAt = (now.isOk ? now.value : 0) + delayMs
  try {
    // why: a timer taken for lost may still fire after a newer one was scheduled, and must not start a second flight.
    port.defer(() => { if (flight.generation === generation) void fly(port) }, delayMs)
  } catch (error) {
    flight.state = 'idle'
    port.logDebug(`progress: cannot schedule an observation: ${formatErrorLine(error)}`)
  }
}

/**
 * Runs the flight's observation, then its follow-up when a trigger arrived meanwhile.
 * @param port - The engine calls, never a sharing port.
 */
async function fly(port: EnginePort): Promise<void> {
  flight.state = 'running'
  const outcome = await settle(refreshProgress(port))
  if (!outcome.isOk) port.logDebug(`progress: ${outcome.error}`)
  const end = await settle(port.now())
  flight.lastCompletedAt = end.isOk ? end.value : flight.lastCompletedAt
  if (!flight.isPending) {
    flight.state = 'idle'
    return
  }
  flight.isPending = false
  await schedule(port)
}

/**
 * Tells whether a model may let the next observation skip its git phase: no row is unknown, so none came from a failed read.
 * @param model - The model.
 * @returns Whether it may.
 */
function isClean(model: ProgressModel): boolean {
  // why: an unknown row may hide a failed read the model does not name, so any unknown row, an ambiguous tie included, disables the skip.
  return model.nodes.every(node => node.state !== 'unknown' && node.reason === null)
}

/**
 * Takes the gate of a clean full observation, unless a record it fingerprints changed after the observation started, which its reads
 * may have missed.
 * @param port - The observation's sharing port, so its own listings are reused.
 * @param treeKey - The tree's key.
 * @param directories - The records directories the observation read.
 * @param startedAt - When the observation started.
 * @param model - Its model.
 * @returns The gate, or null when the next observation must be full.
 */
async function takeGate(port: EnginePort, treeKey: string, directories: string[], startedAt: number, model: ProgressModel): Promise<Gate | null> {
  const records = await fingerprintRecords(port, directories)
  return records.newestMs < startedAt ? { treeKey, directories, records, fullAt: startedAt, model } : null
}

/**
 * Persists a model for the repository, replacing the file whole, unless the file holds a newer one that is not from after now.
 * @param port - The engine calls, never a sharing port.
 * @param common - The git common directory.
 * @param model - The model.
 * @returns Why the write failed, or null.
 */
async function persistModel(port: EnginePort, common: string, model: ProgressModel): Promise<string | null> {
  const directory = recordsPath(common, 'progress')
  const path = recordsPath(common, 'progress', 'model.json')
  // why: no lock is taken, so two sessions of one repository may interleave check and replace, the older model then winning until the next observation.
  const current = await settle(port.files.read(path))
  const held = current.isOk ? decodePersistedModel(current.value) : null
  // why: a held model from after now was written before the clock moved back, and would otherwise block every write until the clock catches up.
  if (held?.isOk && held.value.observed_at > model.observed_at && held.value.observed_at <= model.completed_at) return null
  const made = await settle(executeProcess(port.processes, ['mkdir', '-p', '--', directory]))
  if (!made.isOk || made.value.exitCode !== 0) return `cannot create ${directory}`
  const replaced = await settle(atomicReplace(port, path, `${JSON.stringify(model, null, 2)}\n`))
  return replaced.isOk ? null : formatErrorLine(replaced.error)
}

/**
 * Fills an empty slot from the model persisted for the repository: none when no observation ever completed, a records warning when the
 * file cannot be read or holds no model.
 * @param port - The engine calls, never a sharing port.
 * @param now - The time now, in epoch ms.
 */
async function loadPersisted(port: EnginePort, now: number): Promise<void> {
  const common = await readCommonDir(port)
  if (common.kind !== 'found') return
  const path = recordsPath(common.value, 'progress', 'model.json')
  const read = await settle(port.files.read(path))
  const isAbsent = !read.isOk && await settle(port.files.exists(path)).then(exists => exists.isOk && !exists.value)
  if (isAbsent) return
  const decoded = read.isOk ? decodePersistedModel(read.value) : { isOk: false as const, error: `cannot be read (${read.error})` }
  const found = decoded.isOk ? { model: decoded.value, readError: null } : { model: null, readError: { source: 'records' as const, reason: `persisted model ${decoded.error}` } }
  await port.updateProgress(current => current?.model ? current
    : { attempt: current?.attempt ?? 0, publishError: null, updating: current?.updating ?? null, checkedAt: now, ...found, readError: found.readError ?? current?.readError ?? null })
}
