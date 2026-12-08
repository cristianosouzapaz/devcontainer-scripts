import { expect } from 'claude-code/testing'

import { callGh, isOutcomeUnknown } from '../../hooks/lib/gh-call'
import type { GhEffect } from '../../hooks/lib/gh-call'
import type { HookStream, ProcessSpawnChunk, ProcessSpawnResult } from 'claude-code'

import { outputCapUnits, ProcessSignalError, runSpawned } from '../../hooks/lib/process'
import type { ProcessPort } from '../../hooks/lib/process'
import { test } from '../support/kit'

/**
 * Builds a process port whose every gh run a signal ends, answering the retry's host sleep at once.
 * @param ghRuns - Counts the gh runs.
 * @param ghRuns.count - The count, which this raises.
 * @returns The port.
 */
const signalKilled = (ghRuns: { count: number }): ProcessPort => ({
  run: async argv => {
    if (argv[0] === 'sleep') return { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false }
    ghRuns.count += 1
    throw new ProcessSignalError('gh', 'SIGKILL')
  },
})

for (const [effect, attempts] of [['read', 3], ['idempotent', 3], ['once', 1]] as [GhEffect, number][]) {
  // contract: a signal-killed gh call is unknown, never permanent; a read and an idempotent write retry as an unknown does, and a write made once is never repeated
  test(`a signal-killed gh ${effect} is unknown and runs ${attempts} time(s)`, async () => {
    const ghRuns = { count: 0 }
    const call = await callGh(signalKilled(ghRuns), ['issue', 'comment', '1'], effect)
    expect(call.failure).toBe('unknown')
    expect({ attempts: call.attempts, runs: ghRuns.count }).toEqual({ attempts, runs: attempts })
    expect(isOutcomeUnknown(call)).toBe(true)
  })
}

/**
 * Builds a process port over the production runner whose every gh stream gives a piece and then fails, as a pipe broken after the
 * child started, answering the retry's host sleep at once.
 * @param ghRuns - Counts the gh runs.
 * @param ghRuns.count - The count, which this raises.
 * @returns The port.
 */
const brokenAfterStart = (ghRuns: { count: number }): ProcessPort => ({
  run: (argv, options) => {
    if (argv[0] === 'sleep') return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false })
    ghRuns.count += 1
    const pulls = { count: 0 }
    const stream = {
      next: async (): Promise<IteratorResult<ProcessSpawnChunk, ProcessSpawnResult>> => {
        pulls.count += 1
        if (pulls.count === 1) return { done: false, value: { stream: 'stdout', text: 'partial' } }
        throw new Error('pipe broke')
      },
      return: async (): Promise<IteratorResult<ProcessSpawnChunk, ProcessSpawnResult>> => ({ done: true, value: { code: null, signal: null } }),
      [Symbol.asyncIterator]() { return this },
    }
    return runSpawned({ spawn: () => stream as unknown as HookStream<ProcessSpawnChunk, ProcessSpawnResult>, after: () => ({ cancel: () => {} }) }, argv, options)
  },
})

// contract: a gh write whose stream failed after it started may have landed, so it is unknown and never retried, never a permanent refusal
test('a gh write whose stream failed after it started is unknown, never refused', async () => {
  const ghRuns = { count: 0 }
  const call = await callGh(brokenAfterStart(ghRuns), ['issue', 'comment', '1'], 'once')
  expect(call.failure).toBe('unknown')
  expect(ghRuns.count).toBe(1)
  expect(isOutcomeUnknown(call)).toBe(true)
})

/**
 * Builds a process port over the production runner whose every gh run prints past the output cap and exits 0, answering the retry's
 * host sleep at once.
 * @param ghRuns - Counts the gh runs.
 * @param ghRuns.count - The count, which this raises.
 * @returns The port.
 */
const cutOutput = (ghRuns: { count: number }): ProcessPort => ({
  run: (argv, options) => {
    if (argv[0] === 'sleep') return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false })
    ghRuns.count += 1
    const pulls = { count: 0 }
    const stream = {
      next: async (): Promise<IteratorResult<ProcessSpawnChunk, ProcessSpawnResult>> => {
        pulls.count += 1
        if (pulls.count === 1) return { done: false, value: { stream: 'stdout', text: 'a'.repeat(outputCapUnits + 1) } }
        return { done: true, value: { code: 0, signal: null } }
      },
      return: async (): Promise<IteratorResult<ProcessSpawnChunk, ProcessSpawnResult>> => ({ done: true, value: { code: null, signal: null } }),
      [Symbol.asyncIterator]() { return this },
    }
    return runSpawned({ spawn: () => stream as unknown as HookStream<ProcessSpawnChunk, ProcessSpawnResult>, after: () => ({ cancel: () => {} }) }, argv, options)
  },
})

for (const [name, port] of [['cut', cutOutput], ['stream-ended', brokenAfterStart]] as const) {
  // contract: a cut or stream-ended gh read is unknown and retries, since its whole answer was never read
  test(`a ${name} gh read is unknown and retries`, async () => {
    const ghRuns = { count: 0 }
    const call = await callGh(port(ghRuns), ['api', 'repos/{owner}/{repo}/issues/1/comments', '--paginate'])
    expect(call.failure).toBe('unknown')
    expect(ghRuns.count).toBe(3)
  })

  // contract: a cut or stream-ended gh write made once is unknown and never retried
  test(`a ${name} gh write made once is unknown and never retried`, async () => {
    const ghRuns = { count: 0 }
    const call = await callGh(port(ghRuns), ['issue', 'create', '--title', 't'], 'once')
    expect(call.failure).toBe('unknown')
    expect(ghRuns.count).toBe(1)
    expect(isOutcomeUnknown(call)).toBe(true)
  })
}
