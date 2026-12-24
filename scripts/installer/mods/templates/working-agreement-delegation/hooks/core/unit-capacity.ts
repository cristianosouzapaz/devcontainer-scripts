import { describeReadFailure } from '../domain/read-direction'
import { fail, formatErrorLine, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'
import type { SpawnedFlow } from './unit-resolver'
import { createDeliveredContext } from './delivered-label'
import type { DeliveredContext } from './delivered-label'
import { describeMailFault, readOwedMailStrictly } from './mailbox'
import { readRecordsCommonDir } from './delegation-records'
import { listUnits, pickUnit, readUnitHost, noUnitHost } from './unit-host'
import type { UnitHost, UnitWorkspace } from './unit-host'
import { filterLiveUnits } from './live-units'
import { judgeState, readSpawnedFlows, readSpawnedState, resolveSpawnedBranch } from './unit-resolver'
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
 * Builds the `delivered` judgement's context from what spawn's cap read: the workspaces whose agent runs, unknown when the listing or the
 * count failed, so the host is never listed again per issue; a labelled issue's branch is read by the layer's resolver, spawn record first.
 * @param port - The engine calls.
 * @param capacity - The capacity, or why the host cannot be read.
 * @returns The context.
 */
export function createCapacityContext(port: EnginePort, capacity: Result<Capacity>): DeliveredContext {
  return createDeliveredContext(port, capacity.isOk ? capacity.value.live : capacity, issue => resolveSpawnedBranch(port, issue))
}

/**
 * Lists the spawned workspaces and counts those holding a slot, strictly: a failed or malformed host answer or an unreadable repository
 * leaves the listing or the count unknown, never empty. An issue whose own agent runs needs no count, since spawn reuses it.
 * @param port - The engine calls.
 * @param host - The session host.
 * @param issue - The issue spawn starts, if any.
 * @param isCountDeferred - Whether the caller counts the live units itself, with {@link countCapacity}, from op-1 answers it reads anyway.
 * @returns The capacity, or why the workspaces cannot be listed.
 */
export async function readCapacity(port: EnginePort, host: UnitHost, issue?: number, isCountDeferred = false): Promise<Result<Capacity>> {
  const hint = `; check with \`${host.describeList}\``
  const listed = await listUnits(port, host).then(succeed, (error: unknown) => fail(`${formatErrorLine(error)}${hint}`))
  if (!listed.isOk) return listed
  const picked = await settle((async () => issue === undefined ? undefined : pickUnit(listed.value, issue, host.describeClose))())
  if (!picked.isOk) return picked
  const own = picked.value
  const isOwnLive = !own ? succeed(false) : await host.state(port, own?.handle).then(state => succeed(state !== 'none'), (error: unknown) => fail(`${formatErrorLine(error)}${hint}`))
  if (!isOwnLive.isOk) return isOwnLive
  if (own && isOwnLive.value) return succeed({ workspaces: listed.value, live: succeed([own]), count: succeed({ running: [] }) })
  const live = await filterLiveUnits(port, host, listed.value)
  const count = !live.isOk ? live : isCountDeferred ? fail('the live units are not counted yet')
    : await countRunning(port, live.value).then(succeed, (error: unknown) => fail(`${formatErrorLine(error)}${hint}`))
  return succeed({ workspaces: listed.value, live, count })
}

/**
 * Counts the live units of a capacity read with its count deferred, from op-1 answers the caller holds for each of them.
 * @param port - The engine calls.
 * @param host - The session host.
 * @param capacity - The capacity, its count deferred.
 * @param flows - An op-1 answer for every live unit's issue, with `unit.identity`.
 * @returns The capacity with its count.
 */
export async function countCapacity(port: EnginePort, host: UnitHost, capacity: Result<Capacity>, flows: Map<number, SpawnedFlow>): Promise<Result<Capacity>> {
  if (!capacity.isOk || !capacity.value.live.isOk) return capacity
  const count = await countRunning(port, capacity.value.live.value, flows).then(succeed, (error: unknown) => fail(`${formatErrorLine(error)}; check with \`${host.describeList}\``))
  return succeed({ ...capacity.value, count })
}

/**
 * Judges whether spawn's cap lets an issue's unit start now: its own workspace whose agent runs is reused outside the cap; otherwise the
 * cap must have a free slot, and a listing or count that could not be made leaves it unknown.
 * @param capacity - What the host showed, or why it could not be read.
 * @param issue - The issue.
 * @param describeClose - How the host closes a unit, which names each one of a duplicate.
 * @returns The slot verdict.
 */
export function judgeSlot(capacity: Result<Capacity>, issue: number, describeClose: UnitHost['describeClose']): Slot {
  if (!capacity.isOk) return { kind: 'unknown', reason: capacity.error }
  const { workspaces, live, count } = capacity.value
  if (!live.isOk) return { kind: 'unknown', reason: live.error }
  if (!count.isOk) return { kind: 'unknown', reason: count.error }
  const picked = (() => {
    try {
      return succeed(pickUnit(workspaces, issue, describeClose))
    } catch (error) {
      return fail(formatErrorLine(error))
    }
  })()
  if (!picked.isOk) return { kind: 'unknown', reason: picked.error }
  const workspace = picked.value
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
    // read site: unit-capacity.gateReopen.state
    const state = await readSpawnedState(port, issue)
    if (!state.isOk) return fail(`running units unknown: ${state.error}${nothing}`)
    if (state.value !== 'finished' && state.value !== 'integrated') return work(held)
    const host = await readUnitHost(port)
    if (!host) return fail(`running units unknown: ${noUnitHost}${nothing}`)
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
 * @param live - Those whose agent runs.
 * @param known - An op-1 answer for each of them the caller already holds; without it, one list call of the core reads them.
 * @returns Those the cap counts.
 * @throws When the repository state or a mailbox the owed work depends on is unreadable; a unit whose state is unknown is counted and
 * named instead.
 */
async function countRunning(port: EnginePort, live: UnitWorkspace[], known?: Map<number, SpawnedFlow>): Promise<Count> {
  const common = await readRecordsCommonDir(port)
  // why: one list call of the core judges every live unit, so a record they share is read once.
  const flows = known ?? await readSpawnedFlows(port, live.map(({ issue }) => ({ issue })), ['unit.identity'])
  const judged = await Promise.all(live.map(async workspace => {
    // read site: unit-capacity.countRunning.state
    const state = judgeState(flows.get(workspace.issue)!.flow)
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
