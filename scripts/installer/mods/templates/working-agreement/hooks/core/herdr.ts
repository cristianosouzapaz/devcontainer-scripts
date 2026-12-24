import { createQueue } from '../lib/queue'
import { executeProcess, isUncertainEnd } from '../lib/process'
import type { Session } from '../domain/records'
import { isDeliveryStep } from '../domain/flow-definitions'
import { checkoutOf, formatStepLabel, markStep } from '../domain/step-states'
import type { Position } from '../domain/step-states'
import { parseJson } from '../lib/json'
import { formatErrorLine, settle } from '../lib/result'
import { symbol } from '../ui/symbols'
import type { EnginePort } from './engine-port'
import { sessionMemory } from './session-memory'
import { holdError } from './record-io'
import { tickMs } from './timing'
import { judgeInert } from './record-paths'
import { moduleState } from '../lib/module-state'

const herdrTimeoutMs = 5000
const reportQueue = moduleState(() => ({ run: createQueue() }))
/** The name this session's agent goes by, empty when it has none or it could not be read, and when it was read. */
const agent = moduleState(() => ({ name: '', at: Number.NEGATIVE_INFINITY }))
/** The report lifetime spans two and a half background refresh intervals. */
const herdrReportTtlMs = 2.5 * tickMs

/**
 * Reports a full sidebar snapshot, serializing callers and holding failures only in memory.
 * @param port - The engine calls.
 * @param session - The freshly read session.
 * @param position - The current unit position, if declared.
 * @param dismissed - Shared violation dismissals.
 * @param isTreeChanged - Whether the last Verify run changed the tree and so left no record.
 * @returns Once this report finishes, including a failed attempt.
 */
export function reportHerdr(port: EnginePort, session: Session, position: Position | null, dismissed: Set<string>, isTreeChanged: boolean): Promise<void> {
  const [issue, ...more] = position ? session.issues : []
  const flow = position && issue === undefined ? `${position.flow.label} · ${session.unit?.branch ?? checkoutOf(position)?.branch ?? ''}` : ''
  // why: a finished unit has no current step; its last done step, or its delivery once concluded, stands for it.
  const shown = position?.isConcluded ? position.states.find(state => isDeliveryStep(state.step))
    : position?.current ?? position?.states.findLast(state => state.state === 'done')
  const step = shown && position ? `${symbol[markStep(shown, position, isTreeChanged).mark]} ${formatStepLabel(shown.step, position.pullRequest)}${position.verify.queued ? ` · ${position.verify.queued.sidebar}` : ''}` : ''
  const violations = (session.violations ?? []).filter(record => record.kind !== 'unchecked' && !dismissed.has(record.factId)).sort((a, b) => b.end - a.end)
  const newest = violations[0]
  // why: the sidebar has no key to say a violation, so the mark does; the words are the pane's, which cannot tell whose command moved the branch.
  const alert = newest ? `${symbol.failed} a default-branch tree change during a turn${violations.length > 1 ? ` +${violations.length - 1}` : ''}` : ''
  const report = async (): Promise<void> => {
    try {
      const { environment, paneId } = await port.readHerdrEnv()
      // why: an inert session is in no repository, so it has no unit to show and the host is never called for it.
      if (environment !== '1' || !paneId || (await judgeInert(port)).kind === 'inert') return
      // why: the agent's name is the title above this row, so a number it already holds is not said twice, nor how many more there are.
      const unit = issue === undefined || await isNumberNamed(port, paneId, issue) ? flow : `#${issue}${more.length ? ` +${more.length}` : ''}`
      const result = await executeProcess(port.processes, [
        // why: herdr 0.9.5's parser rejects options before the pane id, although its usage line puts the id last.
        'herdr', 'pane', 'report-metadata', paneId, '--source', 'working-agreement', '--ttl-ms', String(herdrReportTtlMs),
        ...[unit, step, alert].flatMap((value, index) => ['--token', `${['flow_unit', 'flow_step', 'flow_alert'][index]}=${[...value].slice(0, 80).join('')}`]),
      ], { timeoutMs: herdrTimeoutMs })
      if (result.exitCode !== 0) {
        const message = `exit ${result.exitCode}${result.stderr.trim().split(/\r?\n/)[0] ? `: ${result.stderr.trim().split(/\r?\n/)[0]}` : ''}`
        const now = await port.now()
        sessionMemory.herdrError = holdError(sessionMemory.herdrError, message, now)
        return
      }
      sessionMemory.herdrError = null
    } catch (error) {
      // why: a report that may have run before it ended did not finish; only one that never started could not run.
      const message = `${isUncertainEnd(error) ? 'did not finish' : 'could not run'}: ${formatErrorLine(error)}`
      const now = await port.now()
      sessionMemory.herdrError = holdError(sessionMemory.herdrError, message, now)
    }
  }
  // why: report already holds the error in the herdr error window, so the rejection is dropped here.
  return reportQueue.run(report).catch(() => {})
}

/**
 * Tells whether this session's agent name already holds an issue's number as a whole number. The name is read at most once a tick; one that
 * is absent or cannot be read holds none.
 * @param port - The engine calls.
 * @param paneId - This session's own pane.
 * @param issue - The issue.
 * @returns Whether it does.
 */
async function isNumberNamed(port: EnginePort, paneId: string, issue: number): Promise<boolean> {
  const now = await settle(port.now())
  // why: a report runs several times a turn, while a name changes only at a start or by hand; with no clock nothing is kept.
  if (!now.isOk || now.value - agent.at >= tickMs) {
    const read = await settle(executeProcess(port.processes, ['herdr', 'agent', 'get', paneId], { timeoutMs: herdrTimeoutMs }))
    const answer = read.isOk && read.value.exitCode === 0 ? parseJson(read.value.stdout) : null
    const name = answer?.isOk ? (answer.value as { result?: { agent?: { name?: unknown } } } | null)?.result?.agent?.name : undefined
    Object.assign(agent, { name: typeof name === 'string' ? name : '', at: now.isOk ? now.value : Number.NEGATIVE_INFINITY })
  }
  return new RegExp(`(^|\\D)${issue}(\\D|$)`).test(agent.name)
}
