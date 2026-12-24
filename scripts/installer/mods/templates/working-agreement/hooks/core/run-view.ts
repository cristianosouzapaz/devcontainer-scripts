import { cleanOutput } from './run-command'
import { executeProcess } from '../lib/process'
import type { ProcessOutput } from '../lib/process'
import { formatErrorLine } from '../lib/result'
import type { Identity, RecordedRunStatus, RunCommandView, RunView, VerifyRecord } from '../../types'
import { bestEffort } from './best-effort'
import type { EnginePort } from './engine-port'
import type { CallReads } from './call-reads'
import { refreshView } from './pane-view'
import { atomicReplace } from './record-store'
import { readUnit } from './branch-units'
import { readSession } from './session-records'
import { readCommonDir, recordsPath } from './record-paths'
import { sameIdentity } from '../domain/records'
import { readRunDisplay, readUnrecordedRunDisplay, sessionMemory } from './session-memory'
import { holdError } from './record-io'
import { describeReadFailure } from '../domain/read-direction'
import { readJson } from '../lib/json'
import { isFiniteNumber, isRecord, isStringArray } from '../lib/guards'
import { formatExit } from '../domain/process-exit'

type FinishedRunStatus = RecordedRunStatus | 'cancelled'
interface FinishedRunPatch { status: FinishedRunStatus; kind?: RunView['kind'] }
interface ChangedRunPatch { status: 'tree changed'; changed: string[]; kind?: RunView['kind'] }
interface EndedRunPatch { status: 'ended'; label: string; kind?: RunView['kind'] }
type RunViewPatch = FinishedRunPatch | ChangedRunPatch | EndedRunPatch
/** The Run log's runs, and the failed read that left its stored history out, null when none did. */
export interface RunLog { runs: RunView[]; unavailable: string | null }

const tailTimeoutMs = 5000

/**
 * Measures the active command after completed and waiting commands' durations.
 * @param commands - The displayed commands.
 * @param elapsed - Seconds since the run began.
 * @returns The nonnegative duration of the running command.
 */
function runningDuration(commands: RunCommandView[], elapsed: number): number {
  return Math.max(0, elapsed - commands.filter(command => command.status !== 'running').reduce((total, command) => total + command.duration, 0))
}

/**
 * Previews a tail's last four lines; a cut tail kept a prefix, never the trailing output, so it shows only the cut marker.
 * @param tail - The tail run's output.
 * @returns The preview.
 */
function previewTail(tail: ProcessOutput): string {
  return tail.isStdoutTruncated ? '… (cut)' : cleanOutput(tail.stdout).split('\n').slice(-4).join('\n')
}

/**
 * Publishes live progress once per second, clearing it even when work throws.
 * @param port - Engine calls.
 * @param sid - The guarded session.
 * @param identity - The unit owning the display.
 * @param generation - Its declared lifetime.
 * @param initial - The commands and immutable run context.
 * @param signal - The dispatch's cancellation signal.
 * @param work - The dispatch, which updates display data separately from evidence.
 * @param base - The slice base a Verify run starts on.
 * @param reads - What the call already read, which the refresh before the work takes instead of reading again; given, the refresh after the work is left to the caller's hold end.
 * @returns The tool's normal result.
 */
export async function withRunView(port: EnginePort, sid: string, identity: Identity, generation: string | undefined, initial: RunView, signal: AbortSignal,
  work: () => Promise<string>, base: string | null = null, reads?: CallReads): Promise<string> {
  const control = new AbortController()
  sessionMemory.runViews.set(sid, { identity, generation, live: initial, published: initial, last: null, base })
  const paint = async (): Promise<void> => {
    while (!control.signal.aborted) {
      try { await port.clock.sleep(1000, control.signal) } catch { return }
      if (control.signal.aborted) return
      const live = sessionMemory.runViews.get(sid)?.live
      if (!live) return
      const current = live.commands.find(command => command.status === 'running')
      const tail = current ? await bestEffort(port, 'run tail read', () => executeProcess(port.processes, ['tail', '-n', '4', '--', `${live.log}.output`], {
        timeoutMs: tailTimeoutMs,
        // why: a preview only, so a final line past the cap is shown as cut rather than failing the read.
        isCutAccepted: true,
      }), null) : null
      if (control.signal.aborted) return
      const now = await port.now()
      const latest = sessionMemory.runViews.get(sid)?.live
      if (!latest) return
      const next = { ...latest, duration: (now - initial.at) / 1000,
        commands: latest.commands.map(command => command.status === 'running' ? { ...command,
          duration: runningDuration(latest.commands, (now - initial.at) / 1000),
          ...(command === current && tail?.exitCode === 0 ? { output: previewTail(tail) } : {}),
        } : command) }
      updateRunView(sid, next)
      const memory = sessionMemory.runViews.get(sid)
      if (memory) sessionMemory.runViews.set(sid, { ...memory, published: next })
      const saved = (await port.readSessionState()).value
      if (!saved?.unit || saved.sessionId !== sid || !sameIdentity(saved.unit, identity)
        || saved.units.some(unit => sameIdentity(unit.identity, identity) && unit.generation !== generation)) return
      if (!control.signal.aborted) await port.writeLiveRun(next)
    }
  }
  const polling = { task: Promise.resolve() }
  const failure: { error?: string } = {}
  try {
    await bestEffort(port, 'run view refresh', () => refreshView(port, { isQuiet: true, isSynced: true, ...reads ? { reads: reads.before() } : {} }), undefined)
    await bestEffort(port, 'live run start', () => port.writeLiveRun(initial), undefined)
    polling.task = bestEffort(port, 'run view paint', paint, undefined)
    return await work()
  } catch (error) {
    failure.error = formatErrorLine(error)
    throw error
  } finally {
    control.abort()
    await polling.task
    // why: a run that returned without finishing its view was cancelled only when its signal says so; any other end is told as it is.
    if (!sessionMemory.runViews.get(sid)?.last) {
      const patch: RunViewPatch = signal.aborted ? { status: 'cancelled' } : { status: 'ended', label: describeUnfinished(failure.error, initial.log) }
      await bestEffort(port, 'run view finish', () => finishRunView(port, sid, patch, signal), undefined)
    }
    const memory = sessionMemory.runViews.get(sid)
    if (memory) sessionMemory.runViews.set(sid, { ...memory, live: null })
    // why: a call that hands its reads down ends its queue hold right after this, and the hold's end paints the finished run with the same reads, so a refresh here would only repeat it.
    if (!reads) await bestEffort(port, 'final run view refresh', () => refreshView(port, { isQuiet: true, isSynced: true }), undefined)
    await bestEffort(port, 'live run clear', () => port.writeLiveRun(null), undefined)
  }
}

/**
 * Replaces display fields without publishing extra frames between timer ticks.
 * @param sid - The guarded session.
 * @param patch - Fields to replace.
 */
function updateRunView(sid: string, patch: Partial<Omit<RunView, 'status'>>): void {
  const memory = sessionMemory.runViews.get(sid)
  if (memory?.live) sessionMemory.runViews.set(sid, { ...memory, live: { ...memory.live, ...patch } })
}

/**
 * Replaces a command's display without changing any record or verdict.
 * @param sid - The guarded session.
 * @param index - The selected command.
 * @param patch - Its new display fields.
 */
export function updateRunCommand(sid: string, index: number, patch: Partial<RunCommandView>): void {
  const live = sessionMemory.runViews.get(sid)?.live
  if (live) updateRunView(sid, { commands: live.commands.map((command, i) => i === index ? { ...command, ...patch } : command) })
}

/**
 * Saves a display-only sidecar atomically; display failures cannot invalidate evidence, and one, a failed read of the common directory
 * included, is held where the pane shows record errors.
 * @param port - Engine calls.
 * @param sid - The guarded session.
 * @param patch - The final run outcome.
 * @param signal - The run's cancellation signal.
 */
export async function finishRunView(port: EnginePort, sid: string, patch: RunViewPatch, signal: AbortSignal): Promise<void> {
  const memory = sessionMemory.runViews.get(sid)
  const live = memory?.live
  if (!memory || !live) return
  const elapsed = (await port.now() - live.at) / 1000
  const stop = patch.status === 'cancelled' ? 'cancelled' : patch.status === 'ended' ? 'stopped' : null
  const commands = live.commands.map(command => command.status === 'running' && stop
    ? { ...command, status: 'cancelled' as const, outcome: stop, duration: runningDuration(live.commands, elapsed) } : command)
  const last: RunView = { ...live, ...patch, commands, duration: commands.reduce((total, command) => total + command.duration, 0) }
  sessionMemory.runViews.set(sid, { ...memory, live: last, last })
  const read = await readCommonDir(port)
  // read site: run-view.finishRunView
  if (read.kind === 'unreadable') {
    if (!signal.aborted) sessionMemory.recordError = holdError(sessionMemory.recordError, `the run sidecar ${last.runId}.json: ${describeReadFailure(read.failure)}`, await port.now())
    return
  }
  // why: atomicReplace already holds the error in sessionMemory.recordError unless the run was cancelled, so the rejection is dropped.
  if (read.kind === 'found') await atomicReplace(port, recordsPath(read.value, 'runs', `${last.runId}.json`), JSON.stringify(last), signal).catch(() => {})
}

/**
 * Reads the latest display of each kind, falling back to authoritative record summaries.
 * @param port - Engine calls.
 * @returns Newest first, including an unrecorded run from this session; while the common directory cannot be read, only this chat's
 * own display, with the failed read naming the stored history left out.
 */
export async function readRunLog(port: EnginePort): Promise<RunLog> {
  const read = await readCommonDir(port)
  // read site: run-view.readRunLog
  if (read.kind === 'unreadable') {
    const held = await port.readSessionState()
    const display = await readUnrecordedRunDisplay(port, held.value?.unit)
    const own = display?.live?.status === 'running' ? display.published : display?.last ?? null
    return { runs: own ? [own] : [], unavailable: describeReadFailure(read.failure) }
  }
  const session = await readSession(port)
  if (!session.unit) return { runs: [], unavailable: null }
  const unit = await readUnit(port, session.unit)
  const common = read.kind === 'found' ? read.value : null
  const display = await readRunDisplay(port, session.unit, unit.generation)
  const records = [
    ...unit.verifyRuns.map(record => ({ record, kind: 'Verify' as const })),
    ...unit.runs.map(record => ({ record, kind: record.outcome.kind === 'pass' ? 'green' as const : 'red' as const })),
  ].sort((a, b) => b.record.at - a.record.at)
  const runs: RunView[] = []
  for (const { record, kind } of records) {
    if (runs.some(run => run.kind === kind)) continue
    const result = record.outcome.kind === 'pass' ? 'exit 0' : record.outcome.kind === 'timeout' ? 'timed out' : formatExit(record.outcome.code, record.outcome.signal)
    const fallback: RunView = { runId: record.runId, kind, status: runStatus(record.outcome), result, selection: '', tree: record.tree, cwd: '', log: '', commands: [], duration: 0, at: record.at }
    // why: a missing, unreadable or misplaced sidecar leaves the record summary visible: the sidecar only adds display detail.
    try {
      if (!common || /[/\\]/.test(record.runId)) throw new Error('invalid sidecar location')
      const parsed: unknown = await readJson(port.files, recordsPath(common, 'runs', `${record.runId}.json`))
      const summary = isRunView(parsed) && parsed.runId === record.runId && parsed.kind === kind && parsed.tree === record.tree ? { ...parsed, result } : fallback
      runs.push(summary)
    } catch { runs.push(fallback) }
  }
  const extra = display?.live?.status === 'running' ? display.published
    : display?.last && !records.some(({ record }) => record.runId === display.last?.runId) ? display.last : null
  return { runs: extra ? [extra, ...runs] : runs, unavailable: null }
}

/**
 * Words a run that ended without finishing, as the Run log labels it and a command tool's answer repeats it.
 * @param error - What ended it, when something was thrown.
 * @param log - The run's log, once its command started.
 * @returns The label, such as `did not finish: disk full. Log: <log>`.
 */
export function describeUnfinished(error: string | undefined, log: string | undefined): string {
  return `did not finish${error ? `: ${error}` : ''}.${log ? ` Log: ${log}` : ''}`
}

/**
 * Names a recorded outcome for display.
 * @param outcome - The recorded outcome.
 * @returns Its short label.
 */
export function runStatus(outcome: VerifyRecord['outcome']): RecordedRunStatus {
  return outcome.kind === 'pass' ? 'passed' : outcome.kind === 'timeout' ? 'timed out' : 'failed'
}

/**
 * Identifies a terminal sidecar as the run log writes it.
 * @param value - The decoded sidecar.
 * @returns Whether every display field is readable.
 */
function isRunView(value: unknown): value is RunView {
  return isRecord(value) && ['runId', 'selection', 'tree', 'cwd', 'log'].every(key => typeof value[key] === 'string')
    && ['Verify', 'red', 'green'].includes(String(value.kind)) && ['passed', 'failed', 'timed out', 'tree changed', 'cancelled'].includes(String(value.status))
    && isFiniteNumber(value.at) && isFiniteNumber(value.duration) && value.duration >= 0
    && (value.changed === undefined || isStringArray(value.changed))
    && Array.isArray(value.commands) && value.commands.every(command => isRecord(command) && isStringArray(command.argv) && command.argv.length > 0 && ['waiting', 'passed', 'failed', 'timeout', 'cancelled'].includes(String(command.status))
      && isFiniteNumber(command.duration) && command.duration >= 0 && typeof command.outcome === 'string' && typeof command.output === 'string')
}
