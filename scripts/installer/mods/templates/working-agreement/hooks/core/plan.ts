import { isCoordinatorSession } from '../domain/coordinator'
import { describeEmptyScope } from '../domain/delegation'
import { fail, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { readOwnScope } from './delegation'
import type { EnginePort } from './engine-port'
import { createReadPort } from './read-port'
import { readIssueStart } from './issue-start'
import { describeDeliveredLabel, judgeIssueDelivered } from './delivered-label'
import { flattenTree } from '../domain/hierarchy'
import { readDescendants } from '../lib/hierarchy'
import { readMirrors, readSession } from './session-records'
import { readCommonDir, recordsPath } from './record-paths'
import type { SessionMirror } from './session-records'
import { describeGates } from './gate-runner'
import { describeDeclaring, readDeclaringSession } from './unit-session'
import { createCapacityContext, describeRunning, judgeSlot, readPlanCapacity } from './unit-capacity'
import { describeBase, readRecordedBase } from './spawn-record'
import { describeLevel, readSpawnOrigin } from './unit-level'
import { matchRead } from '../lib/read'
import { describeReadFailure } from '../domain/read-direction'
import type { RunningUnit, Slot } from './unit-capacity'
import { resolveUnitAddress } from './spawn-record'
import { readDefaultBase, readUnitState, readUnitView, resolveUnitBranch } from './unit-state'
import type { UnitState, UnitView } from './unit-state'
import { listOutside } from './succession'
import type { SessionRecord } from '../domain/records'

/** One in-scope issue's line and whether spawn would start it now. */
interface PlanLine { issue: number; canStart: boolean; text: string }

/**
 * Lists, for each issue this coordinator delegates and each open live descendant of one, its native parent and that parent's unit branch, its open blockers with their unit states, its own unit state, and whether spawn would start it now and from where.
 * @param engine - The engine calls.
 * @returns The plan, issues spawn would start now first, each group in number order, then each merge gate's state; the same records and GitHub state give the same text.
 */
export async function composePlan(engine: EnginePort): Promise<Result<string>> {
  if (!isCoordinatorSession(await readSession(engine))) return fail('only a coordinator session plans delegated work — the user makes one with /flow coordinate')
  const common = await readCommonDir(engine)
  // why: within one call each shareable read is made once until a write; the session's seed above ran on the original port first.
  const port = common.kind === 'found' ? createReadPort(engine, false, { records: recordsPath(common.value) }) : engine
  const scope = await readOwnScope(port)
  if (!scope?.issues.length) return succeed(describeEmptyScope(scope))
  const defaultBase = await readDefaultBase(port)
  if (!defaultBase.isOk) return fail(defaultBase.error)
  const base = defaultBase.value
  // read site: plan.composePlan.mirrors
  const read = await readMirrors(port)
  if (read.kind === 'unreadable') return fail(`no plan: ${describeReadFailure(read.failure)}`)
  const mirrors = read.kind === 'found' ? read.value : []
  const capacity = await readPlanCapacity(port)
  const workspaces = capacity.isOk ? capacity.value.workspaces : undefined
  const context = createCapacityContext(port, capacity)
  const states = new Map<number, Promise<Result<UnitState>>>()
  // read site: plan.composePlan.state
  const stateOf = (issue: number, title?: string): Promise<Result<UnitState>> => {
    const known = states.get(issue) ?? readUnitState(port, issue, base, read, { workspaces, ...title === undefined ? {} : { title } })
    states.set(issue, known)
    return known
  }
  // why: an issue's own line reads its state and its succession from one resolution, and its blockers then reuse that state.
  const viewOf = (issue: number, title?: string): Promise<UnitView> => {
    const view = readUnitView(port, issue, base, read, { workspaces, ...title === undefined ? {} : { title } })
    if (!states.has(issue)) states.set(issue, view.then(each => each.state))
    return view
  }
  const lines: PlanLine[] = []
  // why: a ticket under a delegated spec is delegated too, so the plan shows it with the scope issue that covers it.
  const trees = await Promise.all(scope.issues.map(issue => readDescendants(port.processes, issue)))
  const unread = trees.flatMap((tree, index) => tree.isOk ? [] : [{ issue: scope.issues[index] ?? 0, error: tree.error }])
  for (const { issue, error } of unread) lines.push({ issue, canStart: false, text: `#${issue}'s descendants are not listed: ${error}` })
  const listed = [...new Set([...scope.issues, ...trees.flatMap(tree => tree.isOk ? flattenTree(tree.value).filter(node => node.issue.state === 'OPEN').map(node => node.issue.number) : [])])]
  for (const issue of listed.sort((a, b) => a - b)) {
    const start = await readIssueStart(port, issue, context)
    const view = await viewOf(issue, start.isOk ? start.value.title : undefined)
    const ownRead = view.state
    const own = describeState(ownRead)
    if (!start.isOk) {
      lines.push({ issue, canStart: false, text: `#${issue} · unit ${own} · ${start.error}` })
      continue
    }
    const { title, isOpen, labels, blockers, conflicts, parent, parentBranch, base: from } = start.value
    const ofParent = parent === undefined ? '' : ` · parent #${parent} (${parentBranch?.isOk ? `unit branch ${parentBranch.value}` : parentBranch?.error ?? 'no unit branch'})`
    const blocked = blockers.length ? (await Promise.all(blockers.map(async blocker => `#${blocker} (${conflicts.get(blocker) ?? describeState(await stateOf(blocker))})`))).join(', ') : 'none'
    // read site: plan.composePlan.declaring
    const declaring = matchRead(await readDeclaringSession(port, issue), { found: session => describeDeclaring(issue, session), absent: () => null,
      unreadable: failure => `${failure.what} unreadable (${failure.check})` })
    // read site: plan.composePlan.retiring
    const address = await resolveUnitAddress(port, issue)
    // why: a marked unit is its retirement's to finish, whatever its branch shows, deleted included, so spawn refuses it until then; an unread mark may be one.
    const retiring = address.kind === 'retiring' ? `retirement ${address.stamp} unfinished: spawn ${issue} refuses it and lists what is left to finish by hand`
      : address.kind === 'unreadable' ? `whether a retirement marks its unit is unknown (${describeReadFailure(address.failure)}), so spawn starts nothing until it is read` : null
    const delivered = describeDeliveredLabel(issue, await judgeIssueDelivered(context, issue, isOpen, labels))
    const slot = judgeSlot(capacity, issue)
    const isNone = ownRead.isOk && ownRead.value === 'none'
    const verdict = delivered ?? retiring ?? declaring ?? (!ownRead.isOk ? 'spawn starts nothing until its unit branch is known' : !isNone ? describeOwnUnit(slot) : !from.isReady ? from.reason : describeStart(from.parent, slot))
    // read site: plan.composePlan.origin
    const level = matchRead(await readSpawnOrigin(port, [issue]), { found: start => ` · ${describeLevel(start.level)}`, absent: () => '',
      unreadable: failure => ` · ${failure.what} unreadable (${failure.check})` })
    const recorded = await readRecordedBase(port, issue)
    // read site: plan.composePlan.branch
    const branch = recorded && recorded.kind !== 'cut' ? await resolveUnitBranch(port, issue, { workspaces, title }) : null
    const unresolved = branch?.kind === 'unknown' ? ` (${branch.reason})` : ''
    const runsOn = `${level}${recorded ? ` · ${describeBase(recorded, branch?.kind === 'found' ? branch.value.branch : undefined)}${unresolved}` : ''}`
    lines.push({ issue, canStart: !delivered && !retiring && !declaring && isNone && from.isReady && (slot.kind === 'reuse' || slot.kind === 'free'),
      text: `#${issue} ${title} · unit ${own}${runsOn}${ofParent} · blocked by ${blocked} · ${verdict}${describeHandoffs(view, mirrors, issue)}` })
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
 * @param mirrors - Every session mirror.
 * @param issue - The unit's issue.
 * @returns The suffix, or an empty text when nothing failed.
 */
function describeHandoffs(view: UnitView, mirrors: SessionMirror[], issue: number): string {
  const succession = view.succession?.isOk ? view.succession.value : null
  if (!succession) return ''
  // why: a branch no spawn record names already carries an unknown succession in its state, so only a spawned unit's line adds it.
  const head = succession.kind === 'valid' ? describeFailure(succession.head.session, ' · handoff failed: ')
    : succession.kind === 'invalid' && view.isSpawned ? ` · succession unknown (${succession.reason})` : ''
  // why: outside the lifetime is proven only against known members, so a lifetime that is itself unknown names no outside session.
  const outside = succession.members ? listOutside(mirrors, issue, succession.members)
    .map(mirror => describeFailure(mirror.session, ` · handoff failed in ${mirror.session.sessionId}, outside #${issue}'s lifetime: `)).join('') : ''
  return `${head}${outside}`
}

/**
 * Words a session's failed handoff by the first clause of its reason that names what failed, whole for an API error, whose reason says
 * whether it is retried; the pane and the notice carry the rest.
 * @param session - The session.
 * @param lead - The text the clause follows.
 * @returns The clause after its lead, or an empty text when the session shows no failure.
 */
function describeFailure(session: SessionRecord, lead: string): string {
  const { handoff } = session
  // why: a carry-over still under way holds a failed row only until its rebind finishes, so it is no failure yet.
  if (handoff?.state !== 'failed' || session.handoffNotice?.kind === 'pending') return ''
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
