import type { Args, EventResult, Frozen, Next } from 'claude-code'

import { watchOwnScope } from '../core/scope-watch'
import { bestEffort, logFailure } from '../core/best-effort'
import { refreshScopeHost } from '../core/delegation-write'
import { refreshSessionHost } from '../core/session-host'
import type { EnginePort } from '../core/engine-port'
import { escalateIdleUnitsOnTick } from '../core/escalation'
import { resendOwedDones } from '../core/owed-done'
import { createFeaturePort } from '../core/feature-port'
import { closeIdleUnits } from '../core/unit-close'
import { keepSweep } from '../core/sweep-notices'
import { reread } from '../core/pane-view'
import { sweepHerdrWorktrees } from '../core/herdr-worktrees'
import { initializeSession, mirrorSession, readSession } from '../core/session-records'
import { readCommonDir, startObservation } from '../core/record-paths'
import { sessionMemory, withRecordLock } from '../core/session-memory'
import { registrationBoundMs, tickMs } from '../core/timing'
import { readWorkingTreeConfig } from '../core/verify-config'
import { pruneRecords } from '../core/pruning'
import { reportStalledUnits } from '../core/liveness'
import { judgeMonitorWake } from '../core/monitor-wake'
import { takeMailBlock } from '../core/mail-delivery'
import { openOwnMailboxes } from '../core/mailbox'
import { readProcessOrigin, updateProcessState } from '../core/process-state'
import { isTurnRunning, noteReload } from '../core/turn-evidence'
import { retryOwedNotices, retryOwnMail } from '../core/mail-retry'
import { tickMergeGates } from '../core/gate-runner'
import { repairUnitName } from '../core/unit-name'
import { recoverHandoff, tickHandoff, trackSessionLength } from '../features/handoff'
import { isCoordinatorSession } from '../domain/coordinator'
import { describeToolsFailure } from '../domain/liveness'
import { formatError, settle } from '../lib/result'
import { clearFault, raiseFault, readFault } from '../core/fault-registry'
import { notifyUserMail, remindUnwatchedQuestions, retryOwedComments } from '../core/user-inbox'
import { noticeToolsFailure } from '../core/coordinator-notice'
import { requestObservation } from '../core/progress-publish'

/**
 * Runs one tick of the session's refresh loop, as its own observation.
 * @param port - The engine calls of this tick.
 */
async function runTick(port: EnginePort): Promise<void> {
  // why: first in the tick, so a queued merge gate starts at the tick after its call whatever the latency of the tick's other work.
  if (isCoordinatorSession((await port.readSessionState()).value ?? {})) await tickMergeGates(port)
  // why: atomicReplace already holds the error in sessionMemory.recordError, so it is swallowed here.
  try { await mirrorSession(port) } catch {}
  await bestEffort(port, 'scope host', () => refreshScopeHost(port), undefined)
  await bestEffort(port, 'session host', () => refreshSessionHost(port), undefined)
  await reread({ ...port, cause: 'tick' }, true)
  await bestEffort(port, 'mail retry', () => retryOwnMail(port), undefined)
  await bestEffort(port, 'owed dones', () => resendOwedDones(port), undefined)
  logFailure(port, 'tools notice', await settle(noticeToolsFailure(port)))
  logFailure(port, 'handoff tick', await settle(tickHandoff(createFeaturePort(port), isTurnRunning())))
  logFailure(port, 'unit name', await settle(repairUnitName(port, true)))
  // why: a question or answer is never held back by GitHub, so the comment that records it is owed until a coordinator's tick posts it.
  if (isCoordinatorSession((await port.readSessionState()).value ?? {})) {
    await bestEffort(port, 'owed comments', () => retryOwedComments(port), undefined)
    logFailure(port, 'owed notices', await settle(retryOwedNotices(port)))
    await bestEffort(port, 'scope check', () => watchOwnScope(port), undefined)
    await bestEffort(port, 'stall reports', () => reportStalledUnits(port), undefined)
    await bestEffort(port, 'monitor wake', () => judgeMonitorWake(port), undefined)
    // why: the mod's own prompts skip its prompt hook, and a prompt runs that hook when submitted, maybe before a unit's turn ended, so a coordinator that gets only mail would never sweep; a closed unit's pane shows the close, so its notice is dropped here.
    await bestEffort(port, 'escalation', () => escalateIdleUnitsOnTick(port), undefined)
    const sweep = await bestEffort(port, 'unit close', () => closeIdleUnits(port), null)
    if (sweep) keepSweep(sweep)
    // why: the observation runs on its own timer and is never awaited here, so however long it takes, the tick ends at once.
    void requestObservation(port)
  }
}

/**
 * Starts the session, registers `/flow` and the mod's tools, and keeps the pane current.
 *
 * @param port - The engine calls.
 * @param event - The session start.
 * @param next - The rest of the chain.
 * @returns What the chain answers.
 */
export async function handleSessionStart(port: EnginePort, event: Frozen<Args<'session.start'>>, next: Next<'session.start'>): Promise<EventResult<'session.start'>> {
  // why: a reload in the middle of a turn keeps it running, while a new process runs none; the host-held process state tells them apart, and one that cannot be read leaves it unknown; it is read before any write here or a tick could seed it.
  const origin = await readProcessOrigin(port)
  if (origin !== 'process') noteReload()
  // why: first after the origin read, so a Stop or turn end the new load hears while the start runs finds an adopted handoff holding mail and its turn.
  await bestEffort(port, 'handoff recovery', () => recoverHandoff(createFeaturePort(port), origin), undefined)
  // why: seeded at once, so a reload later in this process finds a state and is never taken for a new process.
  await bestEffort(port, 'process state', () => updateProcessState(port, state => state), null)
  // why: the registration starts first and is awaited last, so a slow one holds back neither the tick nor the host refresh.
  clearFault('tools')
  const registration = registerSurfaceWithin(port)
  // why: Registered before the seed, so a startup whose mirror read failed still retries it on every tick.
  port.repeat(tickMs, () => runTick(startObservation(port)))
  // why: A seed whose mirror read failed must not stop the chain; every later read retries it.
  await bestEffort(port, 'session seed', () => initializeSession(port), undefined)
  // why: a start or resume runs in a new process; until the first tick, a full period later, the records would name the ended one, and a unit's send in that window would find its coordinator gone.
  await bestEffort(port, 'scope host', () => refreshScopeHost(port), undefined)
  await bestEffort(port, 'session host', () => refreshSessionHost(port), undefined)
  await bestEffort(port, 'session length', () => withRecordLock(() => trackSessionLength(createFeaturePort(port))), undefined)
  await bestEffort(port, 'startup pruning', () => withRecordLock(() => pruneRecords(port)), undefined)
  port.defer(() => { void bestEffort(port, 'worktree sweep', () => sweepHerdrWorktrees(port), undefined) })
  await registration
  // why: a resume with nothing waiting runs no turn, so a failed registration tells its coordinator here, never only at a turn end.
  logFailure(port, 'tools notice', await settle(noticeToolsFailure(port)))
  const session = await bestEffort(port, 'session read', () => readSession(port), null)
  // why: a failed registration shows at start, since the agent can neither send nor run Verify without the tools; an invalid or unreadable config shows at start, before any unit reaches Verify; so does a hooks module ahead, before any guard is relied on.
  const config = await readWorkingTreeConfig(port)
  if (readFault('tools') || (session && (session.flow || session.violations?.length || config?.kind === 'invalid' || config?.kind === 'unreadable' || sessionMemory.modulesAhead?.length !== 0))) {
    await reread(port, true)
    void port.openPane()
  }
  return next(event)
}

/**
 * Registers `/flow` and the mod's tools, and settles how it went once it answers or its bound passes: a success clears the fault, a
 * failure or no answer is shown with its cause; a registration that answers after its bound still applies. A bound
 * wait the host cancelled, as a reload cancels the replaced load's waits, decides nothing: the registration's own answer does.
 * @param port - The engine calls.
 * @returns Once the outcome is applied; never rejects.
 */
async function registerSurfaceWithin(port: EnginePort): Promise<void> {
  const bound = new AbortController()
  const registered = port.registerSurface().then(() => null, (error: unknown) => formatError(error))
  const late = `no answer within ${registrationBoundMs / 1000} s`
  // why: the engine never meters a $ call, so a registration that hangs would otherwise hold the start, and hide its failure, forever.
  const expired = port.clock.sleep(registrationBoundMs, bound.signal).then(() => late, () => registered)
  const outcome = await Promise.race([registered, expired])
  bound.abort()
  applyRegistration(port, outcome, outcome === late)
  if (outcome === late) {
    void registered.then(async error => {
      applyRegistration(port, error, false)
      logFailure(port, 'tools notice', await settle(noticeToolsFailure(port)))
    })
  }
}

/**
 * Applies a registration's outcome to the failure shown; the caller then tells a delegated unit's coordinator of a failure.
 * @param port - The engine calls.
 * @param error - Why it failed, or null once registered.
 * @param isLate - Whether the error is only that no answer came within the bound, which the registration's own answer still settles.
 */
function applyRegistration(port: EnginePort, error: string | null, isLate: boolean): void {
  if (error === null) clearFault('tools')
  else raiseFault('tools', { kind: isLate ? 'tools-late' : 'tools-failed', text: describeToolsFailure(error), cause: error })
  if (error !== null) {
    const text = describeToolsFailure(error)
    port.logDebug(`working-agreement: ${text}`)
    port.toast(text)
  }
}

/**
 * Watches shared and linked-worktree refs for changes outside the session, and the user's mailbox for the coordinator's notice; on a
 * compaction delivers the mail still unread into the turn that goes on.
 *
 * @param port - The engine calls.
 * @param event - The classic session start.
 * @param next - The rest of the chain.
 * @returns What the chain answers.
 */
export async function handleClassicSessionStart(port: EnginePort, event: Frozen<Args<'classic.SessionStart'>>, next: Next<'classic.SessionStart'>): Promise<EventResult<'classic.SessionStart'>> {
  const result = await next(event)
  const read = await readCommonDir(port)
  // read site: session.handleClassicSessionStart
  if (read.kind !== 'found') return result
  const common = read.value
  const mailboxes = await bestEffort(port, 'mailbox watch', () => openOwnMailboxes(port), [])
  // why: a toast reaches the user and starts no turn, so it never disturbs the host's start wait the way a ring would.
  if (['startup', 'resume'].includes(event.source)) await bestEffort(port, 'inbox reminder', () => remindUnwatchedQuestions(port), undefined)
  // why: a compaction happens inside a turn, which goes on by itself and carries the mail.
  const mail = event.source === 'compact' ? await bestEffort(port, 'mail delivery', () => takeMailBlock(port), null) : null
  return { ...result, watchPaths: [...new Set([...(result.watchPaths ?? []), `${common}/HEAD`, `${common}/packed-refs`, `${common}/refs`, `${common}/worktrees`, ...mailboxes])],
    ...mail ? { additionalContext: [...result.additionalContext ?? [], mail] } : {} }
}

/**
 * Notifies a coordinator of mail for the user, and queues a refresh of repository and GitHub facts after watched ref changes.
 * @param port - The engine calls.
 * @param event - The watched file event.
 * @param next - The rest of the chain.
 * @returns The chain's answer.
 */
export async function handleFileChanged(port: EnginePort, event: Frozen<Args<'classic.FileChanged'>>, next: Next<'classic.FileChanged'>): Promise<EventResult<'classic.FileChanged'>> {
  const result = await next(event)
  const read = await readCommonDir(port)
  // read site: session.handleFileChanged
  if (read.kind !== 'found') return result
  const common = read.value
  if (event.event === 'add' && await bestEffort(port, 'user mail notice', () => notifyUserMail(port, event.file_path), false)) {
    port.defer(() => { void bestEffort(port, 'inbox reread', () => reread(port, true), undefined) })
    return result
  }
  const path = event.file_path
  const relative = path.startsWith(`${common}/`) ? path.slice(common.length + 1) : ''
  // why: a forced GitHub read can outlast the hook's budget, so it runs on a timer's dispatch.
  if (relative === 'HEAD' || relative === 'packed-refs' || relative.startsWith('refs/') || /^worktrees\/[^/]+\/HEAD$/.test(relative)) {
    port.defer(() => { void bestEffort(port, 'ref change reread', () => reread(port, true, true), undefined) })
  }
  return result
}
