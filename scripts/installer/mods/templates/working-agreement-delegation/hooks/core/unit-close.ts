import { settle, succeed } from '../lib/result'
import { bestEffort } from './best-effort'
import { readOwnScopeRecord } from './delegation'
import type { EnginePort } from './engine-port'
import type { HeldLock } from './host-lock'
import { clearStallRecord, logStallClear } from './liveness'
import { readCommonDir } from './delegation-records'
import { closeOpenAssign } from './spawn'
import type { AssignClosing } from './spawn'
import { withSpawnLock } from './spawn-record'
import { progressPath, readProgressFile, readSpawnRecord, writeProgress } from './spawn-record'
import { matchRead } from '../lib/read'
import { describeReadFailure } from '../domain/read-direction'
import { isDuplicateUnit, listUnitsAround, pickUnit, readUnitHost } from './unit-host'
import type { CloseOrigin } from './spawn-record'
import { closeWorkspace, describeRecovery } from './workspace-close'
import type { WorkspaceClosed } from './workspace-close'

/** A close that ended: to the session, nothing, closed, or put off until the unit's turn ends; and what closing the open start assignment did. */
interface Ended { session: 'none' | 'closed' | 'deferred'; assign: AssignClosing }

/** A close that failed, proven not to have closed the session, with what closing the open start assignment did before it. */
interface FailedAfterAssign { session: 'failed'; assign: AssignClosing; error: string }

/** A close that closed the session, but whose clearing of the closing mark in the spawn record, under the common directory, then failed. */
interface ClosedUnmarked { session: 'unmarked'; assign: AssignClosing; error: string; common: string }

/** A close sent whose end is not proven, as when the lock was lost while the unit host closed the session or the close threw after it was sent. */
interface ClosedUnknown { session: 'unknown'; assign: AssignClosing; error: string }

/** A close dispatched whose workspace was still listed at its deadline: its record stands, and the origin's tool retries it. */
interface ClosedUnconfirmed { session: 'unconfirmed'; assign: AssignClosing; error: string; since: string; origin: CloseOrigin }

/** What a close did. */
type Closed = Ended | FailedAfterAssign | ClosedUnmarked | ClosedUnknown | ClosedUnconfirmed

/**
 * What a sweep found for one unit, or for the sweep itself: closed, put off, failed, unknown, unreadable, closed with its mark left, or
 * a dispatched close still unconfirmed, which the sweep only settles and never shows.
 */
export type SweepKind = 'closed' | 'deferred' | 'failed' | 'unknown' | 'unreadable' | 'unmarked' | 'unconfirmed'

/** One notice of a close sweep: its unit's issue, null for the sweep itself, its kind and its text. */
export interface SweepNotice { issue: number | null; kind: SweepKind; text: string }

/** A close sweep's notices, and whether it read its scope and the common directory, so every unit in scope was swept. */
export interface Sweep { notices: SweepNotice[]; isComplete: boolean }

/** What a close did with no open start assignment to close. */
const noAssign: AssignClosing = { kind: 'none' }

/**
 * Closes the unit host's workspace of an integrated unit, once its session is idle: a unit that works is marked, and a later sweep closes it
 * when its turn ends. Only a workspace spawn opened for a unit spawn started is closed; its worktree, branch, records and transcript
 * stay, so a later spawn reopens the worktree and resumes the same session. A start assignment the unit never replied done to is closed
 * and recorded first: an integrated unit owes no more work, so a resume never reopens it. It never throws, so the merges before it keep
 * their answer.
 * A close dispatched before and still unconfirmed is retried only when this call is merge_child's explicit retry, else answered as it stands.
 * @param port - The engine calls.
 * @param issue - The unit's issue.
 * @param isRetry - Whether this call is merge_child's explicit retry of a close it dispatched before.
 * @returns The sentences for merge_child's result, empty when there is no open assignment and no spawned session to close.
 */
export async function closeUnitSession(port: EnginePort, issue: number, isRetry = false): Promise<string> {
  // why: an integrated unit owes no more work, so a stall reported before must not hold back the report of a later resume's stall.
  const common = await settle(readCommonDir(port))
  // read site: unit-close.closeUnitSession
  if (common.isOk && common.value.kind === 'found') {
    const found = common.value.value
    logStallClear(port, await bestEffort(port, 'stall record clear', () => clearStallRecord(port, found, issue), { kind: 'none' } as const))
  }
  const check = `check unit_read ${issue} and the unit host's list of units`
  const closed = await closeLocked(port, issue, true, isRetry)
  const assign = describeAssign(issue, closed.assign)
  if (closed.session === 'unconfirmed') return `${assign} #${issue}'s close is unconfirmed since ${closed.since}: ${closed.error}; ${describeRecovery(issue, closed.origin)}.`
  // why: a duplicate-unit refusal already names its one next step, closing the stray unit.
  if (closed.session === 'failed') return `${assign} #${issue}'s session is not closed: ${closed.error}${isDuplicateUnit(closed.error) ? '' : `; ${check}`}.`
  if (closed.session === 'unmarked') return `${assign} ${describeUnmarked(issue, closed.common, closed.error)}.`
  if (closed.session === 'unknown') return `${assign} Whether #${issue}'s session was closed is unknown: ${closed.error}; ${check}.`
  return assign + (closed.session === 'none' ? ''
    : closed.session === 'closed' ? ` #${issue}'s session is closed; its worktree, branch and records stay, and spawn ${issue} resumes it.`
      : ` #${issue}'s session is mid-turn, so its workspace is closed when that turn ends.`)
}

/**
 * Words what closing an integrated unit's open start assignment did, as merge_child's result names it.
 * @param issue - The unit's issue.
 * @param assign - What the closing did.
 * @returns The sentence, with a leading space, or empty when no assignment was open.
 */
function describeAssign(issue: number, assign: AssignClosing): string {
  if (assign.kind === 'none') return ''
  const message = `#${issue}'s start assignment (message ${assign.id})`
  if (assign.kind === 'closed') return ` ${message} is closed: integrated without a done.`
  if (assign.kind === 'unclosed') return ` ${message} is not closed: ${assign.error}; merge_child closes it at the next integration of the unit.`
  return ` Whether ${message} was closed is unknown: ${assign.error}; check the assignClosed key of its spawn record.`
}

/**
 * Closes the session of every unit in this coordinator's scope that merge_child marked while it worked, once it is idle, and settles every
 * dispatched close still unconfirmed, clearing it once its workspace is gone and never closing it again.
 * @param port - The engine calls.
 * @returns One notice per unit closed, put off, or whose close failed or is unknown, and a notice of the sweep itself, issue null, when its
 * scope or the common directory cannot be read, which leaves it incomplete; it never throws.
 */
export async function closeIdleUnits(port: EnginePort): Promise<Sweep> {
  const unswept = (text: string): Sweep => ({ notices: [{ issue: null, kind: 'unreadable', text: `whether an integrated unit's session waits to be closed is unknown — ${text}; none closed` }], isComplete: false })
  const reads = await settle((async () => ({ scope: await readOwnScopeRecord(port), common: await readCommonDir(port) }))())
  if (!reads.isOk) return unswept(`reading its scope and the git common directory failed (${reads.error})`)
  const { scope, common: read } = reads.value
  if (scope.kind === 'unreadable') return unswept(describeReadFailure(scope.failure))
  if (scope.kind === 'absent') return { notices: [], isComplete: true }
  // read site: unit-close.closeIdleUnits.common
  if (read.kind === 'unreadable') return unswept(describeReadFailure(read.failure))
  // why: outside any repository no unit was spawned, so nothing waits to be closed.
  if (read.kind === 'absent') return { notices: [], isComplete: true }
  const common = read.value
  const notices: SweepNotice[] = []
  const note = (issue: number, kind: SweepKind, text: string): void => { notices.push({ issue, kind, text }) }
  for (const issue of [...scope.value.issues].sort((a, b) => a - b)) {
    // read site: unit-close.closeIdleUnits
    const marks = matchRead(await readSpawnRecord(port, common, issue), { found: progress => ({ isClosing: progress.isClosing === true, isDispatched: !!progress.closeDispatched }),
      absent: () => null,
      unreadable: failure => { note(issue, 'unreadable', `#${issue}: whether merge_child marked its unit's session to be closed is unknown — ${describeReadFailure(failure)}; not closed`); return null } })
    if (!marks || (!marks.isClosing && !marks.isDispatched)) continue
    // why: one unit whose close fails must not drop the notices already kept nor skip the units after it.
    const closed = await closeLocked(port, issue)
    const { session } = closed
    if (session === 'failed') note(issue, 'failed', `#${issue}'s integrated unit's session is not closed: ${closed.error}; check unit_read ${issue} and the unit host's list of units`)
    if (session === 'unmarked') note(issue, 'unmarked', describeUnmarked(issue, common, closed.error))
    if (session === 'unconfirmed') note(issue, 'unconfirmed', `#${issue}'s close is unconfirmed since ${closed.since}: ${closed.error}; ${describeRecovery(issue, closed.origin)}`)
    if (session === 'unknown') note(issue, 'unknown', `#${issue}: whether its integrated unit's session was closed is unknown: ${closed.error}; check unit_read ${issue} and the unit host's list of units`)
    // why: settling a dispatched close sends no notice; only a close merge_child marked tells the coordinator its unit's session ended.
    if (session === 'closed' && marks.isClosing) note(issue, 'closed', `#${issue}'s turn ended, so its integrated unit's session is closed; spawn ${issue} resumes it.`)
    if (session === 'deferred') note(issue, 'deferred', `#${issue}'s session is mid-turn, so its workspace is closed when that turn ends.`)
  }
  return { notices, isComplete: true }
}

/**
 * Words a close that closed the session but could not clear its closing mark, as a stop after that close.
 * @param issue - The unit's issue.
 * @param common - The git common directory.
 * @param error - Why the mark's write failed.
 * @returns The sentence, without a final period.
 */
function describeUnmarked(issue: number, common: string, error: string): string {
  return `#${issue}'s session closed, but its closing mark could not be cleared: ${error}; check ${progressPath(common, issue)}`
}

/**
 * Closes a spawned unit's workspace under the spawn lock, so it never races a spawn, or marks it for closing while its agent works. A
 * dispatched close that stands is settled first, and retried only when this call is merge_child's own.
 * @param port - The engine calls.
 * @param issue - The unit's issue.
 * @param isIntegrated - Whether merge_child just integrated the unit, so its open start assignment is closed too.
 * @param isRetry - Whether this call is merge_child's explicit retry of a close it dispatched before.
 * @returns What it did: failed only when nothing was proven to change, unknown once a change may have landed; it never throws.
 */
async function closeLocked(port: EnginePort, issue: number, isIntegrated = false, isRetry = false): Promise<Closed> {
  const host = await settle(readUnitHost(port))
  if (!host.isOk) return { session: 'failed', assign: noAssign, error: `its host could not be read (${host.error})` }
  const unit = host.value
  if (!unit) return { session: 'none', assign: noAssign }
  const done = await withSpawnLock(port, async (common, _root, held) => {
    // read site: unit-close.closeLocked.host
    // why: a host read that throws comes before any write, so a close refused there never closed the start assignment.
    const listed = await listUnitsAround(port, unit, issue)
    const picked = await settle((async () => pickUnit(listed, issue, unit.describeClose))())
    const own = picked.isOk ? picked.value : null
    const { closeDispatched: standing, isStarted } = await readProgressFile(port, common, issue)
    // why: a standing close is settled from the listing alone, so the agent's state is never asked of a unit it may be closing.
    const state = !standing && own && isStarted ? await unit.state(port, own.handle) : 'none'
    // why: the merge already landed, so its start assignment is closed even when the listing holds two units of the issue; every host read comes first.
    const assign = isIntegrated ? await closeOpenAssign(port, common, issue, held) : noAssign
    if (!picked.isOk) return succeed<Closed>({ session: 'failed', assign, error: picked.error })
    // why: past the assignment's close, a failure still names it, so the answer never drops an assignment it closed.
    const ended = await settle((async (): Promise<Closed> => {
      if (standing) {
        // why: a standing close names its own workspace, which another listed workspace of the same issue never stands in for.
        const workspace = listed.find(each => each.handle === standing.handle) ?? { issue, handle: standing.handle, path: '' }
        const settled = await closeWorkspace(port, { host: unit, common, issue, workspace, origin: standing.origin, isRetry, held })
        if (settled.kind !== 'confirmed') return describeUnconfirmed(settled, assign, standing.origin)
        return clearMark(port, common, issue, held, assign)
      }
      // read site: unit-close.closeLocked
      const { isClosing, ...progress } = await readProgressFile(port, common, issue)
      if (!progress.isStarted || !own) {
        if (isClosing) await writeProgress(port, common, issue, progress, held, `the cleared closing mark of #${issue}`)
        return { session: 'none', assign }
      }
      if (state === 'working') {
        await writeProgress(port, common, issue, { ...progress, isClosing: true }, held, `the closing mark of #${issue}`)
        return { session: 'deferred', assign }
      }
      const closed = await closeWorkspace(port, { host: unit, common, issue, workspace: own, origin: 'merge', isRetry, held })
      if (closed.kind !== 'confirmed') return describeUnconfirmed(closed, assign, 'merge')
      return isClosing ? clearMark(port, common, issue, held, assign) : { session: 'closed', assign }
    })())
    if (ended.isOk) return succeed(ended.value)
    // why: an assignment whose closing may have landed makes a later failure unknown rather than a close proven not to have happened.
    return succeed<Closed>({ session: assign.kind === 'unknown' ? 'unknown' : 'failed', assign, error: ended.error })
  })
  if (done.isOk) return done.value
  // why: the hold's ledger words a throw by what it changed, so only its refusal is a close proven not to have happened.
  return 'isStopped' in done || 'isUnknown' in done ? { session: 'unknown', assign: noAssign, error: done.error } : { session: 'failed', assign: noAssign, error: done.error }
}

/**
 * Clears a confirmed close's closing mark: the session is closed by now, so a mark left behind is a stop after that close; the record is
 * read again, as the close changed it.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The unit's issue.
 * @param held - The held spawn lock, which fences the write.
 * @param assign - What closing the open start assignment did.
 * @returns Closed, or closed with its mark left when the write failed.
 */
async function clearMark(port: EnginePort, common: string, issue: number, held: HeldLock, assign: AssignClosing): Promise<Closed> {
  const cleared = await settle((async () => {
    // read site: unit-close.clearMark
    const { isClosing, ...after } = await readProgressFile(port, common, issue)
    if (isClosing) await writeProgress(port, common, issue, after, held, `the cleared closing mark of #${issue}`)
  })())
  return cleared.isOk ? { session: 'closed', assign } : { session: 'unmarked', assign, error: cleared.error, common }
}

/**
 * Words a close the module did not confirm as what a close did.
 * @param closed - How the module's close ended.
 * @param assign - What closing the open start assignment did.
 * @param origin - The call that dispatched the close, whose tool retries it.
 * @returns Failed when refused before any change, unconfirmed when stopped, else unknown.
 */
function describeUnconfirmed(closed: Exclude<WorkspaceClosed, { kind: 'confirmed' }>, assign: AssignClosing, origin: CloseOrigin): Closed {
  if (closed.kind === 'refused') return { session: assign.kind === 'unknown' ? 'unknown' : 'failed', assign, error: closed.error }
  if (closed.kind === 'stopped') return { session: 'unconfirmed', assign, error: closed.error, since: closed.since, origin }
  return { session: 'unknown', assign, error: `${closed.error}; check ${closed.check}` }
}
