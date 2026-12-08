import { identifyDialog } from '../domain/dialogs'
import { holdsIssue } from '../domain/delegation'
import type { Identification } from '../domain/dialogs'
import { composeStallKey, composeStallReport, describeStallRecordDefect, composeUnknownDialogInform, composeUnknownDialogQuestion, judgeUnit, parseStallRecord, turnStallMs } from '../domain/liveness'
import type { Stall, StallRecord, UnitWatch, Unjudged } from '../domain/liveness'
import { coordinatorAddress } from '../domain/mail'
import { parseHost } from '../domain/process-host'
import { describeReadFailure } from '../domain/read-direction'
import { removeFile } from '../lib/files'
import { hasOnlyKeys, isNonEmptyString, isRecord } from '../lib/guards'
import { readJson, readRecordFile } from '../lib/json'
import { moduleState } from '../lib/module-state'
import { hasExitedZero } from '../lib/process'
import { matchRead } from '../lib/read'
import type { Read, ReadFailure } from '../lib/read'
import { fail, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'
import { logFailure } from './best-effort'
import { readOwnScope } from './delegation'
import { explainSession } from './host'
import { hostLockPath, readHostLock } from './host-lock'
import type { HostLockQueue } from './host-lock'
import { endIdlePeriod, judgeIdleUnit } from './idle'
import { readUnreadStrictly, sendModInform } from './mailbox'
import type { UnreadEntry } from './mailbox'
import { atomicReplace } from './record-store'
import { readCommonDir, recordsPath, stallPath } from './record-paths'
import { sessionMemory } from './session-memory'
import { readLifecycleToken, readSpawnRecord, readSpawnedSessionId, resolveUnitAddress } from './spawn-record'
import type { CloseDispatched } from './spawn-record'
import { readActivityTime } from './transcript'
import { askUser } from './user-inbox'
import { describeHerdrFailure, readHostStatus, readUnitHost } from './unit-host'
import type { UnitHost, UnitWorkspace } from './unit-host'
import { readRepositoryRoot } from './repository'
import { defaultVerifyTimeoutMinutes, readWorkingTreeConfig } from './verify-config'

/** What a sweep could not read of a unit, which leaves its liveness unknown: its host record, herdr's answer, or its transcript. */
type Doubt = 'host' | 'herdr' | 'transcript'

/** What a sweep read of a unit: the watch its judgement takes, or the fact it could not read, which is never taken for dead, idle or fresh. */
type Watched = { kind: 'watch'; watch: UnitWatch } | { kind: 'unknown'; doubt: Doubt; body: string }

/** A stall record's clearing: removed, none there, or failed at checking or removing it, which leaves whether it remains unknown. */
export type StallClear = { kind: 'removed' } | { kind: 'none' } | { kind: 'failed'; step: 'checking' | 'removing'; error: string }

/**
 * The inform a coordinator still owes itself about a unit whose unknown dialog became the user's question, with the coordinator it is
 * for and the id it is sent under, so a send whose record was not cleared is never delivered twice.
 */
interface OwedInform { v: 1; coordinator: string; body: string; id: string }

/**
 * What a sweep read of one listed unit: whether its spawn record proves no session, the session spawn started, the close its spawn record
 * still holds, and the host facts, none without a session.
 */
interface Observed {
  workspace: UnitWorkspace; isSpawnAbsent: boolean; session: string | null; close: CloseDispatched | undefined; watched: Watched | null; staged: Staged | null
}

/** What a sweep judged of a unit's watch before its closing reads: the stall, its key, whether it was reported already, and the pane a new report names. */
interface Staged { stall: Stall; key: string; isReported: boolean; seen: Identification }

/** What one sweep observes its units with: the host, the git common directory and the bound on a silent turn. */
interface Observer { host: UnitHost; common: string; limit: number }

/** What one sweep judges its units under: the coordinator, its mailbox and the stall limits. */
interface Sweep { common: string; coordinator: string; to: string; limit: number; verifyTimeoutMinutes: number }

/** A watchdog pause a coordinator recorded before telling it, with the ids its pause and its resume are sent under, each delivered once. */
interface PauseRecord { v: 1; pause: string; resume: string }

/** The choices of the question an unknown dialog becomes: the user answers the dialog in the unit's pane, never through the mod. */
const unknownDialogOptions = ['I answered the dialog in the unit\'s pane', 'Leave it: the unit stays stalled']
/** How many sweeps in a row may leave a unit unjudged before the coordinator is told it cannot be. */
const unjudgedLimit = 6
/** How long a sweep waits for herdr to show a unit idle; its wait answers at once for a state already reached. */
const idleWaitMs = 1000

// why: an owed inform whose record write failed is held here, so it is still sent though its record never landed.
const owedInforms = moduleState(() => ({ byIssue: new Map<number, OwedInform>() }))

/**
 * Names a coordinator's record of a watchdog pause, present from the pause's report until its watchdog resumes.
 * @param common - The git common directory.
 * @param coordinator - The coordinator's session.
 * @returns The file path.
 */
const pausePath = (common: string, coordinator: string): string => recordsPath(common, 'stalls', `paused-${coordinator}.json`)

/**
 * Names the record of the inform a coordinator owes itself about a unit.
 * @param common - The git common directory.
 * @param issue - The unit's issue.
 * @returns The file path.
 */
const informPath = (common: string, issue: number): string => recordsPath(common, 'stalls', `${issue}.inform.json`)

/**
 * Reports to this coordinator's own mailbox each unit of its scope that is dead or stalled, judged from host facts only, once per stall
 * until the unit recovers; a unit whose facts cannot be read is reported once as undecided, never as dead or idle. A sweep judges only
 * when the spawn lock was free before and after its reads and its lifecycle token did not change, so no spawn, close, retirement or
 * escalation overlapped them, and only a unit with no dispatched close standing; any other sweep is counted unjudged, and a run of them
 * is told once.
 * @param port - The engine calls.
 * @returns Once every running unit was judged or counted; at once without a scope or a host.
 */
export async function reportStalledUnits(port: EnginePort): Promise<void> {
  const scope = await readOwnScope(port)
  const host = scope ? await readUnitHost(port) : null
  const read = await readCommonDir(port)
  // read site: liveness.reportStalledUnits.common
  if (!scope || !host || read.kind !== 'found') return
  const common = read.value
  const to = coordinatorAddress(scope.sessionId)
  const root = await readRepositoryRoot(port)
  // read site: liveness.reportStalledUnits.root
  // why: the stall timeout is the working tree's config, so with the root unread no unit is judged rather than judged on the default.
  if (root.kind === 'unreadable') return pauseWatchdog(port, common, scope.sessionId, scope.issues, root.failure)
  if (!await resumeWatchdog(port, common, scope.sessionId, scope.issues)) return
  const config = await readWorkingTreeConfig(port, root)
  const verifyTimeoutMinutes = config?.kind === 'valid' ? config.config.timeoutMinutes : defaultVerifyTimeoutMinutes
  const limit = turnStallMs(verifyTimeoutMinutes)
  // read site: liveness.reportStalledUnits.lifecycle
  // why: each lifecycle change replaces the token under the lock first, so these samples around the reads show even one that ended between them.
  const tokenBefore = await readLifecycleToken(port, common)
  const lockBefore = await readSpawnLock(port, common)
  const workspaces = (await host.list(port)).filter(each => holdsIssue(scope, each.issue))
  const unlisted = await readUnlistedCloses(port, common, scope.issues.filter(each => !workspaces.some(workspace => workspace.issue === each)))
  const observed = await observeUnits(port, { host, common, limit }, workspaces)
  const lockAfter = await readSpawnLock(port, common)
  const tokenAfter = await readLifecycleToken(port, common)
  const discard = describeDiscard([tokenBefore, tokenAfter], [lockBefore, lockAfter])
  const sweep: Sweep = { common, coordinator: scope.sessionId, to, limit, verifyTimeoutMinutes }
  for (const unit of observed) {
    const issue = unit.workspace.issue
    // why: sent before anything this tick judges, so neither a cannot-tell report, a recovery nor a reload of the stall record drops it.
    await sendOwedInform(port, common, scope.sessionId, to, issue)
    // why: a standing close wins over a valid observation, since the session it ends may still read live until herdr drops it.
    if (unit.close) await countUnjudged(port, sweep, issue, describeUnconfirmedClose(issue, unit.close), unit.close.since)
    else if (discard) await countUnjudged(port, sweep, issue, discard)
    else await judgeObserved(port, sweep, unit)
  }
  for (const { issue, close } of unlisted) {
    // why: a unit whose close is not confirmed is counted though herdr no longer lists it; any other unlisted unit's run ends at the first judged sweep.
    if (close) await countUnjudged(port, sweep, issue, describeUnconfirmedClose(issue, close), close.since)
    else if (!discard) await endUnjudged(port, common, issue)
  }
}

/**
 * Reads the spawn lock's queue.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @returns The queue, or why it cannot be read.
 */
function readSpawnLock(port: EnginePort, common: string): Promise<Result<HostLockQueue>> {
  return readHostLock(port, hostLockPath(common, 'spawn'))
}

/**
 * Reads, for each scoped unit herdr does not list, the close its spawn record still holds.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issues - The scope's unlisted issues.
 * @returns Each issue with its standing close, if any.
 */
async function readUnlistedCloses(port: EnginePort, common: string, issues: number[]): Promise<{ issue: number; close: CloseDispatched | undefined }[]> {
  const [issue, ...rest] = issues
  if (issue === undefined) return []
  return [{ issue, close: await readStandingClose(port, common, issue) }, ...await readUnlistedCloses(port, common, rest)]
}

/**
 * Reads the close a unit's spawn record still holds.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The unit's issue.
 * @returns The close, or undefined when none stands.
 */
async function readStandingClose(port: EnginePort, common: string, issue: number): Promise<CloseDispatched | undefined> {
  // read site: liveness.observeUnits.close
  // why: a spawn record that cannot be read names no close, as it names no session below; the session read words that doubt.
  return matchRead(await readSpawnRecord(port, common, issue), { found: progress => progress.closeDispatched, absent: () => undefined, unreadable: () => undefined })
}

/**
 * Words why a unit whose close was dispatched and not yet confirmed is not judged, with the call that recovers it.
 * @param issue - The unit's issue.
 * @param close - The standing close.
 * @returns The reason.
 */
function describeUnconfirmedClose(issue: number, close: CloseDispatched): string {
  const recovery = { merge: `run merge_child for #${issue}'s branch again`, retire: `retire_unit ${issue}`, escalate: `escalate_unit ${issue}`, spawn: `spawn ${issue}` }[close.origin]
  return `close unconfirmed; ${recovery}`
}

/**
 * Reads, unit by unit, what a sweep judges: the spawned session, the close its spawn record still holds, the host facts, and for a stall
 * the pane its report names, so nothing a report says is read after the sweep's closing samples.
 * @param port - The engine calls.
 * @param observer - What the sweep observes with.
 * @param workspaces - The scope's listed workspaces.
 * @returns Each unit's observation, in the listing's order.
 */
async function observeUnits(port: EnginePort, observer: Observer, workspaces: UnitWorkspace[]): Promise<Observed[]> {
  const [workspace, ...rest] = workspaces
  if (!workspace) return []
  const { host, common, limit } = observer
  const issue = workspace.issue
  const close = await readStandingClose(port, common, issue)
  // read site: liveness.reportStalledUnits
  // why: the stall check takes an unread spawn record for no session, as before; telling that doubt apart is the liveness judgement's to do.
  const spawned = await readSpawnedSessionId(port, issue)
  const session = spawned.kind === 'found' ? spawned.value : null
  const watched = session ? await watchUnit(port, host, common, workspace, session) : null
  const watch = watched?.kind === 'watch' ? watched.watch : null
  const stall = watch ? judgeUnit(watch, await port.now(), limit) : null
  const staged = session && watch && stall ? await stageReport(port, observer, workspace, composeStallKey(session, stall, watch), stall) : null
  return [{ workspace, isSpawnAbsent: spawned.kind === 'absent', session, close, watched, staged }, ...await observeUnits(port, observer, rest)]
}

/**
 * Reads what a stall's report needs: whether it was reported already and, for a new report of a live unit, the dialog its pane shows.
 * @param port - The engine calls.
 * @param observer - What the sweep observes with.
 * @param workspace - The unit's workspace.
 * @param key - The stall's key.
 * @param stall - The stall.
 * @returns The staged report.
 */
async function stageReport(port: EnginePort, observer: Observer, workspace: UnitWorkspace, key: string, stall: Stall): Promise<Staged> {
  const issue = workspace.issue
  // why: a record that cannot be read counts as none, so a doubt reports again rather than losing a report.
  const recorded = sessionMemory.stallReports.get(issue) ?? parseStallRecord(await readJson(port.files, stallPath(observer.common, issue)).catch(() => undefined))?.key
  const isReported = recorded === key
  // why: the pane is read only for a new report, once per episode, to name what holds the unit; no stall clause ever reads it.
  const seen: Identification = isReported || stall === 'dead' ? { kind: 'none' } : await readDialog(port, observer.host, workspace)
  return { stall, key, isReported, seen }
}

/**
 * Names why a sweep's reads cannot be judged: its lifecycle token or the spawn lock could not be read, or a hold overlapped them, as the
 * lock was held at either sample or the token changed; the holder is named only when the lock is held at the closing sample.
 * @param tokens - The token read before and after the reads.
 * @param locks - The lock read before and after the reads.
 * @returns The reason, or null when the reads are judged.
 */
function describeDiscard(tokens: Read<string>[], locks: Result<HostLockQueue>[]): string | null {
  const unreadable = 'the lifecycle token or the spawn lock cannot be read'
  const unreadToken = tokens.find(each => each.kind === 'unreadable')
  if (unreadToken?.kind === 'unreadable') return `${unreadable}: ${describeReadFailure(unreadToken.failure)}`
  const unreadLock = locks.find(each => !each.isOk)
  if (unreadLock && !unreadLock.isOk) return `${unreadable}: ${unreadLock.error}`
  const [before, after] = tokens.map(each => each.kind === 'found' ? each.value : null)
  if (before === after && !locks.some(each => each.isOk && each.value.isHeld)) return null
  const last = locks.at(-1)
  const holder = last?.isOk && last.value.isHeld ? ` (${last.value.ids[0] ? `holder ${last.value.ids[0]}` : 'unknown holder'})` : ''
  return `its observations overlapped spawn-lock holds${holder}`
}

/**
 * Counts a sweep that could not judge a unit, in its stall record, and tells the coordinator once when the run reaches its limit; the
 * observation is dropped, and with it herdr's blocked, which counts again from the next judged sweep.
 * @param port - The engine calls.
 * @param sweep - The sweep.
 * @param issue - The unit's issue.
 * @param reason - Why it was not judged.
 * @param since - When a run this sweep starts began, now when omitted.
 * @returns Once counted; a failed send is retried at the next unjudged sweep.
 */
async function countUnjudged(port: EnginePort, sweep: Sweep, issue: number, reason: string, since?: string): Promise<void> {
  sessionMemory.blockedUnits.delete(issue)
  const path = stallPath(sweep.common, issue)
  const recorded = await readUnjudgedRecord(port, path)
  const run = recorded?.unjudged ?? { count: 0, since: since ?? new Date(await port.now()).toISOString(), notified: false }
  const count = run.count + 1
  const isDue = count >= unjudgedLimit && !run.notified
  const sent = isDue ? await sendModInform(port, sweep.to, issue, `#${issue}: cannot tell: unjudged since ${run.since}: ${reason}`) : null
  if (sent) logFailure(port, 'unjudged report', sent)
  const unjudged: Unjudged = { count, since: run.since, notified: run.notified || sent?.isOk === true }
  const record: StallRecord = recorded ? { ...recorded, unjudged } : composeRunRecord(issue, unjudged)
  logFailure(port, 'stall record', await settle(atomicReplace(port, path, JSON.stringify(record))))
}

/**
 * Composes the stall record that holds only a run of unjudged sweeps, with no report.
 * @param issue - The unit's issue.
 * @param unjudged - The run.
 * @returns The record.
 */
function composeRunRecord(issue: number, unjudged: Unjudged): StallRecord {
  return { v: 1, session: 'cannot-tell', stall: 'cannot-tell', key: `unjudged:${issue}`, unjudged }
}

/**
 * Ends a unit's run of unjudged sweeps once a sweep judges it: the record that held only the run is removed, any other keeps its report.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The unit's issue.
 * @returns Once ended, or at once without a run.
 */
async function endUnjudged(port: EnginePort, common: string, issue: number): Promise<void> {
  const path = stallPath(common, issue)
  const recorded = await readUnjudgedRecord(port, path)
  if (!recorded?.unjudged) return
  if (recorded.key === `unjudged:${issue}`) return logFailure(port, 'stall record delete', hasExitedZero(await removeFile(port.processes, path)))
  const kept: StallRecord = { v: 1, session: recorded.session, stall: recorded.stall, key: recorded.key, ...recorded.dialog ? { dialog: recorded.dialog } : {} }
  logFailure(port, 'stall record', await settle(atomicReplace(port, path, JSON.stringify(kept))))
}

/**
 * Reads a unit's stall record for its run of unjudged sweeps.
 * @param port - The engine calls.
 * @param path - The record's path.
 * @returns The record, or null when there is none or it cannot be read.
 */
async function readUnjudgedRecord(port: EnginePort, path: string): Promise<StallRecord | null> {
  // read site: liveness.readUnjudgedRecord
  // why: a record that cannot be read restarts the run, so the report waits six more sweeps rather than being lost or sent on a doubt.
  return matchRead(await readRecordFile(port.files, path, 'stall record', value => {
    const parsed = parseStallRecord(value)
    return parsed ? succeed(parsed) : fail(describeStallRecordDefect(value) ?? 'it is not a stall record')
  }), { found: record => record, absent: () => null, unreadable: () => null })
}

/**
 * Judges one unit from a sweep's valid observation, keeps herdr's blocked it saw for the next sweep, and reports its stall once per episode.
 * @param port - The engine calls.
 * @param sweep - The sweep.
 * @param unit - The unit's observation.
 * @returns Once judged.
 */
async function judgeObserved(port: EnginePort, sweep: Sweep, unit: Observed): Promise<void> {
  const { common, coordinator, to, limit, verifyTimeoutMinutes } = sweep
  const { workspace, session, watched, staged } = unit
  const issue = workspace.issue
  // why: herdr's blocked counts only once two judged sweeps in a row saw it; a read that failed leaves it as it was.
  if (watched?.kind === 'watch') {
    if (!watched.watch.isGone && watched.watch.status === 'blocked') sessionMemory.blockedUnits.add(issue)
    else sessionMemory.blockedUnits.delete(issue)
  }
  await endUnjudged(port, common, issue)
  if (watched?.kind === 'unknown') return reportCannotTell(port, common, to, issue, watched.doubt, watched.body)
  const watch = watched?.watch ?? null
  // why: a spawn record that cannot be read proves no new session, so the idle period it may still be in is kept.
  if (unit.isSpawnAbsent || watch?.isGone) await endIdlePeriod(port, common, issue)
  if (session && watch && !watch.isGone && !staged && watch.status === 'idle' && !watch.oldestUnread) {
    await judgeIdleUnit(port, { common, coordinator, to, issue, session, workspace, verifyTimeoutMinutes, mailFault: watch.mailFault })
  }
  if (!session || !watch || !staged) {
    // why: a blocked unit is not yet recovered, even while one tick is too few to count it, and a unit whose unread mail cannot be read may still hold its mail, so their reports are kept.
    if (!watch || watch.isGone || watch.status !== 'blocked' && watch.mailFault === null) logStallClear(port, await clearStallRecord(port, common, issue))
    return
  }
  const { stall, key, isReported, seen } = staged
  if (isReported) return
  const dialog = seen.kind === 'known' ? seen.entry : undefined
  const unread = watch.isGone ? null : watch.oldestUnread
  // why: only the user can answer a dialog the catalogue does not know, in the unit's pane, so that one stays the user's question; its coordinator is told the user was asked.
  const isAsked = seen.kind === 'unknown' && stall !== 'dead'
  const sent = isAsked
    ? await askUser(port, issue, composeUnknownDialogQuestion(issue, stall, limit, unread, seen.excerpt), unknownDialogOptions, [])
    : await sendModInform(port, to, issue, composeStallReport(issue, stall, limit, unread, dialog))
  logFailure(port, 'stall report', sent)
  if (!sent.isOk) return
  // why: written after the send, so a crash between the two repeats a report and never loses one; memory holds it if the write fails.
  sessionMemory.stallReports.set(issue, key)
  await writeStallReport(port, common, issue, { v: 1, session, stall, key, ...dialog ? { dialog: dialog.id } : {} })
  if (isAsked) await owe(port, common, issue, { v: 1, coordinator, body: composeUnknownDialogInform(issue), id: crypto.randomUUID() })
}

/**
 * Writes the stall reported for a unit, keeping the run of unjudged sweeps its record holds.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The unit's issue.
 * @param record - The report's record.
 * @returns Once written, or the failure logged.
 */
async function writeStallReport(port: EnginePort, common: string, issue: number, record: StallRecord): Promise<void> {
  const path = stallPath(common, issue)
  const run = (await readUnjudgedRecord(port, path))?.unjudged
  logFailure(port, 'stall record', await settle(atomicReplace(port, path, JSON.stringify(run ? { ...record, unjudged: run } : record))))
}

/**
 * Records the inform a coordinator owes itself about a unit, then sends it; it stays owed until a send lands.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The unit's issue.
 * @param inform - The inform.
 * @returns Once sent, or recorded for the next tick.
 */
async function owe(port: EnginePort, common: string, issue: number, inform: OwedInform): Promise<void> {
  owedInforms.byIssue.set(issue, inform)
  logFailure(port, 'owed inform record', await settle(atomicReplace(port, informPath(common, issue), JSON.stringify(inform))))
  await sendOwedInform(port, common, inform.coordinator, coordinatorAddress(inform.coordinator), issue)
}

/**
 * Sends the inform this coordinator owes itself about a unit, if any, and forgets it once sent.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param coordinator - This coordinator's session.
 * @param to - Its mailbox.
 * @param issue - The unit's issue.
 * @returns Once sent, or left owed for the next tick.
 */
async function sendOwedInform(port: EnginePort, common: string, coordinator: string, to: string, issue: number): Promise<void> {
  // read site: liveness.sendOwedInform
  // why: an owed inform whose record cannot be read waits for a tick that reads it, since its inform cannot be worded without it.
  const owed = owedInforms.byIssue.get(issue) ?? matchRead(await readRecordFile(port.files, informPath(common, issue), 'owed inform record', parseOwedInform),
    { found: value => value, absent: () => null, unreadable: () => null })
  if (!owed || owed.coordinator !== coordinator) return
  const sent = await sendModInform(port, to, issue, owed.body, owed.id)
  logFailure(port, 'unknown dialog inform', sent)
  if (!sent.isOk) return
  owedInforms.byIssue.delete(issue)
  const isRecorded = await settle(port.files.exists(informPath(common, issue)))
  if (!isRecorded.isOk || isRecorded.value) logFailure(port, 'owed inform record delete', hasExitedZero(await removeFile(port.processes, informPath(common, issue))))
}

/**
 * Validates an owed inform's record read from disk.
 * @param value - The decoded JSON.
 * @returns The inform, or its defect.
 */
function parseOwedInform(value: unknown): Result<OwedInform> {
  return isRecord(value) && hasOnlyKeys(value, ['v', 'coordinator', 'body', 'id']) && value.v === 1 && isNonEmptyString(value.coordinator) && isNonEmptyString(value.body)
    && isNonEmptyString(value.id) ? succeed({ v: 1, coordinator: value.coordinator, body: value.body, id: value.id }) : fail('it is not a v1 record of coordinator, body and id')
}

/**
 * Validates a pause record read from disk.
 * @param value - The decoded JSON.
 * @returns The record, or its defect.
 */
function parsePauseRecord(value: unknown): Result<PauseRecord> {
  return isRecord(value) && hasOnlyKeys(value, ['v', 'pause', 'resume']) && value.v === 1 && isNonEmptyString(value.pause) && isNonEmptyString(value.resume)
    ? succeed({ v: 1, pause: value.pause, resume: value.resume }) : fail('it is not a v1 record of pause and resume ids')
}

/**
 * Reads a coordinator's pause record.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param coordinator - The coordinator's session.
 * @returns The record, absent when no pause is recorded, or unreadable with why.
 */
function readPause(port: EnginePort, common: string, coordinator: string): Promise<Read<PauseRecord>> {
  return readRecordFile(port.files, pausePath(common, coordinator), 'pause record', parsePauseRecord)
}

/**
 * Tells the coordinator once per outage that the watchdog judges no unit while the repository root is unreadable. The pause record is
 * written first, with the ids its pause and resume are sent under, so a pause told is never left without its resume, and a later tick
 * or a reload sends the pause again only under its id, which is delivered once; stall records stay as they are until the watchdog resumes.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param coordinator - The coordinator's session, whose own mailbox and pause record these are.
 * @param issues - The scope's issues; the inform is about the first.
 * @param failure - The failed root read.
 * @returns Once the coordinator was told, or was told before; a failed send is retried at the next tick.
 */
async function pauseWatchdog(port: EnginePort, common: string, coordinator: string, issues: number[], failure: ReadFailure): Promise<void> {
  const [issue] = issues
  const to = coordinatorAddress(coordinator)
  // read site: liveness.pauseWatchdog
  const recorded = await readPause(port, common, coordinator)
  // why: a pause whose record cannot be read has no id to be sent under once, so it waits for a tick that reads it.
  if (issue === undefined || recorded.kind === 'unreadable') return
  const record: PauseRecord = recorded.kind === 'found' ? recorded.value : { v: 1, pause: crypto.randomUUID(), resume: crypto.randomUUID() }
  if (recorded.kind === 'absent') {
    const written = await settle(atomicReplace(port, pausePath(common, coordinator), JSON.stringify(record)))
    logFailure(port, 'stall watchdog pause record', written)
    if (!written.isOk) return
  }
  const body = `stall watchdog paused: ${describeReadFailure(failure)}. No unit is judged stalled or dead until the read succeeds.`
  logFailure(port, 'stall watchdog pause report', await sendModInform(port, to, issue, body, record.pause))
}

/**
 * Ends a pause the watchdog recorded: tells the coordinator once, under the resume id the pause record holds, that it judges units again,
 * then removes the record; a pause record that cannot be read leaves the units judged, as one whose resume cannot be told yet does not.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param coordinator - The coordinator's session, whose own mailbox and pause record these are.
 * @param issues - The scope's issues; the inform is about the first.
 * @returns False while a pause is recorded and its end cannot be told or recorded yet, so the tick retries; true otherwise.
 */
async function resumeWatchdog(port: EnginePort, common: string, coordinator: string, issues: number[]): Promise<boolean> {
  const [issue] = issues
  const to = coordinatorAddress(coordinator)
  // read site: liveness.resumeWatchdog
  const recorded = await readPause(port, common, coordinator)
  if (recorded.kind === 'unreadable') logFailure(port, 'stall watchdog pause read', fail(describeReadFailure(recorded.failure)))
  if (recorded.kind !== 'found') return true
  if (issue !== undefined) {
    const sent = await sendModInform(port, to, issue, 'stall watchdog resumed: the repository root reads again, and units are judged from this tick.', recorded.value.resume)
    logFailure(port, 'stall watchdog resume report', sent)
    if (!sent.isOk) return false
  }
  const removed = hasExitedZero(await removeFile(port.processes, pausePath(common, coordinator)))
  logFailure(port, 'stall watchdog pause record delete', removed)
  return removed.isOk
}

/**
 * Tells the coordinator once that the sweep cannot judge a unit, keyed by the unit and the doubt through the stall record, so a reload
 * does not tell it again; the record is cleared, as any stall's, once the sweep judges the unit again.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param to - The coordinator's mailbox.
 * @param issue - The unit's issue.
 * @param doubt - What could not be read.
 * @param body - The inform: what cannot be told, why, and how to check.
 * @returns Once the coordinator was told, or the doubt was told before; a failed send is retried at the next tick.
 */
async function reportCannotTell(port: EnginePort, common: string, to: string, issue: number, doubt: Doubt, body: string): Promise<void> {
  const key = `cannot-tell:${issue}:${doubt}`
  // why: a record that cannot be read counts as none, so a doubt reports again rather than losing a report.
  const recorded = sessionMemory.stallReports.get(issue) ?? parseStallRecord(await readJson(port.files, stallPath(common, issue)).catch(() => undefined))?.key
  if (recorded === key) return
  const sent = await sendModInform(port, to, issue, body)
  logFailure(port, 'cannot-tell report', sent)
  if (!sent.isOk) return
  sessionMemory.stallReports.set(issue, key)
  await writeStallReport(port, common, issue, { v: 1, session: 'cannot-tell', stall: 'cannot-tell', key })
}

/**
 * Identifies the dialog a unit's visible screen shows; a screen herdr does not read names none, so the report goes out unnamed.
 * @param port - The engine calls.
 * @param host - The session host.
 * @param workspace - The unit's workspace.
 * @returns The identification.
 */
async function readDialog(port: EnginePort, host: UnitHost, workspace: UnitWorkspace): Promise<Identification> {
  const screen = await settle(host.screen(port, workspace))
  logFailure(port, 'unit screen read', screen)
  return screen.isOk ? identifyDialog(screen.value) : { kind: 'none' }
}

/**
 * Forgets the stall reported for a unit, in memory and on disk, so its next stall is reported again.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The unit's issue.
 * @returns Removed, none when no record was there, or failed with the step and its cause: the existence check failed, or the rm exited
 * non-zero or ended uncertainly, so whether the record remains is unknown.
 */
export async function clearStallRecord(port: EnginePort, common: string, issue: number): Promise<StallClear> {
  sessionMemory.stallReports.delete(issue)
  const path = stallPath(common, issue)
  const exists = await settle(port.files.exists(path))
  if (!exists.isOk) return { kind: 'failed', step: 'checking', error: exists.error }
  if (!exists.value) return { kind: 'none' }
  // why: only a judged sweep ends a run of unjudged sweeps, so a clear while one runs keeps the run and drops only the report.
  const run = (await readUnjudgedRecord(port, path))?.unjudged
  if (run) {
    const kept = await settle(atomicReplace(port, path, JSON.stringify(composeRunRecord(issue, run))))
    return kept.isOk ? { kind: 'removed' } : { kind: 'failed', step: 'removing', error: kept.error }
  }
  const removed = hasExitedZero(await removeFile(port.processes, path))
  return removed.isOk ? { kind: 'removed' } : { kind: 'failed', step: 'removing', error: removed.error }
}

/**
 * Logs a stall record's clearing that failed, for a caller whose own outcome does not depend on it.
 * @param port - The engine calls.
 * @param cleared - The clearing.
 */
export function logStallClear(port: EnginePort, cleared: StallClear): void {
  if (cleared.kind === 'failed') logFailure(port, 'stall record delete', fail(`${cleared.step} it failed: ${cleared.error}`))
}

/**
 * Reads the host facts judging a unit needs: whether the process its host record names ended, herdr's blocked, idle or working, on two
 * ticks in a row for blocked, its transcript's time while it works, and its oldest unread mail aged by its file in new/.
 * @param port - The engine calls.
 * @param host - The session host.
 * @param common - The git common directory.
 * @param workspace - The unit's workspace.
 * @param session - The unit's session.
 * @returns The watch, or the fact that could not be read.
 */
async function watchUnit(port: EnginePort, host: UnitHost, common: string, workspace: UnitWorkspace, session: string): Promise<Watched> {
  const issue = workspace.issue
  const path = recordsPath(common, 'host', `${session}.json`)
  // read site: liveness.watchUnit.host
  const recorded = await readRecordFile(port.files, path, 'host record', value => {
    const parsed = parseHost(value)
    return parsed ? succeed(parsed) : fail('it names no full process identity')
  })
  if (recorded.kind === 'unreadable') return unknownWatch(issue, 'host', recorded.failure)
  // why: a unit stopped by a dialog shown before its mod loads never records its process, so a missing record is judged as running.
  const liveness = recorded.kind === 'found' ? await explainSession(port, session, async () => recorded.value) : null
  if (recorded.kind === 'found' && liveness?.liveness === 'gone') {
    return { kind: 'watch', watch: { isGone: true, pidStart: recorded.value.pidStart } }
  }
  if (liveness?.liveness === 'unknown') return unknownWatch(issue, 'host', { what: `the process ${path} names`, error: liveness.why ?? 'it cannot be judged', check: path })
  // read site: liveness.watchUnit.herdr
  const status = await settle(readHostStatus(port, host, workspace, idleWaitMs))
  if (!status.isOk) return unknownWatch(issue, 'herdr', describeHerdrFailure(issue, status.error, workspace.workspaceId))
  if (status.value === 'none') {
    return unknownWatch(issue, 'herdr', describeHerdrFailure(issue, 'herdr shows no agent in the workspace while its host record names a running process', workspace.workspaceId))
  }
  // why: a dialog the user answers within a tick is no stall, so herdr's blocked counts only once two judged ticks in a row saw it.
  const wasBlocked = sessionMemory.blockedUnits.has(issue)
  // read site: liveness.watchUnit.transcript
  const transcript = status.value === 'working' ? await readActivityTime(port, session, workspace.path) : null
  if (transcript && !transcript.isOk) {
    return unknownWatch(issue, 'transcript', { what: `${session}'s transcript`, error: transcript.error, check: `the ${session}.jsonl file and the ${session}/subagents directory under Claude Code's projects directory` })
  }
  // read site: liveness.watchUnit.mail
  const address = await resolveUnitAddress(port, issue)
  // why: a unit with no address of a current lifetime holds no mail of it, so none waits.
  const read: Result<UnreadEntry[]> = address.kind === 'unreadable' ? fail(`its mail address cannot be read: ${describeReadFailure(address.failure)}`)
    : address.kind === 'found' ? await readUnreadStrictly(port, common, address.value) : succeed([])
  // why: unread mail that cannot be read is no mail clause's to judge; the idle clause carries it as its pending work unknown, under the long bound.
  const unread = read.isOk ? read.value : []
  const now = await port.now()
  // why: a message whose delivery time cannot be read may be the oldest, so it stands for the mailbox, its age unknown, never fresh.
  const unknownAge = unread.flatMap(entry => entry.delivered.isOk ? [] : [{ id: entry.envelope.id, file: entry.file, ageMs: null, error: entry.delivered.error }])
  const aged = unread.flatMap(entry => entry.delivered.isOk ? [{ id: entry.envelope.id, file: entry.file, ageMs: now - entry.delivered.value }] : [])
  const oldestUnread = unknownAge[0] ?? aged.reduce<typeof aged[number] | null>((first, each) => !first || each.ageMs > first.ageMs ? each : first, null)
  return { kind: 'watch', watch: { isGone: false, status: status.value, isBlocked: status.value === 'blocked' && wasBlocked, transcriptAt: transcript?.isOk ? transcript.value : null,
    oldestUnread, mailFault: read.isOk ? null : `its unread mail cannot be read: ${read.error}` } }
}

/**
 * Words a fact a sweep could not read, which leaves a unit's liveness unknown, for the coordinator.
 * @param issue - The unit's issue.
 * @param doubt - Which fact.
 * @param failure - The failed read.
 * @returns The unknown watch.
 */
function unknownWatch(issue: number, doubt: Doubt, failure: ReadFailure): Watched {
  return { kind: 'unknown', doubt, body: `The mod cannot tell whether #${issue} is live, idle or stalled: ${describeReadFailure(failure)}. Its stall check `
    + `reports nothing more of #${issue}, neither dead nor idle, until it can; read its pane with \`unit_read ${issue}\`.` }
}
