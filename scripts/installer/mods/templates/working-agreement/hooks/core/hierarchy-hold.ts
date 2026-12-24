import { flattenTree, isDecisionTicket, isIntegrationIssue } from '../domain/hierarchy'
import type { Identity, Session } from '../domain/records'
import type { GitState } from '../lib/git'
import { readOrigin, readReflog } from '../lib/git'
import { listPullRequests } from '../lib/github'
import { readAncestors, readDescendants } from '../lib/hierarchy'
import type { HierarchyIssue, HierarchyNode } from '../lib/hierarchy'
import { fail, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { readUnit } from './branch-units'
import type { EnginePort } from './engine-port'
import { listUnsettledUnder, readSettleContext } from './hierarchy'
import { describeUnsettled, judgeOrigin } from './hierarchy-pure'
import { sessionMemory } from './session-memory'
import { resolveUnitBranch } from './unit-state'

/** What a unit's PR into the default branch must close beyond its declared issues and children, and the last-PR wait, null for none. */
export interface ClosingFacts { extra: number[]; wait: string | null }

/** A unit's own open PR into the default branch, when it has one, and the default branch's name. */
interface OwnPullRequest { ownPullRequest: number | undefined; defaultBranch: string }

/** An unfinished descendant in flight: its open PR into the default branch. */
interface InFlight { issue: number; pullRequest: number }

/** How a unit's hold is judged: as a child unit's merge or a PR, and whether its branch is gone, its merge already made. */
export interface HoldKind { isChild: boolean; isBranchGone: boolean }

/**
 * Reads what holds a unit's Close out by the issue hierarchy: a merge target or a PR the current hierarchy no longer allows, or a descendant
 * that lands in the unit's branch and is not settled there; a cache-only observation shows the hold last read and reads nothing.
 * @param port - The engine calls.
 * @param session - The unit's session, with its declared issues.
 * @param git - The checkout.
 * @param kind - Whether the unit is a child unit, which a merge into its parent closes out, rather than a PR into the default branch, and
 * whether its branch is gone.
 * @returns The hold, worded for the step's fact, or undefined when nothing holds the unit.
 */
export async function readHierarchyHold(port: EnginePort, session: Session, git: GitState, kind: HoldKind): Promise<string | undefined> {
  const branch = session.unit?.branch
  if (!branch) return undefined
  if (port.isGithubCacheOnly) return sessionMemory.hierarchyHolds.get(branch) || undefined
  const hold = await judgeHold(port, session, branch, git, kind)
  sessionMemory.hierarchyHolds.set(branch, hold ?? '')
  return hold
}

/**
 * Judges the hold, failing closed: a read that fails holds the unit, naming the read.
 * @param port - The engine calls.
 * @param session - The unit's session, with its declared issues.
 * @param branch - The unit branch.
 * @param git - The checkout.
 * @param kind - Whether the unit is a child unit, and whether its branch is gone.
 * @returns The hold, or undefined.
 */
async function judgeHold(port: EnginePort, session: Session, branch: string, git: GitState, kind: HoldKind): Promise<string | undefined> {
  const { issues } = session
  const { isChild, isBranchGone } = kind
  // why: a branch that is gone was already merged where its observed end says, so no origin is left to guard; its descendants still are.
  const guarded = isBranchGone || !session.unit ? undefined : await judgeHoldOrigin(port, issues, session.unit, git, isChild)
  if (guarded) return guarded
  const context = await readSettleContext(port, issue => resolveUnitBranch(port, issue))
  if (!context.isOk) return `whether ${branch}'s descendants are settled in it is unknown: ${context.error}`
  const unsettled = await listUnsettledUnder(port, issues, branch, { ...context.value, isClosedByPullRequest: !isChild })
  if (!unsettled.isOk) return `whether ${branch}'s descendants are settled in it is unknown: ${unsettled.error}`
  return unsettled.value.length ? `${branch} holds descendants not settled in it: ${describeUnsettled(unsettled.value)}` : undefined
}

/**
 * Judges whether the current hierarchy still allows the unit's merge target or PR, by where its reflog proves it was cut from.
 * @param port - The engine calls.
 * @param issues - The unit's declared issues.
 * @param identity - The unit's identity, whose branch is judged and whose declaration names its base branch.
 * @param git - The checkout.
 * @param isChild - Whether the unit is a child unit.
 * @returns The hold, or undefined when the origin is allowed.
 */
async function judgeHoldOrigin(port: EnginePort, issues: number[], identity: Identity, git: GitState, isChild: boolean): Promise<string | undefined> {
  const { branch } = identity
  const reflog = await readReflog(port.processes, branch)
  const origin = reflog.isOk ? await readOrigin(port.processes, reflog.value, branch, git.base) : reflog
  if (!origin.isOk) return `where ${branch} was cut from is unknown: ${origin.error}`
  const { baseBranch } = await readUnit(port, identity)
  const guard = await judgeOrigin(port, { issues, branch, origin: origin.value, defaultBranch: git.base, declared: baseBranch, isPullRequest: !isChild, resolve: issue => resolveUnitBranch(port, issue) })
  if (!guard.isOk) return `whether the hierarchy still allows ${branch}'s base is unknown: ${guard.error}`
  return guard.value ?? undefined
}

/**
 * Reads what a unit's PR into the default branch must close beyond today's set: every open live descendant of its declared issues, and
 * each branchless container above them that this PR completes, walking up nearest first to the integration issue; the walk stops at the
 * first container other work still keeps open, and when every such work is in flight in a PR numbered below this one, the PR waits for them.
 * @param port - The engine calls.
 * @param issues - The unit's declared issues.
 * @param ownPullRequest - This unit's open PR into the default branch, when it has one.
 * @param defaultBranch - The default branch.
 * @returns The issues the PR must also close, ascending, and the wait fact, or the read that failed.
 */
export async function readClosingFacts(port: EnginePort, issues: number[], ownPullRequest: number | undefined, defaultBranch: string): Promise<Result<ClosingFacts>> {
  const delivered = new Set(issues)
  const extra = new Set<number>()
  for (const issue of issues) {
    const forest = await readDescendants(port.processes, issue)
    if (!forest.isOk) return forest
    for (const node of flattenTree(forest.value)) {
      delivered.add(node.issue.number)
      if (node.issue.state === 'OPEN') extra.add(node.issue.number)
    }
  }
  const chains = await readAncestors(port.processes, issues)
  if (!chains.isOk) return chains
  // why: a group's issues may sit under different containers, so each distinct chain is walked and their closes and waits combined.
  const distinct = [...new Map([...chains.value.values()].map(chain => [chain.map(each => each.number).join(','), chain])).values()]
  const waits: string[] = []
  for (const chain of distinct) {
    const walked = await walkContainers(port, chain, delivered, { ownPullRequest, defaultBranch })
    if (!walked.isOk) return walked
    for (const container of walked.value.closes) extra.add(container)
    if (walked.value.wait && !waits.includes(walked.value.wait)) waits.push(walked.value.wait)
  }
  return succeed({ extra: [...extra].filter(issue => !issues.includes(issue)).sort((a, b) => a - b), wait: waits.length ? waits.join('; ') : null })
}

/**
 * Walks a unit's branchless containers nearest first, as the last-PR rule decides each.
 * @param port - The engine calls.
 * @param chain - The ancestor chain of the unit's issues, nearest first.
 * @param delivered - The issues this PR delivers, its descendants included.
 * @param pullRequest - This unit's open PR into the default branch, when it has one, and the default branch.
 * @returns The containers the PR closes, and the wait fact, or the read that failed.
 */
async function walkContainers(port: EnginePort, chain: HierarchyIssue[], delivered: Set<number>, pullRequest: OwnPullRequest): Promise<Result<{ closes: number[]; wait: string | null }>> {
  const { ownPullRequest, defaultBranch } = pullRequest
  const closes: number[] = []
  for (const container of chain) {
    if (isIntegrationIssue(container)) break
    // read site: hierarchy-hold.walkContainers
    const own = await resolveUnitBranch(port, container.number)
    if (own.kind === 'unknown') return fail(own.reason)
    if (own.kind === 'found') break
    const forest = await readDescendants(port.processes, container.number)
    if (!forest.isOk) return forest
    const unfinished = await listUnfinished(port, forest.value)
    if (!unfinished.isOk) return unfinished
    const others = unfinished.value.filter(issue => !delivered.has(issue))
    if (!others.length) {
      closes.push(container.number)
      continue
    }
    const flights = await readInFlight(port, others, defaultBranch)
    if (!flights.isOk) return flights
    const isLast = ownPullRequest !== undefined && flights.value.length === others.length && flights.value.every(flight => flight.pullRequest < ownPullRequest)
    return succeed({ closes, wait: isLast && ownPullRequest !== undefined ? describeLastPrWait(flights.value, ownPullRequest, container.number) : null })
  }
  return succeed({ closes, wait: null })
}

/**
 * Lists the unfinished descendants of a container: each open live one that is not a container without a unit branch, which counts only
 * through its own descendants.
 * @param port - The engine calls.
 * @param forest - The container's descendants.
 * @returns The unfinished issues, or the read that failed.
 */
async function listUnfinished(port: EnginePort, forest: HierarchyNode[]): Promise<Result<number[]>> {
  const found: number[] = []
  for (const node of flattenTree(forest).filter(each => each.issue.state === 'OPEN')) {
    // why: an open decision ticket is unresolved work whatever sits under it, so its children never make it a container.
    if (!node.children.length || isDecisionTicket(node.issue)) {
      found.push(node.issue.number)
      continue
    }
    // read site: hierarchy-hold.listUnfinished
    const own = await resolveUnitBranch(port, node.issue.number)
    if (own.kind === 'unknown') return fail(own.reason)
    if (own.kind === 'found') found.push(node.issue.number)
  }
  return succeed(found)
}

/**
 * Reads each issue's in-flight PR: the lowest open PR from its unit branch into the default branch.
 * @param port - The engine calls.
 * @param issues - The issues.
 * @param defaultBranch - The default branch.
 * @returns The issues in flight with their PRs, leaving out any not in flight, or the read that failed.
 */
async function readInFlight(port: EnginePort, issues: number[], defaultBranch: string): Promise<Result<InFlight[]>> {
  const flights: InFlight[] = []
  for (const issue of issues) {
    // read site: hierarchy-hold.readInFlight
    const own = await resolveUnitBranch(port, issue)
    if (own.kind === 'unknown') return fail(own.reason)
    if (own.kind === 'absent') continue
    const prs = await listPullRequests(port.processes, own.value.branch)
    if (!prs.isOk) return fail(`the PRs of ${own.value.branch} are unreadable: ${prs.error}`)
    const open = prs.value.filter(pr => pr.state === 'OPEN' && pr.baseRefName === defaultBranch).sort((a, b) => a.number - b.number)[0]
    if (open) flights.push({ issue, pullRequest: open.number })
  }
  return succeed(flights)
}

/**
 * Words the last-PR wait, which reads the same in the PR step and the pane.
 * @param flights - The lower in-flight PRs and the issues they deliver.
 * @param own - This PR's number.
 * @param container - The container this PR then closes.
 * @returns The fact.
 */
const describeLastPrWait = (flights: InFlight[], own: number, container: number): string =>
  `merge ${[...flights].sort((a, b) => a.pullRequest - b.pullRequest).map(flight => `PR #${flight.pullRequest} (#${flight.issue})`).join(', ')} first; this PR #${own} then closes #${container}`
