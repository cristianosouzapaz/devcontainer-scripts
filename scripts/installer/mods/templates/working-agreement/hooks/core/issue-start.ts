import { triageLabels } from '../domain/issue-fields'
import { findDecisionLabel, flattenTree, isIntegrationIssue, nameIssues } from '../domain/hierarchy'
import { readGraphql } from '../lib/github'
import { isRecord } from '../lib/guards'
import { isLiveIssue, readAncestors, readBlockers, readChildren, readDescendants } from '../lib/hierarchy'
import type { HierarchyIssue, HierarchyNode } from '../lib/hierarchy'
import { toStringOrEmpty } from '../lib/json'
import { fail, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { describeConflict, judgeIssueDelivered } from './delivered-label'
import type { DeliveredContext } from './delivered-label'
import type { EnginePort } from './engine-port'
import { describeHeld, describeUnsettled, listUnsettled, readSettleContext, walkToHolder } from './hierarchy'
import type { Resolver, SettleContext } from './hierarchy'
import { readDefaultBase, readIntegrationGap, resolveDependencyBase, resolveUnitBranch, toBranchResult } from './unit-state'
import type { Base } from './unit-state'

/**
 * An issue as spawn judges it: its title, state and labels, its open blockers but the delivered ones, with each conflicting blocker's text,
 * its native parent and that parent's unit branch, and where its new unit branch would start, or what keeps it from starting.
 */
export interface IssueStart {
  title: string; isOpen: boolean; labels: string[]; blockers: number[]; conflicts: Map<number, string>
  parent: number | undefined; parentBranch: Result<string> | undefined; base: Base
}

/** An issue's own fields, read completely. */
export interface IssueFields { title: string; isOpen: boolean; labels: string[] }

/**
 * Where a new unit would start: held at a branchless integration issue, or the base or what it waits for, with the open blockers kept once
 * the delivered ones are dropped and each conflicting blocker's text.
 */
export type StartBase = { kind: 'held'; issue: number } | { kind: 'base'; base: Base; blockers: number[]; conflicts: Map<number, string> }

/** An open blocker with its labels, and whether it is a container with no unit branch, which only its descendants can satisfy. */
interface Blocker { issue: number; labels: string[]; isBranchless: boolean }

/**
 * The reads a start judgement makes: unit branches, the settlement context, and sub-issues, ancestor chains and descendants. A caller that
 * judges many issues passes its own, answered from what it read once; any left out are read here, as for one issue.
 */
export interface StartReads {
  resolve: Resolver
  settle: () => Promise<Result<SettleContext>>
  children: (issues: number[]) => Promise<Result<Map<number, HierarchyIssue[]>>>
  ancestors: (issues: number[]) => Promise<Result<Map<number, HierarchyIssue[]>>>
  descendants: (root: number) => Promise<Result<HierarchyNode[]>>
}

/**
 * Reads an issue's state, title and labels strictly: a missing or truncated labels list, or a label without a name, names the read.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @returns The fields, or why the read is unreadable or incomplete.
 */
export async function readIssueFields(port: EnginePort, issue: number): Promise<Result<IssueFields>> {
  const read = await readGraphql(port.processes, `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){issue(number:${issue}){`
    + 'state title labels(first:100){pageInfo{hasNextPage} nodes{name}}}}}', [], { fallback: 'not found' })
  if (!read.isOk) return fail(`cannot read #${issue}: ${read.error}`)
  const fields = isRecord(read.value.issue) ? read.value.issue : null
  if (!fields) return fail(`cannot read #${issue}: unreadable gh output`)
  const { labels } = fields
  if (!isRecord(labels) || !Array.isArray(labels.nodes) || !isRecord(labels.pageInfo)) return fail(`cannot read #${issue}'s labels: the list is missing`)
  if (labels.pageInfo.hasNextPage !== false) return fail(`cannot read #${issue}'s labels: the list is truncated (pageInfo.hasNextPage)`)
  const names = labels.nodes.map(label => isRecord(label) && typeof label.name === 'string' ? label.name : null)
  if (!names.every(name => name !== null)) return fail(`cannot read #${issue}'s labels: a label has no name`)
  return succeed({ title: toStringOrEmpty(fields.title), isOpen: fields.state === 'OPEN', labels: names })
}

/**
 * Reads an issue's native hierarchy from GitHub and judges, by spawn's rules, whether a new unit branch may start for it and from where:
 * a container with no unit is refused, other than the integration issue; an issue with a holder starts from the holder's unit branch once
 * every other open blocker is integrated there; one held at a branchless integration issue waits; one with neither starts by its blockers.
 * The issue's own `delivered` label is the caller's to judge.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param context - What the blockers' `delivered` labels are judged against.
 * @param known - The issue's fields when the caller already read them.
 * @returns The issue's title, state, labels, open blockers, native parent and its unit branch, and base, or why a read is unreadable or incomplete.
 */
export async function readIssueStart(port: EnginePort, issue: number, context: DeliveredContext, known?: IssueFields): Promise<Result<IssueStart>> {
  const read = known ? succeed(known) : await readIssueFields(port, issue)
  if (!read.isOk) return read
  const { title, isOpen, labels } = read.value
  const self: HierarchyIssue = { number: issue, state: isOpen ? 'OPEN' : 'CLOSED', stateReason: null, labels }
  const refuse = (reason: string): Result<IssueStart> => succeed({ title, isOpen, labels, blockers: [], conflicts: new Map(), parent: undefined, parentBranch: undefined,
    base: { isReady: false, reason } })
  if (!isOpen) return refuse(`#${issue} is closed`)
  const decision = findDecisionLabel(self)
  if (decision) return refuse(`#${issue} is a decision ticket (${decision}), and only an implementation ticket gets a unit`)
  const triage = labels.find(label => triageLabels.includes(label))
  if (triage !== 'ready-for-agent') return refuse(`#${issue} is ${triage ?? 'not triaged'}, and only a ready-for-agent issue gets a unit: triage stays the user's unless /flow delegate triage hands it over`)
  const [chains, children, blockedBy] = await Promise.all([readAncestors(port.processes, [issue]), readChildren(port.processes, [issue]), readBlockers(port.processes, issue)])
  if (!chains.isOk) return chains
  if (!children.isOk) return children
  if (!blockedBy.isOk) return blockedBy
  const chain = chains.value.get(issue) ?? []
  const open = blockedBy.value.filter(blocker => blocker.state === 'OPEN')
  const parent = chain[0]?.number
  // read site: issue-start.readIssueStart.parent
  const parentBranch = parent === undefined ? undefined : toBranchResult(await resolveUnitBranch(port, parent))
  const facts = { title, isOpen, labels, parent, parentBranch }
  const wait = (reason: string, blockers = open.map(blocker => blocker.number), conflicts = new Map<number, string>()): Result<IssueStart> =>
    succeed({ ...facts, blockers, conflicts, base: { isReady: false, reason } })
  const live = (children.value.get(issue) ?? []).filter(isLiveIssue)
  if (live.length && !isIntegrationIssue(self)) {
    // read site: issue-start.readIssueStart.container
    const own = await resolveUnitBranch(port, issue)
    if (own.kind === 'unknown') return fail(own.reason)
    // why: a split issue's work lands through its children, so a unit of its own would start empty; one that had a unit before keeps it.
    if (own.kind === 'absent') return wait(`#${issue} is a container: spawn its children: ${nameIssues(live.filter(child => child.state === 'OPEN').map(child => child.number))}`)
  }
  const start = await judgeStartBase(port, chain, open, context)
  if (!start.isOk) return start
  if (start.value.kind === 'held') {
    return wait(`#${issue} waits, ${describeHeld(start.value.issue)}: spawn #${start.value.issue}, or create its integration branch, then run plan and spawn again`)
  }
  const { base, blockers, conflicts } = start.value
  return base.isReady ? succeed({ ...facts, blockers, conflicts, base }) : wait(`#${issue} waits: ${base.reason}`, blockers, conflicts)
}

/**
 * Judges where a new unit of an issue would start by its holder and blockers, as spawn does once the issue itself may get a unit: held at a
 * branchless integration issue; with a holder, its branch once every other open blocker is integrated there; with none, by its blockers.
 * A blocker that is not a branchless container is first judged by its `delivered` label: a delivered one is dropped, a conflicting one
 * makes the issue wait, and an unreadable one fails the judgement.
 * @param port - The engine calls.
 * @param chain - The issue's complete ancestor chain, nearest first.
 * @param blockers - The issue's open blockers.
 * @param context - What the blockers' `delivered` labels are judged against.
 * @param known - The reads a caller that judges many issues answers from what it read once.
 * @returns Held, or the base or what the issue waits for with the blockers kept; or the read that failed.
 */
export async function judgeStartBase(port: EnginePort, chain: HierarchyIssue[], blockers: HierarchyIssue[], context: DeliveredContext,
  known: Partial<StartReads> = {}): Promise<Result<StartBase>> {
  const reads: StartReads = { resolve: issue => resolveUnitBranch(port, issue), settle: () => readSettleContext(port), children: issues => readChildren(port.processes, issues),
    ancestors: issues => readAncestors(port.processes, issues), descendants: root => readDescendants(port.processes, root), ...known }
  const holder = await walkToHolder(port, chain, undefined, reads.resolve)
  if (!holder.isOk) return fail(holder.error)
  if (holder.value.kind === 'held') return succeed({ kind: 'held', issue: holder.value.issue })
  // why: a blocker that is one of the issue's own ancestors is where it lands, so waiting on it would wait on a unit that finishes only with its PR.
  const ancestors = new Set(chain.map(ancestor => ancestor.number))
  const classified = await classifyBlockers(blockers.filter(blocker => !ancestors.has(blocker.number)), reads)
  if (!classified.isOk) return classified
  const kept: Blocker[] = []
  const delivered = new Set<number>()
  const conflicts = new Map<number, string>()
  for (const blocker of classified.value) {
    // why: a branchless container is satisfied only through its descendants, whatever its own label says.
    const label = blocker.isBranchless ? { kind: 'not-delivered' as const } : await judgeIssueDelivered(context, blocker.issue, true, blocker.labels)
    if (label.kind === 'unreadable') return fail(`whether its dependency #${blocker.issue} is delivered is unknown: ${label.reason}`)
    if (label.kind === 'delivered') {
      delivered.add(blocker.issue)
      continue
    }
    if (label.kind === 'conflict') conflicts.set(blocker.issue, describeConflict(label.parts))
    kept.push(blocker)
  }
  // why: only a delivered blocker leaves the list; an ancestor blocker stays listed, as on the held and container paths, though it is never waited on.
  const numbers = blockers.filter(blocker => !delivered.has(blocker.number)).map(blocker => blocker.number)
  if (conflicts.size) {
    return succeed({ kind: 'base', base: { isReady: false, reason: [...conflicts].map(([number, text]) => `its dependency #${number}: ${text}`).join('; ') }, blockers: numbers, conflicts })
  }
  const base = holder.value.kind === 'holder' ? await resolveHolderBase(port, holder.value.branch, kept, reads) : await resolveFreeBase(port, kept, reads)
  return succeed({ kind: 'base', base, blockers: numbers, conflicts })
}

/**
 * Tells each open blocker apart: a container with no unit branch, satisfied only through its descendants, or one judged as a leaf is.
 * @param blockers - The open blockers.
 * @param reads - The reads the judgement makes.
 * @returns The blockers, or the read that failed.
 */
async function classifyBlockers(blockers: HierarchyIssue[], reads: StartReads): Promise<Result<Blocker[]>> {
  if (!blockers.length) return succeed([])
  const children = await reads.children(blockers.map(blocker => blocker.number))
  if (!children.isOk) return children
  const classified: Blocker[] = []
  for (const blocker of blockers) {
    const isContainer = (children.value.get(blocker.number) ?? []).some(isLiveIssue)
    // read site: issue-start.classifyBlockers
    const own = isContainer ? await reads.resolve(blocker.number) : null
    if (own?.kind === 'unknown') return fail(own.reason)
    classified.push({ issue: blocker.number, labels: blocker.labels, isBranchless: own?.kind === 'absent' })
  }
  return succeed(classified)
}

/**
 * Picks where an issue with a holder starts: the holder's unit branch, once every open blocker that is not an ancestor is integrated there,
 * a branchless container blocker through each of its unfinished descendants.
 * @param port - The engine calls.
 * @param branch - The holder's unit branch.
 * @param blockers - The open blockers that are not ancestors.
 * @param reads - The reads the judgement makes.
 * @returns The base, or what the issue waits for.
 */
async function resolveHolderBase(port: EnginePort, branch: string, blockers: Blocker[], reads: StartReads): Promise<Base> {
  if (!blockers.length) return { isReady: true, ref: `refs/heads/${branch}`, parent: branch }
  const context = await reads.settle()
  if (!context.isOk) return { isReady: false, reason: context.error }
  const reasons: string[] = []
  for (const blocker of blockers) {
    const gap = blocker.isBranchless ? await readContainerGap(port, blocker.issue, branch, context.value, reads)
      : await readIntegrationGap(port, blocker.issue, branch, context.value.base, context.value.mirrors, await reads.resolve(blocker.issue))
    if (gap !== null) reasons.push(gap)
  }
  return reasons.length ? { isReady: false, reason: reasons.join('; ') } : { isReady: true, ref: `refs/heads/${branch}`, parent: branch }
}

/**
 * Picks where an issue with no holder starts by its blockers: the default branch with none; for one leaf blocker, its branch or the branch
 * that integrated it; for one branchless container, its holder's unit branch once its descendants are integrated there, else the default
 * branch once every descendant is closed as completed.
 * @param port - The engine calls.
 * @param blockers - The open blockers.
 * @param reads - The reads the judgement makes.
 * @returns The base, or what the issue waits for.
 */
async function resolveFreeBase(port: EnginePort, blockers: Blocker[], reads: StartReads): Promise<Base> {
  const [blocker, ...others] = blockers
  if (!blocker?.isBranchless || others.length) return resolveDependencyBase(port, blockers.map(each => each.issue), reads.resolve)
  const chains = await reads.ancestors([blocker.issue])
  if (!chains.isOk) return { isReady: false, reason: chains.error }
  const holder = await walkToHolder(port, chains.value.get(blocker.issue) ?? [], undefined, reads.resolve)
  if (!holder.isOk) return { isReady: false, reason: holder.error }
  if (holder.value.kind === 'held') return { isReady: false, reason: `its dependency #${blocker.issue} is ${describeHeld(holder.value.issue)}` }
  if (holder.value.kind === 'holder') {
    const { branch } = holder.value
    const context = await reads.settle()
    if (!context.isOk) return { isReady: false, reason: context.error }
    const gap = await readContainerGap(port, blocker.issue, branch, context.value, reads)
    return gap === null ? { isReady: true, ref: `refs/heads/${branch}`, parent: branch } : { isReady: false, reason: gap }
  }
  const forest = await reads.descendants(blocker.issue)
  if (!forest.isOk) return { isReady: false, reason: forest.error }
  const open = flattenTree(forest.value).filter(node => node.issue.state === 'OPEN').map(node => node.issue.number)
  if (open.length) return { isReady: false, reason: `its dependency #${blocker.issue} is a container with no unit branch and open descendants: ${nameIssues(open)}` }
  const base = await readDefaultBase(port)
  return base.isOk ? { isReady: true, ref: base.value.ref, parent: base.value.name } : { isReady: false, reason: base.error }
}

/**
 * Tells why a branchless container blocker is not yet satisfied where an issue lands: its descendants not settled in that branch.
 * @param port - The engine calls.
 * @param container - The container.
 * @param branch - The branch the issue lands in.
 * @param context - The facts the judgement shares.
 * @param reads - The reads the judgement makes.
 * @returns What the issue waits for, or null when every unfinished descendant is integrated there.
 */
async function readContainerGap(port: EnginePort, container: number, branch: string, context: SettleContext, reads: StartReads): Promise<string | null> {
  const forest = await reads.descendants(container)
  if (!forest.isOk) return forest.error
  const unsettled = await listUnsettled(port, forest.value, branch, context)
  if (!unsettled.isOk) return unsettled.error
  return unsettled.value.length ? `its dependency #${container} is a container whose descendants are not integrated into ${branch}: ${describeUnsettled(unsettled.value)}` : null
}
