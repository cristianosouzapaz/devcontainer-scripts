import { isOwnCoordinator } from './delegation'
import { describeReadFailure } from '../domain/read-direction'
import { pluginName } from '../domain/plugin'
import { formatErrorLine } from '../lib/result'
import type { EnginePort } from './engine-port'
import { clearFault, raiseFault } from './delegation-faults'
import { readRecordsCommonDir } from './delegation-records'
import { readOwnRecord } from './core-read'
import { delegationMemory } from './delegation-memory'
import { spawnConfig } from './spawn-config'
import { readSpawnRecord } from './spawn-record'
import type { Progress } from './spawn-record'
import { unitArgs } from './unit-args'
import { readUnitHost, UnitHostError } from './unit-host'
import { inheritMode, levelFlags } from './unit-level'

/**
 * How one report attempt ended: nothing to report, a coordinator with no mode read, accepted now or earlier, or failed with its cause,
 * at once when the host refused the command itself.
 */
type ReportOutcome = { kind: 'none' | 'unread' | 'reported' } | { kind: 'failed'; cause: string; isAtOnce: boolean }

/** The fault a failing resume report raises, never shared with the name repair's. */
const faultKey = 'resume'
/** The row a coordinator with no mode read shows instead of a report. */
const unreadKey = 'resume-mode'
/** How many tick attempts in a row must fail before the fault shows. */
const faultThreshold = 3

/**
 * Builds the command that resumes a unit's session from its spawn record, as spawn starts it, with no start prompt and no `--session-id`,
 * since a replayed start prompt reads as a new start.
 * @param record - The unit's started spawn record.
 * @param sessionId - The session the unit runs as.
 * @param continueAtUsageLimit - The plugin setting.
 * @returns The argv.
 * @throws When the record names no model.
 */
function buildUnitResume(record: Progress, sessionId: string, continueAtUsageLimit: boolean): string[] {
  return ['claude', ...unitArgs({ mode: inheritMode(record.mode), continueAtUsageLimit }), ...levelFlags(record), '--resume', sessionId]
}

/**
 * Builds the command that resumes a coordinator's session, in the mode the engine last reported, raw.
 * @param mode - The permission mode.
 * @param sessionId - The session.
 * @returns The argv.
 */
function buildCoordinatorResume(mode: string, sessionId: string): string[] {
  return ['claude', '--permission-mode', mode, '--resume', sessionId]
}

/**
 * Reports this session's resume command in its own place in the unit host whenever the command or the place differs from the last one the host accepted since the last failed call,
 * so every load reports at its first tick. Failures raise the resume fault after three ticks in a row, or at once when the host refuses the
 * argv, which is not sent again until it changes; a success clears it.
 * @param port - The engine calls.
 * @returns Once the attempt and its bookkeeping end; never rejects.
 */
export async function reportResume(port: EnginePort): Promise<void> {
  const sessionId = await port.readSessionId()
  const outcome = await attemptReport(port, sessionId).catch((error: unknown): ReportOutcome => ({ kind: 'failed', cause: formatErrorLine(error), isAtOnce: false }))
  if (outcome.kind === 'failed') port.logDebug(`${pluginName}: the resume report failed: ${outcome.cause}`)
  const failures = outcome.kind === 'failed' ? (delegationMemory.resumeFailures?.sessionId === sessionId ? delegationMemory.resumeFailures.failures : 0) + 1 : 0
  delegationMemory.resumeFailures = failures ? { sessionId, failures } : null
  if (outcome.kind === 'failed' && (outcome.isAtOnce || failures >= faultThreshold)) {
    raiseFault(faultKey, { kind: 'resume-fault', state: 'resume report failed', cause: outcome.cause, text: `the unit host did not take this session's resume command${outcome.isAtOnce ? '' : ` after ${failures} ticks in a row`}: `
      + `${outcome.cause}; ${outcome.isAtOnce ? 'it is reported again once the command or the place changes' : 'the next tick tries again'}` })
  } else if (outcome.kind !== 'failed') clearFault(faultKey)
  if (outcome.kind === 'unread') {
    raiseFault(unreadKey, { kind: 'resume-unread', cause: 'no permission mode read', text: 'no resume command is reported to the unit host until a prompt or tool call reports the permission mode' })
  } else clearFault(unreadKey)
}

/**
 * Builds and reports this session's resume command once, unless the host already took the same one for the same place since the last failed call.
 * @param port - The engine calls.
 * @param sessionId - This session.
 * @returns The outcome.
 */
async function attemptReport(port: EnginePort, sessionId: string): Promise<ReportOutcome> {
  const host = await readUnitHost(port)
  const own = host ? await host.ownHandle(port) : undefined
  if (!own || !host) return { kind: 'none' }
  const built = await buildOwnResume(port, sessionId)
  if (built.kind !== 'argv') return built
  const report = JSON.stringify({ own, argv: built.argv })
  if (delegationMemory.resumeReported === report) return { kind: 'reported' }
  // why: a host that refused an argv refuses it the same way every time, so only a changed command or place is sent again.
  if (delegationMemory.resumeRefused?.report === report) return { kind: 'failed', cause: delegationMemory.resumeRefused.cause, isAtOnce: true }
  try {
    await host.resume(port, own, built.argv)
  } catch (error) {
    // why: the host may have applied a report whose call failed, so the command it holds is unknown until a report succeeds.
    delegationMemory.resumeReported = null
    const isAtOnce = error instanceof UnitHostError && error.outcome === 'refused'
    if (isAtOnce) delegationMemory.resumeRefused = { report, cause: formatErrorLine(error) }
    return { kind: 'failed', cause: formatErrorLine(error), isAtOnce }
  }
  delegationMemory.resumeReported = report
  return { kind: 'reported' }
}

/**
 * Builds this session's resume command: a coordinator's from the mode the engine last reported, a unit's from the one spawn record that
 * names this session.
 * @param port - The engine calls.
 * @param sessionId - This session.
 * @returns The argv, or why there is none.
 */
async function buildOwnResume(port: EnginePort, sessionId: string): Promise<ReportOutcome | { kind: 'argv'; argv: string[] }> {
  if (await isOwnCoordinator(port)) {
    const mode = delegationMemory.permissionMode
    return mode ? { kind: 'argv', argv: buildCoordinatorResume(mode, sessionId) } : { kind: 'unread' }
  }
  const issues = (await readOwnRecord(port)).issues
  if (!issues.length) return { kind: 'none' }
  const common = await readRecordsCommonDir(port)
  if (common.kind === 'unreadable') return { kind: 'failed', cause: describeReadFailure(common.failure), isAtOnce: false }
  // read site: resume-report.buildOwnResume
  const reads = await Promise.all(issues.map(async issue => ({ issue, read: await readSpawnRecord(port, common.value, issue) })))
  const unread = reads.flatMap(({ read }) => read.kind === 'unreadable' ? [read.failure] : [])
  if (unread.length) return { kind: 'failed', cause: unread.map(describeReadFailure).join('; '), isAtOnce: false }
  const own = reads.flatMap(({ issue, read }) => read.kind === 'found' && read.value.isStarted && read.value.sessionId === sessionId ? [{ issue, record: read.value }] : [])
  const [first, ...more] = own
  if (!first) return { kind: 'none' }
  if (more.length) return { kind: 'failed', cause: `the spawn records of ${own.map(({ issue }) => `#${issue}`).join(', ')} all name this session`, isAtOnce: false }
  return { kind: 'argv', argv: buildUnitResume(first.record, sessionId, spawnConfig.continueAtUsageLimit) }
}
