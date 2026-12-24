import { canonicalIdentity } from '../domain/records'
import { hashObject } from '../lib/git'
import { moduleState } from '../lib/module-state'
import { appendText } from '../lib/process'
import { createQueue } from '../lib/queue'
import { logFailure, logStep } from './best-effort'
import { settle } from '../lib/result'
import type { GuardTimeout } from './guard-measure'
import { readRecordsCommonDir, layerPath } from './delegation-records'
import type { EnginePort } from './engine-port'

// why: a longer free-text field is cut so a line keeps its detail under the byte cap.
const maxDetailLength = 500
// why: PIPE_BUF on Linux: a write this small reaches tee through its stdin pipe whole, and tee appends it with one O_APPEND write, which no other session's append can split.
const maxWriteBytes = 4096
const encoder = new TextEncoder()
const logQueue = moduleState(() => ({ run: createQueue() }))

/**
 * Appends one layer event to the log of the session's unit, `dlog/<identity hash>.jsonl`, in the background behind earlier lines; a
 * session with no unit logs nothing, and a failure is only logged to the debug log.
 * @param port - The engine calls.
 * @param event - The event name.
 * @param detail - The event's own fields.
 */
export function logLayerEvent(port: EnginePort, event: string, detail: Record<string, unknown> = {}): void {
  // why: started now, never deferred past the hook's answer, since the unit is read through the noun on the hook's own engine calls.
  void logQueue.run(() => logStep(port, 'layer log append', () => appendEvent(port, event, detail)))
}

/**
 * Logs a layer guard check that ran past its budget, with whether the retry recovered it and the host's load.
 * @param port - The engine calls.
 * @param timeout - The timeout.
 */
export function logLayerGuardTimeout(port: EnginePort, timeout: GuardTimeout): void {
  void logQueue.run(() => logStep(port, 'layer guard timeout log', async () => {
    await appendEvent(port, 'guard-timeout', { guard: timeout.guard, isRecovered: timeout.isRecovered, load: await readLoad(port) })
  }))
}

/**
 * Logs a call answered on doubt, its check unable to answer, as a guard timeout naming the tool and whether the call passed.
 * @param port - The engine calls.
 * @param tool - The tool of the call.
 * @param isPassed - Whether the doubt classification let it run.
 */
export function logLayerDoubt(port: EnginePort, tool: string, isPassed: boolean): void {
  void logQueue.run(() => logStep(port, 'layer guard timeout log', async () => {
    await appendEvent(port, 'guard-timeout', { guard: 'tool.call', tool, isPassed, load: await readLoad(port) })
  }))
}

/**
 * Writes one event line to the unit's layer log, creating its bucket on a first failure.
 * @param port - The engine calls.
 * @param event - The event name.
 * @param detail - The event's own fields.
 * @returns Once appended, or at once when the session declares no unit or is outside a repository.
 * @throws When the unit's identity cannot be read or hashed, or the append fails.
 */
async function appendEvent(port: EnginePort, event: string, detail: Record<string, unknown>): Promise<void> {
  const read = (await port.readFlow({ form: 'session', fields: ['unit.declaration'] }))['unit.declaration']
  if (read?.kind === 'unreadable') throw new Error(read.why)
  const common = await readRecordsCommonDir(port)
  if (read?.kind !== 'found' || common.kind !== 'found') return
  const { identity, generation } = read.value
  const hash = await hashObject(port.processes, canonicalIdentity(identity))
  if (hash.exitCode !== 0 || !hash.stdout.trim()) throw new Error(hash.stderr || 'cannot hash unit identity')
  const fields = Object.fromEntries(Object.entries(detail).map(([key, value]) =>
    [key, typeof value === 'string' && value.length > maxDetailLength ? `${value.slice(0, maxDetailLength)}…` : value]))
  const bounded = { at: await port.now(), session: await port.readSessionId(), generation: generation ?? undefined }
  const line = `${JSON.stringify({ ...bounded, branch: identity.branch, issues: identity.issues, event, ...fields })}\n`
  // why: a line past the cap keeps only its bounded fields rather than risk a split write; the file still names the unit.
  const text = encoder.encode(line).length < maxWriteBytes ? line : `${JSON.stringify({ ...bounded, event, isTruncated: true })}\n`
  const path = layerPath(common.value, 'dlog', `${hash.stdout.trim()}.jsonl`)
  await appendText(port.processes, path, text)
}

/**
 * Reads the host's one-minute load average, where the host has one.
 * @param port - The engine calls.
 * @returns The load, or undefined when it cannot be read.
 */
async function readLoad(port: EnginePort): Promise<number | undefined> {
  const read = await settle(port.files.read('/proc/loadavg'))
  logFailure(port, 'load read', read)
  // read site: delegation-log.readLoad
  // why: a load that cannot be read is left out of the line, which still records the event.
  const load = Number.parseFloat(read.isOk ? read.value.split(' ')[0] ?? '' : '')
  return Number.isFinite(load) ? load : undefined
}
