import type { ProgressModel, ProgressNode, ProgressState } from '../../types'
import { isRecord } from '../lib/guards'
import { fail, succeed } from '../lib/result'
import type { Result } from '../lib/result'

/** Where a node's unit stands: recorded by a spawn record or a session declaration, inferred from a branch alone, none, or unknown. */
export type UnitFact = { kind: 'none' } | { kind: 'recorded'; state: 'working' | 'finished' | 'integrated' } | { kind: 'inferred'; state: 'working' | 'integrated' }
  | { kind: 'unknown'; reason: string }

/** Whether a node's work is proven integrated into a target branch: at a trunk position, not proven, or unknown or ambiguous with why. */
export type Evidence = { kind: 'proven'; position: number | null } | { kind: 'none' } | { kind: 'unknown'; reason: string }

/** Where a node lands: the trunk, a nearer holder's branch, or held at a branchless integration issue. */
export type Landing = { kind: 'trunk' } | { kind: 'holder'; issue: number } | { kind: 'held'; issue: number }

/** Whether spawn's start judgement lets a node with no unit start: free, waiting, or unknown with why. */
export type StartFact = { kind: 'free' } | { kind: 'waiting' } | { kind: 'unknown'; reason: string }

/** An open blocker that counts, as the state names it: where it sits, and for a branchless container blocker the descendants it waits on. */
export interface BlockerFact { number: number; place: { kind: 'tree'; container: number | null } | { kind: 'outside' }; unsettled?: number[]; isLeaf: boolean; conflict?: string }

/** The shared `delivered` judgement of a node's own label: none, delivered, or unknown naming the conflict or the read. */
export type DeliveredFact = { kind: 'none' } | { kind: 'delivered' } | { kind: 'unknown'; reason: string }

/** A pure container's integration settlement verdict: complete, or the unfinished descendants named. */
export interface ContainerFact { isComplete: boolean; unfinished: string[] }

/** What one observation established of a node, from which the model is built. */
export interface NodeFacts {
  number: number
  /** The native parent: the root for a first-level node. */
  parent: number
  isOpen: boolean
  labels: string[]
  /** The node's children that are drawn: live, and not decision tickets. */
  children: number[]
  unit: UnitFact
  /** Whether the node has a unit branch of its own: a container without one is a pure container. */
  hasUnitBranch: boolean
  /** Its own `delivered` label, judged by the rule plan and spawn share. */
  delivered: DeliveredFact
  landing: Landing
  /** Integration into the trunk: the mod's S4 record first, else E1, else E2. */
  trunk: Evidence
  /** Integration into the holder's branch, for a node whose landing is a holder. */
  holder: Evidence
  start: StartFact
  /** The open blockers that count, in number order. */
  blockers: BlockerFact[]
  /** A pure container's S4 verdict. */
  container: ContainerFact | null
}

/** A node's state before layout: the drawn state with its words, and whether it is done and counted. */
interface Judged { state: ProgressState; word: string; blockers: string[]; suffix: string | null; reason: string | null; position: number | null; isDone: boolean; isCounted: boolean }

/** The finished and total counts of a subtree. */
interface SubtreeCounts { done: number; total: number }

/** The rank of each branch row's state among its siblings: what waits on an action comes first. */
const branchRank: Record<ProgressState, number> = {
  ready: 0, working: 1, unknown: 2, in: 3, 'container-open': 4, held: 5, blocked: 6, todo: 7, merged: 8, closed: 8, delivered: 8, 'container-done': 8,
}

/** The states the model counts as done. */
const doneStates: ReadonlySet<ProgressState> = new Set(['merged', 'closed', 'delivered'])

/**
 * Words a drawn row's state as the pane shows it whole.
 * @param node - The row.
 * @returns The state text, such as `blocked by` and the blocker numbers, or `ready · merge it`.
 */
export function describeNodeState(node: Pick<ProgressNode, 'word' | 'blockers' | 'suffix' | 'reason'>): string {
  const head = [node.word, node.blockers.join(', '), node.reason ?? ''].filter(Boolean).join(' ')
  return node.suffix ? `${head} · ${node.suffix}` : head
}

/**
 * Decodes a persisted model for the view: every field the view draws, with its type.
 * @param text - The file's text.
 * @returns The model, or why the file holds none.
 */
export function decodePersistedModel(text: string): Result<ProgressModel> {
  const parsed = parseJson(text)
  if (!isRecord(parsed)) return fail('is not a JSON object')
  const numbers = ['observed_at', 'completed_at', 'done', 'total'].filter(field => typeof parsed[field] !== 'number')
  if (numbers.length) return fail(`has no number in ${numbers.join(', ')}`)
  if (!isRoadmap(parsed.roadmap) || !Array.isArray(parsed.nodes) || !parsed.nodes.every(isNode) || typeof parsed.decisionsOpen !== 'boolean'
    || !isNullable(parsed.milestone, 'string') || !isNullable(parsed.root, 'number') || !isNullable(parsed.trunk, 'string')) {
    return fail('holds a field of the wrong shape')
  }
  return succeed(parsed as unknown as ProgressModel)
}

/**
 * Builds the model's rows, counts and order from one observation's facts, by the shared contract: the precedence table, the container rule,
 * the counting rule and the two-section layout.
 * @param root - The root issue.
 * @param top - The root's drawn children, in number order.
 * @param facts - Every drawn node's facts, by number.
 * @param decisionsUnderRoot - Whether an open decision ticket sits directly under the root.
 * @returns The rows in drawn order, and the done and total counts.
 */
export function layoutModel(root: number, top: number[], facts: ReadonlyMap<number, NodeFacts>, decisionsUnderRoot: boolean): Pick<ProgressModel, 'done' | 'total' | 'decisionsOpen' | 'nodes'> {
  const judged = new Map<number, Judged>()
  const judge = (number: number): Judged => {
    const known = judged.get(number)
    if (known) return known
    const fact = facts.get(number)
    if (!fact) throw new Error(`#${number} has no facts`)
    const counts = fact.children.length ? countSubtree(fact.children, facts, judge) : null
    const result = judgeNode(fact, counts, facts)
    judged.set(number, result)
    return result
  }
  const all = [...facts.keys()].filter(number => number !== root)
  for (const number of all) judge(number)
  const counted = all.filter(number => judged.get(number)?.isCounted)
  const done = counted.filter(number => judged.get(number)?.isDone).length
  return { done, total: counted.length, decisionsOpen: decisionsUnderRoot, nodes: placeRows(root, top, facts, judged) }
}

/**
 * Counts the done and counted nodes of a subtree.
 * @param children - The subtree's top nodes.
 * @param facts - Every node's facts.
 * @param judge - Judges a node.
 * @returns The done and counted totals.
 */
function countSubtree(children: number[], facts: ReadonlyMap<number, NodeFacts>, judge: (number: number) => Judged): SubtreeCounts {
  return children.reduce((sum, child) => {
    const own = judge(child)
    const below = facts.get(child)?.children.length ? countSubtree(facts.get(child)?.children ?? [], facts, judge) : { done: 0, total: 0 }
    return { done: sum.done + below.done + (own.isCounted && own.isDone ? 1 : 0), total: sum.total + below.total + (own.isCounted ? 1 : 0) }
  }, { done: 0, total: 0 })
}

/**
 * Judges one node by the precedence table, or, for a pure container, by rows 1-2 and the container rule.
 * @param fact - The node's facts.
 * @param counts - Its subtree's counts, null for a leaf.
 * @param facts - Every node's facts, to word a blocker.
 * @returns The node's state, words, position and counting.
 */
function judgeNode(fact: NodeFacts, counts: SubtreeCounts | null, facts: ReadonlyMap<number, NodeFacts>): Judged {
  const isPure = counts !== null && !fact.hasUnitBranch && fact.unit.kind === 'none'
  const tally = counts ? `${counts.done} of ${counts.total} done` : null
  const make = (state: ProgressState, word: string, extra: Partial<Judged> = {}): Judged =>
    ({ state, word, blockers: [], suffix: null, reason: null, position: null, isDone: doneStates.has(state), isCounted: !isPure, ...extra })
  const unknown = (reason: string): Judged => make('unknown', '?', { reason, suffix: isPure ? null : tally })
  if (!fact.isOpen) {
    return fact.trunk.kind === 'proven' && fact.trunk.position !== null ? make('merged', 'merged', { position: fact.trunk.position, suffix: tally }) : make('closed', 'closed', { suffix: tally })
  }
  if (isPure) {
    const container = fact.container ?? { isComplete: false, unfinished: [] }
    const position = fact.trunk.kind === 'proven' ? fact.trunk.position : null
    return container.isComplete ? make('container-done', tally ?? '', { position, isDone: true })
      : make('container-open', tally ?? '', { suffix: container.unfinished.length ? container.unfinished.join(', ') : null })
  }
  const withTally = (judgedNode: Judged): Judged => tally && !judgedNode.suffix ? { ...judgedNode, suffix: tally } : judgedNode
  if (fact.delivered.kind === 'unknown') return unknown(fact.delivered.reason)
  if (fact.delivered.kind === 'delivered') return withTally(make('delivered', 'delivered'))
  const { unit } = fact
  if (unit.kind === 'unknown') return unknown(unit.reason)
  if (unit.kind !== 'none' && unit.state === 'working') return withTally(make('working', 'working'))
  if (unit.kind === 'recorded' && unit.state === 'finished') return withTally(make('ready', 'ready', { suffix: tally ? `merge it · ${tally}` : 'merge it' }))
  if (fact.trunk.kind === 'unknown') return unknown(fact.trunk.reason)
  if (fact.trunk.kind === 'proven') return withTally(make('merged', 'merged', { position: fact.trunk.position }))
  if (fact.landing.kind === 'holder') {
    if (fact.holder.kind === 'unknown') return unknown(fact.holder.reason)
    if (fact.holder.kind === 'proven') return withTally(make('in', `in #${fact.landing.issue}`))
  }
  if (unit.kind !== 'none') return unknown('merge not provable')
  if (fact.landing.kind === 'held') return withTally(make('held', 'held', { suffix: `integration issue #${fact.landing.issue} has no unit branch` }))
  if (fact.start.kind === 'unknown') return unknown(fact.start.reason)
  if (fact.start.kind === 'waiting') return withTally(make('blocked', 'blocked by', { blockers: fact.blockers.map(blocker => nameBlocker(blocker, facts)) }))
  return withTally(make('todo', 'todo'))
}

/**
 * Names a counting blocker where it sits, as the blocked state lists it.
 * @param blocker - The blocker.
 * @param facts - Every drawn node's facts.
 * @returns `#n (conflict: …)` for a conflicting blocker, else `#n`, `#n (in #C)`, `#n (outside milestone)`, or a branchless container with its unsettled descendants.
 */
function nameBlocker(blocker: BlockerFact, facts: ReadonlyMap<number, NodeFacts>): string {
  if (blocker.conflict) return `#${blocker.number} (${blocker.conflict})`
  if (blocker.unsettled?.length) return `#${blocker.number}: ${blocker.unsettled.map(issue => `#${issue}`).join(', ')}`
  if (blocker.place.kind === 'outside') return `#${blocker.number} (outside milestone)`
  return blocker.place.container !== null && facts.has(blocker.place.container) ? `#${blocker.number} (in #${blocker.place.container})` : `#${blocker.number}`
}

/**
 * Places every judged node in one of the two sections, in drawn order.
 * @param root - The root.
 * @param top - The root's drawn children.
 * @param facts - Every drawn node's facts.
 * @param judged - Every node's judgement.
 * @returns The rows, the trunk first.
 */
function placeRows(root: number, top: number[], facts: ReadonlyMap<number, NodeFacts>, judged: ReadonlyMap<number, Judged>): ProgressNode[] {
  const order = flatten(top, facts)
  const isTrunk = (number: number): boolean => ['merged', 'closed', 'delivered', 'container-done'].includes(judged.get(number)?.state ?? '')
  const row = (number: number, section: ProgressNode['section'], depth: number): ProgressNode => {
    const { state, word, blockers, suffix, reason, position } = judged.get(number) as Judged
    return { number, section, depth, state, word, blockers, suffix, reason, position }
  }
  const trunk = order.filter(isTrunk)
  const descendantPositions = (number: number): number[] => flatten(facts.get(number)?.children ?? [], facts).map(each => judged.get(each)?.position).filter((each): each is number => each !== null && each !== undefined)
  const unpositioned = trunk.filter(number => judged.get(number)?.state !== 'container-done' && judged.get(number)?.position === null).sort(byNumber)
  const looseContainers = trunk.filter(number => judged.get(number)?.state === 'container-done' && !descendantPositions(number).length).sort(byNumber)
  const depthOf = (number: number): number => facts.get(number)?.parent === root || !facts.has(facts.get(number)?.parent ?? root) ? 0 : 1 + depthOf(facts.get(number)?.parent ?? root)
  const merged = trunk.filter(number => judged.get(number)?.position !== null && judged.get(number)?.state !== 'container-done')
    .sort((a, b) => (judged.get(a)?.position ?? 0) - (judged.get(b)?.position ?? 0) || depthOf(a) - depthOf(b) || a - b)
  const placed: number[] = [...unpositioned, ...looseContainers]
  const containers = trunk.filter(number => judged.get(number)?.state === 'container-done' && descendantPositions(number).length)
  for (const number of merged) {
    placed.push(number)
    for (const container of containers.filter(each => !placed.includes(each) && Math.max(...descendantPositions(each)) <= (judged.get(number)?.position ?? 0)
      && flatten(facts.get(each)?.children ?? [], facts).filter(child => judged.get(child)?.position !== null && judged.get(child)?.position !== undefined).every(child => placed.includes(child))).sort(byNumber)) {
      placed.push(container)
    }
  }
  for (const container of containers.filter(each => !placed.includes(each)).sort(byNumber)) placed.push(container)
  const branchRows = order.filter(number => !isTrunk(number))
  return [...placed.map(number => row(number, 'trunk', 0)), ...placeBranches(branchRows, root, facts, judged, isTrunk).map(([number, depth]) => row(number, 'branch', depth))]
}

/**
 * Orders the branch rows as a forest under the trunk: each under its native parent when that parent is a branch row, a blocked row under its
 * first open leaf blocker that is a sibling branch row, siblings by rank then number.
 * @param rows - The branch rows.
 * @param root - The root.
 * @param facts - Every drawn node's facts.
 * @param judged - Every node's judgement.
 * @param isTrunk - Whether a node is drawn on the trunk.
 * @returns Each row with its depth, in drawn order.
 */
function placeBranches(rows: number[], root: number, facts: ReadonlyMap<number, NodeFacts>, judged: ReadonlyMap<number, Judged>, isTrunk: (number: number) => boolean): [number, number][] {
  const inBranch = new Set(rows)
  const nativeParent = (number: number): number => {
    const parent = facts.get(number)?.parent ?? root
    return parent !== root && inBranch.has(parent) && !isTrunk(parent) ? parent : root
  }
  const under = new Map<number, number>(rows.map(number => [number, nativeParent(number)]))
  for (const number of rows.filter(each => judged.get(each)?.state === 'blocked')) {
    const blocker = (facts.get(number)?.blockers ?? []).filter(each => each.isLeaf && inBranch.has(each.number) && nativeParent(each.number) === nativeParent(number))
      .map(each => each.number).sort(byNumber)[0]
    if (blocker !== undefined) under.set(number, blocker)
  }
  const drawn = breakCycles(rows, under, nativeParent)
  const childrenOf = (parent: number): number[] => rows.filter(number => drawn.get(number) === parent)
    .sort((a, b) => branchRank[judged.get(a)?.state ?? 'todo'] - branchRank[judged.get(b)?.state ?? 'todo'] || a - b)
  const walk = (parent: number, depth: number): [number, number][] => childrenOf(parent).flatMap(number => [[number, depth] as [number, number], ...walk(number, depth + 1)])
  return walk(root, 1)
}

/**
 * Breaks each cycle the blocked rows' re-hanging made: its lowest-numbered member goes back under its native parent.
 * @param rows - The branch rows.
 * @param under - Each row's parent in the drawing.
 * @param nativeParent - A row's native parent in the drawing.
 * @returns Each row's parent in the drawing, with no cycle left.
 */
function breakCycles(rows: number[], under: ReadonlyMap<number, number>, nativeParent: (number: number) => number): Map<number, number> {
  const climb = (drawing: ReadonlyMap<number, number>, current: number, seen: number[]): number[] =>
    seen.includes(current) ? seen.slice(seen.indexOf(current)) : drawing.has(current) ? climb(drawing, drawing.get(current) ?? current, [...seen, current]) : []
  return rows.reduce((drawing, start) => {
    const cycle = climb(drawing, start, [])
    if (!cycle.length) return drawing
    const lowest = Math.min(...cycle)
    return new Map([...drawing, [lowest, nativeParent(lowest)]])
  }, new Map(under))
}

/**
 * Lists a forest's nodes, each before its children, in native order.
 * @param top - The forest's top nodes.
 * @param facts - Every node's facts.
 * @returns The nodes.
 */
function flatten(top: number[], facts: ReadonlyMap<number, NodeFacts>): number[] {
  return top.flatMap(number => [number, ...flatten(facts.get(number)?.children ?? [], facts)])
}

/**
 * Orders two issue numbers.
 * @param a - One.
 * @param b - The other.
 * @returns Their difference.
 */
function byNumber(a: number, b: number): number {
  return a - b
}

/**
 * Parses JSON without throwing.
 * @param text - The text.
 * @returns The value, or undefined when the text is no JSON.
 */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * Tells whether a value is of a type, or null.
 * @param value - The value.
 * @param type - The type `typeof` names.
 * @returns Whether it is.
 */
function isNullable(value: unknown, type: 'string' | 'number'): boolean {
  return value === null || typeof value === type
}

/**
 * Tells whether a value is a model's roadmap.
 * @param value - The value.
 * @returns Whether it is.
 */
function isRoadmap(value: unknown): boolean {
  if (!isRecord(value)) return false
  if (value.kind === 'none') return true
  if (value.kind === 'one') return typeof value.number === 'number'
  return value.kind === 'several' && Array.isArray(value.candidates) && value.candidates.every(each => typeof each === 'number')
}

/**
 * Tells whether a value is a drawn row the view can draw.
 * @param value - The value.
 * @returns Whether it is.
 */
function isNode(value: unknown): boolean {
  return isRecord(value) && typeof value.number === 'number' && typeof value.depth === 'number' && typeof value.state === 'string' && value.state in branchRank
    && (value.section === 'trunk' || value.section === 'branch') && typeof value.word === 'string' && Array.isArray(value.blockers)
    && value.blockers.every(each => typeof each === 'string') && isNullable(value.suffix, 'string') && isNullable(value.reason, 'string') && isNullable(value.position, 'number')
}
