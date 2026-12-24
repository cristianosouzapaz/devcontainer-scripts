import type { WorkingAgreementForm, WorkingAgreementRead, WorkingAgreementStart } from '../../types'
import { flattenTree, nameIssues } from '../domain/hierarchy'
import { isLiveIssue, readAncestors, readChildren, readDescendants } from '../lib/hierarchy'
import type { HierarchyIssue, HierarchyNode } from '../lib/hierarchy'
import { fail, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { describeConflict, judgeIssueDelivered } from './delivered-label'
import type { DeliveredContext } from './delivered-label'
import type { EnginePort } from './engine-port'
import { listUnsettled, readSettleContext } from './hierarchy'
import { describeHeld, describeUnsettled, walkToHolder } from './hierarchy-pure'
import type { Resolver } from './hierarchy-pure'
import { readIntegrationGap, resolveDependencyBase } from './unit-state'
import { readDefaultBase } from './unit-state-pure'
import type { Base } from './unit-state-pure'

/**
 * Where a new unit would start: held at a branchless integration issue, or the base or what it waits for, with the open blockers kept once
 * the delivered ones are dropped and each conflicting blocker's text.
 */
type StartBase = { kind: 'held'; issue: number } | { kind: 'base'; base: Base; blockers: number[]; conflicts: Map<number, string> }

/** An open blocker with its labels, and whether it is a container with no unit branch, which only its descendants can satisfy. */
interface Blocker { issue: number; labels: string[]; isBranchless: boolean }

/**
 * The reads a start judgement makes: unit branches, which its caller always resolves, and sub-issues, ancestor chains and descendants,
 * which a caller that judges many issues answers from what it read once; any of those left out are read here, as for one issue.
 */
export interface StartReads {
  resolve: Resolver
  children: (issues: number[]) => Promise<Result<Map<number, HierarchyIssue[]>>>
  ancestors: (issues: number[]) => Promise<Result<Map<number, HierarchyIssue[]>>>
  descendants: (root: number) => Promise<Result<HierarchyNode[]>>
}

/**
 * Answers op 1's start form: judges where a new unit would start from the unit branches the caller resolved, or names every issue whose
 * branch is still missing, in one answer: the ancestors, the blockers, and the ancestors and descendants of each container blocker.
 * @param port - The engine calls, a sharing port, since the numbers and the judgement make the same GitHub reads.
 * @param form - The start form.
 * @param pulls - The open PRs, read once for every start of the op-1 call.
 * @returns The missing issues or the judgement; unreadable, naming the read, when one it needs failed.
 */
export async function answerStart(port: EnginePort, form: Extract<WorkingAgreementForm, { form: 'start' }>, pulls: DeliveredContext['pulls']): Promise<WorkingAgreementRead<WorkingAgreementStart>> {
  const known = new Map(form.resolved)
  const missing = new Set((await listNeeded(port, form.chain, form.blockers)).filter(issue => !known.has(issue)))
  const resolve: Resolver = issue => {
    const branch = known.get(issue)
    if (branch) return Promise.resolve(branch)
    // why: the hierarchy may have changed since the numbers were listed, so an issue the judgement meets unresolved is named too, never resolved by the core's own rule.
    missing.add(issue)
    return Promise.resolve({ kind: 'unknown', reason: `#${issue}'s unit branch was not resolved` })
  }
  const live = form.live.kind === 'found' ? succeed(form.live.value) : fail(form.live.reason)
  const judged = missing.size ? null : await judgeStartBase(port, form.chain, form.blockers, { live, pulls, resolve }, { resolve })
  if (missing.size || !judged) return { kind: 'found', value: { kind: 'unresolved', issues: [...missing] } }
  if (!judged.isOk) return { kind: 'unreadable', why: judged.error }
  return { kind: 'found', value: judged.value.kind === 'held' ? judged.value : { ...judged.value, conflicts: [...judged.value.conflicts] } }
}

/**
 * Lists every issue whose unit branch a start judgement may ask for; a read that fails adds none, since the judgement makes it again and
 * names its failure.
 * @param port - The engine calls.
 * @param chain - The issue's complete ancestor chain.
 * @param blockers - The issue's open blockers.
 * @returns The issue numbers.
 */
async function listNeeded(port: EnginePort, chain: HierarchyIssue[], blockers: HierarchyIssue[]): Promise<number[]> {
  const ancestors = new Set(chain.map(ancestor => ancestor.number))
  const judged = blockers.map(blocker => blocker.number).filter(blocker => !ancestors.has(blocker))
  const children = judged.length ? await readChildren(port.processes, judged) : succeed(new Map<number, HierarchyIssue[]>())
  const containers = children.isOk ? judged.filter(blocker => (children.value.get(blocker) ?? []).some(isLiveIssue)) : []
  const above = containers.length ? await readAncestors(port.processes, containers) : succeed(new Map<number, HierarchyIssue[]>())
  const below = await Promise.all(containers.map(container => readDescendants(port.processes, container)))
  return [...ancestors, ...judged, ...above.isOk ? [...above.value.values()].flat().map(issue => issue.number) : [],
    ...below.flatMap(forest => forest.isOk ? flattenTree(forest.value).map(node => node.issue.number) : [])]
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
 * @param known - The caller's own resolver, and the reads a caller that judges many issues answers from what it read once.
 * @returns Held, or the base or what the issue waits for with the blockers kept; or the read that failed.
 */
export async function judgeStartBase(port: EnginePort, chain: HierarchyIssue[], blockers: HierarchyIssue[], context: DeliveredContext,
  known: Pick<StartReads, 'resolve'> & Partial<StartReads>): Promise<Result<StartBase>> {
  const reads: StartReads = { children: issues => readChildren(port.processes, issues), ancestors: issues => readAncestors(port.processes, issues),
    descendants: root => readDescendants(port.processes, root), ...known }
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
    // read site: start-base.classifyBlockers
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
  const reasons: string[] = []
  for (const blocker of blockers) {
    const gap = blocker.isBranchless ? await readContainerGap(port, blocker.issue, branch, reads)
      : await readIntegrationGap(port, blocker.issue, branch, null, null, await reads.resolve(blocker.issue))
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
    const gap = await readContainerGap(port, blocker.issue, branch, reads)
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
 * @param reads - The reads the judgement makes.
 * @returns What the issue waits for, or null when every unfinished descendant is integrated there.
 */
async function readContainerGap(port: EnginePort, container: number, branch: string, reads: StartReads): Promise<string | null> {
  const forest = await reads.descendants(container)
  if (!forest.isOk) return forest.error
  const context = await readSettleContext(port, reads.resolve)
  if (!context.isOk) return context.error
  const unsettled = await listUnsettled(port, forest.value, branch, context.value)
  if (!unsettled.isOk) return unsettled.error
  return unsettled.value.length ? `its dependency #${container} is a container whose descendants are not integrated into ${branch}: ${describeUnsettled(unsettled.value)}` : null
}
