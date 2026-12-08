import type { ApprovePort } from '../features/approve'
import type { FollowUpPort } from '../features/follow-up'
import type { HandoffPort } from '../features/handoff'
import type { EnginePort } from './engine-port'
import { logFailure } from './best-effort'
import { isCancelGating } from './cancel-state'
import { noticeHandoff } from './coordinator-notice'
import { declareFlow } from './declaration'
import { judgeLiveDelegated, recordedParents } from './delegation-coverage'
import { createReadPort } from './read-port'
import { refreshView } from './pane-view'
import { locatePosition } from './position'
import { rebindUnitSession } from './rebind'
import { repairUnitName } from './unit-name'
import { readProcessState, updateProcessState } from './process-state'
import { readUnit, updateUnits } from './branch-units'
import { readSession, updateSession } from './session-records'
import { readRepositoryRoot } from './repository'
import { withRecordLock } from './session-memory'
import { isAbsent } from '../lib/files'
import { readIssueComments } from '../lib/github'
import { settle } from '../lib/result'

/** The engine and core calls every feature module makes. */
type FeaturePort = HandoffPort & ApprovePort & FollowUpPort

/**
 * Builds the engine and core calls used by feature modules.
 *
 * @param port - The engine calls.
 * @returns The feature calls.
 */
export function createFeaturePort(port: EnginePort): FeaturePort {
  return {
    readSession: () => readSession(port),
    // why: a write that landed is the session's new state though its mirror lags, which the pane's Process row shows until the tick publishes it.
    updateSession: async change => {
      const written = await updateSession(port, change)
      if (written?.kind === 'unmirrored') port.logDebug(`working-agreement: the session record was written, but its mirror was not updated: ${written.error}`)
      return written?.session ?? null
    },
    readComments: issue => readIssueComments(port.processes, issue),
    readUnit: key => readUnit(port, key),
    updateUnits: (session, change) => updateUnits(port, session, change),
    locate: session => locatePosition(createReadPort(port), session),
    // read site: feature-port.createFeaturePort
    readIsDelegated: session => judgeLiveDelegated(port, session.issues, recordedParents('read', session.info)),
    isCancelGating: () => isCancelGating(port),
    refresh: (isQuiet?: boolean) => refreshView(port, { isQuiet }),
    readRoot: () => readRepositoryRoot(port),
    readCwd: () => port.readCwd(),
    readSessionId: () => port.readSessionId(),
    readContext: () => port.readContext(),
    readNow: () => port.now(),
    readTempDir: async () => await port.readTempDir?.() ?? '/tmp',
    statFile: async path => {
      const stat = await settle(port.files.stat(path))
      if (stat.isOk) return { kind: 'found', value: { kind: stat.value.kind, mtimeMs: stat.value.mtimeMs } }
      return await isAbsent(port.files, path) ? { kind: 'absent' } : { kind: 'unreadable', failure: { what: path, error: `the stat failed (${stat.error})`, check: path } }
    },
    readCarry: async () => (await readProcessState(port))?.handoffCarry ?? null,
    updateCarry: async change => (await updateProcessState(port, state => ({ ...state, handoffCarry: change(state.handoffCarry) }))).handoffCarry,
    noticeHandoff: async () => { logFailure(port, 'handoff notice', await settle(noticeHandoff(port))) },
    declareFollowUp: issue => withRecordLock(() => declareFlow(port, 'follow-up', [issue], 'human')),
    runSlashCommand: (command, args) => port.runSlashCommand(command, args),
    submitPrompt: text => port.submitPrompt(text),
    defer: work => { port.defer(work) },
    openPane: () => { void port.openPane() },
    withLock: work => withRecordLock(work),
    rebind: async (issues, previous) => rebindUnitSession(port, issues, previous, await port.readSessionId()),
    repairUnitName: () => repairUnitName(port, false),
  }
}
