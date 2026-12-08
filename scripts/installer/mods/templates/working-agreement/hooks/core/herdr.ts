import { createQueue } from '../lib/queue'
import { executeProcess, isUncertainEnd } from '../lib/process'
import type { Session } from '../domain/records'
import { isDeliveryStep } from '../domain/flow-definitions'
import { checkoutOf, formatStepLabel, markStep } from '../domain/step-states'
import type { Position } from '../domain/step-states'
import { formatErrorLine } from '../lib/result'
import { symbol } from '../ui/symbols'
import type { EnginePort } from './engine-port'
import { sessionMemory, holdError } from './session-memory'
import { tickMs } from './timing'
import { isCoordinatorSession } from '../domain/coordinator'
import { moduleState } from '../lib/module-state'
import type { Judgement } from '../lib/read'

const herdrTimeoutMs = 5000
const reportQueue = moduleState(() => ({ run: createQueue() }))
/** The report lifetime spans two and a half background refresh intervals. */
const herdrReportTtlMs = 2.5 * tickMs

/**
 * Reports a full sidebar snapshot, serializing callers and holding failures only in memory.
 * @param port - The engine calls.
 * @param session - The freshly read session.
 * @param position - The current unit position, if declared.
 * @param dismissed - Shared violation dismissals.
 * @param isTreeChanged - Whether the last Verify run changed the tree and so left no record.
 * @param delegated - Whether the unit is delegated, or the coordinator delegates any issue; unreadable is labelled so, never as not delegated.
 * @returns Once this report finishes, including a failed attempt.
 */
export function reportHerdr(port: EnginePort, session: Session, position: Position | null, dismissed: Set<string>, isTreeChanged: boolean, delegated: Judgement = { kind: 'no' }): Promise<void> {
  const label = (yes: string): string => delegated.kind === 'yes' ? yes : delegated.kind === 'unreadable' ? ' · delegation unreadable' : ''
  const unit = position ? `${position.flow.label}${session.issues.length
    ? ` #${session.issues[0]}${session.issues.length > 1 ? ` +${session.issues.length - 1}` : ''}`
    : ` · ${session.unit?.branch ?? checkoutOf(position)?.branch ?? ''}`}${label(' · delegated')}`
    : isCoordinatorSession(session) ? `Coordinator${label(' · delegating')}` : ''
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
      if (environment !== '1' || !paneId) return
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
