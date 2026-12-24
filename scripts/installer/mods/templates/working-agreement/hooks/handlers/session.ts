import type { Args, EventResult, Frozen, Next } from 'claude-code'

import { bestEffort, logFailure, logStep } from '../core/best-effort'
import { refreshSessionHost } from '../core/session-host'
import type { EnginePort } from '../core/engine-port'
import { createFeaturePort } from '../core/feature-port'
import { reread } from '../core/pane-view'
import { refreshShownProgress } from '../core/progress-publish'
import { sweepKitWorktrees } from '../core/kit-worktrees'
import { initializeSession, mirrorSession, readSession } from '../core/session-records'
import { readCommonDir } from '../core/record-paths'
import { startObservation } from '../core/record-paths-pure'
import { sessionMemory, withRecordLock } from '../core/session-memory'
import { tickMs } from '../core/timing'
import { readWorkingTreeConfig } from '../core/config-reader'
import { pruneRecords } from '../core/pruning'
import { readProcessOrigin, updateProcessState } from '../core/process-state'
import { isTurnRunning, noteReload } from '../core/turn-state'
import { recoverHandoff, tickHandoff, trackSessionLength } from '../features/handoff'
import { fail, formatError, settle } from '../lib/result'
import { clearFault, raiseFault, readFault } from '../core/fault-registry'
import { createRegistration } from '../core/registration'
import { moduleState } from '../lib/module-state'
import { judgeBoundary, reportBoundaryFlip } from '../core/boundary'
import { describeNotLive } from '../domain/messages'
import { describeToolsFailure } from '../domain/process-faults'
import { noteCoreTick } from '../core/noun'
import { tickGateRuns } from '../core/gate-runs'

// why: the late listener lives in module state, so a reload builds it again.
const late = moduleState(() => ({ listener: null as ((port: EnginePort) => Promise<void>) | null }))

/** The core's registration of its surface, over its own faults; nothing of the core waits on a late one's answer. */
const { registerSurfaceWithin } = createRegistration({ raiseFault, clearFault }, { read: () => late.listener, write: listener => { late.listener = listener } }, describeToolsFailure)

/**
 * Runs one tick of the session's refresh loop, as its own observation.
 * @param port - The engine calls of this tick.
 */
async function runTick(port: EnginePort): Promise<void> {
  noteCoreTick(await port.now())
  // why: first in the tick, in every session: a flip is reported once, and an inactive session, or one on a copy that is not live, does no other tick work, so it makes no GitHub write, git write or host start.
  await reportBoundaryFlip(port)
  if ((await judgeBoundary(port)).kind !== 'open') return
  await tickGateRuns(port).catch((error: unknown) => logFailure(port, 'gate runs', fail(formatError(error))))
  // why: atomicReplace already holds the error in sessionMemory.recordError, so it is swallowed here.
  try { await mirrorSession(port) } catch {}
  await bestEffort(port, 'session host', () => refreshSessionHost(port), undefined)
  await reread({ ...port, cause: 'tick' }, true)
  logFailure(port, 'handoff tick', await settle(tickHandoff(createFeaturePort(port), isTurnRunning())))
  // why: the observation runs on its own timer and is never awaited here, so however long it takes, the tick ends at once.
  await logStep(port, 'progress refresh', () => refreshShownProgress(port))
}

/**
 * Starts the session, registers `/flow` and the core's tools, and keeps the pane current.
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
  const boundary = await judgeBoundary(port)
  if (boundary.kind !== 'open') return startInactive(port, event, next, boundary.kind === 'not-live' ? boundary.state : undefined)
  // why: first after the origin read, so a Stop or turn end the new load hears while the start runs finds an adopted handoff holding mail and its turn.
  await bestEffort(port, 'handoff recovery', () => recoverHandoff(createFeaturePort(port), origin), undefined)
  await seedProcessState(port)
  // why: the registration starts first and is awaited last, so a slow one holds back neither the tick nor the host refresh.
  clearFault('tools')
  const registration = registerSurfaceWithin(port, () => port.registerSurface(), 'tools')
  // why: Registered before the seed, so a startup whose mirror read failed still retries it on every tick.
  port.repeat(tickMs, () => runTick(startObservation(port)))
  // why: A seed whose mirror read failed must not stop the chain; every later read retries it.
  await bestEffort(port, 'session seed', () => initializeSession(port), undefined)
  // why: a start or resume runs in a new process; until the first tick, a full period later, the records would name the ended one.
  await bestEffort(port, 'session host', () => refreshSessionHost(port), undefined)
  await bestEffort(port, 'session length', () => withRecordLock(() => trackSessionLength(createFeaturePort(port))), undefined)
  await bestEffort(port, 'startup pruning', () => withRecordLock(() => pruneRecords(port)), undefined)
  port.defer(() => { void bestEffort(port, 'worktree sweep', () => sweepKitWorktrees(port), undefined) })
  await registration
  const session = await bestEffort(port, 'session read', () => readSession(port), null)
  // why: a failed registration shows at start, since the agent can neither send nor run Verify without the tools; an invalid or unreadable config shows at start, before any unit reaches Verify; so does a hooks module ahead, before any guard is relied on.
  const config = await readWorkingTreeConfig(port)
  if (readFault('tools') || readFault('tools:late') || (session && (session.flow || session.violations?.length || config?.kind === 'invalid' || config?.kind === 'unreadable' || sessionMemory.modulesAhead?.length !== 0))) {
    await reread(port, true)
    void port.openPane()
  }
  return next(event)
}

/**
 * Seeds the process state at once, so a reload later in this process finds a state and is never taken for a new process.
 * @param port - The engine calls.
 * @returns Once seeded, or once its failure was logged.
 */
async function seedProcessState(port: EnginePort): Promise<void> {
  await bestEffort(port, 'process state', () => updateProcessState(port, state => state), null)
}

/**
 * Starts an inactive session, or one on a copy that is not live: registers `/flow` and the mod's tools, which answer inactive or refuse
 * their writes, and the tick that reports a flip, shows the inactive toast or the not-live one, and does nothing else: no seed, host
 * refresh, pruning, sweep or pane.
 * @param port - The engine calls.
 * @param event - The session start.
 * @param next - The rest of the chain.
 * @param notLive - The live-copy marker's state on a copy that is not live, else undefined.
 * @returns What the chain answers.
 */
async function startInactive(port: EnginePort, event: Frozen<Args<'session.start'>>, next: Next<'session.start'>, notLive?: string): Promise<EventResult<'session.start'>> {
  await seedProcessState(port)
  clearFault('tools')
  const registration = registerSurfaceWithin(port, () => port.registerSurface(), 'tools')
  port.repeat(tickMs, () => runTick(startObservation(port)))
  await reportBoundaryFlip(port)
  if (notLive !== undefined) port.toast(`working-agreement: ${describeNotLive(notLive, 'every write of the working agreement')}`)
  await registration
  return next(event)
}

/**
 * Watches shared and linked-worktree refs for changes outside the session.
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
  return { ...result, watchPaths: [...new Set([...(result.watchPaths ?? []), `${common}/HEAD`, `${common}/packed-refs`, `${common}/refs`, `${common}/worktrees`])] }
}

/**
 * Queues a refresh of repository and GitHub facts after watched ref changes.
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
  const path = event.file_path
  const relative = path.startsWith(`${common}/`) ? path.slice(common.length + 1) : ''
  // why: a forced GitHub read can outlast the hook's budget, so it runs on a timer's dispatch.
  if (relative === 'HEAD' || relative === 'packed-refs' || relative.startsWith('refs/') || /^worktrees\/[^/]+\/HEAD$/.test(relative)) {
    port.defer(() => { void bestEffort(port, 'ref change reread', () => reread(port, true, true), undefined) })
  }
  return result
}
