import { expect } from 'claude-code/testing'

import { describeNodeState, layoutModel } from '../../hooks/domain/progress-model'
import type { NodeFacts } from '../../hooks/domain/progress-model'
import { test } from '../support/kit'

/** The root every case is under. */
const root = 1

/** An E1 or E2 merge on the trunk at position 3. */
const onTrunk = { kind: 'proven', position: 3 } as const

const rows: [string, Partial<NodeFacts>, string][] = [
  ['closed as completed with E1', { isOpen: false, trunk: onTrunk }, 'trunk 0 #2 merged'],
  ['closed with no evidence', { isOpen: false }, 'trunk 0 #2 closed'],
  ['a recorded working unit with an older E1', { unit: { kind: 'recorded', state: 'working' }, trunk: onTrunk }, 'branch 1 #2 working'],
  ['a recorded finished unit with an older E1', { unit: { kind: 'recorded', state: 'finished' }, trunk: onTrunk }, 'branch 1 #2 ready · merge it'],
  ['an inferred branch beyond its landing branch with an older E1', { unit: { kind: 'inferred', state: 'working' }, trunk: onTrunk }, 'branch 1 #2 working'],
  ['an inferred branch in the trunk with its reflog expired and E1', { trunk: onTrunk }, 'trunk 0 #2 merged'],
  ['delivered judged a conflict', { labels: ['delivered'], unit: { kind: 'recorded', state: 'working' }, hasUnitBranch: true,
    delivered: { kind: 'unknown', reason: 'conflict: label delivered, but branch fix/2-x, open PR #9' } }, 'branch 1 #2 ? conflict: label delivered, but branch fix/2-x, open PR #9'],
  ['delivered judged unreadable', { labels: ['delivered'], delivered: { kind: 'unknown', reason: 'the open PRs are unreadable (gh api graphql): HTTP 502' } },
    'branch 1 #2 ? the open PRs are unreadable (gh api graphql): HTTP 502'],
  ['delivered with no work of its own', { labels: ['delivered'], delivered: { kind: 'delivered' } }, 'trunk 0 #2 delivered'],
  ['integrated with E1 on the trunk', { unit: { kind: 'recorded', state: 'integrated' }, trunk: onTrunk }, 'trunk 0 #2 merged'],
  ['integrated with evidence on its holder only', { unit: { kind: 'recorded', state: 'integrated' }, landing: { kind: 'holder', issue: 9 }, holder: { kind: 'proven', position: null } },
    'branch 1 #2 in #9'],
  ['integrated with no evidence', { unit: { kind: 'recorded', state: 'integrated' } }, 'branch 1 #2 ? merge not provable'],
  ['an unknown unit', { unit: { kind: 'unknown', reason: 'no host' } }, 'branch 1 #2 ? no host'],
  ['ambiguous merge evidence', { trunk: { kind: 'unknown', reason: 'merge evidence ambiguous: a, b' } }, 'branch 1 #2 ? merge evidence ambiguous: a, b'],
  ['no unit, its S3 walk at a branchless integration issue', { landing: { kind: 'held', issue: 1 } }, 'branch 1 #2 held · integration issue #1 has no unit branch'],
  ['no unit with a nearer holder', { landing: { kind: 'holder', issue: 9 } }, 'branch 1 #2 todo'],
  ['no unit and a blocker that counts', { start: { kind: 'waiting' }, blockers: [{ number: 7, place: { kind: 'outside' }, isLeaf: true }] }, 'branch 1 #2 blocked by #7 (outside milestone)'],
  ['no unit and a free start', {}, 'branch 1 #2 todo'],
  ['no unit and an unreadable start judgement', { start: { kind: 'unknown', reason: 'gh failed' } }, 'branch 1 #2 ? gh failed'],
]

for (const [name, changes, expected] of rows) {
  // contract: each combination of evidence that can hold together gives its row of the precedence table
  test(`precedence: ${name}`, () => {
    expect(draw([fact(2, changes)])).toEqual([expected])
  })
}

// group: Containers
// contract: a pure container with a blocker never reads blocked or todo: it takes only the container rule
test('a pure container with a blocker reads as a container', () => {
  expect(draw([fact(2, { children: [3], start: { kind: 'waiting' }, blockers: [{ number: 7, place: { kind: 'outside' }, isLeaf: true }], container: { isComplete: false, unfinished: [] } }),
    fact(3, { parent: 2 })])).toEqual(['branch 1 #2 0 of 1 done', 'branch 2 #3 todo'])
})

// contract: a container with its own merged unit is drawn on the trunk at its own merge, before its children at the same position
test('a container with its own merged unit is on the trunk before its children', () => {
  expect(draw([fact(2, { children: [3], hasUnitBranch: true, unit: { kind: 'recorded', state: 'integrated' }, trunk: onTrunk }),
    fact(3, { parent: 2, trunk: onTrunk })])).toEqual(['trunk 0 #2 merged · 1 of 1 done', 'trunk 0 #3 merged'])
})

// contract: a container whose children are merged while its own unit works reads working with its count, off the trunk
test('a container whose own unit works stays off the trunk whatever its children', () => {
  expect(draw([fact(2, { children: [3], hasUnitBranch: true, unit: { kind: 'recorded', state: 'working' } }), fact(3, { parent: 2, trunk: onTrunk })]))
    .toEqual(['trunk 0 #3 merged', 'branch 1 #2 working · 1 of 1 done'])
})

// contract: a complete pure container whose descendants have no position is at the top of the trunk, after the unpositioned done rows
test('a complete pure container with no positioned descendant is at the top of the trunk', () => {
  expect(draw([fact(5, { isOpen: false, trunk: onTrunk }), fact(2, { children: [3], container: { isComplete: true, unfinished: [] } }), fact(3, { parent: 2, isOpen: false }),
    fact(4, { labels: ['delivered'], delivered: { kind: 'delivered' } })])).toEqual(['trunk 0 #3 closed', 'trunk 0 #4 delivered', 'trunk 0 #2 1 of 1 done', 'trunk 0 #5 merged'])
})

// contract: a pure container in mode 1 complete by E1 or E2 into the trunk is drawn complete after its last merged descendant
test('a complete pure container follows its last merged descendant', () => {
  expect(draw([fact(2, { children: [3, 4], container: { isComplete: true, unfinished: [] } }), fact(3, { parent: 2, trunk: { kind: 'proven', position: 1 } }),
    fact(4, { parent: 2, trunk: { kind: 'proven', position: 2 } }), fact(6, { trunk: { kind: 'proven', position: 5 } })]))
    .toEqual(['trunk 0 #3 merged', 'trunk 0 #4 merged', 'trunk 0 #2 2 of 2 done', 'trunk 0 #6 merged'])
})

// group: Counting
// contract: the counted nodes are leaves and containers with their own unit; done means merged, closed or delivered
test('counting leaves out pure containers and counts done rows', () => {
  const facts = new Map([fact(2, { children: [3, 4], container: { isComplete: false, unfinished: [] } }), fact(3, { parent: 2, trunk: onTrunk }), fact(4, { parent: 2 }),
    fact(5, { labels: ['delivered'], delivered: { kind: 'delivered' } }), fact(6, { children: [7], hasUnitBranch: true, unit: { kind: 'recorded', state: 'working' } }), fact(7, { parent: 6 })].map(node => [node.number, node]))
  expect(layoutModel(root, [2, 5, 6], facts, true)).toMatchObject({ done: 2, total: 5, decisionsOpen: true })
})

/**
 * Builds a node's facts: an open leaf under the root with no unit, landing in the trunk, unproven, free to start.
 * @param number - The node.
 * @param changes - The facts that differ.
 * @returns The facts.
 */
function fact(number: number, changes: Partial<NodeFacts> = {}): NodeFacts {
  return { number, parent: root, isOpen: true, labels: [], children: [], unit: { kind: 'none' }, hasUnitBranch: false, delivered: { kind: 'none' },
    landing: { kind: 'trunk' }, trunk: { kind: 'none' }, holder: { kind: 'none' }, start: { kind: 'free' }, blockers: [], container: null, ...changes }
}

/**
 * Lays out nodes and words each row as `section depth #n state`.
 * @param nodes - The nodes' facts; the root's children are those whose parent is the root.
 * @returns The rows.
 */
function draw(nodes: NodeFacts[]): string[] {
  const facts = new Map(nodes.map(node => [node.number, node]))
  const top = nodes.filter(node => node.parent === root).map(node => node.number)
  return layoutModel(root, top, facts, false).nodes.map(node => `${node.section} ${node.depth} #${node.number} ${describeNodeState(node)}`)
}
