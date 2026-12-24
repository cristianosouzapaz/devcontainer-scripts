import { answerLabels, issueStartFields } from './issue-labels'
import type { LabelsFault } from './issue-labels'
import type { Options } from './world'

/** An issue of a fake native hierarchy: open, live, unlabelled and in this repository unless given otherwise. */
export interface TreeIssue {
  state?: 'OPEN' | 'CLOSED'
  stateReason?: string | null
  labels?: string[]
  parent?: number | null
  blockedBy?: number[]
  title?: string
  body?: string
  /** The repository the issue lives in, when it is not this one. */
  repository?: string
  /** The issue's milestone title. */
  milestone?: string
}

/** How the fake hierarchy pages and breaks its answers. */
export interface TreeOptions {
  /** How many blockers one page holds; GitHub's is a hundred. */
  blockerPage?: number
  /** Changes the answer to one hierarchy read before it is printed, to break it. */
  corrupt?: (kind: TreeRead, answer: Record<string, unknown>) => Record<string, unknown>
  /** The open PRs, by number and head branch. */
  openPulls?: { number: number; head: string }[]
}

/** Which hierarchy read a query is. */
type TreeRead = 'ancestors' | 'children' | 'blockers' | 'roadmaps' | 'pulls'

/** An issue as the spawn's GitHub read returns it, with how its own labels list is broken, if it is. */
export interface SpawnIssue {
  state?: string; stateReason?: string; title?: string; labels?: string[]; labelsFault?: LabelsFault; parent?: number
  blockedBy?: { number: number; state: string; labels?: string[] }[]
}

/** The start of the command that reads issue 1's sub-issues, which a world's `failing` option fails. */
export const subIssuesOfOne = 'gh api graphql -F owner={owner} -F name={repo} -f query=query($owner:String!,$name:String!){repository(owner:$owner,name:$name){nameWithOwner i1:issue(number:1){subIssues'

/** This repository, as the fake GitHub names it. */
const ownRepository = 'o/r'

/** GitHub's documented limit on the possible nodes of one GraphQL query. */
const githubNodeLimit = 500_000

/**
 * Counts a query's possible nodes as GitHub documents it: each connection's `first:` size times the sizes of the connections around it, summed.
 * @param query - The GraphQL query.
 * @returns The possible nodes.
 */
export function countPossibleNodes(query: string): number {
  return [...query.matchAll(/\(([^)]*)\)\s*\{|\{|\}/g)].reduce(({ sizes, total }, [token, args]) => {
    if (token === '}') return { sizes: sizes.slice(0, -1), total }
    const outer = sizes.at(-1) ?? 1
    const first = args?.match(/\bfirst:(\d+)/)?.[1]
    const size = first ? outer * Number(first) : outer
    return { sizes: [...sizes, size], total: first ? total + size : total }
  }, { sizes: [1], total: 0 }).total
}

/**
 * Counts a query's GraphQL rate limit points as GitHub documents them: each connection costs one request per node it is asked on, the
 * product of the `first:` sizes around it, and the requests over a hundred, rounded, are the points, never under one.
 * @param query - The GraphQL query.
 * @returns The points.
 */
export function countPoints(query: string): number {
  const requests = [...query.matchAll(/\(([^)]*)\)\s*\{|\{|\}/g)].reduce(({ sizes, total }, [token, args]) => {
    if (token === '}') return { sizes: sizes.slice(0, -1), total }
    const outer = sizes.at(-1) ?? 1
    const first = args?.match(/\bfirst:(\d+)/)?.[1]
    return { sizes: [...sizes, first ? outer * Number(first) : outer], total: first ? total + outer : total }
  }, { sizes: [1], total: 0 }).total
  return Math.max(1, Math.round(requests / 100))
}

/**
 * Answers the hierarchy reads, ancestors, sub-issues and blockers, from issues kept in memory; each issue's sub-issues are the issues that
 * name it as their parent, in number order.
 * @param issues - The issues by number; an issue only named as a parent or blocker reads as an open, unlabelled one.
 * @param options - The blocker page size and a fault.
 * @returns The world's gh answer, undefined for every other command.
 */
export const answerHierarchy = (issues: Record<number, TreeIssue>, options: TreeOptions = {}): NonNullable<Options['gh']> => args => {
  const query = args.find(arg => arg.startsWith('query='))
  if (!query || args[1] !== 'graphql') return undefined
  const possible = countPossibleNodes(query)
  if (possible > githubNodeLimit) {
    return { stdout: JSON.stringify({ errors: [{ type: 'MAX_NODE_LIMIT_EXCEEDED' }] }), exitCode: 1,
      stderr: `gh: This query requests up to ${possible.toLocaleString('en-US')} possible nodes which exceeds the maximum limit of 500,000.` }
  }
  const children = (number: number): number[] => Object.entries(issues).filter(([, issue]) => issue.parent === number).map(([each]) => Number(each)).sort((a, b) => a - b)
  const node = (number: number): Record<string, unknown> => {
    const issue = issues[number] ?? {}
    return { number, state: issue.state ?? 'OPEN', stateReason: issue.stateReason ?? (issue.state === 'CLOSED' ? 'COMPLETED' : null),
      labels: { nodes: (issue.labels ?? []).map(name => ({ name })), pageInfo: { hasNextPage: false } }, repository: { nameWithOwner: issue.repository ?? ownRepository },
      ...query.includes('subIssuesSummary{total}') ? { subIssuesSummary: { total: children(number).length } } : {},
      ...issue.body === undefined ? {} : { body: issue.body } }
  }
  const chain = (number: number, depth: number): Record<string, unknown> | null => {
    const parent = issues[number]?.parent
    return parent ? { ...node(parent), ...depth < 9 ? { parent: chain(parent, depth + 1) } : {} } : null
  }
  const print = (kind: TreeRead, repository: Record<string, unknown>) => ({ stdout: JSON.stringify({ data: { repository: options.corrupt?.(kind, repository) ?? repository } }) })
  const ancestors = [...query.matchAll(/(i\d+):issue\(number:(\d+)\)\{number parent\{/g)]
  if (ancestors.length) {
    return print('ancestors', { nameWithOwner: ownRepository, ...Object.fromEntries(ancestors.map(([, alias = '', number = '']) =>
      [alias, { number: Number(number), parent: chain(Number(number), 1) }])) })
  }
  const parents = [...query.matchAll(/(i\d+):issue\(number:(\d+)\)\{subIssues\(first:100\)/g)]
  if (parents.length) {
    return print('children', { nameWithOwner: ownRepository, ...Object.fromEntries(parents.map(([, alias = '', number = '']) => {
      const nodes = children(Number(number)).map(node)
      return [alias, { subIssues: { totalCount: nodes.length, pageInfo: { hasNextPage: false }, nodes } }]
    })) })
  }
  const size = options.blockerPage ?? 100
  const firstPages = [...query.matchAll(/(i\d+):issue\(number:(\d+)\)\{blockedBy\(first:100\)\{/g)]
  if (firstPages.length) {
    return print('blockers', { nameWithOwner: ownRepository, ...Object.fromEntries(firstPages.map(([, alias = '', number = '']) => {
      const all = issues[Number(number)]?.blockedBy ?? []
      const hasNextPage = size < all.length
      return [alias, { blockedBy: { totalCount: all.length, pageInfo: { hasNextPage, endCursor: hasNextPage ? String(size) : null }, nodes: all.slice(0, size).map(node) } }]
    })) })
  }
  if (query.includes('issues(first:100,states:OPEN,labels:["roadmap"])')) {
    const open = Object.entries(issues).filter(([, issue]) => (issue.state ?? 'OPEN') === 'OPEN' && issue.labels?.includes('roadmap')).map(([number]) => Number(number)).sort((a, b) => a - b)
    return print('roadmaps', { nameWithOwner: ownRepository, issues: { totalCount: open.length, pageInfo: { hasNextPage: false },
      nodes: open.map(number => ({ ...node(number), milestone: issues[number]?.milestone ? { title: issues[number]?.milestone } : null })) } })
  }
  if (query.includes('pullRequests(states:OPEN,first:100)')) {
    const pulls = options.openPulls ?? []
    return print('pulls', { nameWithOwner: ownRepository, pullRequests: { totalCount: pulls.length, pageInfo: { hasNextPage: false },
      nodes: pulls.map(pull => ({ number: pull.number, headRefName: pull.head })) } })
  }
  const blocked = query.match(/issue\(number:(\d+)\)\{blockedBy\(first:100,after:\$cursor\)/)
  if (blocked) {
    const all = issues[Number(blocked[1])]?.blockedBy ?? []
    const start = Number(args.find(arg => arg.startsWith('cursor='))?.slice('cursor='.length) ?? 0)
    const page = all.slice(start, start + size)
    const hasNextPage = start + size < all.length
    return print('blockers', { nameWithOwner: ownRepository, issue: { blockedBy: { totalCount: all.length,
      pageInfo: { hasNextPage, endCursor: hasNextPage ? String(start + size) : null }, nodes: page.map(node) } } })
  }
  return undefined
}

/**
 * Answers the spawn's issue read for these issues.
 * @param issues - The issues by number.
 * @param options - The open PRs and the hierarchy's faults.
 * @returns The world's gh answer.
 */
export const github = (issues: Record<number, SpawnIssue>, options: TreeOptions = {}): Options['gh'] => {
  const tree: Record<number, TreeIssue> = {}
  for (const [number, issue] of Object.entries(issues)) {
    for (const blocker of issue.blockedBy ?? []) tree[blocker.number] ??= { state: blocker.state === 'CLOSED' ? 'CLOSED' : 'OPEN', labels: blocker.labels }
    tree[Number(number)] = { ...tree[Number(number)], state: issue.state === 'CLOSED' ? 'CLOSED' : 'OPEN', stateReason: issue.stateReason, labels: issue.labels ?? ['ready-for-agent'],
      parent: issue.parent ?? null, blockedBy: (issue.blockedBy ?? []).map(blocker => blocker.number) }
  }
  const hierarchy = answerHierarchy(tree, options)
  return args => {
    const query = args.find(arg => arg.startsWith('query=') && (arg.includes(issueStartFields) || /issue\(number:\d+\)\{title\}/.test(arg)))
    const number = Number(query?.match(/issue\(number:(\d+)\)/)?.[1])
    const issue = issues[number]
    if (!query || !issue) return hierarchy(args)
    return { stdout: JSON.stringify({ data: { repository: { issue: { state: issue.state ?? 'OPEN', title: issue.title ?? 'feat(mod): spawn a unit',
      ...answerLabels(issue.labels ?? ['ready-for-agent'], issue.labelsFault) } } } }) }
  }
}
