import { describeReadFailure } from '../domain/read-direction'
import { formatErrorLine, settle } from '../lib/result'
import type { EnginePort } from './engine-port'
import { clearFault, raiseFault, readFault } from './fault-registry'
import { readField, runHerdr, runHerdrText } from './herdr-worktrees'
import { reread } from './pane-view'
import { readSession } from './session-records'
import { sessionMemory } from './session-memory'
import { readSpawnedSessionId } from './spawn-record'
import { unitAgent } from './unit-host'

/** How one repair attempt ended: nothing to name, named, or failed with its cause. */
type NameOutcome = { kind: 'none' } | { kind: 'named' } | { kind: 'failed'; cause: string }

/** The fault a unit session's failing name repair raises, keyed by this load's session in sessionMemory.unitNameFailures. */
const faultKey = 'unit-name'

/** How many tick attempts in a row must fail before the fault shows. */
const faultThreshold = 3

/**
 * Restores the herdr agent name of this session's own pane to its unit's `issue-<n>`, since herdr drops a renamed name when a new session
 * starts in the pane. A tick counts failures and raises one fault after three in a row; any other caller never touches the count or the fault.
 * An attempt already running in this session makes a second one return at once.
 * @param port - The engine calls.
 * @param isTick - Whether the session's tick runs it.
 * @returns Once the attempt and its bookkeeping end; never rejects.
 */
export async function repairUnitName(port: EnginePort, isTick: boolean): Promise<void> {
  const sessionId = await port.readSessionId()
  if (sessionMemory.unitNameRepairs.has(sessionId)) return
  sessionMemory.unitNameRepairs.add(sessionId)
  const outcome = await attemptRepair(port, sessionId).catch((error: unknown): NameOutcome => ({ kind: 'failed', cause: formatErrorLine(error) }))
    .finally(() => { sessionMemory.unitNameRepairs.delete(sessionId) })
  if (outcome.kind === 'failed') port.logDebug(`working-agreement: the unit name repair failed: ${outcome.cause}`)
  if (isTick) await countOutcome(port, sessionId, outcome)
}

/**
 * Counts a tick's outcome for this session, raising the fault at the threshold and clearing it on any other outcome, and repaints the pane
 * when the fault appears or clears.
 * @param port - The engine calls.
 * @param sessionId - This session.
 * @param outcome - The attempt's outcome.
 */
async function countOutcome(port: EnginePort, sessionId: string, outcome: NameOutcome): Promise<void> {
  const held = readFault(faultKey) !== null
  const kept = sessionMemory.unitNameFailures
  const failures = outcome.kind === 'failed' ? (kept?.sessionId === sessionId ? kept.failures : 0) + 1 : 0
  sessionMemory.unitNameFailures = failures ? { sessionId, failures } : null
  if (outcome.kind === 'failed' && failures >= faultThreshold) {
    raiseFault(faultKey, { kind: 'name-fault', cause: outcome.cause, text: `this unit's herdr agent name could not be restored after ${failures} ticks in a row: ${outcome.cause}; `
      + 'the next tick tries again; to check now, run herdr agent get "$HERDR_PANE_ID"' })
  } else clearFault(faultKey)
  if (held !== (readFault(faultKey) !== null)) await reread(port, false)
}

/**
 * Runs one repair of this session's own pane name.
 * @param port - The engine calls.
 * @param sessionId - This session.
 * @returns The outcome.
 */
async function attemptRepair(port: EnginePort, sessionId: string): Promise<NameOutcome> {
  const pane = (await port.readHerdrEnv()).paneId
  if (!pane) return { kind: 'none' }
  const issues = (await readSession(port)).unit?.issues ?? []
  // read site: unit-name.attemptRepair.record
  const reads = await Promise.all(issues.map(async issue => ({ issue, read: await readSpawnedSessionId(port, issue) })))
  const unread = reads.flatMap(({ read }) => read.kind === 'unreadable' ? [read.failure] : [])
  if (unread.length) return { kind: 'failed', cause: unread.map(describeReadFailure).join('; ') }
  const own = reads.filter(({ read }) => read.kind === 'found' && read.value === sessionId)
  const [first, ...more] = own
  if (!first) return { kind: 'none' }
  if (more.length) return { kind: 'failed', cause: `the spawn records of ${own.map(({ issue }) => `#${issue}`).join(', ')} all name this session` }
  const name = unitAgent(first.issue)
  // read site: unit-name.attemptRepair.agent
  const answer = await settle(runHerdr(port, ['agent', 'get', pane]))
  if (!answer.isOk) return { kind: 'failed', cause: answer.error }
  const agent = readField(answer.value, 'result', 'agent')
  if (typeof agent !== 'object' || agent === null) return { kind: 'failed', cause: `herdr agent get ${pane} answered no result.agent` }
  const current = readField(agent, 'name')
  if (current === name) return { kind: 'named' }
  if (current !== undefined && current !== null && typeof current !== 'string') return { kind: 'failed', cause: `herdr agent get ${pane} answered a name that is not a string` }
  const bound = readField(agent, 'agent_session', 'value')
  // why: herdr ties a name to the session it saw at the rename, so a rename before it reports this session would be dropped again.
  if (bound !== sessionId) return { kind: 'failed', cause: `herdr reports pane ${pane}'s agent as session ${typeof bound === 'string' ? bound : 'unknown'}, not this session ${sessionId}` }
  const renamed = await settle(runHerdrText(port, ['agent', 'rename', pane, name]))
  return renamed.isOk ? { kind: 'named' } : { kind: 'failed', cause: renamed.error }
}
