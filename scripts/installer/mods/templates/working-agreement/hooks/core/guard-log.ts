import { bestEffort } from './best-effort'
import type { GuardTimeout } from './guard-measure'
import type { RetryNotice } from '../lib/process'
import type { EnginePort } from './engine-port'
import { logEvent } from './flow-log'
import { readSession } from './session-records'
import { sessionMemory } from './session-memory'

/**
 * Reads the host's one-minute load average, where the host has one.
 * @param port - The engine calls.
 * @returns The load, or undefined when it cannot be read.
 */
async function readLoad(port: EnginePort): Promise<number | undefined> {
  const text = await bestEffort(port, 'load read', () => port.files.read('/proc/loadavg'), undefined)
  const load = Number.parseFloat(text?.split(' ')[0] ?? '')
  return Number.isFinite(load) ? load : undefined
}

/**
 * Logs a guard check that ran past its budget to the unit's flow log, with whether the retry recovered it, once the handler has answered.
 * @param port - The engine calls.
 * @param timeout - The timeout.
 */
export function reportGuardTimeout(port: EnginePort, timeout: GuardTimeout): void {
  port.defer(() => {
    void bestEffort(port, 'guard timeout log', async () => {
      logEvent(port, await readSession(port), 'guard-timeout', { guard: timeout.guard, isRecovered: timeout.isRecovered, load: await readLoad(port) })
    }, undefined)
  })
}

/**
 * Logs a call answered on doubt, its check unable to answer, to the unit's flow log as a guard timeout naming the tool and whether the
 * call passed, once the handler has answered.
 * @param port - The engine calls.
 * @param guard - The guard whose check could not answer.
 * @param tool - The tool of the call.
 * @param isPassed - Whether the doubt classification let it run.
 */
export function reportDoubt(port: EnginePort, guard: string, tool: string, isPassed: boolean): void {
  port.defer(() => {
    void bestEffort(port, 'guard timeout log', async () => {
      logEvent(port, await readSession(port), 'guard-timeout', { guard, tool, isPassed, load: await readLoad(port) })
    }, undefined)
  })
}

/**
 * Counts a repeated GitHub call for `/flow status` and logs it to the unit's flow log, once the hook has answered.
 * @param port - The engine calls.
 * @param notice - The failed attempt the retry repeats.
 */
export function reportGithubRetry(port: EnginePort, notice: RetryNotice): void {
  sessionMemory.githubRetries += 1
  port.defer(() => {
    void bestEffort(port, 'GitHub retry log', async () => {
      logEvent(port, await readSession(port), 'github-retry', { command: notice.command, attempt: notice.attempt, error: notice.error })
    }, undefined)
  })
}
