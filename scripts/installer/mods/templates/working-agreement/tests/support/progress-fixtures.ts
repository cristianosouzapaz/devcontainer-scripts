import type { ProgressState } from '../../types'

/** An issue of a progress case as GitHub holds it: open, live, unlabelled and with no parent unless given. */
interface FixtureIssue {
  state?: 'OPEN' | 'CLOSED'
  stateReason?: 'COMPLETED' | 'NOT_PLANNED' | 'DUPLICATE' | null
  labels?: string[]
  parent?: number
  blockedBy?: number[]
  milestone?: string
}

/** A commit of a progress case: its parents and its subject, unique in the case so that real git gives every commit its own id. */
interface FixtureCommit { parents: string[]; subject: string }

/**
 * A progress case's repository: `main` at `m0`, the commits, the local branches, and each branch's reflog: `created` names the branch its
 * oldest entry says it was created from, at its `cuts` commit (its tip when unlisted), and a `moved` branch has one more entry, at its tip.
 */
interface FixtureGraph {
  commits: Record<string, FixtureCommit>
  refs: Record<string, string>
  created: Record<string, string>
  moved: string[]
  cuts: Record<string, string>
}

/** One expected row: its number, section, depth, drawn state and its whole state text. */
interface ExpectedRow { number: number; section: 'trunk' | 'branch'; depth: number; state: ProgressState; text: string }

/** The model a case must yield, written by hand from the shared contract, without unit records. */
export interface ExpectedModel {
  roadmap: { kind: 'one'; number: number } | { kind: 'none' } | { kind: 'several'; candidates: number[] }
  milestone: string | null
  trunk: string | null
  done: number
  total: number
  decisionsOpen: boolean
  rows: ExpectedRow[]
}

/**
 * A shared progress case: GitHub's issues, the repository, the expected model, and whether the session runs inside herdr with no unit
 * open, which a `delivered` row needs to be judged at all.
 */
export interface ProgressCase { name: string; issues: Record<number, FixtureIssue>; graph: FixtureGraph; expected: ExpectedModel; isInsideHerdr?: boolean }

/** The roadmap issue every one-roadmap case is under. */
const roadmap: FixtureIssue = { labels: ['roadmap'], milestone: '4.4.3' }

/** The trunk of the one-roadmap cases. */
const trunk = 'chore/1-integrate'

/** The issue's own example: merged work on the trunk in merge order, open work hanging off it, blocked rows under their blockers. */
const example: ProgressCase = {
  name: 'the example graph',
  issues: { 1: roadmap, 801: { parent: 1 }, 802: { parent: 1 }, 803: { parent: 1 }, 807: { parent: 1 }, 808: { parent: 1 },
    809: { parent: 1, blockedBy: [807, 808] }, 810: { parent: 1 }, 811: { parent: 1 }, 812: { parent: 1, blockedBy: [809] } },
  graph: {
    commits: {
      m0: { parents: [], subject: 'root' },
      f801: { parents: ['m0'], subject: 'work 801' }, M1: { parents: ['m0', 'f801'], subject: merge('feat/801-a', trunk) },
      f803: { parents: ['m0'], subject: 'work 803' }, M2: { parents: ['M1', 'f803'], subject: merge('feat/803-c', trunk) },
      f802: { parents: ['m0'], subject: 'work 802' }, M3: { parents: ['M2', 'f802'], subject: merge('feat/802-b', trunk) },
      f807: { parents: ['M3'], subject: 'work 807' }, f808: { parents: ['M3'], subject: 'work 808' },
    },
    refs: { main: 'm0', [trunk]: 'M3', 'feat/807-g': 'f807', 'feat/808-h': 'f808' },
    created: { [trunk]: 'main', 'feat/807-g': trunk, 'feat/808-h': trunk },
    moved: [trunk, 'feat/807-g', 'feat/808-h'],
    cuts: { [trunk]: 'm0', 'feat/807-g': 'M3', 'feat/808-h': 'M3' },
  },
  expected: {
    roadmap: { kind: 'one', number: 1 }, milestone: '4.4.3', trunk, done: 3, total: 9, decisionsOpen: false,
    rows: [
      { number: 801, section: 'trunk', depth: 0, state: 'merged', text: 'merged' },
      { number: 803, section: 'trunk', depth: 0, state: 'merged', text: 'merged' },
      { number: 802, section: 'trunk', depth: 0, state: 'merged', text: 'merged' },
      { number: 807, section: 'branch', depth: 1, state: 'working', text: 'working' },
      { number: 809, section: 'branch', depth: 2, state: 'blocked', text: 'blocked by #807, #808' },
      { number: 812, section: 'branch', depth: 3, state: 'blocked', text: 'blocked by #809' },
      { number: 808, section: 'branch', depth: 1, state: 'working', text: 'working' },
      { number: 810, section: 'branch', depth: 1, state: 'todo', text: 'todo' },
      { number: 811, section: 'branch', depth: 1, state: 'todo', text: 'todo' },
    ],
  },
}

/**
 * Containers: an incomplete pure container with its open child under it, a `wayfinder:map` container whose open decision ticket is left out
 * and named, a not-planned child left out, a complete pure container right after its last merged descendant, a closed child with no merge
 * at the top of the trunk.
 */
const containers: ProgressCase = {
  name: 'containers, exclusions and counting',
  issues: { 1: roadmap, 10: { parent: 1 }, 11: { parent: 10 }, 12: { parent: 10 }, 20: { parent: 1, labels: ['wayfinder:map'] },
    21: { parent: 20, labels: ['wayfinder:research'] }, 22: { parent: 20, state: 'CLOSED', stateReason: 'COMPLETED' },
    30: { parent: 1, state: 'CLOSED', stateReason: 'NOT_PLANNED' }, 40: { parent: 1 }, 41: { parent: 40 } },
  graph: {
    commits: {
      m0: { parents: [], subject: 'root' },
      f11: { parents: ['m0'], subject: 'work 11' }, M1: { parents: ['m0', 'f11'], subject: merge('feat/11-a', trunk) },
      f41: { parents: ['m0'], subject: 'work 41' }, M2: { parents: ['M1', 'f41'], subject: merge('feat/41-d', trunk) },
    },
    refs: { main: 'm0', [trunk]: 'M2', 'feat/11-a': 'f11', 'feat/41-d': 'f41' },
    created: { [trunk]: 'main', 'feat/11-a': trunk, 'feat/41-d': trunk },
    moved: [trunk, 'feat/11-a', 'feat/41-d'],
    cuts: { [trunk]: 'm0', 'feat/11-a': 'm0', 'feat/41-d': 'm0' },
  },
  expected: {
    roadmap: { kind: 'one', number: 1 }, milestone: '4.4.3', trunk, done: 3, total: 4, decisionsOpen: false,
    rows: [
      { number: 22, section: 'trunk', depth: 0, state: 'closed', text: 'closed' },
      { number: 11, section: 'trunk', depth: 0, state: 'merged', text: 'merged' },
      { number: 41, section: 'trunk', depth: 0, state: 'merged', text: 'merged' },
      { number: 40, section: 'trunk', depth: 0, state: 'container-done', text: '1 of 1 done' },
      { number: 10, section: 'branch', depth: 1, state: 'container-open', text: '1 of 2 done' },
      { number: 12, section: 'branch', depth: 2, state: 'todo', text: 'todo' },
      { number: 20, section: 'branch', depth: 1, state: 'container-open', text: '1 of 1 done · decision #21 open' },
    ],
  },
}

/**
 * Merge evidence: a deleted branch merged, a fast-forward with its branch present, an unmoved branch merged, a suppressDest subject, a
 * single-parent commit with a merge's subject, a repeated integration, two names tied to one node, and a branch reopened after its merge.
 */
const evidence: ProgressCase = {
  name: 'merge evidence',
  issues: { 1: roadmap, 2: { parent: 1 }, 3: { parent: 1 }, 4: { parent: 1 }, 5: { parent: 1 }, 6: { parent: 1 }, 7: { parent: 1 }, 8: { parent: 1 }, 9: { parent: 1 } },
  graph: {
    commits: {
      m0: { parents: [], subject: 'root' },
      f2: { parents: ['m0'], subject: 'work 2' }, M2: { parents: ['m0', 'f2'], subject: merge('feat/2-gone', trunk) },
      f3: { parents: ['M2'], subject: 'work 3' },
      f4: { parents: ['f3'], subject: 'work 4' }, M4: { parents: ['f3', 'f4'], subject: merge('feat/4-expired', trunk) },
      f5: { parents: ['M4'], subject: 'work 5' }, M5: { parents: ['M4', 'f5'], subject: "Merge branch 'feat/5-quiet'" },
      S6: { parents: ['M5'], subject: merge('feat/6-squashed', trunk) },
      f7a: { parents: ['S6'], subject: 'work 7a' }, M7a: { parents: ['S6', 'f7a'], subject: merge('feat/7-again', trunk) },
      f8a: { parents: ['M7a'], subject: 'work 8a' }, M8a: { parents: ['M7a', 'f8a'], subject: merge('feat/8-one', trunk) },
      f7b: { parents: ['f7a'], subject: 'work 7b' }, M7b: { parents: ['M8a', 'f7b'], subject: merge('feat/7-again', trunk) },
      f8b: { parents: ['M7b'], subject: 'work 8b' }, M8b: { parents: ['M7b', 'f8b'], subject: merge('fix/8-two', trunk) },
      f9: { parents: ['M8b'], subject: 'work 9' }, M9: { parents: ['M8b', 'f9'], subject: merge('feat/9-reopened', trunk) },
      f9b: { parents: ['f9'], subject: 'work 9b' },
    },
    refs: { main: 'm0', [trunk]: 'M9', 'feat/3-ff': 'f3', 'feat/4-expired': 'f4', 'feat/7-again': 'f7b', 'feat/9-reopened': 'f9b' },
    created: { [trunk]: 'main', 'feat/3-ff': trunk, 'feat/4-expired': trunk, 'feat/7-again': trunk, 'feat/9-reopened': trunk },
    moved: [trunk, 'feat/3-ff', 'feat/7-again', 'feat/9-reopened'],
    cuts: { [trunk]: 'm0', 'feat/3-ff': 'M2', 'feat/4-expired': 'f4', 'feat/7-again': 'S6', 'feat/9-reopened': 'M8b' },
  },
  expected: {
    roadmap: { kind: 'one', number: 1 }, milestone: '4.4.3', trunk, done: 5, total: 8, decisionsOpen: false,
    rows: [
      { number: 2, section: 'trunk', depth: 0, state: 'merged', text: 'merged' },
      { number: 3, section: 'trunk', depth: 0, state: 'merged', text: 'merged' },
      { number: 4, section: 'trunk', depth: 0, state: 'merged', text: 'merged' },
      { number: 5, section: 'trunk', depth: 0, state: 'merged', text: 'merged' },
      { number: 7, section: 'trunk', depth: 0, state: 'merged', text: 'merged' },
      { number: 9, section: 'branch', depth: 1, state: 'working', text: 'working' },
      { number: 8, section: 'branch', depth: 1, state: 'unknown', text: '? merge evidence ambiguous: fix/8-two, feat/8-one' },
      { number: 6, section: 'branch', depth: 1, state: 'todo', text: 'todo' },
    ],
  },
}

/**
 * A holder and its collected child, a `merge_parent` merge on the child's branch, a blocker outside the milestone, a blocker in another
 * container, and a sibling cycle broken at its lowest member.
 */
const holders: ProgressCase = {
  name: 'holders and blockers',
  issues: { 1: roadmap, 10: { parent: 1 }, 12: { parent: 10 }, 20: { parent: 1 }, 21: { parent: 20 }, 31: { parent: 1, blockedBy: [900] },
    32: { parent: 1, blockedBy: [12] }, 40: { parent: 1, blockedBy: [41] }, 41: { parent: 1, blockedBy: [40] }, 900: {} },
  graph: {
    commits: {
      m0: { parents: [], subject: 'root' },
      t1: { parents: ['m0'], subject: 'trunk work' },
      h1: { parents: ['m0'], subject: 'holder work 1' }, c1: { parents: ['h1'], subject: 'child work' }, h2: { parents: ['h1'], subject: 'holder work 2' },
      P: { parents: ['c1', 'h2'], subject: merge('feat/20-holder', 'feat/21-child') },
      M21: { parents: ['h2', 'P'], subject: merge('feat/21-child', 'feat/20-holder') },
    },
    refs: { main: 'm0', [trunk]: 't1', 'feat/20-holder': 'M21', 'feat/21-child': 'P' },
    created: { [trunk]: 'main', 'feat/20-holder': trunk, 'feat/21-child': 'feat/20-holder' },
    moved: [trunk, 'feat/20-holder', 'feat/21-child'],
    cuts: { [trunk]: 'm0', 'feat/20-holder': 'm0', 'feat/21-child': 'h1' },
  },
  expected: {
    roadmap: { kind: 'one', number: 1 }, milestone: '4.4.3', trunk, done: 0, total: 7, decisionsOpen: false,
    rows: [
      { number: 20, section: 'branch', depth: 1, state: 'working', text: 'working · 0 of 1 done' },
      { number: 21, section: 'branch', depth: 2, state: 'in', text: 'in #20' },
      { number: 10, section: 'branch', depth: 1, state: 'container-open', text: '0 of 1 done' },
      { number: 12, section: 'branch', depth: 2, state: 'todo', text: 'todo' },
      { number: 31, section: 'branch', depth: 1, state: 'blocked', text: 'blocked by #900 (outside milestone)' },
      { number: 32, section: 'branch', depth: 1, state: 'blocked', text: 'blocked by #12 (in #10)' },
      { number: 40, section: 'branch', depth: 1, state: 'blocked', text: 'blocked by #41' },
      { number: 41, section: 'branch', depth: 2, state: 'blocked', text: 'blocked by #40' },
    ],
  },
}

/** The `delivered` label: delivered with no work of its own, and in conflict with its own branch. */
const delivered: ProgressCase = {
  name: 'delivered and its conflict',
  isInsideHerdr: true,
  issues: { 1: roadmap, 2: { parent: 1, labels: ['delivered'] }, 3: { parent: 1, labels: ['delivered'] } },
  graph: {
    commits: { m0: { parents: [], subject: 'root' }, t1: { parents: ['m0'], subject: 'trunk work' }, f3: { parents: ['t1'], subject: 'work 3' } },
    refs: { main: 'm0', [trunk]: 't1', 'feat/3-own': 'f3' },
    created: { [trunk]: 'main', 'feat/3-own': trunk },
    moved: [trunk, 'feat/3-own'],
    cuts: { [trunk]: 'm0', 'feat/3-own': 't1' },
  },
  expected: {
    roadmap: { kind: 'one', number: 1 }, milestone: '4.4.3', trunk, done: 1, total: 2, decisionsOpen: false,
    rows: [
      { number: 2, section: 'trunk', depth: 0, state: 'delivered', text: 'delivered' },
      { number: 3, section: 'branch', depth: 1, state: 'unknown', text: '? conflict: label delivered, but branch feat/3-own' },
    ],
  },
}

/** A roadmap with no unit branch: a node it holds, and a node with a nearer holder that keeps its own state. */
const branchless: ProgressCase = {
  name: 'a roadmap without a unit branch',
  issues: { 1: roadmap, 2: { parent: 1 }, 5: { parent: 1 }, 3: { parent: 5 } },
  graph: {
    commits: { m0: { parents: [], subject: 'root' }, h5: { parents: ['m0'], subject: 'holder work' } },
    refs: { main: 'm0', 'feat/5-holder': 'h5' },
    created: { 'feat/5-holder': 'main' },
    moved: ['feat/5-holder'],
    cuts: { 'feat/5-holder': 'm0' },
  },
  expected: {
    roadmap: { kind: 'one', number: 1 }, milestone: '4.4.3', trunk: null, done: 0, total: 3, decisionsOpen: false,
    rows: [
      { number: 5, section: 'branch', depth: 1, state: 'working', text: 'working · 0 of 1 done' },
      { number: 3, section: 'branch', depth: 2, state: 'todo', text: 'todo' },
      { number: 2, section: 'branch', depth: 1, state: 'held', text: 'held · integration issue #1 has no unit branch' },
    ],
  },
}

/** The repository of the cases with no single roadmap. */
const bare: FixtureGraph = { commits: { m0: { parents: [], subject: 'root' } }, refs: { main: 'm0' }, created: {}, moved: [], cuts: {} }

/** No open integration issue. */
const noRoadmap: ProgressCase = {
  name: 'no open roadmap', issues: { 2: {} }, graph: bare,
  expected: { roadmap: { kind: 'none' }, milestone: null, trunk: null, done: 0, total: 0, decisionsOpen: false, rows: [] },
}

/** Two open integration issues. */
const severalRoadmaps: ProgressCase = {
  name: 'several roadmaps', issues: { 1: roadmap, 7: roadmap }, graph: bare,
  expected: { roadmap: { kind: 'several', candidates: [1, 7] }, milestone: null, trunk: null, done: 0, total: 0, decisionsOpen: false, rows: [] },
}

/** Every progress case the mod's world tests run. */
export const progressCases: ProgressCase[] = [example, containers, evidence, holders, delivered, branchless, noRoadmap, severalRoadmaps]

/**
 * Builds a tree of `groups` copies of the example graph's shape under one roadmap, nine drawn nodes each: three merged in order, two
 * working on branches cut from the trunk, one blocked by both, one blocked by that one, one free and one blocked by an open container
 * outside the tree with a child of its own.
 * @param groups - How many copies.
 * @returns The issues, the repository, and every issue a unit could be spawned for.
 */
export function buildScaledCase(groups: number): Pick<ProgressCase, 'issues' | 'graph'> & { units: number[] } {
  const issues: Record<number, FixtureIssue> = { 1: roadmap }
  const commits: Record<string, FixtureCommit> = { m0: { parents: [], subject: 'root' } }
  const merged = Array.from({ length: groups }, (_, group) => [0, 1, 2].map(offset => 1000 + group * 20 + offset)).flat()
  const tip = merged.reduce((previous, number) => {
    commits[`f${number}`] = { parents: ['m0'], subject: `work ${number}` }
    commits[`M${number}`] = { parents: [previous, `f${number}`], subject: merge(`feat/${number}-a`, trunk) }
    return `M${number}`
  }, 'm0')
  const refs: Record<string, string> = { main: 'm0', [trunk]: tip }
  const created: Record<string, string> = { [trunk]: 'main' }
  const cuts: Record<string, string> = { [trunk]: 'm0' }
  const units: number[] = []
  for (const group of Array.from({ length: groups }, (_, index) => index)) {
    const n = (offset: number): number => 1000 + group * 20 + offset
    for (const offset of [0, 1, 2, 3, 4, 5, 6, 7]) issues[n(offset)] = { parent: 1 }
    issues[n(5)] = { parent: 1, blockedBy: [n(3), n(4)] }
    issues[n(6)] = { parent: 1, blockedBy: [n(5)] }
    issues[n(8)] = { parent: 1, blockedBy: [n(10)] }
    issues[n(10)] = {}
    issues[n(11)] = { parent: n(10) }
    for (const offset of [3, 4]) {
      const branch = `feat/${n(offset)}-w`
      commits[`f${n(offset)}`] = { parents: [tip], subject: `work ${n(offset)}` }
      refs[branch] = `f${n(offset)}`
      created[branch] = trunk
      cuts[branch] = tip
    }
    units.push(...[0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 11].map(n))
  }
  return { issues, graph: { commits, refs, created, moved: [trunk, ...Object.keys(created).filter(branch => branch !== trunk)], cuts }, units }
}

/**
 * Builds a merge subject as merge_child writes it.
 * @param branch - The merged branch.
 * @param into - The branch merged into.
 * @returns The subject.
 */
function merge(branch: string, into: string): string {
  return `Merge branch '${branch}' into ${into}`
}
