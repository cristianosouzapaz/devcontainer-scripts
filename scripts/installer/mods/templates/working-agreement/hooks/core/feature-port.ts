import type { ApprovePort } from '../features/approve'
import type { FollowUpPort } from '../features/follow-up'
import type { HandoffPort } from '../features/handoff'
import type { EnginePort } from './engine-port'
import { declareFlow } from './declaration'
import { readDeclaration } from './record-declarations'
import { stampHost } from './host'
import { judgeHost } from './host-judge'
import { createReadPort } from './read-port'
import { refreshView } from './pane-view'
import { locatePosition } from './position'
import { readProcessState, updateProcessState } from './process-state'
import { readUnit, updateUnits } from './branch-units'
import { readMirrors, readSession, updateSession } from './session-records'
import { readCommonDir, reportedPath } from './record-paths'
import { readRepositoryRoot } from './repository-pure'
import { withRecordLock } from './session-memory'
import { isAbsent } from '../lib/files'
import { readIssueComments } from '../lib/github'
import { fail, formatErrorLine, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { readRecordFile } from '../lib/json'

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
    logDebug: text => port.logDebug(text),
    // why: a write that landed is the session's new state though its mirror lags, which the pane's Process row shows until the tick publishes it.
    updateSession: async change => {
      const written = await updateSession(port, change)
      if (written?.kind === 'unmirrored') port.logDebug(`working-agreement: the session record was written, but its mirror was not updated: ${written.error}`)
      return written?.session ?? null
    },
    writeSession: async change => {
      const written = await updateSession(port, change)
      return written ? { session: written.session, isMirrored: written.kind === 'written' } : null
    },
    readHost: () => stampHost(port),
    judgeHost: async host => (await judgeHost(port, host)).liveness,
    readMirrors: async () => {
      const read = await readMirrors(port)
      return read.kind === 'found' ? { kind: 'found', value: read.value.map(mirror => mirror.session) } : read
    },
    // why: a notice op 4 settled is listed by the core.
    readReportedHandoffs: async branch => {
      const common = await readCommonDir(port)
      const settled = common.kind === 'found' ? await readReported(port, reportedPath(common.value, branch)) : null
      if (settled && !settled.isOk) throw new Error(settled.error)
      return settled?.value ?? []
    },
    // why: a unit whose declaration is gone was retired or redone, so its claim is not taken over; a failed read takes it over.
    isRetired: async unit => !await readDeclaration(port, unit).catch(() => true),
    readComments: issue => readIssueComments(port.processes, issue),
    readUnit: key => readUnit(port, key),
    updateUnits: (session, change) => updateUnits(port, session, change),
    locate: session => locatePosition(createReadPort(port), session),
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
    declareFollowUp: issue => withRecordLock(() => declareFlow(port, 'follow-up', [issue], 'human')),
    runSlashCommand: (command, args) => port.runSlashCommand(command, args),
    submitPrompt: text => port.submitPrompt(text),
    defer: work => { port.defer(work) },
    openPane: () => { void port.openPane() },
    withLock: work => withRecordLock(work),
  }
}

/**
 * Reads a unit branch's list of reported handoffs, as op 4 wrote it.
 * @param port - The engine calls.
 * @param path - The list's path.
 * @returns The keys, none when no notice was settled there; a failure naming the file to check.
 */
export async function readReported(port: EnginePort, path: string): Promise<Result<string[]>> {
  const read = await readRecordFile(port.files, path, 'reported handoffs list',
    value => Array.isArray(value) && value.every(each => typeof each === 'string') ? succeed(value as string[]) : fail('it is not a list of keys'))
  if (read.kind === 'unreadable') return fail(`${read.failure.what} cannot be read (${formatErrorLine(read.failure.error)}); check ${read.failure.check ?? path}`)
  return succeed(read.kind === 'found' ? read.value : [])
}
