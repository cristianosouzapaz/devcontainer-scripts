import { readGraphql, readSubIssueWriteIds } from './github'
import { isIssueNumber, isRecord } from './guards'
import type { ProcessPort } from './process'
import { fail, succeed } from './result'
import type { Result } from './result'

/** Why GitHub closed or reopened an issue, as its GraphQL schema names it; null while it never closed. */
type StateReason = 'COMPLETED' | 'NOT_PLANNED' | 'DUPLICATE' | 'REOPENED'

/** An issue of the native hierarchy as one complete read answered it. */
export interface HierarchyIssue { number: number; state: 'OPEN' | 'CLOSED'; stateReason: StateReason | null; labels: string[] }

/** An open integration issue with its milestone's title, null for none. */
interface RoadmapIssue extends HierarchyIssue { milestone: string | null }

/** A sub-issue with the write id its body carries, null for none. */
export interface MarkedChild extends HierarchyIssue { writeId: string | null }

/** An issue with its live sub-issues, each with its own, down to the leaves. */
export interface HierarchyNode { issue: HierarchyIssue; children: HierarchyNode[] }

/** One page of an issue's blockers, with where the next one starts. */
interface BlockerPage { nodes: HierarchyIssue[]; totalCount: number; endCursor: string | null; hasNextPage: boolean }

/** A sub-issue with whether GitHub counts sub-issues under it, which tells a parent to read apart from a leaf. */
interface ChildRow { issue: HierarchyIssue; hasChildren: boolean }

/** What a decoder answers: the value, or what made the answer incomplete. */
type Decoded<T> = { isOk: true; value: T } | { isOk: false; error: string }

/** The repository's name and its open roadmap issues. */
interface OpenRoadmaps { nameWithOwner: string; issues: RoadmapIssue[] }

// why: GitHub refuses a query whose possible nodes, each connection's first: size times those around it, exceed this.
const githubNodeLimit = 500_000
const labelPage = 100
// why: GitHub caps an issue's sub-issues at a hundred, so one page of this size is the whole list.
const subIssuePage = 100
const blockerPage = 100
// why: a title query has no connections, so the 49-issue node limit does not bind it; a hundred keeps each query quick.
const titlesPerQuery = 100
/** The fields every hierarchy node is read with, so each can be validated and placed in this repository. */
const nodeFields = `number state stateReason labels(first:${labelPage}){nodes{name} pageInfo{hasNextPage}} repository{nameWithOwner}`
// why: GitHub allows eight levels of sub-issues, so a ninth ancestor can only mean a chain deeper than any legal one.
const maxDepth = 8
const stateReasons: readonly (StateReason | null)[] = ['COMPLETED', 'NOT_PLANNED', 'DUPLICATE', 'REOPENED', null]
const command = 'gh api graphql'

/**
 * Reads the complete ancestor chain of each issue in one GraphQL call: the chain ends at a parent GitHub answers as an explicit null.
 * @param processes - The engine's process runner.
 * @param issues - The issues.
 * @returns Each issue's ancestors, nearest first; or the failure naming the read: gh's first error line, a missing parent field, a
 * chain deeper than eight levels, an invalid field or an ancestor in another repository.
 */
export async function readAncestors(processes: ProcessPort, issues: number[]): Promise<Result<Map<number, HierarchyIssue[]>>> {
  const asked = [...new Set(issues)]
  const what = `the ancestor chain of ${asked.map(issue => `#${issue}`).join(', ')}`
  if (!asked.length) return succeed(new Map())
  const nested = Array.from({ length: maxDepth + 1 }).reduce<string>(inner => `parent{${nodeFields}${inner ? ` ${inner}` : ''}}`, '')
  const read = await readGraphql(processes, `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){nameWithOwner ${
    asked.map(issue => `i${issue}:issue(number:${issue}){number ${nested}}`).join(' ')}}}`)
  if (!read.isOk) return fail(describeUnreadable(what, read.error))
  const repository = read.value.nameWithOwner
  if (typeof repository !== 'string') return fail(describeUnreadable(what, 'the repository name is missing'))
  const chains = new Map<number, HierarchyIssue[]>()
  for (const issue of asked) {
    const chain = decodeChain(read.value[`i${issue}`], issue, repository)
    if (!chain.isOk) return fail(describeUnreadable(`the ancestor chain of #${issue}`, chain.error))
    chains.set(issue, chain.value)
  }
  return succeed(chains)
}

/**
 * Reads the complete sub-issues of each issue, one page per parent, which GitHub caps a parent at, in as many GraphQL calls as GitHub's
 * node limit needs, one after another.
 * @param processes - The engine's process runner.
 * @param issues - The parents.
 * @returns Each parent's sub-issues, or the failure naming the first failed call's read: gh's first error line, a page that is not the
 * whole list, an invalid field or a sub-issue in another repository.
 */
export async function readChildren(processes: ProcessPort, issues: number[]): Promise<Result<Map<number, HierarchyIssue[]>>> {
  const read = await readChildLevel(processes, issues)
  return read.isOk ? succeed(new Map([...read.value].map(([issue, rows]) => [issue, rows.map(row => row.issue)]))) : read
}

/**
 * Reads one issue's complete sub-issues with the write id each body carries, which tells a sub-issue this session created apart.
 * @param processes - The engine's process runner.
 * @param issue - The parent.
 * @returns Its sub-issues, or the failure naming the read.
 */
export async function readMarkedChildren(processes: ProcessPort, issue: number): Promise<Result<MarkedChild[]>> {
  const [read, marks] = await Promise.all([readChildren(processes, [issue]), readSubIssueWriteIds(processes, issue)])
  if (!read.isOk) return read
  if (!marks.isOk) return fail(describeUnreadable(`the sub-issues of #${issue}`, marks.error))
  return succeed((read.value.get(issue) ?? []).map(child => ({ ...child, writeId: marks.value.get(child.number) ?? null })))
}

/**
 * Reads an issue's live descendants, level by level from the root, each level complete; a sub-issue closed as not planned or duplicate is
 * no live child, so neither it nor its own sub-issues are walked.
 * @param processes - The engine's process runner.
 * @param root - The root issue.
 * @returns The trees of the root's live sub-issues, or the failure naming the read, a level deeper than eight included.
 */
export async function readDescendants(processes: ProcessPort, root: number): Promise<Result<HierarchyNode[]>> {
  const read = await readDescendantsOf(processes, [root])
  return read.isOk ? succeed(read.value.get(root) ?? []) : read
}

/**
 * Reads the live descendants of several issues together, one level of all of them at a time, so the number of calls follows the depth,
 * never the number of issues.
 * @param processes - The engine's process runner.
 * @param roots - The issues.
 * @returns Each issue's trees of live sub-issues, or the failure naming the read, a level deeper than eight included.
 */
export async function readDescendantsOf(processes: ProcessPort, roots: number[]): Promise<Result<Map<number, HierarchyNode[]>>> {
  const asked = [...new Set(roots)]
  if (!asked.length) return succeed(new Map())
  const name = asked.map(root => `#${root}`).join(', ')
  const read = await readChildLevel(processes, asked)
  if (!read.isOk) return fail(read.error.replace(/^the sub-issues of/, `the descendants of ${name}, at the sub-issues of`))
  const live = new Map(asked.map(root => [root, (read.value.get(root) ?? []).filter(row => isLiveIssue(row.issue))]))
  const level = [...live.values()].flat()
  const below = level.length ? await readLevel(processes, level, 1, name) : succeed([])
  if (!below.isOk) return below
  const nodes = new Map(below.value.map(node => [node.issue.number, node]))
  return succeed(new Map(asked.map(root => [root, (live.get(root) ?? []).map(row => nodes.get(row.issue.number) ?? { issue: row.issue, children: [] })])))
}

/**
 * Reads every blocker of an issue, paging until the list is complete: GitHub documents no limit on them.
 * @param processes - The engine's process runner.
 * @param issue - The blocked issue.
 * @returns The blockers, open and closed, or the failure naming the read.
 */
export async function readBlockers(processes: ProcessPort, issue: number): Promise<Result<HierarchyIssue[]>> {
  return readBlockerPages(processes, issue, null, [])
}

/**
 * Reads every blocker of several issues: the issues' first pages in as many calls as GitHub's node limit needs, one after another, and
 * every later page as readBlockers pages them.
 * @param processes - The engine's process runner.
 * @param issues - The blocked issues.
 * @returns Each issue's blockers, open and closed, or the failure naming the first failed read.
 */
export async function readBlockersOf(processes: ProcessPort, issues: number[]): Promise<Result<Map<number, HierarchyIssue[]>>> {
  return readInChunks([...new Set(issues)], issuesPerQuery(blockerPage), part => readBlockerRows(processes, part))
}

/**
 * Reads the title of each issue, a hundred issues a GraphQL call, one call after another.
 * @param processes - The engine's process runner.
 * @param issues - The issues.
 * @returns Each issue's title, or the failure naming the first failed call's read.
 */
export async function readIssueTitles(processes: ProcessPort, issues: number[]): Promise<Result<Map<number, string>>> {
  return readInChunks([...new Set(issues)], titlesPerQuery, part => readTitleRows(processes, part))
}

/**
 * Reads the titles of several issues in one call.
 * @param processes - The engine's process runner.
 * @param asked - The issues, each once.
 * @returns Each issue's title, or the failure naming the read.
 */
async function readTitleRows(processes: ProcessPort, asked: number[]): Promise<Result<Map<number, string>>> {
  const read = await readGraphql(processes, `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${asked.map(issue =>
    `i${issue}:issue(number:${issue}){title}`).join(' ')}}}`)
  if (!read.isOk) return fail(describeUnreadable(`the titles of ${asked.map(issue => `#${issue}`).join(', ')}`, read.error))
  const titles = new Map<number, string>()
  for (const issue of asked) {
    const fields = read.value[`i${issue}`]
    const title = isRecord(fields) ? fields.title : undefined
    if (typeof title !== 'string') return fail(describeUnreadable(`the title of #${issue}`, 'the title is missing from the answer'))
    titles.set(issue, title)
  }
  return succeed(titles)
}

/**
 * Reads the blockers of each issue from one call of their first pages, then each later page.
 * @param processes - The engine's process runner.
 * @param asked - The blocked issues, each once.
 * @returns Each issue's blockers, or the failure naming the read.
 */
async function readBlockerRows(processes: ProcessPort, asked: number[]): Promise<Result<Map<number, HierarchyIssue[]>>> {
  const read = await readGraphql(processes, `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){nameWithOwner ${asked.map(issue =>
    `i${issue}:issue(number:${issue}){blockedBy(first:${blockerPage}){totalCount pageInfo{hasNextPage endCursor} nodes{${nodeFields}}}}`).join(' ')}}}`)
  if (!read.isOk) return fail(describeUnreadable(`the blockers of ${asked.map(issue => `#${issue}`).join(', ')}`, read.error))
  const repository = read.value.nameWithOwner
  const blockers = new Map<number, HierarchyIssue[]>()
  for (const issue of asked) {
    const what = `the blockers of #${issue}`
    const fields = read.value[`i${issue}`]
    const page = typeof repository === 'string' && isRecord(fields) ? decodeBlockerPage(fields.blockedBy, issue, repository) : { isOk: false as const, error: 'the issue is missing from the answer' }
    if (!page.isOk) return fail(describeUnreadable(what, page.error))
    const all = page.value.hasNextPage ? await readBlockerPages(processes, issue, page.value.endCursor, page.value.nodes) : null
    if (all && !all.isOk) return all
    const found = all?.value ?? page.value.nodes
    const twice = findRepeated(found)
    if (twice) return fail(describeUnreadable(what, twice))
    if (!page.value.hasNextPage && found.length !== page.value.totalCount) return fail(describeUnreadable(what, `${found.length} blockers were read of the ${page.value.totalCount} GitHub counts`))
    blockers.set(issue, found)
  }
  return succeed(blockers)
}

/**
 * Reads every open issue labelled `roadmap`, the integration issues, with this repository's name, from one complete page.
 * @param processes - The engine's process runner.
 * @returns This repository's name with owner and the open integration issues, each with its milestone's title, or the failure naming the read.
 */
export async function readOpenRoadmaps(processes: ProcessPort): Promise<Result<OpenRoadmaps>> {
  const what = 'the open roadmap issues'
  const read = await readGraphql(processes, 'query($owner:String!,$name:String!){repository(owner:$owner,name:$name){nameWithOwner '
    + `issues(first:100,states:OPEN,labels:["roadmap"]){totalCount pageInfo{hasNextPage} nodes{${nodeFields} milestone{title}}}}}`)
  if (!read.isOk) return fail(describeUnreadable(what, read.error))
  const repository = read.value.nameWithOwner
  const connection = read.value.issues
  if (typeof repository !== 'string') return fail(describeUnreadable(what, 'the repository name is missing'))
  if (!isRecord(connection) || !Array.isArray(connection.nodes) || !isRecord(connection.pageInfo) || typeof connection.totalCount !== 'number') {
    return fail(describeUnreadable(what, 'the issue connection is missing'))
  }
  if (connection.pageInfo.hasNextPage !== false) return fail(describeUnreadable(what, 'GitHub has another page of them'))
  if (connection.nodes.length !== connection.totalCount) return fail(describeUnreadable(what, `${connection.nodes.length} issues were read of the ${connection.totalCount} GitHub counts`))
  const nodes = decodeNodes(connection.nodes, repository, 'a roadmap issue')
  if (!nodes.isOk) return fail(describeUnreadable(what, nodes.error))
  const milestones = connection.nodes.map(node => isRecord(node) && isRecord(node.milestone) && typeof node.milestone.title === 'string' ? node.milestone.title : null)
  return succeed({ nameWithOwner: repository, issues: nodes.value.map((issue, index) => ({ ...issue, milestone: milestones[index] ?? null })) })
}

/**
 * Tells whether an issue is a live child: one not closed as not planned or as a duplicate.
 * @param issue - The issue.
 * @returns Whether it is live.
 */
export const isLiveIssue = (issue: HierarchyIssue): boolean => issue.stateReason !== 'NOT_PLANNED' && issue.stateReason !== 'DUPLICATE'

/**
 * Reads one level of live descendants and every level below it, asking only for the sub-issues of issues GitHub counts any under.
 * @param processes - The engine's process runner.
 * @param level - The rows of this level.
 * @param depth - How far this level is below the root.
 * @param roots - The roots, as `#a, #b`, for the failure.
 * @returns Each issue of the level with its tree, or the failure naming the read.
 */
async function readLevel(processes: ProcessPort, level: ChildRow[], depth: number, roots: string): Promise<Result<HierarchyNode[]>> {
  const parents = level.filter(row => row.hasChildren).map(row => row.issue.number)
  const read = parents.length ? await readChildLevel(processes, parents) : succeed(new Map<number, ChildRow[]>())
  if (!read.isOk) return fail(read.error.replace(/^the sub-issues of/, `the descendants of ${roots}, at the sub-issues of`))
  const live = new Map(level.map(row => [row.issue.number, (read.value.get(row.issue.number) ?? []).filter(child => isLiveIssue(child.issue))]))
  const next = [...live.values()].flat()
  if (next.length && depth >= maxDepth) return fail(describeUnreadable(`the descendants of ${roots}`, `they are deeper than ${maxDepth} levels`))
  const below = next.length ? await readLevel(processes, next, depth + 1, roots) : succeed([])
  if (!below.isOk) return below
  const nodes = new Map(below.value.map(node => [node.issue.number, node]))
  return succeed(level.map(({ issue }) => ({ issue, children: (live.get(issue.number) ?? []).map(child => nodes.get(child.issue.number) ?? { issue: child.issue, children: [] }) })))
}

/**
 * Reads an issue's blockers from a cursor on, one page after another until GitHub has no next page.
 * @param processes - The engine's process runner.
 * @param issue - The blocked issue.
 * @param cursor - Where this page starts, null for the first.
 * @param earlier - The blockers the earlier pages held.
 * @returns Every blocker, or the failure naming the read.
 */
async function readBlockerPages(processes: ProcessPort, issue: number, cursor: string | null, earlier: HierarchyIssue[]): Promise<Result<HierarchyIssue[]>> {
  const what = `the blockers of #${issue}`
  const read = await readGraphql(processes, 'query($owner:String!,$name:String!,$cursor:String){repository(owner:$owner,name:$name){nameWithOwner '
    + `issue(number:${issue}){blockedBy(first:${blockerPage},after:$cursor){totalCount pageInfo{hasNextPage endCursor} nodes{${nodeFields}}}}}}`, cursor ? [`cursor=${cursor}`] : [])
  if (!read.isOk) return fail(describeUnreadable(what, read.error))
  const repository = read.value.nameWithOwner
  const fields = isRecord(read.value.issue) ? read.value.issue : null
  const page = typeof repository === 'string' && fields ? decodeBlockerPage(fields.blockedBy, issue, repository) : { isOk: false as const, error: 'the issue is missing from the answer' }
  if (!page.isOk) return fail(describeUnreadable(what, page.error))
  const blockers = [...earlier, ...page.value.nodes]
  if (!page.value.hasNextPage) {
    const twice = findRepeated(blockers)
    if (twice) return fail(describeUnreadable(what, twice))
    return blockers.length === page.value.totalCount ? succeed(blockers)
      : fail(describeUnreadable(what, `${blockers.length} blockers were read of the ${page.value.totalCount} GitHub counts`))
  }
  if (!page.value.endCursor || page.value.endCursor === cursor) return fail(describeUnreadable(what, 'a page names no next cursor'))
  return readBlockerPages(processes, issue, page.value.endCursor, blockers)
}

/**
 * Takes the cause out of a hierarchy read's failure, for a caller that names the read in its own words.
 * @param error - The failure.
 * @returns gh's first error line, or what made the answer incomplete.
 */
export const readCause = (error: string): string => error.replace(/^.*? is unreadable \(gh api graphql\): /, '')

/**
 * Reads the sub-issues of each parent in one call.
 * @param processes - The engine's process runner.
 * @param asked - The parents, each once.
 * @returns Each parent's sub-issues, or the failure naming the read.
 */
async function readChildRows(processes: ProcessPort, asked: number[]): Promise<Result<Map<number, ChildRow[]>>> {
  const what = `the sub-issues of ${asked.map(issue => `#${issue}`).join(', ')}`
  const read = await readGraphql(processes, `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){nameWithOwner ${asked.map(issue =>
    `i${issue}:issue(number:${issue}){subIssues(first:${subIssuePage}){totalCount pageInfo{hasNextPage} nodes{${nodeFields} subIssuesSummary{total}}}}`).join(' ')}}}`)
  if (!read.isOk) return fail(describeUnreadable(what, read.error))
  const repository = read.value.nameWithOwner
  if (typeof repository !== 'string') return fail(describeUnreadable(what, 'the repository name is missing'))
  const rows = new Map<number, ChildRow[]>()
  for (const issue of asked) {
    const fields = read.value[`i${issue}`]
    const decoded = decodeChildRows(isRecord(fields) ? fields.subIssues : undefined, issue, repository)
    if (!decoded.isOk) return fail(describeUnreadable(`the sub-issues of #${issue}`, decoded.error))
    rows.set(issue, decoded.value)
  }
  return succeed(rows)
}

/**
 * Reads the complete sub-issues of each parent, each with whether GitHub counts sub-issues under it, in as many calls as the node limit needs.
 * @param processes - The engine's process runner.
 * @param issues - The parents.
 * @returns Each parent's sub-issue rows, or the failure naming the first failed call's read.
 */
async function readChildLevel(processes: ProcessPort, issues: number[]): Promise<Result<Map<number, ChildRow[]>>> {
  return readInChunks([...new Set(issues)], issuesPerQuery(subIssuePage), part => readChildRows(processes, part))
}

/**
 * Counts how many issues one query may ask a page of nodes for, each node with its labels page, under GitHub's node limit.
 * @param page - How many nodes each issue's page asks for.
 * @returns The issues per query.
 */
function issuesPerQuery(page: number): number {
  return Math.floor(githubNodeLimit / (page + page * labelPage))
}

/**
 * Reads issues in parts of a given size, one part after another, stopping at the first failed part.
 * @param asked - The issues, each once.
 * @param size - How many issues one call asks for.
 * @param readPart - Reads one part's rows.
 * @returns Every part's rows joined, or the first failed part's failure.
 */
async function readInChunks<T>(asked: number[], size: number, readPart: (part: number[]) => Promise<Result<Map<number, T>>>): Promise<Result<Map<number, T>>> {
  const rows = new Map<number, T>()
  for (const part of Array.from({ length: Math.ceil(asked.length / size) }, (_, index) => asked.slice(index * size, (index + 1) * size))) {
    const read = await readPart(part)
    if (!read.isOk) return read
    for (const [issue, row] of read.value) rows.set(issue, row)
  }
  return succeed(rows)
}

/**
 * Decodes an issue's ancestor chain, nearest first, ending at an explicit null parent.
 * @param value - The issue's field.
 * @param issue - The issue.
 * @param repository - This repository's name with owner.
 * @returns The chain, or what made it incomplete.
 */
function decodeChain(value: unknown, issue: number, repository: string): Decoded<HierarchyIssue[]> {
  return isRecord(value) ? decodeParents(value, issue, repository, []) : { isOk: false, error: `#${issue} is missing from the answer` }
}

/**
 * Decodes the parents above one level of a chain.
 * @param level - The level's fields.
 * @param child - The level's issue number.
 * @param repository - This repository's name with owner.
 * @param below - The ancestors already decoded, nearest first.
 * @returns The whole chain, or what made it incomplete.
 */
function decodeParents(level: Record<string, unknown>, child: number, repository: string, below: HierarchyIssue[]): Decoded<HierarchyIssue[]> {
  // why: only a parent GitHub answered as null ends the chain; an answer without the field says nothing about it.
  if (!('parent' in level)) return { isOk: false, error: `the parent field of #${child} is missing` }
  if (level.parent === null) return { isOk: true, value: below }
  if (below.length >= maxDepth) return { isOk: false, error: `it is deeper than ${maxDepth} levels` }
  const parent = decodeNode(level.parent, repository, `#${child}'s parent`)
  if (!parent.isOk) return parent
  return decodeParents(level.parent as Record<string, unknown>, parent.value.number, repository, [...below, parent.value])
}

/**
 * Decodes the one page of a parent's sub-issues, complete only when it holds every one GitHub counts.
 * @param value - The connection.
 * @param issue - The parent.
 * @param repository - This repository's name with owner.
 * @returns The sub-issues, or what made the page incomplete.
 */
function decodeChildPage(value: unknown, issue: number, repository: string): Decoded<HierarchyIssue[]> {
  if (!isRecord(value) || !Array.isArray(value.nodes) || !isRecord(value.pageInfo) || typeof value.totalCount !== 'number') {
    return { isOk: false, error: 'the sub-issue connection is missing' }
  }
  if (value.pageInfo.hasNextPage !== false) return { isOk: false, error: 'GitHub has another page of them' }
  if (value.nodes.length !== value.totalCount) return { isOk: false, error: `${value.nodes.length} sub-issues were read of the ${value.totalCount} GitHub counts` }
  const nodes = decodeNodes(value.nodes, repository, `a sub-issue of #${issue}`)
  const twice = nodes.isOk ? findRepeated(nodes.value) : null
  return twice ? { isOk: false, error: twice } : nodes
}

/**
 * Decodes a parent's complete sub-issues, each with whether GitHub counts sub-issues under it; a missing count fails, never taken for a leaf.
 * @param value - The connection.
 * @param issue - The parent.
 * @param repository - This repository's name with owner.
 * @returns The rows, or what made the page incomplete.
 */
function decodeChildRows(value: unknown, issue: number, repository: string): Decoded<ChildRow[]> {
  const page = decodeChildPage(value, issue, repository)
  if (!page.isOk) return page
  const nodes = isRecord(value) && Array.isArray(value.nodes) ? value.nodes : []
  const rows: ChildRow[] = []
  for (const [index, child] of page.value.entries()) {
    const node: unknown = nodes[index]
    const total = isRecord(node) && isRecord(node.subIssuesSummary) ? node.subIssuesSummary.total : undefined
    if (typeof total !== 'number' || !Number.isInteger(total) || total < 0) return { isOk: false, error: `a sub-issue of #${issue} #${child.number} has no sub-issue count` }
    rows.push({ issue: child, hasChildren: total > 0 })
  }
  return { isOk: true, value: rows }
}

/**
 * Decodes one page of an issue's blockers.
 * @param value - The connection.
 * @param issue - The blocked issue.
 * @param repository - This repository's name with owner.
 * @returns The page, or what made it unreadable.
 */
function decodeBlockerPage(value: unknown, issue: number, repository: string): Decoded<BlockerPage> {
  if (!isRecord(value) || !Array.isArray(value.nodes) || !isRecord(value.pageInfo) || typeof value.totalCount !== 'number'
    || typeof value.pageInfo.hasNextPage !== 'boolean') return { isOk: false, error: 'the blocker connection is missing' }
  const nodes = decodeNodes(value.nodes, repository, `a blocker of #${issue}`)
  if (!nodes.isOk) return nodes
  const cursor = value.pageInfo.endCursor
  return { isOk: true, value: { nodes: nodes.value, totalCount: value.totalCount, hasNextPage: value.pageInfo.hasNextPage, endCursor: typeof cursor === 'string' ? cursor : null } }
}

/**
 * Decodes a list of hierarchy nodes.
 * @param values - The nodes.
 * @param repository - This repository's name with owner.
 * @param role - What each node is to the issue read, for the failure.
 * @returns The issues, or what made the first invalid one unreadable.
 */
function decodeNodes(values: unknown[], repository: string, role: string): Decoded<HierarchyIssue[]> {
  const issues: HierarchyIssue[] = []
  for (const value of values) {
    const node = decodeNode(value, repository, role)
    if (!node.isOk) return node
    issues.push(node.value)
  }
  return { isOk: true, value: issues }
}

/**
 * Decodes one hierarchy node, refusing any field outside its schema and an issue of another repository, which no local number names.
 * @param value - The node.
 * @param repository - This repository's name with owner.
 * @param role - What the node is to the issue read, for the failure.
 * @returns The issue, or what made it unreadable.
 */
function decodeNode(value: unknown, repository: string, role: string): Decoded<HierarchyIssue> {
  if (!isRecord(value) || !isIssueNumber(value.number)) return { isOk: false, error: `${role} has no issue number` }
  const name = `${role} #${value.number}`
  const owner = isRecord(value.repository) ? value.repository.nameWithOwner : undefined
  if (typeof owner !== 'string') return { isOk: false, error: `${name} names no repository` }
  if (owner !== repository) return { isOk: false, error: `${role} is ${owner}#${value.number}, outside this repository` }
  if (value.state !== 'OPEN' && value.state !== 'CLOSED') return { isOk: false, error: `${name} has the state ${String(value.state)}` }
  // why: only an explicit null says an issue never closed; a missing field could hide a not-planned close that drops the issue.
  if (!('stateReason' in value)) return { isOk: false, error: `${name} has no state reason field` }
  const reason = value.stateReason
  if (!stateReasons.includes(reason as StateReason | null)) return { isOk: false, error: `${name} has the state reason ${String(value.stateReason)}` }
  const labels = isRecord(value.labels) ? value.labels : null
  if (!labels || !Array.isArray(labels.nodes) || !isRecord(labels.pageInfo) || labels.pageInfo.hasNextPage !== false) {
    return { isOk: false, error: `the labels of ${name} are incomplete` }
  }
  const names = labels.nodes.map(label => isRecord(label) ? label.name : undefined)
  if (!names.every((label): label is string => typeof label === 'string')) return { isOk: false, error: `the labels of ${name} are unreadable` }
  return { isOk: true, value: { number: value.number, state: value.state, stateReason: reason as StateReason | null, labels: names } }
}

/**
 * Finds an issue a list answers more than once, which fills GitHub's count while hiding another issue.
 * @param issues - The issues read.
 * @returns What is repeated, or null when every issue is distinct.
 */
function findRepeated(issues: HierarchyIssue[]): string | null {
  const repeated = issues.find((issue, index) => issues.findIndex(each => each.number === issue.number) !== index)
  return repeated ? `#${repeated.number} is answered more than once` : null
}

/**
 * Words a hierarchy read that failed, naming the read and its command.
 * @param what - The read.
 * @param error - Why it failed: gh's first error line, or what made the answer incomplete.
 * @returns The failure.
 */
function describeUnreadable(what: string, error: string): string {
  return `${what} is unreadable (${command}): ${error}`
}
