import { isOwnCoordinator } from './delegation'
import { describeEmptyScope } from '../domain/delegation'
import { fail, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { readOwnScope } from './delegation'
import type { EnginePort } from './engine-port'
import { createSharingPort } from './sharing-port'
import { readIssueStarts } from './issue-start'
import { describeDeliveredLabel, judgeIssueDelivered } from './delivered-label'
import { flattenTree } from '../domain/hierarchy'
import { readDescendants } from '../lib/hierarchy'
import { readCommonDir, recordsDirectory } from './delegation-records'
import { describeGates } from './gate-runner'
import { describeDeclaring, describeDefaultDeclarers, readDeclaringSession } from './unit-session'
import { countCapacity, createCapacityContext, describeRunning, judgeSlot, readCapacity } from './unit-capacity'
import { describeBase, readRecordedBase } from './spawn-record'
import { describeLevel, readSpawnOrigin } from './unit-level'
import { matchRead } from '../lib/read'
import { describeReadFailure } from '../domain/read-direction'
import type { RunningUnit, Slot } from './unit-capacity'
import { isAwaitingRestore, resolveUnitAddress } from './spawn-record'
import { hostReadCommands, noUnitHost, readUnitHost } from './unit-host'
import { judgeState, primeResolutions, readSpawnedFlows, resolveSpawnedBranch } from './unit-resolver'
import type { SpawnedBranch, SpawnedFlow } from './unit-resolver'
import { readDefaultBase } from './unit-state-pure'
import type { UnitState } from './unit-state-pure'
import type { WorkingAgreementMember, WorkingAgreementRead, WorkingAgreementSuccession } from '../../types'

/** One in-scope issue's line and whether spawn would start it now. */
interface PlanLine { issue: number; canStart: boolean; text: string }

/** An issue's unit as plan words it: its state, its succession as the core reads it, and whether a spawn started it. */
interface PlanView { state: Result<UnitState>; succession: WorkingAgreementRead<WorkingAgreementSuccession>; isSpawned: boolean }

/**
 * Lists, for each issue this coordinator delegates and each open live descendant of one, its native parent and that parent's unit branch, its open blockers with their unit states, its own unit state, and whether spawn would start it now and from where.
 * @param engine - The engine calls.
 * @returns The plan, issues spawn would start now first, each group in number order, then each merge gate's state; the same records and GitHub state give the same text; refused in a session no unit host holds.
 */
export async function composePlan(engine: EnginePort): Promise<Result<string>> {
  const common = await readCommonDir(engine)
  // why: within one call each shareable read is made once until a write, the role record's included.
  const port = common.kind === 'found' ? createSharingPort(engine, recordsDirectory(common.value), hostReadCommands) : engine
  if (!await isOwnCoordinator(port)) return fail('only a coordinator session plans delegated work — the user makes one with /flow coordinate')
  const host = await readUnitHost(engine)
  if (!host) return fail(noUnitHost)
  const scope = await readOwnScope(port)
  if (!scope?.issues.length) return succeed(describeEmptyScope(scope))
  // why: every line is judged against the default branch, so an unreadable root fails the whole plan, never a clean answer whose lines all read unknown.
  const base = await readDefaultBase(port)
  if (!base.isOk) return fail(base.error)
  // why: the live units are counted from plan's one op-1 call below, so the core reads no record twice.
  const deferred = await readCapacity(port, host, undefined, true)
  const context = createCapacityContext(port, deferred)
  const lines: PlanLine[] = []
  // why: a ticket under a delegated spec is delegated too, so the plan shows it with the scope issue that covers it.
  const trees = await Promise.all(scope.issues.map(issue => readDescendants(port.processes, issue)))
  const unread = trees.flatMap((tree, index) => tree.isOk ? [] : [{ issue: scope.issues[index] ?? 0, error: tree.error }])
  for (const { issue, error } of unread) lines.push({ issue, canStart: false, text: `#${issue}'s descendants are not listed: ${error}` })
  const listed = [...new Set([...scope.issues, ...trees.flatMap(tree => tree.isOk ? flattenTree(tree.value).filter(node => node.issue.state === 'OPEN').map(node => node.issue.number) : [])])]
  await primeResolutions(port, listed)
  const resolutions = new Map<number, SpawnedBranch>()
  // why: every start is asked in one call of the core, which then reads each record and the open PRs once for all of them.
  const starts = await readIssueStarts(port, listed.sort((a, b) => a - b).map(issue => ({ issue })), context)
  for (const [issue, start] of starts) resolutions.set(issue, await resolveSpawnedBranch(port, issue, start.isOk ? { title: start.value.title } : {}))
  const blockers = [...new Set([...starts.values()].flatMap(start => start.isOk ? start.value.blockers : []))].filter(issue => !starts.has(issue))
  const live = deferred.isOk && deferred.value.live.isOk ? deferred.value.live.value.map(each => each.issue) : []
  const others = [...new Set([...blockers, ...live])].filter(issue => !starts.has(issue))
  // read site: plan.composePlan.state
  // why: one list call of the core reads every line's state and succession, every blocker's state and the declaring sessions, each record once on the core's side.
  const flows = await readSpawnedFlows(port, [...listed.map(issue => ({ issue, resolved: resolutions.get(issue)! })), ...others.map(issue => ({ issue }))],
    ['unit.identity', 'unit.succession', 'declarers'])
  const capacity = await countCapacity(port, host, deferred, flows)
  const stateOf = (issue: number): Result<UnitState> => judgeState(flows.get(issue)!.flow)
  for (const issue of listed) {
    const start = starts.get(issue)!
    const view = toPlanView(flows.get(issue)!)
    // why: the mirrors every line's succession comes from cannot be read, so no line can be told, as when they were read once for the plan.
    if (view.succession.kind === 'unreadable' && view.succession.isShared) return fail(`no plan: ${view.succession.why}`)
    const ownRead = view.state
    const own = describeState(ownRead)
    if (!start.isOk) {
      lines.push({ issue, canStart: false, text: `#${issue} · unit ${own} · ${start.error}` })
      continue
    }
    const { title, isOpen, labels, blockers, conflicts, parent, parentBranch, base: from } = start.value
    const ofParent = parent === undefined ? '' : ` · parent #${parent} (${parentBranch?.isOk ? `unit branch ${parentBranch.value}` : parentBranch?.error ?? 'no unit branch'})`
    const blocked = blockers.length ? (await Promise.all(blockers.map(async blocker => `#${blocker} (${conflicts.get(blocker) ?? describeState(stateOf(blocker))})`))).join(', ') : 'none'
    // read site: plan.composePlan.declaring
    const declaring = matchRead(await readDeclaringSession(port, issue, flows.declarers), { found: session => describeDeclaring(issue, session), absent: () => null,
      unreadable: failure => `${failure.what} unreadable (${failure.check})` })
    // read site: plan.composePlan.retiring
    const address = await resolveUnitAddress(port, issue)
    // why: a marked unit is its retirement's to finish, whatever its branch shows, deleted included, so spawn refuses it until then; an unread mark may be one.
    const retiring = address.kind === 'retiring' ? `retirement ${address.stamp} unfinished: spawn ${issue} refuses it and lists what is left to finish by hand`
      : address.kind === 'unreadable' ? `whether a retirement marks its unit is unknown (${describeReadFailure(address.failure)}), so spawn starts nothing until it is read` : null
    const delivered = describeDeliveredLabel(issue, await judgeIssueDelivered(context, issue, isOpen, labels))
    const slot = judgeSlot(capacity, issue, host.describeClose)
    const isNone = ownRead.isOk && ownRead.value === 'none'
    // why: spawn's own check, so the two never disagree on a unit the host lists and has yet to restore.
    const restoring = slot.kind === 'reuse' && await isAwaitingRestore(port, issue)
      ? 'its session is busy or unavailable, as while the unit host restores it: spawn starts nothing until it is back' : null
    const verdict = delivered ?? retiring ?? declaring ?? restoring ?? (!ownRead.isOk ? 'spawn starts nothing until its unit branch is known' : !isNone ? describeOwnUnit(slot) : !from.isReady ? from.reason : describeStart(from.parent, slot))
    // read site: plan.composePlan.origin
    const level = matchRead(await readSpawnOrigin(port, [issue]), { found: start => ` · ${describeLevel(start.level)}`, absent: () => '',
      unreadable: failure => ` · ${failure.what} unreadable (${failure.check})` })
    const recorded = await readRecordedBase(port, issue)
    // read site: plan.composePlan.branch
    const branch = recorded && recorded.kind !== 'cut' ? await resolveSpawnedBranch(port, issue, { title }) : null
    const unresolved = branch?.kind === 'unknown' ? ` (${branch.reason})` : ''
    // why: a unit spawn never started has no spawn record to name its branch, which its declaration may give any name.
    const declared = recorded ? null : await resolveSpawnedBranch(port, issue, { title })
    const declaredOn = declared?.kind === 'found' && declared.value.how === 'declared' ? ` · declared on ${declared.value.branch}` : ''
    const runsOn = `${level}${recorded ? ` · ${describeBase(recorded, branch?.kind === 'found' ? branch.value.branch : undefined)}${unresolved}` : declaredOn}`
    lines.push({ issue, canStart: !delivered && !retiring && !declaring && !restoring && isNone && from.isReady && (slot.kind === 'reuse' || slot.kind === 'free'),
      text: `#${issue} ${title} · unit ${own}${runsOn}${ofParent} · blocked by ${blocked} · ${verdict}${describeHandoffs(view, issue)}${await describeDefaultDeclarers(port, issue, flows.declarers)}` })
  }
  const gates = await describeGates(port)
  return succeed([...lines.filter(line => line.canStart), ...lines.filter(line => !line.canStart)].map(line => line.text).concat(gates ? [gates] : []).join('\n'))
}

/**
 * Words a unit's state for the plan, an unknown one with its reason.
 * @param state - The state, or why it is unknown.
 * @returns The phrase.
 */
function describeState(state: Result<UnitState>): string {
  return state.isOk ? state.value : `unknown (${state.error})`
}

/**
 * Words the failed handoffs plan shows for a unit: its succession head's, or a spawned unit's named unknown succession in its place, then
 * each failure of a session outside its lifetime, by session; never one picked by a mirror's age.
 * @param view - The unit's state and succession.
 * @param issue - The unit's issue.
 * @returns The suffix, or an empty text when nothing failed.
 */
function describeHandoffs(view: PlanView, issue: number): string {
  // why: an unreadable succession of one unit leaves every other line told, so it is named on its own line only, unless its state names it.
  if (view.succession.kind === 'unreadable') return view.state.isOk ? ` · succession unreadable (${view.succession.why})` : ''
  const succession = view.succession.kind === 'found' ? view.succession.value : null
  if (!succession) return ''
  // why: a branch no spawn record names already carries an unknown succession in its state, so only a spawned unit's line adds it.
  const head = succession.head ? describeFailure(succession.head, ' · handoff failed: ')
    : succession.kind === 'invalid' && view.isSpawned ? ` · succession unknown (${succession.reason ?? ''})` : ''
  // why: outside the lifetime is proven only against known members, so a lifetime that is itself unknown names no outside session.
  const outside = succession.outside.map(member => describeFailure(member, ` · handoff failed in ${member.id}, outside #${issue}'s lifetime: `)).join('')
  return `${head}${outside}`
}

/**
 * Words an issue's op-1 answer as plan reads it.
 * @param read - The issue's resolution and answer.
 * @returns The state, the succession and whether a spawn started the unit.
 */
function toPlanView({ resolved, flow }: SpawnedFlow): PlanView {
  return { state: judgeState(flow), succession: flow['unit.succession'] ?? { kind: 'absent' },
    isSpawned: resolved.kind === 'found' && (resolved.value.isSpawned || !!resolved.value.session) }
}

/**
 * Words a session's failed handoff by the first clause of its reason that names what failed, whole for an API error, whose reason says
 * whether it is retried; the pane and the notice carry the rest.
 * @param member - The session, as op 1 reads it.
 * @param lead - The text the clause follows.
 * @returns The clause after its lead, or an empty text when the session shows no failure.
 */
function describeFailure(member: WorkingAgreementMember, lead: string): string {
  const { handoff } = member
  // why: a carry-over still under way holds a failed row only until its rebind finishes, so it is no failure yet.
  if (handoff?.state !== 'failed' || member.isCarrying) return ''
  // why: an API error's reason says in its later clause whether automatic handoffs go on, which the coordinator acts on.
  if (handoff.apiError) return `${lead}${handoff.reason}`
  // why: a rebind's reason opens with what the carry-over did, so its next clause is the one that names what failed.
  const clauses = handoff.reason.split('; ')
  const named = clauses[0]?.startsWith('cleared and carried ') && clauses[1] ? clauses[1] : clauses[0]
  return `${lead}${named}`
}

/**
 * Words what the cap showed for an issue that has its unit: spawn reuses it while its agent runs, else resumes its session in a free slot.
 * @param slot - The slot verdict.
 * @returns The verdict, an observation that spawn checks again under its lock.
 */
function describeOwnUnit(slot: Slot): string {
  if (slot.kind === 'unknown') return `has its unit; whether spawn can reuse it now is unknown: ${slot.reason}`
  if (slot.kind === 'reuse') return 'has its unit: spawn reuses it (its agent runs)'
  const where = slot.workspace ? 'its workspace open with no agent' : 'its workspace closed'
  return slot.kind === 'full' ? `has its unit, ${where}: waits for a free slot (${describeCount(slot)})` : `has its unit, ${where}: spawn resumes it (${describeCount(slot)})`
}

/**
 * Words what the cap showed for an issue spawn would start from a base.
 * @param from - The branch spawn would cut the unit from.
 * @param slot - The slot verdict.
 * @returns The verdict, an observation that spawn checks again under its lock.
 */
function describeStart(from: string, slot: Slot): string {
  if (slot.kind === 'unknown') return `would start from ${from}, but running units unknown: ${slot.reason}`
  if (slot.kind === 'full') return `waits for a free slot (${describeCount(slot)})`
  return `can start now from ${from} (${slot.kind === 'reuse' ? 'its agent runs' : describeCount(slot)})`
}

/**
 * Words the running units the cap counted.
 * @param slot - A counted slot verdict.
 * @param slot.running - The units holding a slot.
 * @param slot.limit - The cap.
 * @returns The count.
 */
function describeCount({ running, limit }: { running: RunningUnit[]; limit: number }): string {
  const unknown = running.filter(workspace => workspace.unknown).map(describeRunning)
  return `${running.length}/${limit} units running${unknown.length ? `, ${unknown.join(', ')}` : ''}; spawn rechecks under its lock`
}
