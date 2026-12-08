import { isDecisionTicket } from '../domain/hierarchy'
import { layoutModel } from '../domain/progress-model'
import type { BlockerFact, ContainerFact, DeliveredFact, Evidence, Landing, NodeFacts, StartFact, UnitFact } from '../domain/progress-model'
import type { ProgressModel } from '../../types'
import { describeReadFailure } from '../domain/read-direction'
import { isIntegratedChild } from '../domain/requirements'
import type { ChildUnit } from '../domain/step-states'
import { hasMovedSinceCut, judgeAncestry, readGitText, readLocalBranchTips } from '../lib/git'
import { isLiveIssue, readAncestors, readBlockersOf, readChildren, readDescendants, readDescendantsOf, readIssueTitles, readOpenRoadmaps } from '../lib/hierarchy'
import type { HierarchyIssue, HierarchyNode } from '../lib/hierarchy'
import { fail, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'
import { listUnsettled, readSettleContext, walkToHolder } from './hierarchy'
import type { Holder, Resolver, SettleContext } from './hierarchy'
import { readBranchChildren } from './integration'
import { createDeliveredContext, describeConflict, judgeDeliveredLabel } from './delivered-label'
import type { DeliveredContext } from './delivered-label'
import { judgeStartBase } from './issue-start'
import type { StartReads } from './issue-start'
import { readLiveUnits } from './live-units'
import { readUnitHost } from './unit-host'
import { readUnitFact, resolveUnitBranch } from './unit-state'
import type { ResolveOptions, UnitBranch, UnitFactRead } from './unit-state'

/** One commit of a first-parent chain: its id, its parents and its subject. */
interface ChainEntry { sha: string; parents: string[]; subject: string }

/** A merge tied to a node on one chain: the branch it names, its commit, whether a recorded unit branch tied it, and its trunk position. */
interface Tie { branch: string; merge: string; isRecorded: boolean; position: number | null; isChecked: boolean }

/** A node's E1 evidence into the branch its owner names: the tie that proves it, or why it is ambiguous. */
type TieEvidence = { kind: 'tied'; tie: Tie } | { kind: 'ambiguous'; reason: string }

/** What an observation reads once and every node shares. */
interface Shared {
  port: EnginePort
  root: number
  trunk: string | null
  defaultBranch: string
  tips: Map<string, string>
  context: SettleContext
  resolve: Resolver
  /** The trunk's first-parent chain, oldest first, by position. */
  trunkChain: ChainEntry[]
  /** Each node's tree, its parent and its unit, by number. */
  nodes: Map<number, HierarchyNode>
  parents: Map<number, number>
  /** Each node's unit as read, or why the read failed. */
  units: Map<number, Result<UnitFactRead>>
  holders: Map<number, Holder>
  children: Map<string, Promise<Result<ChildUnit[]>>>
  /** The reads spawn's start judgement and the blockers make, answered from the observation's batches. */
  start: StartReads
}

/** What the observation reads of the blockers once, for every node: each node's blockers, and the sub-issues, ancestor chains and descendants of the open ones. */
interface BlockerReads {
  blockers: Map<number, HierarchyIssue[]>
  children: Result<Map<number, HierarchyIssue[]>>
  ancestors: Result<Map<number, HierarchyIssue[]>>
  descendants: Result<Map<number, HierarchyNode[]>>
  /** The open blockers outside the tree, whose ancestors and descendants were read. */
  outside: Set<number>
}

/** What an observation asks its caller: to count its node steps, and whether the tree it read is unchanged since the last full model. */
export interface ObserveHooks {
  onProgress: (done: number, total: number) => Promise<void>
  /** Answers true to skip the git phase, given the tree's key: the roadmaps, the branch tips, the tree, its blockers, and the running units and open PRs when the tree carries delivered. */
  isUnchanged: (treeKey: string) => Promise<boolean>
}

/** What an observation found: a model, with the tree's key when it observed a root, or that the tree is unchanged. */
export type Observation = { kind: 'model'; model: ProgressModel; treeKey: string | null } | { kind: 'unchanged' }

/** Who wrote a merge's subject: `Merge branch '<b>'`, optionally followed by ` into <x>`. */
const mergeSubject = /^Merge branch '([^']+)'(?: into .+)?$/
/** The format a first-parent chain is read with: id, parents, subject. */
const chainFormat = '--format=%H%x09%P%x09%s'

/**
 * Takes one observation of the current milestone's progress: the root, the tree, the unit states, the git facts, at the time it started.
 * Every read is the hierarchy reader's or the unit state's own, and an incomplete or foreign read fails the whole observation, naming it.
 * @param port - The engine calls.
 * @param startedAt - When the observation started, in epoch ms.
 * @param hooks - The step counter and the unchanged-tree gate.
 * @returns The model or that the tree is unchanged, or the read that failed.
 */
export async function observeProgress(port: EnginePort, startedAt: number, hooks: ObserveHooks): Promise<Result<Observation>> {
  const roadmaps = await readOpenRoadmaps(port.processes)
  if (!roadmaps.isOk) return roadmaps
  const { issues } = roadmaps.value
  const empty = { milestone: null, observed_at: startedAt, completed_at: await port.now(), done: 0, total: 0, decisionsOpen: false,
    nodes: [], trunk: null, root: null }
  const [rootIssue, ...others] = issues
  if (!rootIssue) return succeed({ kind: 'model', model: { ...empty, roadmap: { kind: 'none' } }, treeKey: null })
  if (others.length) return succeed({ kind: 'model', model: { ...empty, roadmap: { kind: 'several', candidates: issues.map(issue => issue.number).sort((a, b) => a - b) } }, treeKey: null })
  return observeRoot(port, rootIssue, { ...empty, roadmap: { kind: 'one', number: rootIssue.number }, root: rootIssue.number, milestone: rootIssue.milestone }, hooks)
}

/**
 * Observes the tree under one root.
 * @param port - The engine calls.
 * @param rootIssue - The root issue.
 * @param base - The model's fields known so far.
 * @param hooks - The step counter and the unchanged-tree gate.
 * @returns The model or that the tree is unchanged, or the read that failed.
 */
async function observeRoot(port: EnginePort, rootIssue: HierarchyIssue, base: ProgressModel, hooks: ObserveHooks): Promise<Result<Observation>> {
  const root = rootIssue.number
  const tips = await readLocalBranchTips(port.processes)
  if (!tips) return fail('the local branches are unreadable (`git for-each-ref refs/heads`): git cannot list the refs')
  // why: one batched host read per observation, not one per node and blocker; a failed batch answers each with its failure.
  const host = await readUnitHost(port)
  const listed = host ? await settle(host.list(port)) : null
  const known: ResolveOptions = { tips, ...listed ? { listed } : {} }
  const titles = new Map<number, string>()
  const titleRead: { failure?: string } = {}
  const optionsOf = (issue: number): ResolveOptions => {
    const title = titles.get(issue)
    if (title !== undefined) return { ...known, title }
    return titleRead.failure === undefined ? known : { ...known, titleFailure: titleRead.failure }
  }
  const branches = new Map<number, Promise<UnitBranch>>()
  const resolve: Resolver = issue => branches.get(issue) ?? (branches.set(issue, resolveUnitBranch(port, issue, optionsOf(issue))), branches.get(issue) as Promise<UnitBranch>)
  const trunkRead = await resolve(root)
  if (trunkRead.kind === 'unknown') return fail(trunkRead.reason)
  const trunk = trunkRead.kind === 'found' ? trunkRead.value.branch : null
  const forest = await readDescendants(port.processes, root)
  if (!forest.isOk) return forest
  const context = await readSettleContext(port)
  if (!context.isOk) return context
  const settleContext: SettleContext = { ...context.value, resolve }
  const nodes = new Map<number, HierarchyNode>()
  const around: { reads?: BlockerReads } = {}
  const start: StartReads = { resolve, settle: () => Promise.resolve(succeed(settleContext)),
    children: issues => answerFrom(issues, around.reads?.children, () => readChildren(port.processes, issues)),
    ancestors: issues => answerFrom(issues, around.reads?.ancestors, () => readAncestors(port.processes, issues)),
    descendants: number => readDescendantsFrom(number, nodes, around.reads, port) }
  const shared: Shared = { port, root, trunk, defaultBranch: context.value.base.name, tips, context: settleContext, resolve, trunkChain: [], nodes,
    parents: new Map(), units: new Map(), holders: new Map(), children: new Map(), start }
  const drawn = collectTree(forest.value, root, shared)
  const decisionsOpen = forest.value.some(node => isDecisionTicket(node.issue) && node.issue.state === 'OPEN')
  const open = drawn.filter(number => shared.nodes.get(number)?.issue.state === 'OPEN')
  const blockers = await readBlockersOf(port.processes, open)
  if (!blockers.isOk) return blockers
  // why: the running units and the open PRs are read once, only when a drawn node or a blocker carries the label, and enter the key since the delivered judgement reads them.
  const isLabelled = [...drawn.map(number => shared.nodes.get(number)?.issue), ...[...blockers.value.values()].flat()].some(issue => issue?.labels.includes('delivered'))
  const live = isLabelled ? await readLiveUnits(port) : succeed([])
  const delivered = createDeliveredContext(port, live, undefined, resolve)
  const pulls = isLabelled ? await delivered.pulls() : succeed([])
  const treeKey = JSON.stringify([rootIssue, [...tips], trunk, forest.value, [...blockers.value], live, pulls])
  if (await hooks.isUnchanged(treeKey)) return succeed({ kind: 'unchanged' })
  const step = { done: 0, total: 3 * drawn.length }
  const count = (): Promise<void> => hooks.onProgress(++step.done, step.total)
  if (trunk) {
    const chain = await readChain(port, [`refs/heads/${trunk}`])
    if (!chain.isOk) return chain
    shared.trunkChain = [...chain.value].reverse()
  }
  const reads = await readAroundBlockers(shared, blockers.value)
  around.reads = reads
  const read = await readIssueTitles(port.processes, [...drawn, ...listAround(reads)])
  if (read.isOk) for (const [number, title] of read.value) titles.set(number, title)
  else titleRead.failure = read.error
  for (const number of drawn) {
    shared.units.set(number, await readUnitFact(port, number, context.value.base, context.value.mirrors, { ...optionsOf(number), resolved: await resolve(number) }))
    await count()
  }
  const facts = await gatherFacts(shared, drawn, rootIssue, { blockers: blockers.value, delivered }, count)
  if (!facts.isOk) return facts
  const top = forest.value.filter(node => drawn.includes(node.issue.number)).map(node => node.issue.number)
  return succeed({ kind: 'model', model: { ...base, trunk, ...layoutModel(root, top, facts.value, decisionsOpen), completed_at: await port.now() }, treeKey })
}

/**
 * Reads, in one batch each, the open blockers' sub-issues, and for those outside the tree their ancestor chains and their containers'
 * descendants; a batch that fails is kept and answers whoever asks with its failure.
 * @param shared - The observation, its tree recorded.
 * @param blockers - Each open drawn node's blockers, read in one batch.
 * @returns The reads.
 */
async function readAroundBlockers(shared: Shared, blockers: Map<number, HierarchyIssue[]>): Promise<BlockerReads> {
  const processes = shared.port.processes
  const open = [...new Set([...blockers.values()].flat().filter(blocker => blocker.state === 'OPEN').map(blocker => blocker.number))]
  const outside = open.filter(number => !shared.nodes.has(number))
  const children = open.length ? await readChildren(processes, open) : succeed(new Map<number, HierarchyIssue[]>())
  const ancestors = outside.length ? await readAncestors(processes, outside) : succeed(new Map<number, HierarchyIssue[]>())
  const containers = children.isOk ? outside.filter(number => (children.value.get(number) ?? []).some(isLiveIssue)) : []
  const descendants = !children.isOk ? children : containers.length ? await readDescendantsOf(processes, containers) : succeed(new Map<number, HierarchyNode[]>())
  return { blockers, children, ancestors, descendants, outside: new Set(outside) }
}

/**
 * Lists the issues the blocker reads met besides the drawn nodes, whose titles the observation reads in the same batch: the blockers, the
 * outside ones' ancestors and their containers' descendants.
 * @param reads - The blocker reads.
 * @returns The issues.
 */
function listAround(reads: BlockerReads): number[] {
  const ancestors = reads.ancestors.isOk ? [...reads.ancestors.value.values()].flat().map(issue => issue.number) : []
  const descendants = reads.descendants.isOk ? [...reads.descendants.value.values()].flatMap(forest => flattenAll(forest).map(node => node.issue.number)) : []
  return [...[...reads.blockers.values()].flat().map(blocker => blocker.number), ...ancestors, ...descendants]
}

/**
 * Answers a read of several issues from a batch the observation made: the batch's failure when it failed, its rows when it holds every
 * issue asked, else a read of its own for issues the batch never asked.
 * @param issues - The issues asked.
 * @param batch - The batch, undefined before it is read.
 * @param read - Reads the issues when the batch does not hold them.
 * @returns Each issue's rows, or the read that failed.
 */
async function answerFrom(issues: number[], batch: Result<Map<number, HierarchyIssue[]>> | undefined,
  read: () => Promise<Result<Map<number, HierarchyIssue[]>>>): Promise<Result<Map<number, HierarchyIssue[]>>> {
  if (!batch) return read()
  if (!batch.isOk) return batch
  return issues.every(issue => batch.value.has(issue)) ? succeed(new Map(issues.map(issue => [issue, batch.value.get(issue) ?? []]))) : read()
}

/**
 * Answers a read of an issue's live descendants: a drawn node's from the tree, an outside container blocker's from its batch, else a read of its own.
 * @param number - The issue.
 * @param nodes - The drawn tree, by number.
 * @param reads - The blocker reads, undefined before they are read.
 * @param port - The engine calls.
 * @returns The trees of its live sub-issues, or the read that failed.
 */
async function readDescendantsFrom(number: number, nodes: Map<number, HierarchyNode>, reads: BlockerReads | undefined, port: EnginePort): Promise<Result<HierarchyNode[]>> {
  const node = nodes.get(number)
  if (node) return succeed(node.children)
  if (!reads?.outside.has(number)) return readDescendants(port.processes, number)
  if (!reads.descendants.isOk) return reads.descendants
  return succeed(reads.descendants.value.get(number) ?? [])
}

/**
 * Records the drawn tree: every node that is no decision ticket, with its parent, leaving decision tickets out with their subtrees.
 * @param forest - The root's live descendants.
 * @param parent - Their parent.
 * @param shared - Where the tree is recorded.
 * @returns The drawn nodes, in tree order.
 */
function collectTree(forest: HierarchyNode[], parent: number, shared: Shared): number[] {
  return forest.filter(node => !isDecisionTicket(node.issue)).flatMap(node => {
    shared.nodes.set(node.issue.number, node)
    shared.parents.set(node.issue.number, parent)
    return [node.issue.number, ...collectTree(node.children, node.issue.number, shared)]
  })
}

/**
 * Gathers every drawn node's facts, top-down so a holder is judged before what lands in it.
 * @param shared - What the observation shares.
 * @param drawn - The drawn nodes, in tree order.
 * @param rootIssue - The root.
 * @param tree - Each open node's blockers, and what the `delivered` label is judged against.
 * @param count - Counts one node step done.
 * @returns The facts by number, or the read that failed.
 */
async function gatherFacts(shared: Shared, drawn: number[], rootIssue: HierarchyIssue, tree: { blockers: Map<number, HierarchyIssue[]>; delivered: DeliveredContext },
  count: () => Promise<void>): Promise<Result<Map<number, NodeFacts>>> {
  const { port } = shared
  for (const number of drawn) {
    const holder = await walkToHolder(port, chainOf(number, shared, rootIssue), undefined, shared.resolve)
    if (!holder.isOk) return holder
    shared.holders.set(number, holder.value)
    await count()
  }
  const ties = await tieMerges(shared)
  if (!ties.isOk) return ties
  const facts = new Map<number, NodeFacts>()
  for (const number of drawn) {
    const fact = await gatherNode(shared, number, rootIssue, ties.value, facts, tree.blockers.get(number) ?? [], tree.delivered)
    if (!fact.isOk) return fact
    facts.set(number, fact.value)
    await count()
  }
  return succeed(facts)
}

/**
 * Builds a node's ancestor chain from the tree, nearest first, ending at the root.
 * @param number - The node.
 * @param shared - The tree.
 * @param rootIssue - The root.
 * @returns The chain.
 */
function chainOf(number: number, shared: Shared, rootIssue: HierarchyIssue): HierarchyIssue[] {
  const parent = shared.parents.get(number)
  if (parent === undefined || parent === shared.root) return [rootIssue]
  const issue = shared.nodes.get(parent)?.issue
  return issue ? [issue, ...chainOf(parent, shared, rootIssue)] : [rootIssue]
}

/**
 * Names the branch a node lands in and who owns it: its holder's, the trunk when the holder is the root, nothing when held.
 * @param shared - The observation.
 * @param number - The node.
 * @returns The landing, with the branch, or null when it has none.
 */
function landingOf(shared: Shared, number: number): { landing: Landing; branch: string | null; owner: number } {
  const holder = shared.holders.get(number) ?? { kind: 'none' }
  if (holder.kind === 'held') return { landing: { kind: 'held', issue: holder.issue }, branch: null, owner: holder.issue }
  if (holder.kind === 'holder' && holder.issue !== shared.root) return { landing: { kind: 'holder', issue: holder.issue }, branch: holder.branch, owner: holder.issue }
  return { landing: { kind: 'trunk' }, branch: shared.trunk, owner: shared.root }
}

/**
 * Gathers one node's facts.
 * @param shared - The observation.
 * @param number - The node.
 * @param rootIssue - The root.
 * @param ties - Each node's E1 evidence, by the branch's owner.
 * @param earlier - The facts gathered so far, every ancestor's included.
 * @param blockedBy - The node's blockers.
 * @param delivered - What the `delivered` label is judged against.
 * @returns The node's facts, or the read that failed.
 */
async function gatherNode(shared: Shared, number: number, rootIssue: HierarchyIssue, ties: Map<number, TieEvidence>, earlier: Map<number, NodeFacts>, blockedBy: HierarchyIssue[],
  delivered: DeliveredContext): Promise<Result<NodeFacts>> {
  const node = shared.nodes.get(number) as HierarchyNode
  const { issue } = node
  const children = node.children.filter(child => !isDecisionTicket(child.issue)).map(child => child.issue.number)
  const { landing, branch: landingBranch } = landingOf(shared, number)
  const read = readUnit(shared, number)
  const ownBranch = read?.kind === 'recorded' || read?.kind === 'inferred' ? read.branch : null
  const unit = await judgeUnit(shared, shared.units.get(number) ?? succeed({ kind: 'none' }), landingBranch)
  if (!unit.isOk) return unit
  const evidence = await judgeEvidence(shared, number, ownBranch, landing, landingBranch, ties, earlier)
  if (!evidence.isOk) return evidence
  const isOpen = issue.state === 'OPEN'
  const isPure = children.length > 0 && ownBranch === null
  const needsStart = isOpen && !isPure && unit.value.kind === 'none' && landing.kind !== 'held'
  const own = await judgeOwnDelivered(delivered, number, isOpen, issue.labels, ownBranch, shared.units.get(number))
  const openBlockers = blockedBy.filter(blocker => blocker.state === 'OPEN')
  const start = needsStart ? await judgeStart(shared, number, rootIssue, openBlockers, delivered) : { fact: { kind: 'free' as const }, kept: [], conflicts: new Map<number, string>() }
  const blockers = isOpen && start.fact.kind === 'waiting' ? await describeBlockers(shared, number, rootIssue, start.kept, landingBranch, earlier, start.conflicts) : succeed([])
  if (!blockers.isOk) return blockers
  const container = isPure && isOpen ? await judgeContainer(shared, node, landingBranch) : succeed(null)
  if (!container.isOk) return container
  return succeed({ number, parent: shared.parents.get(number) ?? shared.root, isOpen, labels: issue.labels, children, unit: unit.value, hasUnitBranch: ownBranch !== null,
    delivered: own, landing, trunk: evidence.value.trunk, holder: evidence.value.holder, start: start.fact, blockers: blockers.value,
    container: container.value })
}

/**
 * Judges a node's unit: a recorded one by its state, an inferred branch by the model's rule against its landing branch.
 * @param shared - The observation.
 * @param result - The unit as read, or why the read failed.
 * @param landingBranch - The node's landing branch, the default branch's when it has none.
 * @returns The unit fact, or the read that failed.
 */
async function judgeUnit(shared: Shared, result: Result<UnitFactRead>, landingBranch: string | null): Promise<Result<UnitFact>> {
  if (!result.isOk) return succeed({ kind: 'unknown', reason: result.error })
  const read = result.value
  if (read.kind === 'none') return succeed({ kind: 'none' })
  if (read.kind === 'recorded') return succeed(read.state === 'none' ? { kind: 'none' } : { kind: 'recorded', state: read.state })
  const target = `refs/heads/${landingBranch ?? shared.defaultBranch}`
  const contained = await judgeAncestry(shared.port.processes, `refs/heads/${read.branch}`, target)
  if (contained.kind === 'unreadable') return succeed({ kind: 'unknown', reason: describeReadFailure(contained.failure) })
  if (contained.kind === 'no') return succeed({ kind: 'inferred', state: 'working' })
  const moved = await hasMovedSinceCut(shared.port.processes, read.branch)
  if (!moved.isOk) return succeed({ kind: 'unknown', reason: moved.error })
  return succeed(moved.value ? { kind: 'inferred', state: 'integrated' } : { kind: 'none' })
}

/**
 * Ties the merges of every owned first-parent chain to the nodes that land in it: the trunk's chain, owned by the root; each holder's own
 * branch, owned by the holder; and, recursively, each tied merge's second-parent chain, owned by the node it tied to.
 * @param shared - The observation.
 * @returns Each node's E1 evidence into its landing branch, or the read that failed.
 */
async function tieMerges(shared: Shared): Promise<Result<Map<number, TieEvidence>>> {
  const found = new Map<number, TieEvidence>()
  const walk = async (chain: ChainEntry[], owner: number, trunkPosition: (entry: ChainEntry) => number | null): Promise<Result<null>> => {
    const tied = await tieChain(shared, chain, owner, trunkPosition)
    if (!tied.isOk) return tied
    for (const [number, evidence] of tied.value) {
      if (found.get(number)?.kind === 'tied' && evidence.kind === 'tied') continue
      found.set(number, evidence)
      if (evidence.kind !== 'tied') continue
      const [first, second] = chain.find(entry => entry.sha === evidence.tie.merge)?.parents ?? []
      if (!first || !second) continue
      // why: a slice no node lands in ties nothing, so it is never read.
      if (![...shared.nodes.keys()].some(each => landingOf(shared, each).owner === number)) continue
      const slice = await readChain(shared.port, [second, '--not', first])
      if (!slice.isOk) return slice
      const nested = await walk(slice.value, number, () => evidence.tie.position)
      if (!nested.isOk) return nested
    }
    return succeed(null)
  }
  const positions = new Map(shared.trunkChain.map((entry, index) => [entry.sha, index]))
  const onTrunk = await walk([...shared.trunkChain].reverse(), shared.root, entry => positions.get(entry.sha) ?? null)
  if (!onTrunk.isOk) return onTrunk
  for (const [number, node] of shared.nodes) {
    const read = readUnit(shared, number)
    if (!read || read.kind === 'none' || !node.children.length) continue
    const exclude = shared.trunk ? [`refs/heads/${shared.trunk}`] : [`refs/heads/${shared.defaultBranch}`]
    const own = await readChain(shared.port, [`refs/heads/${read.branch}`, '--not', ...exclude])
    if (!own.isOk) return own
    const nested = await walk(own.value, number, () => null)
    if (!nested.isOk) return nested
  }
  return succeed(found)
}

/**
 * Ties the merges of one chain to the nodes whose landing branch is the chain's owner: a recorded unit branch first, else a name whose last
 * segment starts with `<n>-`; distinct names tied to one node are ambiguous, the same name merged again takes its latest merge.
 * @param shared - The observation.
 * @param chain - The chain, newest first.
 * @param owner - The node, or the root, whose branch the chain is.
 * @param trunkPosition - The trunk position a tie on this chain takes.
 * @returns Each tied node's evidence, or the read that failed.
 */
async function tieChain(shared: Shared, chain: ChainEntry[], owner: number, trunkPosition: (entry: ChainEntry) => number | null): Promise<Result<Map<number, TieEvidence>>> {
  const landsHere = [...shared.nodes.keys()].filter(number => landingOf(shared, number).owner === owner)
  const recorded = new Map(landsHere.flatMap(number => {
    const read = readUnit(shared, number)
    return read?.kind === 'recorded' ? [[number, read.branch] as const] : []
  }))
  const byNode = new Map<number, Tie[]>()
  for (const entry of chain) {
    const name = entry.parents.length >= 2 ? entry.subject.match(mergeSubject)?.[1] : undefined
    if (!name) continue
    const recordedTies = [...recorded].filter(([, branch]) => branch === name).map(([number]) => number)
    const segment = name.slice(name.lastIndexOf('/') + 1).match(/^(\d+)-/)?.[1]
    const named = segment !== undefined && landsHere.includes(Number(segment)) && !recorded.has(Number(segment)) ? [Number(segment)] : []
    const targets = recordedTies.length ? recordedTies : named
    if (!targets.length) continue
    const tip = shared.tips.get(name)
    const second = entry.parents[1] ?? ''
    const isChecked = tip ? (await judgeAncestry(shared.port.processes, second, tip)).kind === 'yes' : true
    for (const number of targets) {
      byNode.set(number, [...byNode.get(number) ?? [], { branch: name, merge: entry.sha, isRecorded: recordedTies.length > 0, position: trunkPosition(entry), isChecked }])
    }
  }
  const evidence = new Map<number, TieEvidence>()
  for (const [number, all] of byNode) {
    const kept = all.some(tie => tie.isRecorded) ? all.filter(tie => tie.isRecorded) : all
    const names = [...new Set(kept.map(tie => tie.branch))]
    const [latest] = kept
    if (names.length > 1) evidence.set(number, { kind: 'ambiguous', reason: `merge evidence ambiguous: ${names.join(', ')}` })
    else if (latest && !latest.isChecked) evidence.set(number, { kind: 'ambiguous', reason: `merge evidence ambiguous: ${latest.merge}'s second parent is not in ${latest.branch}` })
    else if (latest) evidence.set(number, { kind: 'tied', tie: latest })
  }
  return succeed(evidence)
}

/**
 * Judges a node's integration into its landing branch and into the trunk: the mod's S4 record first, else E1, else E2 while its branch exists.
 * @param shared - The observation.
 * @param number - The node.
 * @param ownBranch - The node's unit branch, null for none.
 * @param landing - Where it lands.
 * @param landingBranch - Its landing branch.
 * @param ties - Each node's E1 evidence.
 * @param earlier - The facts gathered so far, its holder's included.
 * @returns The trunk and holder evidence, or the read that failed.
 */
async function judgeEvidence(shared: Shared, number: number, ownBranch: string | null, landing: Landing, landingBranch: string | null, ties: Map<number, TieEvidence>,
  earlier: Map<number, NodeFacts>): Promise<Result<{ trunk: Evidence; holder: Evidence }>> {
  const intoLanding = await judgeInto(shared, number, ownBranch, landingBranch, ties.get(number))
  if (!intoLanding.isOk) return intoLanding
  if (landing.kind !== 'holder') return succeed({ trunk: landing.kind === 'trunk' ? intoLanding.value : { kind: 'none' }, holder: { kind: 'none' } })
  const holderTrunk = earlier.get(landing.issue)?.trunk ?? { kind: 'none' }
  const nested = ties.get(number)
  const trunk: Evidence = intoLanding.value.kind === 'proven' && holderTrunk.kind === 'proven' ? { kind: 'proven', position: nested?.kind === 'tied' && nested.tie.position !== null ? nested.tie.position : holderTrunk.position }
    : holderTrunk.kind === 'unknown' && intoLanding.value.kind === 'proven' ? holderTrunk : { kind: 'none' }
  return succeed({ trunk, holder: intoLanding.value })
}

/**
 * Judges a node's integration into one branch.
 * @param shared - The observation.
 * @param number - The node.
 * @param ownBranch - The node's unit branch, null for none.
 * @param target - The branch, null when there is none.
 * @param tie - The node's E1 evidence into it.
 * @returns The evidence, or the read that failed.
 */
async function judgeInto(shared: Shared, number: number, ownBranch: string | null, target: string | null, tie: TieEvidence | undefined): Promise<Result<Evidence>> {
  if (!target) return succeed({ kind: 'none' })
  const isTrunk = target === shared.trunk
  const record = await readChildRecord(shared, number, target)
  if (!record.isOk) return succeed({ kind: 'unknown', reason: record.error })
  const tiePosition = tie?.kind === 'tied' ? tie.tie.position : null
  if (record.value) {
    if (record.value.state === 'unknown-end') return succeed({ kind: 'unknown', reason: `#${number}'s child unit has an unknown slice end (${record.value.end.kind})` })
    if (!isIntegratedChild(record.value) && record.value.state !== 'concluded') return succeed({ kind: 'none' })
    const position = !isTrunk ? null : tiePosition ?? (ownBranch ? await locateOnTrunk(shared, `refs/heads/${ownBranch}`) : null)
    return succeed({ kind: 'proven', position })
  }
  if (tie?.kind === 'ambiguous') return succeed({ kind: 'unknown', reason: tie.reason })
  if (tie?.kind === 'tied') return succeed({ kind: 'proven', position: isTrunk ? tie.tie.position : null })
  if (!ownBranch) return succeed({ kind: 'none' })
  const moved = await hasMovedSinceCut(shared.port.processes, ownBranch)
  if (!moved.isOk) return succeed({ kind: 'unknown', reason: moved.error })
  if (!moved.value) return succeed({ kind: 'none' })
  const contained = await judgeAncestry(shared.port.processes, `refs/heads/${ownBranch}`, `refs/heads/${target}`)
  if (contained.kind === 'unreadable') return succeed({ kind: 'unknown', reason: describeReadFailure(contained.failure) })
  if (contained.kind === 'no') return succeed({ kind: 'none' })
  return succeed({ kind: 'proven', position: isTrunk ? await locateOnTrunk(shared, `refs/heads/${ownBranch}`) : null })
}

/**
 * Finds the first trunk commit, oldest first, that contains a commit: containment is monotone along a first-parent chain, so a binary search.
 * @param shared - The observation.
 * @param commit - The commit.
 * @returns Its trunk position, null when the trunk does not contain it or a read failed.
 */
async function locateOnTrunk(shared: Shared, commit: string): Promise<number | null> {
  const search = async (low: number, high: number): Promise<number | null> => {
    if (low > high) return null
    const middle = Math.floor((low + high) / 2)
    const entry = shared.trunkChain[middle]
    if (!entry) return null
    const contains = (await judgeAncestry(shared.port.processes, commit, entry.sha)).kind === 'yes'
    if (!contains) return search(middle + 1, high)
    return low === middle ? middle : await search(low, middle - 1) ?? middle
  }
  return search(0, shared.trunkChain.length - 1)
}

/**
 * Reads the child-unit record of a branch that holds a node, reading each branch's child units once per observation.
 * @param shared - The observation.
 * @param number - The node.
 * @param branch - The branch.
 * @returns The child unit, null for none, or the read that failed.
 */
async function readChildRecord(shared: Shared, number: number, branch: string): Promise<Result<ChildUnit | null>> {
  const children = shared.children.get(branch) ?? readBranchChildren(shared.port, branch, shared.context.git)
  shared.children.set(branch, children)
  const read = await children
  if (!read.isOk) return fail(`the child units of ${branch} are unreadable: ${read.error}`)
  return succeed(read.value.find(each => each.identity.issues.includes(number)) ?? null)
}

/**
 * Judges whether a node with no unit may start, by spawn's own start judgement exactly.
 * @param shared - The observation.
 * @param number - The node.
 * @param rootIssue - The root.
 * @param openBlockers - Its open blockers.
 * @param delivered - What the blockers' `delivered` labels are judged against.
 * @returns Free, waiting, or unknown with the read that failed, with the blockers spawn keeps, the delivered ones dropped, and each conflict.
 */
async function judgeStart(shared: Shared, number: number, rootIssue: HierarchyIssue, openBlockers: HierarchyIssue[],
  delivered: DeliveredContext): Promise<{ fact: StartFact; kept: number[]; conflicts: Map<number, string> }> {
  const all = { kept: openBlockers.map(blocker => blocker.number), conflicts: new Map<number, string>() }
  const start = await settle(judgeStartBase(shared.port, chainOf(number, shared, rootIssue), openBlockers, delivered, shared.start))
  if (!start.isOk) return { fact: { kind: 'unknown', reason: start.error }, ...all }
  if (!start.value.isOk) return { fact: { kind: 'unknown', reason: start.value.error }, ...all }
  const judged = start.value.value
  if (judged.kind === 'held') return { fact: { kind: 'waiting' }, ...all }
  return { fact: judged.base.isReady ? { kind: 'free' } : { kind: 'waiting' }, kept: judged.blockers, conflicts: judged.conflicts }
}

/**
 * Judges a node's own `delivered` label by the shared rule, from the unit branch the observation already read.
 * @param delivered - What the label is judged against.
 * @param number - The node.
 * @param isOpen - Whether it is open.
 * @param labels - Its labels.
 * @param ownBranch - Its unit branch, null when it has none.
 * @param unit - Its unit as read, or why the read failed.
 * @returns The fact the model renders.
 */
async function judgeOwnDelivered(delivered: DeliveredContext, number: number, isOpen: boolean, labels: string[], ownBranch: string | null,
  unit: Result<UnitFactRead> | undefined): Promise<DeliveredFact> {
  if (!isOpen || !labels.includes('delivered')) return { kind: 'none' }
  const branch: UnitBranch = unit && !unit.isOk ? { kind: 'unknown', reason: unit.error }
    : ownBranch === null ? { kind: 'absent' } : { kind: 'found', value: { branch: ownBranch, session: null, isSpawned: false } }
  const label = judgeDeliveredLabel(number, isOpen, labels, { live: delivered.live, branch, pulls: await delivered.pulls() })
  return label.kind === 'conflict' ? { kind: 'unknown', reason: describeConflict(label.parts) } : label.kind === 'unreadable' ? { kind: 'unknown', reason: label.reason }
    : { kind: label.kind === 'delivered' ? 'delivered' : 'none' }
}

/**
 * Describes the open blockers that keep a node waiting: every open one that is no ancestor and is not already integrated where it lands,
 * placed by the tree, or by its ancestor chain when it sits outside the tree.
 * @param shared - The observation.
 * @param number - The node.
 * @param rootIssue - The root.
 * @param openBlockers - Its open blockers.
 * @param landingBranch - Its landing branch.
 * @param earlier - The facts gathered so far.
 * @param conflicts - Each conflicting blocker's text.
 * @returns The blockers, in number order, or the read that failed.
 */
async function describeBlockers(shared: Shared, number: number, rootIssue: HierarchyIssue, openBlockers: number[], landingBranch: string | null,
  earlier: Map<number, NodeFacts>, conflicts: Map<number, string>): Promise<Result<BlockerFact[]>> {
  const ancestors = new Set(chainOf(number, shared, rootIssue).map(issue => issue.number))
  const parent = shared.parents.get(number)
  const facts: BlockerFact[] = []
  for (const blocker of [...openBlockers].sort((a, b) => a - b).filter(each => !ancestors.has(each))) {
    const fact = earlier.get(blocker)
    if (fact && (fact.trunk.kind === 'proven' || fact.landing.kind === 'holder' && fact.holder.kind === 'proven' && landingBranch !== null && fact.landing.issue === landingOf(shared, number).owner)) continue
    const node = shared.nodes.get(blocker)
    if (node) {
      const container = shared.parents.get(blocker)
      const isBranchless = node.children.length > 0 && readUnit(shared, blocker)?.kind === 'none'
      const unsettled = isBranchless ? await listContainerGap(shared, node, landingBranch) : succeed(undefined)
      if (!unsettled.isOk) return unsettled
      facts.push({ number: blocker, place: { kind: 'tree', container: container === shared.root || container === parent ? null : container ?? null }, isLeaf: !node.children.length,
        ...unsettled.value ? { unsettled: unsettled.value } : {}, ...conflicts.has(blocker) ? { conflict: conflicts.get(blocker) } : {} })
      continue
    }
    const chains = await shared.start.ancestors([blocker])
    if (!chains.isOk) return chains
    const chain = chains.value.get(blocker) ?? []
    facts.push({ number: blocker, place: chain.some(issue => issue.number === shared.root) ? { kind: 'tree', container: chain[0]?.number ?? null } : { kind: 'outside' }, isLeaf: true,
      ...conflicts.has(blocker) ? { conflict: conflicts.get(blocker) } : {} })
  }
  return succeed(facts)
}

/**
 * Lists a branchless container blocker's descendants that are not settled where the blocked node lands.
 * @param shared - The observation.
 * @param container - The container.
 * @param landingBranch - Where the blocked node lands.
 * @returns The unsettled descendants, or the read that failed.
 */
async function listContainerGap(shared: Shared, container: HierarchyNode, landingBranch: string | null): Promise<Result<number[]>> {
  if (!landingBranch) return succeed(flattenOpen(container.children))
  const unsettled = await listUnsettled(shared.port, container.children, landingBranch, shared.context)
  return unsettled.isOk ? succeed(unsettled.value.map(each => each.issue)) : unsettled
}

/**
 * Judges a pure container by the integration settlement rule: complete when no unfinished live descendant is unsettled where it lands, naming the open decision
 * tickets and the open delivered children that are not integrated.
 * @param shared - The observation.
 * @param node - The container's tree.
 * @param landingBranch - Where it lands, null when it has no branch to land in.
 * @returns The verdict, or the read that failed.
 */
async function judgeContainer(shared: Shared, node: HierarchyNode, landingBranch: string | null): Promise<Result<ContainerFact>> {
  const labels = new Map(flattenAll(node.children).map(each => [each.issue.number, each.issue]))
  const name = (issue: number): string | null => {
    const found = labels.get(issue)
    if (found && isDecisionTicket(found)) return `decision #${issue} open`
    return found?.labels.includes('delivered') ? `delivered #${issue} not integrated` : null
  }
  if (!landingBranch) {
    const open = flattenOpen(node.children)
    return succeed({ isComplete: !open.length, unfinished: open.map(name).filter((each): each is string => each !== null) })
  }
  const unsettled = await listUnsettled(shared.port, node.children, landingBranch, shared.context)
  if (!unsettled.isOk) return unsettled
  return succeed({ isComplete: !unsettled.value.length, unfinished: [...new Set(unsettled.value.map(each => name(each.issue)).filter((each): each is string => each !== null))] })
}

/**
 * Lists a forest's open issues.
 * @param forest - The forest.
 * @returns The open issues, in tree order.
 */
function flattenOpen(forest: HierarchyNode[]): number[] {
  return flattenAll(forest).filter(node => node.issue.state === 'OPEN').map(node => node.issue.number)
}

/**
 * Lists a forest's nodes, each before its children.
 * @param forest - The forest.
 * @returns The nodes.
 */
function flattenAll(forest: HierarchyNode[]): HierarchyNode[] {
  return forest.flatMap(node => [node, ...flattenAll(node.children)])
}

/**
 * Reads a first-parent chain with each commit's parents and subject, newest first.
 * @param port - The engine calls.
 * @param range - The revisions: a tip, optionally followed by `--not` and what to leave out.
 * @returns The chain, or why git could not read it.
 */
async function readChain(port: EnginePort, range: string[]): Promise<Result<ChainEntry[]>> {
  const read = await readGitText(port.processes, ['log', '--first-parent', chainFormat, ...range, '--'])
  if (!read.isOk) return fail(`the first-parent chain of ${range.join(' ')} is unreadable (\`git log --first-parent ${range.join(' ')}\`): ${read.error}`)
  return succeed(read.value.split('\n').filter(Boolean).map(line => {
    const [sha = '', parents = '', ...subject] = line.split('\t')
    return { sha, parents: parents.split(' ').filter(Boolean), subject: subject.join('\t') }
  }))
}

/**
 * Reads a node's unit as the observation read it.
 * @param shared - The observation.
 * @param number - The node.
 * @returns The unit, undefined when its read failed or it was not read.
 */
function readUnit(shared: Shared, number: number): UnitFactRead | undefined {
  const read = shared.units.get(number)
  return read?.isOk ? read.value : undefined
}
