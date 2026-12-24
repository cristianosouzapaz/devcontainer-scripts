import { fail, formatError, succeed } from './result'
import type { Result } from './result'
import type { HookStream, ProcessSpawnChunk, ProcessSpawnRequest, ProcessSpawnResult } from 'claude-code'

/**
 * Describes what a process printed and how it exited; a stream cut at the output cap says so.
 */
export interface ProcessOutput { exitCode: number; stdout: string; stderr: string; isStdoutTruncated: boolean; isStderrTruncated: boolean }

interface ProcessSuccess { isOk: true; value: ProcessOutput }
/**
 * Why a run produced no output: the mod stopped it at its deadline, a signal ended it, its stream failed after it started, its
 * output passed the cap, or it could not run at all.
 */
type ProcessFailureKind = 'timeout' | 'spawn' | 'signal' | 'stream' | 'truncated'

interface ProcessFailure { isOk: false; error: string; cause: unknown; kind: ProcessFailureKind }

/**
 * Retains a rejected process's original cause alongside its formatted failure.
 */
export type ProcessResult = ProcessSuccess | ProcessFailure

/** How long a process may run before the mod stops it, and where it runs: the session's working directory when `cwd` is omitted. */
interface ProcessOptions extends ProcessInput { timeoutMs: number }

/** Where a run starts and what it reads; `isCutAccepted` lets a caller that reads no whole output take a cut one. */
interface ProcessInput { cwd?: string; stdin?: string; isCutAccepted?: boolean }

/** A failed attempt a retry is about to repeat, with why it failed. */
export interface RetryNotice { command: string; attempt: number; error: string }

/** The mod's process runner, and where a retried run is reported. */
export interface ProcessPort {
  run: (commandLine: string[], options: ProcessOptions) => Promise<ProcessOutput>
  onRetry?: (notice: RetryNotice) => void
}

/** The engine calls a spawned run needs: the streaming spawn and the clock its deadline waits on. */
export interface SpawnPort {
  spawn: (request: ProcessSpawnRequest) => HookStream<ProcessSpawnChunk, ProcessSpawnResult>
  /** Calls the function once the engine clock has moved this far, unless cancelled first. */
  after: (durationMs: number, fire: () => void) => { cancel: () => void }
}

/** What one pipe kept: a bounded prefix, its length in UTF-16 code units, and whether output past the cap was dropped. */
interface Collected { parts: string[]; units: number; isTruncated: boolean }

/** How long a process runs when the caller sets no timeout. */
const defaultTimeoutMs = 15000

/** The longest deadline a run takes, as the engine's own `$.process.run` clamps it. */
const maxTimeoutMs = 600000

/** How many UTF-16 code units of each stream a run keeps; the rest is drained and dropped. */
export const outputCapUnits = 4194304

/** A run the mod stopped because it outlived the timeout it was given. */
class ProcessTimeoutError extends Error {}

/** A run a signal ended: it has no exit status, so no exit code may be read from it. */
export class ProcessSignalError extends Error {
  readonly signal: string

  /**
   * Names the command and the signal that ended it.
   * @param command - The program.
   * @param signal - The signal's name.
   */
  constructor(command: string, signal: string) {
    super(`${command} was ended by ${signal}`)
    this.signal = signal
  }
}

/** A run whose stream failed after the child started: what the child did before is unknown. */
class ProcessStreamError extends Error {}

/** A run that exited but whose output passed the cap, so what was kept is a prefix and never the whole answer. */
export class ProcessTruncatedError extends Error {
  readonly exitCode: number

  /**
   * Names the command, each cut stream and the cap.
   * @param commandLine - The program and its arguments.
   * @param output - The run's cut output.
   */
  constructor(commandLine: string[], output: ProcessOutput) {
    const streams = [...output.isStdoutTruncated ? ['stdout'] : [], ...output.isStderrTruncated ? ['stderr'] : []].join(' and ')
    super(`${commandLine.join(' ')} exited ${output.exitCode}, but its ${streams} passed the cap of ${outputCapUnits} UTF-16 code units`)
    this.exitCode = output.exitCode
  }
}

/**
 * Tells a run that may have acted before it ended from one that never started: a signal, a timeout, a stream that failed after the
 * child started or an output cut at the cap leave its effect unknown.
 * @param error - The run's rejection.
 * @returns Whether the command may have acted.
 */
export const isUncertainEnd = (error: unknown): boolean => error instanceof ProcessSignalError || error instanceof ProcessTimeoutError ||
  error instanceof ProcessStreamError || error instanceof ProcessTruncatedError

/**
 * Tells a rejection raised only once the child's final result was observed, so the child has exited: a signal or a cut output. A
 * timeout and a stream failure reject while a pull is pending and the stream's close is not awaited, so they prove no exit.
 * @param error - The run's rejection.
 * @returns Whether the child's exit is proven.
 */
export const isExitProven = (error: unknown): boolean => error instanceof ProcessSignalError || error instanceof ProcessTruncatedError

/**
 * Drops the rejection of a pull the run abandoned or of the stream's close: the run's own outcome, a timeout among them, is already
 * decided, and neither may surface as an unhandled rejection nor mask it.
 * @param _error - The dropped rejection.
 */
function discardSettled(_error: unknown): void {}

/**
 * Adds a piece to a pipe's kept prefix, cutting at the cap but never inside a surrogate pair, and dropping every piece after a cut.
 * @param collected - The pipe's prefix so far.
 * @param text - The piece.
 * @returns The prefix with the piece, or with the part of it under the cap.
 */
function collect(collected: Collected, text: string): Collected {
  if (collected.isTruncated) return collected
  const room = outputCapUnits - collected.units
  if (text.length <= room) {
    return { parts: [...collected.parts, text], units: collected.units + text.length, isTruncated: false }
  }
  const isPairSplit = room > 0 && /[\uD800-\uDBFF]/u.test(text.charAt(room - 1))
  const kept = text.slice(0, isPairSplit ? room - 1 : room)
  return { parts: kept ? [...collected.parts, kept] : collected.parts, units: collected.units + kept.length, isTruncated: true }
}

/**
 * Runs a command through the engine's spawn, draining both pipes in one pull loop, so a signal-ended child is told from any exit code.
 * The deadline is latched before the child is killed through the stream's `return()`, so a run the deadline ended is a timeout even
 * though the kill ends it by a signal; a final result observed before the latch is judged by its own code and signal, and no alarm
 * or clock read after that observation changes it.
 * @param port - The engine's spawn and clock.
 * @param commandLine - The program and its arguments.
 * @param options - The timeout (clamped to ten minutes), working directory and standard input.
 * @returns The output; a timeout rejects with a ProcessTimeoutError, a signal with a ProcessSignalError, and a child that cannot
 *   start with the first pull's rejection.
 */
export async function runSpawned(port: SpawnPort, commandLine: string[], options: ProcessOptions): Promise<ProcessOutput> {
  const timeoutMs = Math.min(options.timeoutMs, maxTimeoutMs)
  const latch = { isTimedOut: false, isSettled: false }
  const fired: { resolve?: (value: 'timeout') => void } = {}
  const timer = new Promise<'timeout'>(resolve => { fired.resolve = resolve })
  // why: a timer, not a sleep, so a run that settles first leaves no wait pending on the engine clock once it is cancelled.
  const alarm = port.after(timeoutMs, () => {
    // why: an alarm after the final result was observed has lost the race, so it may never turn that result into a timeout.
    if (latch.isSettled) return
    latch.isTimedOut = true
    fired.resolve?.('timeout')
  })
  const stream = port.spawn({ argv: commandLine, ...options.cwd === undefined ? {} : { cwd: options.cwd }, ...options.stdin === undefined ? {} : { input: options.stdin } })
  const output: Record<ProcessSpawnChunk['stream'], Collected> = { stdout: { parts: [], units: 0, isTruncated: false }, stderr: { parts: [], units: 0, isTruncated: false } }
  const state = { isDone: false, isPulling: false, isStarted: false }
  const timedOut = () => new ProcessTimeoutError(`${commandLine[0]} timed out after ${timeoutMs / 1000} s`)
  try {
    while (true) {
      state.isPulling = true
      const pending = stream.next()
      pending.catch(discardSettled)
      const pulled = await Promise.race([timer, pending])
      if (pulled === 'timeout' || latch.isTimedOut) throw timedOut()
      state.isPulling = false
      state.isStarted = true
      if (pulled.done) {
        state.isDone = true
        // why: the outcome is fixed here, from the latch as it stands when the end is observed; a clock read after this could only be later.
        latch.isSettled = true
        if (pulled.value.code === null) throw new ProcessSignalError(commandLine[0] ?? '', pulled.value.signal ?? 'an unnamed signal')
        return { exitCode: pulled.value.code, stdout: output.stdout.parts.join(''), stderr: output.stderr.parts.join(''),
          isStdoutTruncated: output.stdout.isTruncated, isStderrTruncated: output.stderr.isTruncated }
      }
      output[pulled.value.stream] = collect(output[pulled.value.stream], pulled.value.text)
    }
  } catch (error) {
    if (latch.isTimedOut && !(error instanceof ProcessTimeoutError)) throw timedOut()
    // why: the first pull's rejection is the engine's "cannot start", so nothing ran; a later one leaves what the child did unknown.
    if (state.isStarted && !(error instanceof ProcessSignalError || error instanceof ProcessTimeoutError)) throw new ProcessStreamError(formatError(error), { cause: error })
    throw error
  } finally {
    alarm.cancel()
    if (!state.isDone) {
      // why: a pull still pending holds an async generator's queue, so awaiting the close there could wait on the very child it kills.
      const closing = stream.return({ code: null, signal: null }).catch(discardSettled)
      if (!state.isPulling) await closing
    }
  }
}

/**
 * Executes a process while preserving rejected runs and every exit code. A cut output rejects, strict by default, unless the call
 * sets `isCutAccepted`.
 * @param processes - The engine's process runner.
 * @param commandLine - The program and its arguments.
 * @param options - Optional timeout, working directory, standard input and the cut opt-in.
 * @returns The unmodified process output; a cut one rejects with a ProcessTruncatedError.
 */
export async function executeProcess(processes: ProcessPort, commandLine: string[], options: Partial<ProcessOptions> = {}): Promise<ProcessOutput> {
  const { isCutAccepted, ...runOptions } = options
  const output = await processes.run(commandLine, { timeoutMs: defaultTimeoutMs, ...runOptions })
  if (!isCutAccepted && (output.isStdoutTruncated || output.isStderrTruncated)) throw new ProcessTruncatedError(commandLine, output)
  return output
}

/**
 * Runs a process with a timeout.
 *
 * @param processes - The engine's process runner.
 * @param commandLine - The program and its arguments.
 * @param timeoutMs - How long it may run.
 * @param options - Optional standard input and working directory.
 * @returns Its output whatever its exit code, or a failure when it could not run or timed out.
 */
export async function runProcess(processes: ProcessPort, commandLine: string[], timeoutMs = defaultTimeoutMs, options: ProcessInput = {}): Promise<ProcessResult> {
  try {
    return succeed(await executeProcess(processes, commandLine, { timeoutMs, ...options }))
  } catch (error) {
    if (error instanceof ProcessTimeoutError) return { ...fail(error.message), cause: error, kind: 'timeout' }
    if (error instanceof ProcessSignalError) return { ...fail(error.message), cause: error, kind: 'signal' }
    if (error instanceof ProcessStreamError) return { ...fail(`${commandLine[0]} failed after it started: ${error.message}`), cause: error, kind: 'stream' }
    if (error instanceof ProcessTruncatedError) return { ...fail(error.message), cause: error, kind: 'truncated' }
    return { ...fail(`${commandLine[0]} could not run: ${formatError(error)}`), cause: error, kind: 'spawn' }
  }
}

/**
 * Narrows a run to one that exited zero.
 *
 * @param run - The run.
 * @param fallback - The error when a non-zero exit printed nothing to stderr.
 * @returns The output, or a failure carrying the first stderr line of a non-zero exit.
 */
export function hasExitedZero(run: Result<ProcessOutput>, fallback = 'exited non-zero'): Result<ProcessOutput> {
  if (!run.isOk || run.value.exitCode === 0) return run
  return fail(run.value.stderr.trim().split('\n')[0] || fallback)
}

/**
 * Appends text to a file through the process boundary, creating its directory on a first failure.
 * @param processes - The engine's process runner.
 * @param path - The file.
 * @param text - Whole lines.
 * @returns Once appended.
 * @throws When the append fails again after the directory was created.
 */
export async function appendText(processes: ProcessPort, path: string, text: string): Promise<void> {
  const write = async () => hasExitedZero(await runProcess(processes, ['tee', '-a', '--', path], undefined, {
    stdin: text,
    // why: tee echoes its stdin and only its exit code is read, so a cut echo still proves the append.
    isCutAccepted: true,
  }))
  if ((await write()).isOk) return
  // why: a log bucket does not exist before a clone's first line.
  await runProcess(processes, ['mkdir', '-p', '--', path.slice(0, path.lastIndexOf('/'))])
  const retried = await write()
  if (!retried.isOk) throw new Error(retried.error)
}
