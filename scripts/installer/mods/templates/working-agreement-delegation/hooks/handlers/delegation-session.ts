import type { Args, EventResult, Frozen, Next } from 'claude-code'

import { judgeOwnCoordinator } from '../core/delegation'
import { formatErrorLine, settle } from '../lib/result'
import { bestEffort, logFailure, logStep } from '../core/best-effort'
import { readBoundary } from './delegation-flow'
import { handleMailboxStart } from './mail'
import { showOwnState } from './own-display'
import { noticeHandoff, noticeToolsFailure } from '../core/coordinator-notice'
import { refreshScopeHost, renewAdmissions } from '../core/delegation-write'
import { refreshParents, tellMerger } from '../core/delegation-coverage'
import type { EnginePort } from '../core/engine-port'
import { escalateIdleUnitsOnTick } from '../core/escalation'
import { tickMergeGates } from '../core/gate-runner'
import { reportStalledUnits } from '../core/liveness'
import { retryOwnMail } from '../core/mail-retry'
import { judgeMonitorWake } from '../core/monitor-wake'
import { retryOwedComments } from '../core/owed-comment'
import { resendOwedDones } from '../core/owed-done'
import { stampLayerHost } from '../core/delegation-host'
import { pruneLayerRecords } from '../core/delegation-pruning'
import { openLayerState, seedLayerState } from '../core/delegation-state'
import { registerDelegationTool } from '../core/delegation-tools'
import { noteLayerReload } from '../core/turn-evidence'
import { rebindLogged } from '../core/rebind'
import { readRecordsCommonDir } from '../core/delegation-records'
import { startObservation } from '../core/record-paths-pure'
import { reportResume } from '../core/resume-report'
import { watchOwnRole, watchOwnScope } from '../core/scope-watch'
import { keepSweep } from '../core/sweep-notices'
import { tickMs } from '../core/timing'
import { readSpawnRecord } from '../core/spawn-record'
import { closeIdleUnits } from '../core/unit-close'
import { appendInstructions, markForAgent } from '../domain/messages'
import { describeDelegationToolsFailure } from '../domain/notice'
import { describeReadFailure } from '../domain/read-direction'
import type { Read } from '../lib/read'
import { registerDelegationSurface } from '../delegation-catalog'
import { clearFault, raiseFault } from '../core/delegation-faults'
import type { FaultEntry } from '../core/faults'
import { createRegistration } from '../core/registration'
import { moduleState } from '../lib/module-state'

// why: the late listener lives in module state, so a reload builds it again.
const late = moduleState(() => ({ listener: null as ((port: EnginePort) => Promise<void>) | null }))

/** The layer's registration of its tools, under its own fault registry, apart from the core's. */
const { registerSurfaceWithin, onLateRegistration } = createRegistration({ raiseFault: raiseToolsFault, clearFault }, { read: () => late.listener, write: listener => { late.listener = listener } }, describeDelegationToolsFailure)

/**
 * Starts the delegation layer around the core's start: registers the layer's tools, starts its tick, refreshes the scope host and the parents cache, tells
 * a delegated unit's coordinator of a failed registration, and shows what the session is to delegation.
 * @param port - The engine calls of the start.
 * @param event - The session start.
 * @param next - The rest of the chain: the core's start.
 * @returns What the chain answers.
 */
export async function handleDelegationStart(port: EnginePort, event: Frozen<Args<'session.start'>>,
  next: (event: Frozen<Args<'session.start'>>) => Promise<EventResult<'session.start'>>): Promise<EventResult<'session.start'>> {
  // why: the layer's own state is kept across a reload of the mod, which may land mid-turn, never into a new process; one that cannot be read leaves a turn unknown too.
  if (await openLayerState(port)) noteLayerReload()
  // why: a registration that fails after its bound tells a delegated unit's coordinator once it fails, never only at the next tick.
  onLateRegistration(noticeToolsFailure)
  // why: started before the core's start and awaited after it, so both registrations share one bound; an inactive session registers the layer's tools too, which then answer inactive or refuse their writes.
  const registration = registerSurfaceWithin(port, () => registerDelegationSurface((toolClass, spec) => registerDelegationTool(port.registerTool, toolClass, spec)), 'tools:layer')
  const result = await next(event)
  await registration
  port.repeat(tickMs, () => runDelegationTick(startObservation(port)))
  if (await readBoundary(port) === 'open') await runOpenStart(port)
  // why: last, so both surfaces show what this start just found, and whatever the boundary, so a coordinator whose boundary cannot be read still gets its pane.
  // why: a `claude -p` run from the pane of a coordinator or a unit starts on that session's row, whose word it leaves alone, and has no pane to open.
  await logStep(port, 'own display', () => showOwnState(port, () => readBoundary(port), event.isInteractive))
  return result
}

/**
 * Holds a failed or late registration of the layer's tools with its short state, which the registration both plugins share does not name.
 * @param key - The fault's key.
 * @param entry - The fault as the registration words it.
 */
function raiseToolsFault(key: string, { kind, text, cause }: FaultEntry): void {
  raiseFault(key, kind === 'tools-late' ? { kind, text, cause, state: 'no answer' } : { kind: 'tools-failed', text, cause, state: 'did not register' })
}

/**
 * Runs what a start does for a governed session on a live copy: its host record, its scope host, the parents cache, who merges it and
 * the notices it owes.
 * @param port - The engine calls of the start.
 * @returns Once each settled.
 */
async function runOpenStart(port: EnginePort): Promise<void> {
  // why: a start or resume runs in a new process; until the first tick, a full period later, the records would name the ended one, and a unit's send in that window would find its coordinator gone.
  await logStep(port, 'layer host', () => stampLayerHost(port))
  await bestEffort(port, 'scope host', () => refreshScopeHost(port), undefined)
  // why: the first tick is a full period away, and until a refresh lands every coverage judgement that may not read GitHub answers unreadable.
  await logStep(port, 'parents refresh', async () => refreshParents(port, (await judgeOwnCoordinator(port)).kind === 'yes'))
  await logStep(port, 'merger', () => tellMerger(port))
  // why: a resume with nothing waiting runs no turn, so a failed registration tells its coordinator here, never only at a turn end.
  logFailure(port, 'tools notice', await settle(noticeToolsFailure(port)))
  logFailure(port, 'handoff notice', await settle(noticeHandoff(port)))
}

/**
 * Runs one tick of the delegation layer, as its own observation: its work for a governed session on a live copy, then what the session
 * shows of delegation, whatever its boundary.
 * @param port - The engine calls of this tick.
 */
async function runDelegationTick(port: EnginePort): Promise<void> {
  // why: a seed that failed at the start would make every later reload of this process read as a new process, so the tick seeds again until one lands.
  await seedLayerState(port)
  if (await readBoundary(port) === 'open') await runOpenTick(port)
  // why: last, so both surfaces show what this tick just found, and whatever the boundary, so a copy that stops being live clears them.
  await logStep(port, 'own display', () => showOwnState(port, () => readBoundary(port)))
}

/**
 * Runs a tick's work for a governed session on a live copy; each step's failure is only logged, so the next one still runs.
 * @param port - The engine calls of this tick.
 * @returns Once each step settled.
 */
async function runOpenTick(port: EnginePort): Promise<void> {
  const role = await judgeOwnCoordinator(port)
  const isCoordinator = role.kind === 'yes'
  // why: first in the tick, so a queued merge gate is enqueued at the tick after its call whatever the latency of the tick's other work.
  if (isCoordinator) await tickMergeGates(port)
  await logStep(port, 'parents refresh', () => refreshParents(port, isCoordinator))
  // why: a unit another coordinator session spawned, or one spawned before its scope's admitted list existed, is admitted with no unit tool call.
  if (isCoordinator) await logStep(port, 'admissions', () => renewAdmissions(port))
  await logStep(port, 'layer host', () => stampLayerHost(port))
  // why: a carried unit's session idle since its carry-over, with no prompt intake, is rebound here too.
  await rebindLogged(port)
  // why: never awaited, since a call the core never answers would end this tick's other work and every later tick's; a fact left unrenewed lapses to the user's command.
  void logStep(port, 'merger', () => tellMerger(port))
  await bestEffort(port, 'scope host', () => refreshScopeHost(port), undefined)
  await logStep(port, 'layer pruning', () => pruneLayerRecords(port))
  await bestEffort(port, 'mail retry', () => retryOwnMail(port), undefined)
  await bestEffort(port, 'owed dones', () => resendOwedDones(port), undefined)
  logFailure(port, 'tools notice', await settle(noticeToolsFailure(port)))
  // why: a handoff failure past /clear leaves an idle session with no later turn, so the tick sends what it owes and retries a failed send.
  logFailure(port, 'handoff notice', await settle(noticeHandoff(port)))
  logFailure(port, 'resume report', await settle(reportResume(port)))
  logFailure(port, 'role check', await settle(watchOwnRole(port, role)))
  if (!isCoordinator) return
  // why: a comment the mod owes for what it already did is never held back by GitHub, so it is owed until a coordinator's tick posts it.
  await bestEffort(port, 'owed comments', () => retryOwedComments(port), undefined)
  await bestEffort(port, 'scope check', () => watchOwnScope(port), undefined)
  await bestEffort(port, 'stall reports', () => reportStalledUnits(port), undefined)
  await bestEffort(port, 'monitor wake', () => judgeMonitorWake(port), undefined)
  // why: the mod's own prompts skip its prompt hook, and a prompt runs that hook when submitted, maybe before a unit's turn ended, so a coordinator that gets only mail would never sweep; a closed unit's pane shows the close, so its notice is dropped here.
  await bestEffort(port, 'escalation', () => escalateIdleUnitsOnTick(port), undefined)
  const sweep = await bestEffort(port, 'unit close', () => closeIdleUnits(port), null)
  if (sweep) keepSweep(sweep)
}

/**
 * Opens a cleared session's mailboxes, then starts a handoff's successor with its unit's spawn instructions, which the core's continuation
 * never names.
 * @param port - The engine calls of the start.
 * @param event - The session start.
 * @param next - The rest of the chain.
 * @returns What the chain answers, with the instructions.
 */
export async function handleClearedStart(port: EnginePort, event: Frozen<Args<'classic.SessionStart'>>, next: Next<'classic.SessionStart'>): Promise<EventResult<'classic.SessionStart'>> {
  const result = await handleMailboxStart(port, event, next)
  const context = await composeClearContext(port)
    .catch((error: unknown) => [markForAgent(`Whether a handoff cleared this session could not be read (${formatErrorLine(error)}): if one did, ask your coordinator for its unit's spawn instructions with send before you go on.`)])
  return context.length ? { ...result, additionalContext: [...result.additionalContext ?? [], ...context] } : result
}

/**
 * Composes the context a handoff's cleared session starts with: the carried unit's spawn instructions, under the start assignment's
 * heading, or, when they cannot be read, the line that sends the successor to its coordinator for them; when whether a handoff cleared
 * this session cannot be read, a line that says so and sends it to its coordinator only if one did. A session that carries no unit, or a
 * unit spawned with none, gets none.
 * @param port - The engine calls of the start.
 * @returns The context.
 */
export async function composeClearContext(port: EnginePort): Promise<string[]> {
  const unit = (await port.readFlow({ form: 'session', fields: ['clearedUnit'] })).clearedUnit
  if (unit?.kind === 'absent') return []
  if (unit?.kind !== 'found') {
    return [markForAgent(`Whether a handoff cleared this session could not be read (${unit?.why ?? 'the core gave no answer'}): if one did, ask your coordinator for its unit's spawn instructions with send before you go on.`)]
  }
  // read site: delegation-session.composeClearContext
  const instructions = await readInstructions(port, unit.value)
  if (instructions.kind === 'unreadable') {
    return [markForAgent(`This session continues a handoff, and its unit's spawn instructions could not be read (${describeReadFailure(instructions.failure)}): ask your coordinator for them with send before you go on.`)]
  }
  return instructions.kind === 'found' && instructions.value ? [appendInstructions('', instructions.value).trimStart()] : []
}

/**
 * Reads the instructions a unit's spawn records keep, each once.
 * @param port - The engine calls.
 * @param issues - The unit's issues.
 * @returns The instructions, empty when none; unreadable when any record or its directory is.
 */
async function readInstructions(port: EnginePort, issues: number[]): Promise<Read<string>> {
  const common = await readRecordsCommonDir(port)
  if (common.kind !== 'found') return common
  const reads = await Promise.all(issues.map(issue => readSpawnRecord(port, common.value, issue)))
  const unread = reads.find(read => read.kind === 'unreadable')
  if (unread) return unread
  const texts = reads.flatMap(read => read.kind === 'found' && read.value.instructions ? [read.value.instructions] : [])
  return { kind: 'found', value: [...new Set(texts)].join('\n\n') }
}
