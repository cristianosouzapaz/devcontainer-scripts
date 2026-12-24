import { isDecisionTicket } from '../domain/hierarchy'
import { isIntegratedChild } from '../domain/requirements'
import type { ChildUnit } from '../domain/step-states'
import type { GitState } from '../lib/git'
import { readDescendants } from '../lib/hierarchy'
import type { HierarchyNode } from '../lib/hierarchy'
import type { Read } from '../lib/read'
import { fail, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'
import { readAllowedBases } from './hierarchy-pure'
import type { HierarchyCase, Resolver } from './hierarchy-pure'
import { readBranchChildren } from './integration'
import { readMirrors } from './session-records'
import type { SessionMirror } from './session-records'
import { readGit } from './repository-pure'
import { describeReadFailure } from '../domain/read-direction'
import { readIntegrationGap, readUnitState } from './unit-state'
import { readDefaultBase } from './unit-state-pure'
import type { DefaultBase } from './unit-state-pure'

/** Why a descendant that lands in a branch is not settled there. */
type UnsettledState = 'no unit' | 'working' | 'finished' | 'not contained' | 'deleted-unmerged' | 'unknown-end' | 'open decision ticket'

/** A descendant not settled where it lands, with why. */
export interface Unsettled { issue: number; state: UnsettledState }

/** What a settlement judgement reads once and shares: the default branch, the mirrors, the checkout, and each branch's child units. */
export interface SettleContext {
  base: DefaultBase
  mirrors: Read<SessionMirror[]>
  git: GitState
  /** Whether a deleted-unmerged or unknown-end child counts as settled, as at a PR step whose required Closes lines settle it. */
  isClosedByPullRequest?: boolean
  /** The child units of each branch read so far, shared by every judgement made with this context. */
  children: Map<string, Promise<Result<ChildUnit[]>>>
  /** Resolves the unit branches the judgement meets. */
  resolve: Resolver
}

/**
 * Lists the descendants that land in a branch and are not settled there: an open, live leaf with no unit, an open decision ticket, a unit
 * not integrated into the branch, or one integrated whose own descendants are not settled in its branch. A closed descendant is settled,
 * and a branchless container counts only through its own descendants.
 * @param port - The engine calls.
 * @param forest - The descendants, as trees.
 * @param branch - The branch they land in.
 * @param context - The facts the judgement shares.
 * @returns The unsettled descendants in tree order, or the read that failed.
 */
export async function listUnsettled(port: EnginePort, forest: HierarchyNode[], branch: string, context: SettleContext): Promise<Result<Unsettled[]>> {
  const found: Unsettled[] = []
  for (const node of forest) {
    const judged = await judgeNode(port, node, branch, context)
    if (!judged.isOk) return judged
    found.push(...judged.value)
  }
  return succeed(found)
}

/**
 * Judges one descendant and those under it.
 * @param port - The engine calls.
 * @param node - The descendant's tree.
 * @param branch - The branch it lands in.
 * @param context - The facts the judgement shares.
 * @returns The unsettled issues of the tree, or the read that failed.
 */
async function judgeNode(port: EnginePort, node: HierarchyNode, branch: string, context: SettleContext): Promise<Result<Unsettled[]>> {
  const { issue } = node
  // why: closing an issue settles that issue alone; its live descendants still land somewhere and are judged there.
  const isClosed = issue.state === 'CLOSED'
  if (isClosed && !node.children.length) return succeed([])
  // why: a child unit of the branch that holds the issue decides by its own slice end, whatever its branch is named or whether it still exists.
  const recorded = await readChildUnit(port, issue.number, branch, context)
  if (!recorded.isOk) return recorded
  if (recorded.value) {
    const settled = isClosed ? null : judgeChildUnit(recorded.value, context)
    const judged = settled === 'working' ? await judgeIntegrated(port, issue.number, branch, context) : succeed(settled ? { issue: issue.number, state: settled } : null)
    if (!judged.isOk) return judged
    if (judged.value) return succeed([judged.value])
    return node.children.length ? listUnsettled(port, node.children, recorded.value.identity.branch, context) : succeed([])
  }
  // read site: hierarchy.judgeNode
  const resolved = await context.resolve(issue.number)
  if (resolved.kind === 'unknown') return fail(resolved.reason)
  if (resolved.kind === 'absent') {
    const below = await listUnsettled(port, node.children, branch, context)
    if (!below.isOk || isClosed) return below
    // why: an open decision ticket is unresolved work whatever sits under it, so its children never make it a container.
    if (isDecisionTicket(issue)) return succeed([{ issue: issue.number, state: 'open decision ticket' }, ...below.value])
    return node.children.length ? below : succeed([{ issue: issue.number, state: 'no unit' }])
  }
  const own = resolved.value.branch
  if (own === branch) return listUnsettled(port, node.children, branch, context)
  const integrated = isClosed ? succeed(null) : await judgeIntegrated(port, issue.number, branch, context)
  if (!integrated.isOk) return integrated
  if (integrated.value) return succeed([integrated.value])
  // why: a unit integrated into the branch still brings in only what had settled in its own branch, so its descendants are judged there.
  return listUnsettled(port, node.children, own, context)
}

/**
 * Judges whether a unit's work is integrated into a branch: by the branch's child unit that holds the issue, whose live or observed slice
 * end decides, a deleted branch included; else, for a unit not cut from the branch, by its state and the branch holding its tip.
 * @param port - The engine calls.
 * @param issue - The unit's issue.
 * @param branch - The branch it lands in.
 * @param context - The facts the judgement shares.
 * @returns Null when integrated, else why not; or the read that failed.
 */
async function judgeIntegrated(port: EnginePort, issue: number, branch: string, context: SettleContext): Promise<Result<Unsettled | null>> {
  const child = await readChildUnit(port, issue, branch, context)
  if (!child.isOk) return child
  if (child.value) {
    const settled = judgeChildUnit(child.value, context)
    if (!settled || settled !== 'working') return succeed(settled ? { issue, state: settled } : null)
  }
  const resolved = await context.resolve(issue)
  // read site: hierarchy.judgeIntegrated
  const gap = await readIntegrationGap(port, issue, branch, context.base, context.mirrors, resolved)
  if (gap === null) return succeed(null)
  const state = await readUnitState(port, issue, context.base, context.mirrors, resolved)
  if (!state.isOk) return state
  // why: a child unit whose branch no name resolves still has a unit, so it is working until its own record says more.
  const none: UnsettledState = child.value ? 'working' : 'no unit'
  return succeed({ issue, state: state.value === 'working' ? 'working' : state.value === 'finished' ? 'finished' : state.value === 'none' ? none : 'not contained' })
}

/**
 * Reads the branch of the holder the current hierarchy gives a unit, the one branch a declaration moves a default base to.
 * @param port - The engine calls.
 * @param unit - The unit: its issues, its branch, the default branch and the resolver.
 * @returns The holder's branch, null when the hierarchy gives none or holds the unit, or the read that failed.
 */
export async function readHolderBranch(port: EnginePort, unit: HierarchyCase): Promise<Result<string | null>> {
  const allowed = await readAllowedBases(port, unit)
  if (!allowed.isOk) return allowed
  return succeed(allowed.value.kind === 'bases' ? allowed.value.holder?.branch ?? null : null)
}

/**
 * Reads the facts a settlement judgement shares.
 * @param port - The engine calls.
 * @param resolve - The caller's own resolver of the unit branches the judgement meets.
 * @returns The default branch, the mirrors and the checkout, or the read that failed.
 */
export async function readSettleContext(port: EnginePort, resolve: Resolver): Promise<Result<SettleContext>> {
  const base = await readDefaultBase(port)
  if (!base.isOk) return base
  // read site: hierarchy.readSettleContext
  const mirrors = await readMirrors(port)
  if (mirrors.kind === 'unreadable') return fail(describeReadFailure(mirrors.failure))
  const git = await readGit(port)
  if (git.kind !== 'found') return fail(git.kind === 'unreadable' ? describeReadFailure(git.failure) : 'the repository state is unreadable')
  return succeed({ base: base.value, mirrors, git: git.value, children: new Map(), resolve })
}

/**
 * Lists the descendants of a holder's issues that land in its branch and are not settled there, as the holder's own Close out and its
 * upward merge judge them before it is integrated.
 * @param port - The engine calls.
 * @param issues - The holder's declared issues.
 * @param branch - The holder's unit branch.
 * @param context - The facts the judgement shares.
 * @returns The unsettled descendants, or the read that failed.
 */
export async function listUnsettledUnder(port: EnginePort, issues: number[], branch: string, context: SettleContext): Promise<Result<Unsettled[]>> {
  const found: Unsettled[] = []
  for (const issue of issues) {
    const forest = await readDescendants(port.processes, issue)
    if (!forest.isOk) return forest
    const unsettled = await listUnsettled(port, forest.value, branch, context)
    if (!unsettled.isOk) return unsettled
    found.push(...unsettled.value.filter(each => !issues.includes(each.issue) && !found.some(seen => seen.issue === each.issue)))
  }
  return succeed(found)
}

/**
 * Finds the child unit of a branch that holds an issue, reading the branch's child units once per judgement.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @param branch - The branch.
 * @param context - The facts the judgement shares.
 * @returns The child unit, null for none, or the read that failed.
 */
async function readChildUnit(port: EnginePort, issue: number, branch: string, context: SettleContext): Promise<Result<ChildUnit | null>> {
  const children = context.children.get(branch) ?? readBranchChildren(port, branch, context.git)
  context.children.set(branch, children)
  const read = await children
  if (!read.isOk) return fail(`the child units of ${branch} are unreadable: ${read.error}`)
  return succeed(read.value.find(each => each.identity.issues.includes(issue)) ?? null)
}

/**
 * Judges a child unit by its integration into its parent branch.
 * @param child - The child unit.
 * @param context - The facts the judgement shares.
 * @returns Null when settled, else why not: a pending child is working until its own state says more.
 */
function judgeChildUnit(child: ChildUnit, context: SettleContext): UnsettledState | null {
  if (isIntegratedChild(child) || child.state === 'concluded') return null
  if (child.state === 'deleted-unmerged' || child.state === 'unknown-end') return context.isClosedByPullRequest ? null : child.state
  return 'working'
}
