import { isDecisionTicket, isIntegrationIssue } from '../domain/hierarchy'
import { isIntegratedChild } from '../domain/requirements'
import type { ChildUnit } from '../domain/step-states'
import type { GitState, Origin } from '../lib/git'
import { isLiveIssue, readAncestors, readBlockers, readChildren, readDescendants } from '../lib/hierarchy'
import type { HierarchyIssue, HierarchyNode } from '../lib/hierarchy'
import type { Read } from '../lib/read'
import { fail, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'
import { readBranchChildren } from './integration'
import { readMirrors } from './session-records'
import type { SessionMirror } from './session-records'
import { readGit } from './repository'
import { describeReadFailure } from '../domain/read-direction'
import type { RecordedBase } from './spawn-record'
import { readCollector, readDefaultBase, readIntegrationGap, readUnitState, resolveUnitBranch } from './unit-state'
import type { DefaultBase, UnitBranch } from './unit-state'

/** Resolves an issue's unit branch; a call that already resolved the scope's units answers from them. */
export type Resolver = (issue: number) => Promise<UnitBranch>

/** Where an issue lands: its holder's unit branch; held, at a branchless integration issue; or nowhere above it. */
export type Holder = { kind: 'holder'; issue: number; branch: string } | { kind: 'held'; issue: number } | { kind: 'none' }

/** The bases the current hierarchy allows a unit: a holder's branch alone, or with no holder the default branch and its blockers' branches. */
type AllowedBases = { kind: 'held'; issue: number } | { kind: 'bases'; bases: string[]; holder: { issue: number; branch: string } | null }

/** A unit whose origin is judged: its issues and branch, where its reflog proves it was cut from, and the base its spawn recorded. */
export interface OriginCase {
  issues: number[]
  branch: string
  origin: Origin
  defaultBranch: string
  /** The base the unit's spawn record holds, null for a unit spawn never started, as a branch the user cut by hand. */
  recorded: RecordedBase | null
  /** Whether the unit's PR into the default branch is judged, rather than a merge into a parent branch. */
  isPullRequest: boolean
  /** Resolves the unit branches the walk meets. */
  resolve: Resolver
}

/** What the hierarchy walk reads of a unit: its issues and branch, the default branch and the resolver. */
type HierarchyCase = Pick<OriginCase, 'issues' | 'branch' | 'defaultBranch' | 'resolve'>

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
 * Walks an issue's ancestor chain, nearest first, to its holder: the nearest ancestor with a unit branch. A branchless ancestor is skipped,
 * and so is one whose unit branch is the unit's own, as a group's declared parent is; the integration issue is never skipped.
 * @param port - The engine calls.
 * @param chain - The issue's complete ancestor chain, nearest first.
 * @param own - The unit's own branch, when it has one.
 * @param resolve - Resolves each ancestor's unit branch.
 * @returns The holder, held at a branchless integration issue, none, or why an ancestor's unit branch is unknown.
 */
export async function walkToHolder(port: EnginePort, chain: HierarchyIssue[], own?: string, resolve: Resolver = issue => resolveUnitBranch(port, issue)): Promise<Result<Holder>> {
  const [ancestor, ...above] = chain
  if (!ancestor) return succeed({ kind: 'none' })
  // read site: hierarchy.walkToHolder
  const resolved = await resolve(ancestor.number)
  if (resolved.kind === 'unknown') return fail(resolved.reason)
  if (resolved.kind === 'found' && resolved.value.branch !== own) return succeed({ kind: 'holder', issue: ancestor.number, branch: resolved.value.branch })
  if (resolved.kind === 'absent' && isIntegrationIssue(ancestor)) return succeed({ kind: 'held', issue: ancestor.number })
  return walkToHolder(port, above, own, resolve)
}

/**
 * Words the hold a branchless integration issue puts on the issues under it.
 * @param integration - The integration issue.
 * @returns The hold.
 */
export const describeHeld = (integration: number): string => `held: integration issue #${integration} has no unit branch`

/**
 * Words the remedy that puts a re-parented unit's issues back under the issue whose unit branch it was cut from, as spawn names it.
 * @param subject - The unit's issues, as `#a, #b`.
 * @param where - The branch it was cut from, null when unproven.
 * @param defaultBranch - The default branch, which no issue owns.
 * @returns `move #a back under #h`, or null when the branch's name tells no issue.
 */
const describeMoveBack = (subject: string, where: string | null, defaultBranch: string): string | null => {
  // why: spawn names a unit branch `<type>/<n>-<slug>` or `<n>-<slug>`, so only such a name tells which issue it was cut under.
  const owner = where && where !== defaultBranch ? where.match(/^(?:[a-z]+\/)?(\d+)-/)?.[1] : undefined
  return owner ? `move ${subject} back under #${owner}` : null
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
 * Words the unsettled descendants of a holder.
 * @param unsettled - The descendants.
 * @returns `#a (working), #b (no unit)`.
 */
export const describeUnsettled = (unsettled: Unsettled[]): string => unsettled.map(each => `#${each.issue} (${each.state})`).join(', ')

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
  const state = await readUnitState(port, issue, context.base, context.mirrors, { resolved })
  if (!state.isOk) return state
  // why: a child unit whose branch no name resolves still has a unit, so it is working until its own record says more.
  const none: UnsettledState = child.value ? 'working' : 'no unit'
  return succeed({ issue, state: state.value === 'working' ? 'working' : state.value === 'finished' ? 'finished' : state.value === 'none' ? none : 'not contained' })
}

/**
 * Judges whether a unit's origin is one the current hierarchy still allows, so a unit re-parented since its cut is never merged into the
 * wrong branch: with a holder, exactly the holder's branch; with none, the default branch or a blocker's unit branch or collector. A PR
 * into the default branch is refused only when the hierarchy now gives the unit a holder. A unit spawn never started, as a branch the user
 * cut by hand, is judged the same way. Every refusal names a remedy.
 * @param port - The engine calls.
 * @param unit - The unit, its origin and its recorded base.
 * @returns The refusal, null when the origin is allowed, or the read that failed.
 */
export async function judgeOrigin(port: EnginePort, unit: OriginCase): Promise<Result<string | null>> {
  const subject = `#${unit.issues.join(', #')}`
  const where = unit.origin.kind === 'branch' ? unit.origin.branch : unit.origin.kind === 'default' ? unit.defaultBranch : null
  const reflog = `\`git reflog show ${unit.branch} | tail -1\``
  const allowed = await readAllowedBases(port, unit)
  if (!allowed.isOk) return allowed
  if (allowed.value.kind === 'held') {
    return succeed(`${subject} is ${describeHeld(allowed.value.issue)}; create #${allowed.value.issue}'s integration branch, then bring the work onto it`)
  }
  const { bases, holder } = allowed.value
  const target = bases.join(' or ')
  if (unit.isPullRequest) {
    // why: a unit already cut from its holder's branch needs only its base retaken from that branch, which re-declaring does once no PR targets elsewhere.
    if (holder && where === holder.branch) {
      return succeed(`${subject}'s unit was cut from ${where}, the branch the hierarchy gives, but its base was taken from ${unit.defaultBranch}; `
        + `point its open PR, if any, at ${where} and call declare_flow again with the same flow and issues, so the unit's base is taken from ${where}`)
    }
    return succeed(holder ? `${subject}'s unit was cut from ${where ?? 'a base its reflog does not prove'}, but the hierarchy now gives ${holder.branch}; `
      + `${describeMoveBack(subject, where, unit.defaultBranch) ?? `take ${subject} out from under #${holder.issue}`}, or bring the work onto ${holder.branch}` : null)
  }
  if (!where) {
    return succeed(`${subject}'s unit has an unproven origin: the oldest entry of ${unit.branch}'s reflog (${reflog}) names no branch that exists, so where it may be merged is unknown; `
      + describeRecreate(bases))
  }
  if (!bases.includes(where)) {
    const back = describeMoveBack(subject, where, unit.defaultBranch)
    return succeed(`${subject}'s unit was cut from ${where}, but the hierarchy now gives ${target}; ${back ? `${back}, or ` : ''}bring the work onto ${target}`)
  }
  if (unit.recorded?.kind === 'cut' && unit.recorded.base !== where) {
    // why: work brought onto a recorded base the hierarchy no longer allows is refused in turn, so only a fresh spawn record ends the refusal.
    return succeed(`${subject}'s spawn record says its unit was cut from ${unit.recorded.base}, but its reflog (${reflog}) says ${where}; `
      + (bases.includes(unit.recorded.base) ? `bring the work onto ${unit.recorded.base}`
        : `${unit.recorded.base} is no base the hierarchy allows, so retire ${subject}'s unit and spawn it again, so its record names ${where}`))
  }
  return succeed(null)
}

/**
 * Words the remedy for a unit whose origin is unproven, naming the bases the current hierarchy allows it.
 * @param port - The engine calls.
 * @param unit - The unit.
 * @returns The remedy; when the bases cannot be read, one that names the branch the hierarchy gives without naming it.
 */
export async function describeUnprovenRemedy(port: EnginePort, unit: OriginCase): Promise<string> {
  const allowed = await readAllowedBases(port, unit)
  return allowed.isOk && allowed.value.kind === 'bases' ? describeRecreate(allowed.value.bases)
    : 'recreate the branch from the branch the hierarchy gives it, with an explicit start point, bring the work onto it and declare the flow there'
}

/**
 * Words how to recreate a branch from an allowed base, with the explicit start point a plain `git switch -c` leaves out.
 * @param bases - The allowed bases.
 * @returns The remedy.
 */
const describeRecreate = (bases: string[]): string =>
  `recreate the branch from ${bases.join(' or ')} with an explicit start point (\`git switch -c <new branch> ${bases[0] ?? ''}\`), bring the work onto it and declare the flow there`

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
 * Reads the bases the current hierarchy allows a unit, one set that each of its issues must agree on.
 * @param port - The engine calls.
 * @param unit - The unit: its issues, its branch, skipped as a group's declared parent's, the default branch and the resolver.
 * @returns The allowed bases, held, or the read that failed or the issues' disagreement.
 */
async function readAllowedBases(port: EnginePort, unit: HierarchyCase): Promise<Result<AllowedBases>> {
  const { issues, branch: own, defaultBranch, resolve } = unit
  const chains = await readAncestors(port.processes, issues)
  if (!chains.isOk) return chains
  const sets: { issue: number; allowed: AllowedBases }[] = []
  for (const issue of issues) {
    const chain = chains.value.get(issue) ?? []
    const holder = await walkToHolder(port, chain, own, resolve)
    if (!holder.isOk) return holder
    if (holder.value.kind === 'held') return succeed({ kind: 'held', issue: holder.value.issue })
    if (holder.value.kind === 'holder') {
      sets.push({ issue, allowed: { kind: 'bases', bases: [holder.value.branch], holder: { issue: holder.value.issue, branch: holder.value.branch } } })
      continue
    }
    const blockers = await readBlockers(port.processes, issue)
    if (!blockers.isOk) return blockers
    const ancestors = new Set(chain.map(ancestor => ancestor.number))
    const bases = new Set([defaultBranch])
    for (const blocker of blockers.value.filter(each => !ancestors.has(each.number))) {
      const found = await readBlockerBases(port, blocker.number, unit)
      if (!found.isOk) return found
      for (const base of found.value) bases.add(base)
    }
    sets.push({ issue, allowed: { kind: 'bases', bases: [...bases].sort(), holder: null } })
  }
  const named = sets.map(({ issue, allowed }) => ({ issue, text: allowed.kind === 'bases' ? allowed.bases.join(' or ') : '' }))
  const distinct = [...new Set(named.map(each => each.text))]
  if (distinct.length > 1) return fail(`the issues of the unit disagree on where it may land: ${named.map(each => `#${each.issue} gives ${each.text}`).join('; ')}`)
  return succeed(sets[0]?.allowed ?? { kind: 'bases', bases: [defaultBranch], holder: null })
}

/**
 * Reads the bases a blocker in any state gives a unit with no holder: its unit branch and the branch that collected it; for a branchless
 * container, its holder's branch.
 * @param port - The engine calls.
 * @param blocker - The blocker.
 * @param unit - The unit: its branch, the default branch and the resolver.
 * @returns The bases, or the read that failed.
 */
async function readBlockerBases(port: EnginePort, blocker: number, unit: HierarchyCase): Promise<Result<string[]>> {
  const { branch: own, defaultBranch, resolve } = unit
  // read site: hierarchy.readBlockerBases
  const resolved = await resolve(blocker)
  if (resolved.kind === 'unknown') return fail(resolved.reason)
  if (resolved.kind === 'found') {
    const collector = await readCollector(port, resolved.value.branch, defaultBranch, `refs/heads/${defaultBranch}`)
    if (collector && !collector.isReady) return fail(collector.reason)
    return succeed([resolved.value.branch, ...collector?.isReady ? [collector.parent] : []])
  }
  const children = await readChildren(port.processes, [blocker])
  if (!children.isOk) return children
  if (!(children.value.get(blocker) ?? []).some(isLiveIssue)) return succeed([])
  const chains = await readAncestors(port.processes, [blocker])
  if (!chains.isOk) return chains
  const holder = await walkToHolder(port, chains.value.get(blocker) ?? [], own, resolve)
  if (!holder.isOk) return holder
  return succeed(holder.value.kind === 'holder' ? [holder.value.branch] : [])
}

/**
 * Reads the facts a settlement judgement shares.
 * @param port - The engine calls.
 * @returns The default branch, the mirrors and the checkout, or the read that failed.
 */
export async function readSettleContext(port: EnginePort): Promise<Result<SettleContext>> {
  const base = await readDefaultBase(port)
  if (!base.isOk) return base
  // read site: hierarchy.readSettleContext
  const mirrors = await readMirrors(port)
  if (mirrors.kind === 'unreadable') return fail(describeReadFailure(mirrors.failure))
  const git = await readGit(port)
  if (git.kind !== 'found') return fail(git.kind === 'unreadable' ? describeReadFailure(git.failure) : 'the repository state is unreadable')
  return succeed({ base: base.value, mirrors, git: git.value, children: new Map(), resolve: issue => resolveUnitBranch(port, issue) })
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
