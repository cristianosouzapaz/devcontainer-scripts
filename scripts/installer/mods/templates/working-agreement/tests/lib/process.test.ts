import { expect } from 'claude-code/testing'
import type { HookStream, ProcessSpawnChunk, ProcessSpawnRequest, ProcessSpawnResult } from 'claude-code'

import { executeProcess, isUncertainEnd, outputCapUnits, ProcessSignalError, ProcessTruncatedError, runProcess, runSpawned } from '../../hooks/lib/process'
import type { ProcessOutput, ProcessPort, SpawnPort } from '../../hooks/lib/process'
import { test } from '../support/kit'

/** One pull of the fake stream: a piece, how the child ended, a rejection, or a pull the test settles itself. */
type Step = ProcessSpawnChunk | { end: ProcessSpawnResult } | { error: string } | { held: Held }

/** A pull the test settles by hand. */
interface Held { promise: Promise<IteratorResult<ProcessSpawnChunk, ProcessSpawnResult>>; resolve: (value: IteratorResult<ProcessSpawnChunk, ProcessSpawnResult>) => void }

/** What the fake spawn saw. */
interface Seen { requests: ProcessSpawnRequest[]; returns: number }

/** A timer of the manual clock. */
interface Timer { at: number; resolve: () => void }

/** The manual clock and its fake spawn. */
interface Rig {
  port: SpawnPort
  seen: Seen
  advance: (durationMs: number) => Promise<void>
  /** Moves the clock and fires every due timer at once, letting no queued continuation run, as a deadline the run has not yet seen. */
  expire: (durationMs: number) => void
  pendingTimers: () => number
}

const killed: ProcessSpawnResult = { code: null, signal: 'SIGKILL' }

/**
 * Lets every queued continuation run.
 * @param left - How many more microtask turns to yield.
 */
async function flush(left = 50): Promise<void> {
  if (left <= 0) return
  await Promise.resolve()
  await flush(left - 1)
}

/**
 * Builds a pull the test settles by hand.
 * @returns The held pull.
 */
function hold(): Held {
  const held: { resolve?: Held['resolve'] } = {}
  const promise = new Promise<IteratorResult<ProcessSpawnChunk, ProcessSpawnResult>>(resolve => { held.resolve = resolve })
  return { promise, resolve: value => held.resolve?.(value) }
}

/**
 * Builds a manual clock and a fake spawn that answers each pull with the next step.
 * @param steps - The pulls, in order.
 * @param options - Whether the stream's close rejects, or a close the test settles itself.
 * @param options.isReturnFailing - The close rejects.
 * @param options.closing - The close's pending result, which the test settles by hand.
 * @returns The rig.
 */
function createRig(steps: Step[], options: { isReturnFailing?: boolean; closing?: Held } = {}): Rig {
  const clock = { at: 0, timers: [] as Timer[] }
  const seen: Seen = { requests: [], returns: 0 }
  const after = (durationMs: number, fire: () => void): { cancel: () => void } => {
    const timer: Timer = { at: clock.at + durationMs, resolve: fire }
    clock.timers.push(timer)
    return { cancel: () => { clock.timers = clock.timers.filter(other => other !== timer) } }
  }
  const spawn = (request: ProcessSpawnRequest): HookStream<ProcessSpawnChunk, ProcessSpawnResult> => {
    seen.requests.push(request)
    const queue = [...steps]
    const stream = {
      next: async (): Promise<IteratorResult<ProcessSpawnChunk, ProcessSpawnResult>> => {
        const step = queue.shift()
        if (!step) throw new Error('pulled past the end')
        if ('held' in step) return step.held.promise
        if ('error' in step) throw new Error(step.error)
        if ('end' in step) return { done: true, value: step.end }
        return { done: false, value: step }
      },
      return: async (): Promise<IteratorResult<ProcessSpawnChunk, ProcessSpawnResult>> => {
        seen.returns += 1
        if (options.isReturnFailing) throw new Error('close failed')
        if (options.closing) return options.closing.promise
        return { done: true, value: killed }
      },
      throw: async (error: unknown) => { throw error },
      result: new Promise<never>(() => {}),
      [Symbol.asyncIterator]() { return this },
    }
    return stream as unknown as HookStream<ProcessSpawnChunk, ProcessSpawnResult>
  }
  const expire = (durationMs: number): void => {
    clock.at += durationMs
    const due = clock.timers.filter(timer => timer.at <= clock.at)
    clock.timers = clock.timers.filter(timer => timer.at > clock.at)
    for (const timer of due) timer.resolve()
  }
  const advance = async (durationMs: number): Promise<void> => {
    await flush()
    expire(durationMs)
    await flush()
  }
  return { port: { spawn, after }, seen, advance, expire, pendingTimers: () => clock.timers.length }
}

/**
 * Builds a process port over a rig, as the entry file builds the mod's.
 * @param rig - The rig.
 * @returns The port.
 */
const portOf = (rig: Rig): ProcessPort => ({ run: (argv, options) => runSpawned(rig.port, argv, options) })

/**
 * Settles a run's promise into a value or its rejection, without awaiting it.
 * @param run - The run.
 * @returns A probe that reads how it settled.
 */
function watch(run: Promise<ProcessOutput>): { settled: () => { value?: ProcessOutput; error?: unknown } | undefined } {
  const state: { result?: { value?: ProcessOutput; error?: unknown } } = {}
  run.then(value => { state.result = { value } }, (error: unknown) => { state.result = { error } })
  return { settled: () => state.result }
}

// group: signal and exit
// contract: a child a signal ended rejects with ProcessSignalError naming the signal, and runProcess answers kind signal with no exit code
test('a signal-ended child rejects naming the signal and is never an exit code', async () => {
  const rig = createRig([{ stream: 'stdout', text: 'partial' }, { end: killed }])
  const error = await runSpawned(rig.port, ['git', 'symbolic-ref', '-q', 'HEAD'], { timeoutMs: 5000 }).catch((caught: unknown) => caught)
  expect(error).toBeInstanceOf(ProcessSignalError)
  expect((error as ProcessSignalError).signal).toBe('SIGKILL')
  expect((error as Error).message).toContain('SIGKILL')
  const result = await runProcess(portOf(createRig([{ end: killed }])), ['git', 'status'])
  expect(result.isOk).toBe(false)
  expect(result).toEqual(expect.objectContaining({ kind: 'signal' }))
  expect('value' in result).toBe(false)
})

// contract: a child that exits 1 on its own resolves with exit code 1 and its output
test('a real exit 1 still resolves as exit 1', async () => {
  const rig = createRig([{ stream: 'stderr', text: 'no\n' }, { end: { code: 1, signal: null } }])
  const output = await runSpawned(rig.port, ['git', 'symbolic-ref', '-q', 'HEAD'], { timeoutMs: 5000 })
  expect(output).toEqual({ exitCode: 1, stdout: '', stderr: 'no\n', isStdoutTruncated: false, isStderrTruncated: false })
  expect(rig.pendingTimers()).toBe(0)
})

// group: deadline
// contract: a signal that ends the child before the deadline is the signal kind
test('an external signal before the deadline is a signal', async () => {
  const held = hold()
  const rig = createRig([{ held }])
  const run = runProcess(portOf(rig), ['sleep', '9'], 1000)
  await rig.advance(500)
  held.resolve({ done: true, value: { code: null, signal: 'SIGTERM' } })
  expect(await run).toEqual(expect.objectContaining({ kind: 'signal' }))
  expect(rig.pendingTimers()).toBe(0)
})

// contract: a deadline reached before the child ends is a timeout, the pending pull is abandoned and the stream is closed, even though the close ends the child by a signal
test('the deadline before completion is a timeout, closing the stream with a pull pending', async () => {
  const held = hold()
  const rig = createRig([{ held }])
  const run = watch(runSpawned(rig.port, ['sleep', '9'], { timeoutMs: 1000 }))
  await rig.advance(1000)
  expect(rig.seen.returns).toBe(1)
  held.resolve({ done: true, value: killed })
  await flush()
  expect(String(run.settled()?.error)).toContain('timed out after 1 s')
})

// contract: a timed-out run answers runProcess's timeout kind
test('runProcess answers a timeout as the timeout kind', async () => {
  const rig = createRig([{ held: hold() }])
  const run = runProcess(portOf(rig), ['sleep', '9'], 1000)
  await rig.advance(1000)
  expect(await run).toEqual(expect.objectContaining({ kind: 'timeout' }))
})

// contract: a deadline past and a signal end with neither observed first is a timeout
test('a deadline and a signal with neither observed is a timeout', async () => {
  const held = hold()
  const rig = createRig([{ held }])
  const run = runProcess(portOf(rig), ['sleep', '9'], 1000)
  await flush()
  held.resolve({ done: true, value: killed })
  rig.expire(1000)
  expect(await run).toEqual(expect.objectContaining({ kind: 'timeout' }))
})

// contract: a signal end observed before the deadline stays a signal, whatever a clock read after the observation answers and even when the alarm fires meanwhile
test('a clock read after an observed signal never turns it into a timeout', async () => {
  for (const late of [999, 1000]) {
    const held = hold()
    const rig = createRig([{ held }])
    const reads: { resolve?: (at: number) => void } = {}
    // why: the clock is offered though the port declares none, so a runner that read it after observing the end would be caught.
    const port: SpawnPort & { now: () => Promise<number> } = { ...rig.port, now: () => new Promise<number>(resolve => { reads.resolve = resolve }) }
    const run = runProcess({ run: (argv, options) => runSpawned(port, argv, options) }, ['sleep', '9'], 1000)
    await rig.advance(500)
    held.resolve({ done: true, value: { code: null, signal: 'SIGTERM' } })
    await flush()
    await rig.advance(500)
    reads.resolve?.(late)
    const result = await run
    expect(result).toEqual(expect.objectContaining({ kind: 'signal' }))
    expect(result.isOk ? '' : result.error).toContain('SIGTERM')
  }
})

// contract: a failed close of the stream never masks the timeout
test('a failed return() never masks the timeout', async () => {
  const rig = createRig([{ stream: 'stdout', text: 'x' }, { held: hold() }], { isReturnFailing: true })
  const run = runProcess(portOf(rig), ['sleep', '9'], 1000)
  await rig.advance(1000)
  expect(await run).toEqual(expect.objectContaining({ kind: 'timeout' }))
  expect(rig.seen.returns).toBe(1)
})

// contract: a pull that rejects after output closes the stream and rejects with that failure, cancelling the timer
test('a failure after output closes the stream and rejects with that failure', async () => {
  const rig = createRig([{ stream: 'stdout', text: 'x' }, { error: 'pipe broke' }])
  await expect(runSpawned(rig.port, ['cat'], { timeoutMs: 1000 })).rejects.toThrow('pipe broke')
  expect(rig.seen.returns).toBe(1)
  expect(rig.pendingTimers()).toBe(0)
})

// contract: the timer is cancelled on every exit path: success, signal, failure to start and failure after output
test('the timer is cancelled on every exit path', async () => {
  for (const steps of [[{ end: { code: 0, signal: null } }], [{ end: killed }], [{ error: 'failed to start' }], [{ stream: 'stdout', text: 'x' }, { error: 'broke' }]] as Step[][]) {
    const rig = createRig(steps)
    await runSpawned(rig.port, ['true'], { timeoutMs: 1000 }).catch(() => undefined)
    expect(rig.pendingTimers()).toBe(0)
  }
})

// contract: a timeout longer than ten minutes is clamped to 600000 ms
test('the deadline is clamped at ten minutes', async () => {
  const rig = createRig([{ held: hold() }])
  const run = runProcess(portOf(rig), ['sleep', '9999'], 5_000_000)
  await rig.advance(600000)
  const result = await run
  expect(result).toEqual(expect.objectContaining({ kind: 'timeout' }))
  expect(result.isOk ? '' : result.error).toContain('600 s')
})

// contract: a first pull that rejects, a child that cannot start, is the spawn kind
test('a first pull that rejects is the spawn kind', async () => {
  const result = await runProcess(portOf(createRig([{ error: 'failed to start: ENOENT' }])), ['nope'])
  expect(result).toEqual(expect.objectContaining({ kind: 'spawn' }))
  expect(result.isOk ? '' : result.error).toContain('nope could not run: ')
})

// group: options and cap
// contract: stdin reaches spawn's input and cwd its cwd; absent stdin passes no input, so standard input is closed from the start
test('stdin and cwd reach the spawn, and absent stdin passes no input', async () => {
  const rig = createRig([{ end: { code: 0, signal: null } }])
  await runSpawned(rig.port, ['cat'], { timeoutMs: 1000, cwd: '/w', stdin: '' })
  const bare = createRig([{ end: { code: 0, signal: null } }])
  await runSpawned(bare.port, ['cat'], { timeoutMs: 1000 })
  expect(rig.seen.requests).toEqual([{ argv: ['cat'], cwd: '/w', input: '' }])
  expect(bare.seen.requests).toEqual([{ argv: ['cat'] }])
})

// contract: each stream keeps at most 4194304 UTF-16 code units and flags the cut; output after the cap is dropped
test('a stream stops at the cap with its flag set, dropping what follows', async () => {
  const rig = createRig([{ stream: 'stdout', text: 'a'.repeat(outputCapUnits - 2) }, { stream: 'stdout', text: 'bcdef' }, { stream: 'stdout', text: 'more' },
    { stream: 'stderr', text: 'e' }, { end: { code: 0, signal: null } }])
  const output = await runSpawned(rig.port, ['yes'], { timeoutMs: 1000 })
  expect(output.stdout.length).toBe(outputCapUnits)
  expect(output.stdout.endsWith('abc')).toBe(true)
  expect(output.isStdoutTruncated).toBe(true)
  expect(output).toEqual(expect.objectContaining({ stderr: 'e', isStderrTruncated: false }))
})

// contract: an output of exactly the cap is never cut
test('an output of exactly the cap is whole', async () => {
  const rig = createRig([{ stream: 'stdout', text: 'a'.repeat(outputCapUnits) }, { end: { code: 0, signal: null } }])
  const output = await runSpawned(rig.port, ['yes'], { timeoutMs: 1000 })
  expect(output.stdout.length).toBe(outputCapUnits)
  expect(output.isStdoutTruncated).toBe(false)
})

// contract: the cut never falls inside a surrogate pair
test('the cut never splits a surrogate pair', async () => {
  const rig = createRig([{ stream: 'stdout', text: `${'a'.repeat(outputCapUnits - 1)}😀zz` }, { end: { code: 0, signal: null } }])
  const output = await runSpawned(rig.port, ['yes'], { timeoutMs: 1000 })
  expect(output.stdout).toBe('a'.repeat(outputCapUnits - 1))
  expect(output.isStdoutTruncated).toBe(true)
})

// contract: both pipes are drained by one loop when stderr passes 1048576 characters while stdout stays open
test('both pipes drain when stderr passes the engine backpressure mark', async () => {
  const pieces: Step[] = Array.from({ length: 12 }, () => ({ stream: 'stderr' as const, text: 'e'.repeat(100000) }))
  const rig = createRig([{ stream: 'stdout', text: 'start ' }, ...pieces, { stream: 'stdout', text: 'done' }, { end: { code: 0, signal: null } }])
  const output = await runSpawned(rig.port, ['sh'], { timeoutMs: 1000 })
  expect(output.stdout).toBe('start done')
  expect(output.stderr.length).toBe(1200000)
})

// contract: a stream that fails after the child started is its own kind, never the spawn kind of a child that could not start
test('a failure after output is the stream kind, never spawn', async () => {
  const result = await runProcess(portOf(createRig([{ stream: 'stdout', text: 'x' }, { error: 'pipe broke' }])), ['gh', 'issue', 'comment'])
  expect(result).toEqual(expect.objectContaining({ kind: 'stream' }))
  expect(!result.isOk && isUncertainEnd(result.cause)).toBe(true)
})

// group: exit proof
// contract: a timeout and a stream failure reject while the stream's close is still unsettled, so neither proves the child exited
test('a timeout and a stream failure reject before the close settles', async () => {
  const timedOut = hold()
  const timing = createRig([{ held: hold() }], { closing: timedOut })
  const run = watch(runSpawned(timing.port, ['sleep', '9'], { timeoutMs: 1000 }))
  await timing.advance(1000)
  expect(String(run.settled()?.error)).toContain('timed out')
  timedOut.resolve({ done: true, value: killed })
  const broken = hold()
  const failing = watch(runSpawned(createRig([{ stream: 'stdout', text: 'x' }, { error: 'pipe broke' }], { closing: broken }).port, ['cat'], { timeoutMs: 1000 }))
  await flush()
  expect(String(failing.settled()?.error)).toContain('pipe broke')
  broken.resolve({ done: true, value: killed })
})

// contract: a signal and a truncation reject only once the child's final result was observed, so both prove its exit
test('a signal and a truncation reject only after the final result', async () => {
  const signalEnd = hold()
  const signalled = watch(runSpawned(createRig([{ held: signalEnd }]).port, ['sleep', '9'], { timeoutMs: 1000 }))
  await flush()
  expect(signalled.settled()).toBeUndefined()
  signalEnd.resolve({ done: true, value: killed })
  await flush()
  expect(signalled.settled()?.error).toBeInstanceOf(ProcessSignalError)
  const cutEnd = hold()
  const rig = createRig([{ stream: 'stdout', text: 'a'.repeat(outputCapUnits + 1) }, { held: cutEnd }])
  const cut = watch(executeProcess(portOf(rig), ['git', 'ls-files']))
  await flush()
  expect(cut.settled()).toBeUndefined()
  cutEnd.resolve({ done: true, value: { code: 0, signal: null } })
  await flush()
  expect(cut.settled()?.error).toBeInstanceOf(ProcessTruncatedError)
})

// group: truncation
// contract: a cut stdout, stderr or both reject with ProcessTruncatedError naming the command, each cut stream and the cap, carrying the exit code
test('a cut output rejects naming the command, the cut streams and the cap', async () => {
  const over = 'a'.repeat(outputCapUnits + 1)
  const cases: [Step[], string][] = [
    [[{ stream: 'stdout', text: over }, { end: { code: 0, signal: null } }], 'stdout'],
    [[{ stream: 'stderr', text: over }, { end: { code: 3, signal: null } }], 'stderr'],
    [[{ stream: 'stdout', text: over }, { stream: 'stderr', text: over }, { end: { code: 0, signal: null } }], 'stdout and stderr'],
  ]
  for (const [steps, streams] of cases) {
    const error = await executeProcess(portOf(createRig(steps)), ['git', 'ls-files', '-z']).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ProcessTruncatedError)
    expect((error as Error).message).toContain('git ls-files -z')
    expect((error as Error).message).toContain(`its ${streams} passed the cap of 4194304 UTF-16 code units`)
    expect((error as ProcessTruncatedError).exitCode).toBe(streams === 'stderr' ? 3 : 0)
  }
})

// contract: runProcess answers a cut output as the truncated kind, which is an uncertain end
test('runProcess answers a cut output as the truncated kind', async () => {
  const result = await runProcess(portOf(createRig([{ stream: 'stdout', text: 'a'.repeat(outputCapUnits + 1) }, { end: { code: 0, signal: null } }])), ['gh', 'api', 'x'])
  expect(result).toEqual(expect.objectContaining({ kind: 'truncated' }))
  expect(!result.isOk && isUncertainEnd(result.cause)).toBe(true)
})

// contract: with the opt-in key a cut output resolves unchanged with its flag set
test('a cut output resolves unchanged when the call accepts a cut', async () => {
  const rig = createRig([{ stream: 'stdout', text: 'a'.repeat(outputCapUnits + 1) }, { end: { code: 0, signal: null } }])
  const output = await executeProcess(portOf(rig), ['tail', '-n', '4'], { isCutAccepted: true })
  expect(output.stdout.length).toBe(outputCapUnits)
  expect(output.isStdoutTruncated).toBe(true)
})
