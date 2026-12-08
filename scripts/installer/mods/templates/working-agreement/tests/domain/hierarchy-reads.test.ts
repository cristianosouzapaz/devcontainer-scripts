import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'

import { test } from '../support/kit'
import { readAncestors, readBlockers, readBlockersOf, readChildren, readDescendants } from '../../hooks/lib/hierarchy'
import type { ProcessPort } from '../../hooks/lib/process'
import { answerHierarchy, countPoints, countPossibleNodes } from '../support/hierarchy'
import type { TreeIssue, TreeOptions } from '../support/hierarchy'
import { createWorld } from '../support/world'

const open = { state: 'OPEN' as const, stateReason: null, labels: [] }

/**
 * Builds the process port of a world whose GitHub answers the hierarchy reads from these issues.
 * @param on - The test's hook registration.
 * @param issues - The issues.
 * @param options - The page size and a fault.
 * @returns The port.
 */
const githubOf = (on: On, issues: Record<number, TreeIssue>, options: TreeOptions = {}): ProcessPort =>
  createWorld(on, { branch: 'feat' }, { gh: answerHierarchy(issues, options), session: { flow: null } }).boundaries.processes

/**
 * Builds a chain of issues, each the parent of the one before: issue 1 at the bottom.
 * @param length - How many issues the chain holds.
 * @returns The issues.
 */
const chainOf = (length: number): Record<number, TreeIssue> =>
  Object.fromEntries(Array.from({ length }, (_, index) => [index + 1, { parent: index + 1 < length ? index + 2 : null }]))

/**
 * Applies a change to every node of an answer whose number is given.
 * @param value - The answer, or a part of it.
 * @param number - The node's number.
 * @param change - The change.
 * @returns The changed answer.
 */
function changeNode(value: unknown, number: number, change: (node: Record<string, unknown>) => Record<string, unknown>): unknown {
  if (Array.isArray(value)) return value.map(each => changeNode(each, number, change))
  if (typeof value !== 'object' || value === null) return value
  const node = Object.fromEntries(Object.entries(value).map(([key, each]) => [key, changeNode(each, number, change)]))
  return node['number'] === number && 'state' in node ? change(node) : node
}

/**
 * Builds a fault that changes one node wherever an answer holds it.
 * @param number - The node's number.
 * @param change - The change.
 * @returns The fault.
 */
const breakNode = (number: number, change: (node: Record<string, unknown>) => Record<string, unknown>): TreeOptions['corrupt'] =>
  (_kind, answer) => changeNode(answer, number, change) as Record<string, unknown>

test('an ancestor chain ends at an explicit null parent and lists the ancestors nearest first', async (_$, on) => {
  const read = await readAncestors(githubOf(on, { 12: { parent: 30 }, 30: { parent: 799, labels: ['wayfinder:map'] }, 799: { labels: ['roadmap'] }, 40: {} }), [12, 40])
  expect(read).toEqual({ isOk: true, value: new Map([[12, [{ number: 30, ...open, labels: ['wayfinder:map'] }, { number: 799, ...open, labels: ['roadmap'] }]], [40, []]]) })
})

test('an ancestor chain of eight levels is complete', async (_$, on) => {
  const read = await readAncestors(githubOf(on, chainOf(9)), [1])
  expect(read.isOk && read.value.get(1)?.map(issue => issue.number)).toEqual([2, 3, 4, 5, 6, 7, 8, 9])
})

test('a ninth ancestor fails the chain closed, naming the read', async (_$, on) => {
  expect(await readAncestors(githubOf(on, chainOf(10)), [1])).toEqual({ isOk: false, error: 'the ancestor chain of #1 is unreadable (gh api graphql): it is deeper than 8 levels' })
})

test('a missing parent field is incomplete, never no parent', async (_$, on) => {
  const corrupt: TreeOptions['corrupt'] = (_kind, answer) => ({ ...answer, i12: { number: 12, parent: { ...(answer['i12'] as { parent: Record<string, unknown> }).parent, parent: undefined } } })
  expect(await readAncestors(githubOf(on, { 12: { parent: 30 } }, { corrupt }), [12]))
    .toEqual({ isOk: false, error: 'the ancestor chain of #12 is unreadable (gh api graphql): the parent field of #30 is missing' })
})

test('a gh failure fails the read, naming it with gh\'s first error line', async (_$, on) => {
  const processes = createWorld(on, { branch: 'feat' }, { gh: () => ({ stdout: '', exitCode: 1, stderr: 'HTTP 502\nmore' }), session: { flow: null } }).boundaries.processes
  const read = await readChildren(processes, [7])
  expect(read.isOk ? '' : read.error).toMatch(/^the sub-issues of #7 is unreadable \(gh api graphql\): .*HTTP 502/)
})

test('a hundred sub-issues read complete in one page', async (_$, on) => {
  const issues = Object.fromEntries(Array.from({ length: 100 }, (_, index) => [index + 1, { parent: 500 }]))
  const read = await readChildren(githubOf(on, { ...issues, 500: {} }), [500])
  expect(read.isOk && read.value.get(500)?.length).toBe(100)
})

for (const [fault, error, corrupt] of [
  ['another page', 'GitHub has another page of them', (answer: Record<string, unknown>) =>
    ({ ...answer, i5: { subIssues: { ...(answer['i5'] as { subIssues: object }).subIssues, pageInfo: { hasNextPage: true } } } })],
  ['a count mismatch', '1 sub-issues were read of the 2 GitHub counts', (answer: Record<string, unknown>) =>
    ({ ...answer, i5: { subIssues: { ...(answer['i5'] as { subIssues: object }).subIssues, totalCount: 2 } } })],
] as const) {
  test(`sub-issues with ${fault} fail closed, naming the read`, async (_$, on) => {
    expect(await readChildren(githubOf(on, { 6: { parent: 5 } }, { corrupt: (_kind, answer) => corrupt(answer) }), [5]))
      .toEqual({ isOk: false, error: `the sub-issues of #5 is unreadable (gh api graphql): ${error}` })
  })
}

test('descendants walk every level of live sub-issues, leaving out a sub-issue closed as not planned and its own', async (_$, on) => {
  const read = await readDescendants(githubOf(on, { 2: { parent: 1 }, 3: { parent: 2 }, 4: { parent: 1, state: 'CLOSED', stateReason: 'NOT_PLANNED' }, 5: { parent: 4 } }),
    1)
  expect(read).toEqual({ isOk: true, value: [{ issue: { number: 2, ...open }, children: [{ issue: { number: 3, ...open }, children: [] }] }] })
})

// contract: a level too large for one query under GitHub's node limit is read in several calls, each under it, joined into the complete tree
test('a level too large for one query is read in several calls under GitHub\'s node limit, complete', async (_$, on) => {
  const parents = Array.from({ length: 120 }, (_, index) => index + 2)
  const issues = Object.fromEntries(parents.flatMap(parent => [[parent, { parent: 1 }], [parent + 1000, { parent }]]))
  const queries: string[] = []
  const answer = answerHierarchy(issues)
  const processes = createWorld(on, { branch: 'feat' }, { gh: args => {
    queries.push(args.find(arg => arg.startsWith('query=')) ?? '')
    return answer(args)
  }, session: { flow: null } }).boundaries.processes
  const read = await readDescendants(processes, 1)
  expect(read).toEqual({ isOk: true, value: parents.map(parent => ({ issue: { number: parent, ...open }, children: [{ issue: { number: parent + 1000, ...open }, children: [] }] })) })
  expect(queries.filter(query => query.includes('subIssues')).length).toBeGreaterThan(3)
  expect(queries.every(query => countPossibleNodes(query) <= 500_000)).toBe(true)
})

// contract: one failed call of a split level fails the whole read naming only that call's parents; no later call, no partial tree
test('a failed call of a split level fails the descendants closed, naming that call\'s parents', async (_$, on) => {
  const parents = Array.from({ length: 120 }, (_, index) => index + 2)
  const answer = answerHierarchy(Object.fromEntries(parents.flatMap(parent => [[parent, { parent: 1 }], [parent + 1000, { parent }]])))
  const queries: string[] = []
  const processes = createWorld(on, { branch: 'feat' }, { gh: args => {
    const query = args.find(arg => arg.startsWith('query=')) ?? ''
    queries.push(query)
    return query.includes('i60:issue(number:60){subIssues') ? { stdout: '', exitCode: 1, stderr: 'HTTP 502' } : answer(args)
  }, session: { flow: null } }).boundaries.processes
  const read = await readDescendants(processes, 1)
  const error = read.isOk ? '' : read.error
  const named = error.match(/at the sub-issues of (.*?) is unreadable/)?.[1]?.split(', ') ?? []
  expect(error).toMatch(/^the descendants of #1, at the sub-issues of .* is unreadable \(gh api graphql\): .*HTTP 502/)
  expect([named.includes('#60'), named.includes('#2'), named.includes('#121')]).toEqual([true, false, false])
  expect(queries.at(-1)).toContain('i60:issue(number:60){subIssues')
})

// contract: a descendants read asks for the sub-issues only of issues GitHub counts sub-issues for, so a tree of 96 issues with 10 parents costs 11 points
test('a descendants read of a tree of mostly leaves costs points only for its parents', async (_$, on) => {
  const level = Array.from({ length: 96 }, (_, index) => index + 2)
  const issues = Object.fromEntries(level.flatMap((issue): [number, TreeIssue][] => [[issue, { parent: 1 }],
    ...issue <= 11 ? Array.from({ length: 5 }, (_, index): [number, TreeIssue] => [issue * 10 + 1000 + index, { parent: issue }]) : []]))
  const queries: string[] = []
  const answer = answerHierarchy(issues)
  const processes = createWorld(on, { branch: 'feat' }, { gh: args => {
    queries.push(args.find(arg => arg.startsWith('query=')) ?? '')
    return answer(args)
  }, session: { flow: null } }).boundaries.processes
  const read = await readDescendants(processes, 1)
  expect(read.isOk && read.value.flatMap(node => node.children).length).toBe(50)
  expect(queries.reduce((total, query) => total + countPoints(query), 0)).toBe(11)
  expect(queries.every(query => countPossibleNodes(query) <= 500_000)).toBe(true)
})

// contract: a sub-issue whose sub-issue count is missing fails the descendants closed, never taken for a leaf
test('a missing sub-issue count fails the descendants closed, naming the read', async (_$, on) => {
  const corrupt = breakNode(2, ({ subIssuesSummary: _summary, ...node }) => node)
  const read = await readDescendants(githubOf(on, { 2: { parent: 1 }, 3: { parent: 2 } }, { corrupt }), 1)
  expect(read.isOk ? '' : read.error).toBe('the descendants of #1, at the sub-issues of #1 is unreadable (gh api graphql): a sub-issue of #1 #2 has no sub-issue count')
})

// contract: a sub-issue whose sub-issue count is negative or fractional fails the descendants closed, never taken for a leaf or a parent
test('an invalid sub-issue count fails the descendants closed, naming the read', async (_$, on) => {
  const errors = await Promise.all([-1, 1.5].map(async total => {
    const corrupt = breakNode(2, node => ({ ...node, subIssuesSummary: { total } }))
    const read = await readDescendants(githubOf(on, { 2: { parent: 1 }, 3: { parent: 2 } }, { corrupt }), 1)
    return read.isOk ? '' : read.error
  }))
  expect(errors).toEqual(Array.from({ length: 2 }, () =>
    'the descendants of #1, at the sub-issues of #1 is unreadable (gh api graphql): a sub-issue of #1 #2 has no sub-issue count'))
})

// contract: a rate-limited hierarchy read fails on its first call with gh's rate limit message, never waiting or retrying
test('a rate-limited hierarchy read fails at once, naming the rate limit', async (_$, on) => {
  const calls = { gh: 0 }
  const world = createWorld(on, { branch: 'feat' }, { gh: () => {
    calls.gh += 1
    return { stdout: '', exitCode: 1, stderr: 'HTTP 403: You have exceeded a secondary rate limit.' }
  }, session: { flow: null } })
  const start = world.clock.now()
  expect(await readChildren(world.boundaries.processes, [5]))
    .toEqual({ isOk: false, error: 'the sub-issues of #5 is unreadable (gh api graphql): rate limited, retry later: HTTP 403: You have exceeded a secondary rate limit.' })
  expect([calls.gh, world.clock.now() - start]).toEqual([1, 0])
})

// contract: blockers of more issues than one query may ask for under GitHub's node limit are read in several calls, each under the limit, complete
test('blockers of many issues are read in several calls under GitHub\'s node limit, complete', async (_$, on) => {
  const blocked = Array.from({ length: 60 }, (_, index) => index + 2)
  const queries: string[] = []
  const answer = answerHierarchy(Object.fromEntries(blocked.map(issue => [issue, { blockedBy: [issue + 1000] }])))
  const processes = createWorld(on, { branch: 'feat' }, { gh: args => {
    queries.push(args.find(arg => arg.startsWith('query=')) ?? '')
    return answer(args)
  }, session: { flow: null } }).boundaries.processes
  const read = await readBlockersOf(processes, blocked)
  expect(read).toEqual({ isOk: true, value: new Map(blocked.map(issue => [issue, [{ number: issue + 1000, ...open }]])) })
  expect(queries.filter(query => query.includes('blockedBy')).length).toBeGreaterThan(1)
  expect(queries.every(query => countPossibleNodes(query) <= 500_000)).toBe(true)
})

test('an incomplete level fails the descendants closed, naming the read', async (_$, on) => {
  const corrupt: TreeOptions['corrupt'] = (_kind, answer) => 'i2' in answer ? { ...answer, i2: { subIssues: { totalCount: 3, pageInfo: { hasNextPage: false }, nodes: [] } } } : answer
  expect(await readDescendants(githubOf(on, { 2: { parent: 1 }, 3: { parent: 2 } }, { corrupt }), 1))
    .toEqual({ isOk: false, error: 'the descendants of #1, at the sub-issues of #2 is unreadable (gh api graphql): 0 sub-issues were read of the 3 GitHub counts' })
})

test('more than a hundred blockers read complete through paging', async (_$, on) => {
  const blockers = Array.from({ length: 250 }, (_, index) => index + 1000)
  const read = await readBlockers(githubOf(on, { 9: { blockedBy: blockers } }), 9)
  expect(read.isOk && read.value.map(issue => issue.number)).toEqual(blockers)
})

test('blockers whose count GitHub answers differently fail closed, naming the read', async (_$, on) => {
  const corrupt: TreeOptions['corrupt'] = (_kind, answer) => ({ ...answer, issue: { blockedBy: { ...(answer['issue'] as { blockedBy: object }).blockedBy, totalCount: 3 } } })
  expect(await readBlockers(githubOf(on, { 9: { blockedBy: [10, 11] } }, { corrupt }), 9))
    .toEqual({ isOk: false, error: 'the blockers of #9 is unreadable (gh api graphql): 2 blockers were read of the 3 GitHub counts' })
})

// contract: a blocker answered twice fails the read closed though the rows fill GitHub's count, so the blocker it hides is never dropped
test('a blocker answered twice fails closed, though its rows fill the count', async (_$, on) => {
  const corrupt: TreeOptions['corrupt'] = (_kind, answer) => {
    const { blockedBy } = answer['issue'] as { blockedBy: { nodes: unknown[] } }
    return { ...answer, issue: { blockedBy: { ...blockedBy, nodes: [blockedBy.nodes[0], blockedBy.nodes[0]] } } }
  }
  expect(await readBlockers(githubOf(on, { 9: { blockedBy: [10, 11] }, 10: { state: 'CLOSED' } }, { corrupt }), 9))
    .toEqual({ isOk: false, error: 'the blockers of #9 is unreadable (gh api graphql): #10 is answered more than once' })
})

// contract: a sub-issue answered twice fails the read closed though the rows fill GitHub's count
test('a sub-issue answered twice fails closed, though its rows fill the count', async (_$, on) => {
  const corrupt: TreeOptions['corrupt'] = (_kind, answer) => {
    const { subIssues } = answer['i5'] as { subIssues: { nodes: unknown[] } }
    return { ...answer, i5: { subIssues: { ...subIssues, nodes: [subIssues.nodes[0], subIssues.nodes[0]] } } }
  }
  expect(await readChildren(githubOf(on, { 6: { parent: 5 }, 7: { parent: 5 } }, { corrupt }), [5]))
    .toEqual({ isOk: false, error: 'the sub-issues of #5 is unreadable (gh api graphql): #6 is answered more than once' })
})

// contract: a node with no state reason field fails each hierarchy read closed; only an explicit null says the issue never closed
test('a missing state reason fails each hierarchy read closed, naming the read', async (_$, on) => {
  const github = githubOf(on, { 12: { parent: 30 }, 30: { parent: 5 }, 9: { blockedBy: [30] } }, { corrupt: breakNode(30, ({ stateReason: _reason, ...node }) => node) })
  for (const [read, what] of [[await readAncestors(github, [12]), 'the ancestor chain of #12'], [await readChildren(github, [5]), 'the sub-issues of #5'],
    [await readBlockers(github, 9), 'the blockers of #9']] as const) {
    expect(read.isOk ? '' : read.error).toContain(`${what} is unreadable (gh api graphql): `)
    expect(read.isOk ? '' : read.error).toContain('#30 has no state reason field')
  }
})

test('blockers with another page fail closed when GitHub names no next cursor', async (_$, on) => {
  const corrupt: TreeOptions['corrupt'] = (_kind, answer) => ({ ...answer, issue: { blockedBy: { ...(answer['issue'] as { blockedBy: object }).blockedBy, pageInfo: { hasNextPage: true, endCursor: null } } } })
  expect(await readBlockers(githubOf(on, { 9: { blockedBy: [10] } }, { corrupt }), 9))
    .toEqual({ isOk: false, error: 'the blockers of #9 is unreadable (gh api graphql): a page names no next cursor' })
})

for (const [field, error, change] of [
  ['an invalid state reason', 'has the state reason RESOLVED', (node: Record<string, unknown>) => ({ ...node, stateReason: 'RESOLVED' })],
  ['an invalid state', 'has the state MERGED', (node: Record<string, unknown>) => ({ ...node, state: 'MERGED' })],
  ['an incomplete labels page', 'the labels of', (node: Record<string, unknown>) => ({ ...node, labels: { nodes: [], pageInfo: { hasNextPage: true } } })],
] as const) {
  test(`${field} fails each hierarchy read closed, naming the read`, async (_$, on) => {
    const github = githubOf(on, { 12: { parent: 30 }, 30: { parent: 5 }, 9: { blockedBy: [30] } }, { corrupt: breakNode(30, change) })
    for (const [read, what] of [[await readAncestors(github, [12]), 'the ancestor chain of #12'], [await readChildren(github, [5]), 'the sub-issues of #5'],
      [await readBlockers(github, 9), 'the blockers of #9']] as const) {
      expect(read.isOk ? '' : read.error).toContain(`${what} is unreadable (gh api graphql): `)
      expect(read.isOk ? '' : read.error).toContain(error)
    }
  })
}

for (const [role, read, error] of [
  ['parent', (github: ProcessPort) => readAncestors(github, [12]), 'the ancestor chain of #12 is unreadable (gh api graphql): #12\'s parent is other/repo#30, outside this repository'],
  ['sub-issue', (github: ProcessPort) => readChildren(github, [5]), 'the sub-issues of #5 is unreadable (gh api graphql): a sub-issue of #5 is other/repo#30, outside this repository'],
  ['blocker', (github: ProcessPort) => readBlockers(github, 9), 'the blockers of #9 is unreadable (gh api graphql): a blocker of #9 is other/repo#30, outside this repository'],
] as const) {
  test(`a ${role} from another repository is refused by name, never taken for this repository's issue`, async (_$, on) => {
    const github = githubOf(on, { 12: { parent: 30 }, 30: { parent: 5, repository: 'other/repo' }, 9: { blockedBy: [30] } })
    expect(await read(github)).toEqual({ isOk: false, error })
  })
}
