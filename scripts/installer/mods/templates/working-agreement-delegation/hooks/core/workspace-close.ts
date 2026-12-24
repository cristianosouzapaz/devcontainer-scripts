import { matchRead } from '../lib/read'
import { formatErrorLine, settle } from '../lib/result'
import { executeProcess } from '../lib/process'
import { describeReadFailure } from '../domain/read-direction'
import type { EnginePort } from './engine-port'
import type { HeldLock } from './host-lock'
import { UnwrittenError } from './record-paths-pure'
import { bracketOutcome, readOwned } from './spawn-effects'
import { exitWaitMs } from './timing'
import { progressPath, readSpawnRecord, writeProgress } from './spawn-record'
import type { CloseDispatched, CloseOrigin, Progress } from './spawn-record'
import { listUnitsAround } from './unit-host'
import type { UnitHost, UnitWorkspace } from './unit-host'

/** What a close asks: the host, the git common directory, the unit, its workspace, the call that dispatches it and whether it is that call's explicit retry. */
export interface CloseRequest {
  host: UnitHost; common: string; issue: number; workspace: UnitWorkspace; origin: CloseOrigin; isRetry: boolean; held: HeldLock
}

/**
 * How a close ended: confirmed, its workspace seen gone and its record cleared; refused before any change; or unconfirmed, its record
 * standing, either stopped with the workspace still listed or unknown with what to check.
 */
export type WorkspaceClosed = { kind: 'confirmed' } | { kind: 'refused'; error: string }
  | { kind: 'stopped'; error: string; since: string } | { kind: 'unknown'; error: string; since?: string; check: string }

const listIntervalMs = 500

/**
 * Closes a unit's workspace and confirms it is gone, the only caller of the host's close. A standing dispatched close is settled when
 * the workspace is gone and otherwise answered as it stands, with no command, unless this is the origin's explicit retry. A new close is
 * written ahead, fenced, before its command; the command and the wait share one absolute deadline taken before the command, and any
 * answer of the host's, a failure included, is a dispatch whose end only the listing proves. The record is cleared, fenced, only once the
 * listing no longer shows the workspace.
 * @param port - The engine calls.
 * @param request - The close.
 * @returns How it ended; it never throws.
 */
export async function closeWorkspace(port: EnginePort, request: CloseRequest): Promise<WorkspaceClosed> {
  const { host, common, issue, workspace, held } = request
  const path = progressPath(common, issue)
  const check = `\`${host.describeList}\` and ${path}`
  const ran = await settle((async (): Promise<WorkspaceClosed> => {
    // read site: workspace-close.closeWorkspace
    const read = await readSpawnRecord(port, common, issue)
    if (read.kind === 'unreadable') return { kind: 'refused', error: `${describeReadFailure(read.failure)}; its workspace was not closed` }
    const record = read.kind === 'found' ? read.value : { isStarted: false, isPrompted: false }
    const standing = record.closeDispatched
    if (standing) {
      const listed = await readListed(port, host, workspace)
      if (listed === null) return { kind: 'unknown', error: `its workspace close is unconfirmed since ${standing.since}, and the unit host's list is unreadable`, since: standing.since, check }
      if (!listed) return clear(port, request, standing.since)
      if (!request.isRetry) return { kind: 'stopped', error: `its workspace close is unconfirmed since ${standing.since}: ${standing.handle} is still listed`, since: standing.since }
    }
    const dispatched: CloseDispatched = standing ?? { since: new Date(await port.now()).toISOString(), handle: workspace.handle, origin: request.origin }
    if (!standing) {
      const written = await writeProgress(port, common, issue, { ...record, closeDispatched: dispatched }, held, `#${issue}'s dispatched close in`)
        .then(() => null, (error: unknown) => error)
      if (written instanceof UnwrittenError) return { kind: 'refused', error: `its dispatched close could not be recorded (${formatErrorLine(written)}), so its workspace was not closed` }
      if (written !== null) return { kind: 'unknown', error: `whether its dispatched close was recorded is unknown (${formatErrorLine(written)}); its workspace was not closed`, check }
    }
    return dispatch(port, request, dispatched, check)
  })())
  return ran.isOk ? ran.value : { kind: 'unknown', error: `its workspace close failed (${ran.error})`, check }
}

/**
 * Runs the host's close in the spawn lock's bracket and waits for the workspace to leave the listing, against one absolute deadline.
 * @param port - The engine calls.
 * @param request - The close.
 * @param dispatched - The dispatched close its record carries.
 * @param check - What to read when the end is unknown.
 * @returns How it ended.
 */
async function dispatch(port: EnginePort, request: CloseRequest, dispatched: CloseDispatched, check: string): Promise<WorkspaceClosed> {
  const { host, issue, workspace, held } = request
  const { since } = dispatched
  const deadline = await port.now() + exitWaitMs
  const what = `\`${host.describeClose(workspace.handle)}\``
  // why: a failure the host answers is returned as a value, so the bracket always hands its entry back; any answer is a dispatch the listing settles.
  const asked = await bracketOutcome(held, what, async () => host.close(port, workspace.handle, Math.max(1, deadline - await port.now()))
    .then(() => null, (error: unknown) => formatErrorLine(error)), `unit_read ${issue} and \`${host.describeList}\``)
  if (asked.kind === 'lost') return { kind: 'unknown', error: `this process lost the spawn lock before ${what} was sent`, since, check }
  if (asked.kind === 'unproven') return { kind: 'unknown', error: asked.error, since, check }
  const answered = asked.value ? `, which the unit host answered with a failure (${asked.value})` : ''
  const gone = await waitGone(port, request, deadline)
  if (gone === 'lost') return { kind: 'unknown', error: `this process lost the spawn lock while it waited for ${workspace.handle} to close${answered}`, since, check }
  if (gone === 'unreadable') return { kind: 'unknown', error: `the unit host's list became unreadable while it waited for ${workspace.handle} to close${answered}`, since, check }
  if (gone === 'listed') return { kind: 'stopped', error: `${workspace.handle} was still listed ${exitWaitMs / 1000} s after ${what}${answered}`, since }
  const cleared = await clear(port, request, since)
  if (cleared.kind === 'confirmed') asked.entry.done(`closed #${issue}'s workspace with ${what}`)
  return cleared
}

/**
 * Waits for a workspace to leave the listing until a deadline, each pause cut to the time left, with one last read at the deadline.
 * @param port - The engine calls.
 * @param request - The close.
 * @param deadline - When the wait ends, in the clock's milliseconds.
 * @returns Gone, still listed at the deadline, the lock lost, or the listing unreadable.
 */
async function waitGone(port: EnginePort, request: CloseRequest, deadline: number): Promise<'gone' | 'listed' | 'lost' | 'unreadable'> {
  const { host, workspace, held } = request
  for (;;) {
    if (held.lost.aborted) return 'lost'
    const listed = await readListed(port, host, workspace)
    if (listed === null) return 'unreadable'
    if (!listed) return 'gone'
    const left = deadline - await port.now()
    if (left <= 0) return 'listed'
    await executeProcess(port.processes, ['sleep', String(Math.min(listIntervalMs, left) / 1000)])
  }
}

/**
 * Clears a dispatched close once its workspace is gone, from a listing read under the proven hold and a record read again, fenced.
 * @param port - The engine calls.
 * @param request - The close.
 * @param since - When the close was first dispatched.
 * @returns Confirmed once cleared; unknown when the hold or the listing is not proven, or the clear did not land.
 */
async function clear(port: EnginePort, request: CloseRequest, since: string): Promise<WorkspaceClosed> {
  const { host, common, issue, workspace, held } = request
  const path = progressPath(common, issue)
  const check = `\`${host.describeList}\` and ${path}`
  // why: only a listing read between two answered round trips proves the workspace gone to this hold; a competing writer may act once the lock is lost.
  const owned = await settle(readOwned(held, () => listUnitsAround(port, host, issue)))
  if (!owned.isOk) return { kind: 'unknown', error: `the unit host's list became unreadable while ${workspace.handle}'s close was confirmed (${owned.error})`, since, check }
  if (owned.value === null) return { kind: 'unknown', error: `this process lost the spawn lock while ${workspace.handle}'s close was confirmed`, since, check }
  if (owned.value.some(each => each.handle === workspace.handle)) {
    return { kind: 'stopped', error: `${workspace.handle} is listed again`, since }
  }
  // read site: workspace-close.clear
  const read = await readSpawnRecord(port, common, issue)
  const record = matchRead<Progress, Progress | string>(read, { found: value => value, absent: () => '', unreadable: failure => describeReadFailure(failure) })
  if (typeof record === 'string') {
    return record ? { kind: 'unknown', error: `${workspace.handle} is gone, but ${record}, so its dispatched close was not cleared`, since, check } : { kind: 'confirmed' }
  }
  const { closeDispatched, ...rest } = record
  if (!closeDispatched) return { kind: 'confirmed' }
  const written = await writeProgress(port, common, issue, rest, held, `#${issue}'s cleared dispatched close in`).then(() => null, (error: unknown) => error)
  if (written === null) return { kind: 'confirmed' }
  return { kind: 'unknown', error: `${workspace.handle} is gone, but clearing its dispatched close failed (${formatErrorLine(written)})`, since, check }
}

/**
 * Reads whether the unit host still lists a workspace.
 * @param port - The engine calls.
 * @param host - The session host.
 * @param workspace - The workspace.
 * @returns Whether it is listed, or null when the listing cannot be read.
 */
async function readListed(port: EnginePort, host: UnitHost, workspace: UnitWorkspace): Promise<boolean | null> {
  const listed = await settle(listUnitsAround(port, host, workspace.issue))
  return listed.isOk ? listed.value.some(each => each.handle === workspace.handle) : null
}

/**
 * Names the tool that retries an unconfirmed close of a given origin.
 * @param issue - The unit's issue.
 * @param origin - The call that dispatched it.
 * @returns The recovery, naming the tool that dispatched the close and how to run it again.
 */
export function describeRecovery(issue: number, origin: CloseOrigin): string {
  if (origin === 'merge') return `run merge_child for #${issue}'s branch again`
  if (origin === 'retire') return `retire_unit ${issue} retries it`
  if (origin === 'escalate') return `escalate_unit ${issue} retries it`
  return `spawn ${issue} retries it`
}
