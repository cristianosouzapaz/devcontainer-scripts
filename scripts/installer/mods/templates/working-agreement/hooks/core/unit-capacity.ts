import { describeReadFailure } from '../domain/read-direction'
import { fail, formatErrorLine, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'
import { createDeliveredContext } from './delivered-label'
import type { DeliveredContext } from './delivered-label'
import { outsideHerdr } from './herdr-worktrees'
import { describeMailFault, readOwedMailStrictly } from './mailbox'
import { readMirrors } from './session-records'
import { readRecordsCommonDir } from './record-paths'
import { readUnitHost } from './unit-host'
import type { UnitHost, UnitWorkspace } from './unit-host'
import { filterLiveUnits } from './live-units'
import { readDefaultBase, readUnitState } from './unit-state'
import { resolveUnitAddress, withSpawnLock } from './spawn-record'
import type { HeldLock } from './host-lock'
import { spawnConfig } from './spawn-config'

/** A workspace holding a machine slot, with why its unit is unknown when it is counted for that reason. */
export type RunningUnit = UnitWorkspace & { unknown?: string }
/** The live spawned workspaces that hold a machine slot. */
interface Count { running: RunningUnit[] }
/**
 * What spawn's cap reads from the host: every spawned workspace, those whose agent runs, and the count, each or why it could not be made;
 * for an issue whose own agent runs, the count is skipped and only that workspace is live.
 */
interface Capacity { workspaces: UnitWorkspace[]; live: Result<UnitWorkspace[]>; count: Result<Count> }
/**
 * Whether the cap lets an issue's unit start now: its own workspace whose agent runs is reused outside the cap, else a slot must be free,
 * and a workspace open with no agent is resumed in it; unknown when the host could not be read or counted.
 */
export type Slot = { kind: 'reuse'; workspace: UnitWorkspace } | { kind: 'free' | 'full'; running: RunningUnit[]; limit: number; workspace?: UnitWorkspace }
  | { kind: 'unknown'; reason: string }

/**
 * Reads what spawn's cap sees for plan, from this session's host: a snapshot, not a reserved slot, since a spawn counts again under its lock.
 * @param port - The engine calls.
 * @returns The capacity, or why the host cannot be read.
 */
export async function readPlanCapacity(port: EnginePort): Promise<Result<Capacity>> {
  const host = await readUnitHost(port)
  return host ? readCapacity(port, host) : fail(outsideHerdr)
}

/**
 * Builds the `delivered` judgement's context from what spawn's cap read: the workspaces whose agent runs, unknown when the listing or the
 * count failed, so the host is never listed again per issue.
 * @param port - The engine calls.
 * @param capacity - The capacity, or why the host cannot be read.
 * @returns The context.
 */
export function createCapacityContext(port: EnginePort, capacity: Result<Capacity>): DeliveredContext {
  return createDeliveredContext(port, capacity.isOk ? capacity.value.live : capacity, capacity.isOk ? capacity.value.workspaces : undefined)
}

/**
 * Lists the spawned workspaces and counts those holding a slot, strictly: a failed or malformed host answer or an unreadable repository
 * leaves the listing or the count unknown, never empty. An issue whose own agent runs needs no count, since spawn reuses it.
 * @param port - The engine calls.
 * @param host - The session host.
 * @param issue - The issue spawn starts, if any.
 * @returns The capacity, or why the workspaces cannot be listed.
 */
export async function readCapacity(port: EnginePort, host: UnitHost, issue?: number): Promise<Result<Capacity>> {
  const hint = '; check with `herdr workspace list`'
  const listed = await host.list(port).then(succeed, (error: unknown) => fail(`${formatErrorLine(error)}${hint}`))
  if (!listed.isOk) return listed
  const own = listed.value.find(workspace => workspace.issue === issue)
  const isOwnLive = !own ? succeed(false) : await host.state(port, own, 0).then(state => succeed(state !== 'none'), (error: unknown) => fail(`${formatErrorLine(error)}${hint}`))
  if (!isOwnLive.isOk) return isOwnLive
  if (own && isOwnLive.value) return succeed({ workspaces: listed.value, live: succeed([own]), count: succeed({ running: [] }) })
  const live = await filterLiveUnits(port, host, listed.value)
  const count = !live.isOk ? live : await countRunning(port, listed.value, live.value).then(succeed, (error: unknown) => fail(`${formatErrorLine(error)}${hint}`))
  return succeed({ workspaces: listed.value, live, count })
}

/**
 * Judges whether spawn's cap lets an issue's unit start now: its own workspace whose agent runs is reused outside the cap; otherwise the
 * cap must have a free slot, and a listing or count that could not be made leaves it unknown.
 * @param capacity - What the host showed, or why it could not be read.
 * @param issue - The issue.
 * @returns The slot verdict.
 */
export function judgeSlot(capacity: Result<Capacity>, issue: number): Slot {
  if (!capacity.isOk) return { kind: 'unknown', reason: capacity.error }
  const { workspaces, live, count } = capacity.value
  if (!live.isOk) return { kind: 'unknown', reason: live.error }
  if (!count.isOk) return { kind: 'unknown', reason: count.error }
  const workspace = workspaces.find(each => each.issue === issue)
  if (workspace && live.value.includes(workspace)) return { kind: 'reuse', workspace }
  const { running } = count.value
  return { kind: running.length >= spawnConfig.limit ? 'full' : 'free', running, limit: spawnConfig.limit, ...workspace ? { workspace } : {} }
}

/**
 * Words the cap's refusal.
 * @param slot - A full slot verdict.
 * @param slot.running - The units holding a slot.
 * @param slot.limit - The cap.
 * @returns The refusal, naming each running unit.
 */
export function describeFull({ running, limit }: { running: RunningUnit[]; limit: number }): string {
  return `${running.length} units already run, the cap is ${limit}: ${running.map(describeRunning).join(', ')}`
}

/**
 * Names a unit holding a slot, and why its unit is unknown when it holds the slot for that reason.
 * @param workspace - The unit's workspace.
 * @returns The name.
 */
export function describeRunning(workspace: RunningUnit): string {
  return `#${workspace.issue} (${workspace.path}${workspace.unknown ? `; unit unknown: ${workspace.unknown}` : ''})`
}

/**
 * Runs work that hands a unit new work, an assign or a follow-up, under the spawn lock once the cap allows it: a unit whose agent runs
 * and that holds no slot, being finished or integrated and owing nothing, takes one, so the work is refused while the cap is full. A
 * unit that already counts, or whose agent does not run, needs no slot here: spawn judges it when it resumes.
 * @param port - The engine calls.
 * @param issue - The unit's issue.
 * @param work - What hands the unit its work, run under the lock so no other call takes the slot first, given the held lock as the only
 * thing it writes with, so its every write is fenced and recorded in the hold's ledger.
 * @returns What the work returns, or why the cap refused it, or where the work stopped as the ledger words a throw.
 */
export async function gateReopen<T>(port: EnginePort, issue: number, work: (held: HeldLock) => Promise<Result<T>>): Promise<Result<T>> {
  const nothing = '; nothing was sent or posted'
  return withSpawnLock(port, async (_common, _root, held) => {
    const defaultBase = await readDefaultBase(port)
    if (!defaultBase.isOk) return fail(`running units unknown: ${defaultBase.error}${nothing}`)
    // read site: unit-capacity.gateReopen
    const mirrors = await readMirrors(port)
    // read site: unit-capacity.gateReopen.state
    const state = await readUnitState(port, issue, defaultBase.value, mirrors)
    if (!state.isOk) return fail(`running units unknown: ${state.error}${nothing}`)
    if (state.value !== 'finished' && state.value !== 'integrated') return work(held)
    const host = await readUnitHost(port)
    if (!host) return fail(`running units unknown: ${outsideHerdr}${nothing}`)
    const capacity = await readCapacity(port, host)
    const live = capacity.isOk ? capacity.value.live : capacity
    if (!live.isOk) return fail(`running units unknown: ${live.error}${nothing}`)
    const count = capacity.isOk ? capacity.value.count : capacity
    if (!count.isOk) return fail(`running units unknown: ${count.error}${nothing}`)
    const { running } = count.value
    const isIdle = live.value.some(workspace => workspace.issue === issue) && !running.some(workspace => workspace.issue === issue)
    if (isIdle && running.length >= spawnConfig.limit) return fail(`#${issue} is ${state.value} and holds no slot: ${describeFull({ running, limit: spawnConfig.limit })}${nothing}`)
    return work(held)
  }, nothing)
}

/**
 * Keeps the live workspaces holding a machine slot: a session whose unit is still working toward its result, or owes a done for work it
 * was handed since it finished.
 * @param port - The engine calls.
 * @param workspaces - The spawned workspaces, which the unit state reads reuse.
 * @param live - Those whose agent runs.
 * @returns Those the cap counts.
 * @throws When the repository state or a mailbox the owed work depends on is unreadable; a unit whose state is unknown is counted and
 * named instead.
 */
async function countRunning(port: EnginePort, workspaces: UnitWorkspace[], live: UnitWorkspace[]): Promise<Count> {
  const defaultBase = await readDefaultBase(port)
  if (!defaultBase.isOk) throw new Error(defaultBase.error)
  const base = defaultBase.value
  // read site: unit-capacity.countRunning
  // why: passed on as read, so an unreadable mirror leaves only the unit that needs it unknown, counted and named, never every slot.
  const mirrors = await readMirrors(port)
  const common = await readRecordsCommonDir(port)
  const judged = await Promise.all(live.map(async workspace => {
    // read site: unit-capacity.countRunning.state
    const state = await readUnitState(port, workspace.issue, base, mirrors, { workspaces })
    // why: a live session whose unit cannot be told holds its slot, named, and never leaves the other issues' slots unknown.
    if (!state.isOk) return { isCounted: true, unknown: state.error }
    if (!['finished', 'integrated'].includes(state.value)) return { isCounted: true }
    // read site: unit-capacity.countRunning.common
    if (common.kind === 'unreadable') throw new Error(describeReadFailure(common.failure))
    return { isCounted: await owesWork(port, common.value, workspace.issue) }
  }))
  return { running: live.flatMap((workspace, index) => {
    const each = judged[index]
    return each?.isCounted ? [each.unknown ? { ...workspace, unknown: each.unknown } : workspace] : []
  }) }
}

/**
 * Reads, strictly, whether a unit owes a done for an assign or a step it was handed: a finished unit handed new work counts from the send on.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The unit's issue.
 * @returns Whether it owes one.
 * @throws When a mailbox the owed mail depends on is unreadable.
 */
async function owesWork(port: EnginePort, common: string, issue: number): Promise<boolean> {
  const address = await resolveUnitAddress(port, issue)
  if (address.kind === 'unreadable') throw new Error(describeReadFailure(address.failure))
  // why: a unit with no address of this lifetime holds no mail of it, so it owes nothing.
  if (address.kind !== 'found') return false
  const owed = await readOwedMailStrictly(port, common, address.value)
  if (!Array.isArray(owed)) throw new Error(`whether #${issue} owes a done is unknown: ${describeMailFault(owed).failure}; ${describeMailFault(owed).check}`)
  return owed.some(envelope => envelope.kind === 'assign' || envelope.kind === 'step')
}
