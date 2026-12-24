import type { LiveUnit } from '../../types'
import { readGraphql } from '../lib/github'
import { isRecord } from '../lib/guards'
import { fail, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'
import type { Resolver } from './hierarchy-pure'
import { isNamedFor } from './unit-state-pure'
import type { UnitBranch } from './unit-state-pure'

/** An open PR, by number and head branch. */
interface OpenPull { number: number; head: string }

/** How the `delivered` label judges an issue: not delivered, delivered, a conflict with the issue's own work, named, or unreadable, naming the read. */
export type DeliveredLabel = { kind: 'not-delivered' } | { kind: 'delivered' } | { kind: 'conflict'; parts: string[] } | { kind: 'unreadable'; reason: string }

/** The issue's own work the judgement weighs: the workspaces whose agent runs, its unit branch and the open PRs. */
export interface DeliveredFacts { live: Result<LiveUnit[]>; branch: UnitBranch; pulls: Result<OpenPull[]> }

/** What a caller judges many issues against: the workspaces it read once, one PR read shared by all, and its unit branch resolver. */
export interface DeliveredContext { live: Result<LiveUnit[]>; pulls: () => Promise<Result<OpenPull[]>>; resolve: Resolver }

/** The label a user puts by hand on an issue delivered through another one's PR. */
const deliveredLabel = 'delivered'

/**
 * Judges an issue by the `delivered` label: a closed or unlabelled issue is not delivered; a labelled open one is a conflict when its
 * unit's agent runs, it has a unit branch, or an open PR's head is named for it, the parts in that order; delivered with none of them.
 * @param issue - The issue number.
 * @param isOpen - Whether it is open.
 * @param labels - Its labels, read completely.
 * @param facts - Its own work, read only when it is labelled.
 * @returns The judgement.
 */
export function judgeDeliveredLabel(issue: number, isOpen: boolean, labels: string[], facts: DeliveredFacts): DeliveredLabel {
  if (!isOpen || !labels.includes(deliveredLabel)) return { kind: 'not-delivered' }
  const { live, branch, pulls } = facts
  if (!live.isOk) return { kind: 'unreadable', reason: `the running units are unknown: ${live.error}` }
  if (branch.kind === 'unknown') return { kind: 'unreadable', reason: branch.reason }
  if (!pulls.isOk) return { kind: 'unreadable', reason: pulls.error }
  const parts = [
    ...live.value.filter(workspace => workspace.issue === issue).map(workspace => `live unit ${workspace.path}`),
    ...branch.kind === 'found' ? [`branch ${branch.value.branch}`] : [],
    ...pulls.value.filter(pull => isNamedFor(issue, pull.head)).map(pull => `open PR #${pull.number}`),
  ]
  return parts.length ? { kind: 'conflict', parts } : { kind: 'delivered' }
}

/**
 * Builds the context a caller judges against, from the workspaces it already read: the PRs are read once, on the first labelled issue.
 * @param port - The engine calls.
 * @param live - The workspaces whose agent runs, or why the host could not tell.
 * @param resolve - The caller's own resolver.
 * @returns The context.
 */
export function createDeliveredContext(port: EnginePort, live: Result<LiveUnit[]>, resolve: Resolver): DeliveredContext {
  return { live, pulls: sharePulls(port), resolve }
}

/**
 * Shares one read of the open PRs, made at its first call, a failed one too, so every judgement made from it agrees.
 * @param port - The engine calls.
 * @returns The read.
 */
export function sharePulls(port: EnginePort): DeliveredContext['pulls'] {
  const read: { pulls?: Promise<Result<OpenPull[]>> } = {}
  return () => read.pulls ??= readOpenPulls(port)
}

/**
 * Judges an issue against a context, reading its unit branch and the PRs only when it carries the label.
 * @param context - The caller's context.
 * @param issue - The issue number.
 * @param isOpen - Whether it is open.
 * @param labels - Its labels, read completely.
 * @returns The judgement.
 */
export async function judgeIssueDelivered(context: DeliveredContext, issue: number, isOpen: boolean, labels: string[]): Promise<DeliveredLabel> {
  if (!isOpen || !labels.includes(deliveredLabel)) return { kind: 'not-delivered' }
  const [branch, pulls] = await Promise.all([context.resolve(issue), context.pulls()])
  return judgeDeliveredLabel(issue, isOpen, labels, { live: context.live, branch, pulls })
}

/**
 * Words an issue's own judgement as plan's verdict and spawn's refusal.
 * @param issue - The issue number.
 * @param label - The judgement.
 * @returns The text, or null when the issue is not delivered.
 */
export function describeDeliveredLabel(issue: number, label: DeliveredLabel): string | null {
  switch (label.kind) {
    case 'not-delivered': return null
    case 'delivered': return `#${issue} is delivered (label delivered): no unit to start`
    case 'conflict': return `#${issue}: ${describeConflict(label.parts)}`
    case 'unreadable': return `whether #${issue} is delivered is unknown: ${label.reason}`
  }
}

/**
 * Words a conflict's parts.
 * @param parts - The issue's own work, in order.
 * @returns The conflict text.
 */
export function describeConflict(parts: string[]): string {
  return `conflict: label delivered, but ${parts.join(', ')}`
}

/**
 * Reads the repository's open PRs, from one complete page, strictly: a missing, truncated or malformed answer names the read.
 * @param port - The engine calls.
 * @returns The open PRs, or the failure naming the read.
 */
async function readOpenPulls(port: EnginePort): Promise<Result<OpenPull[]>> {
  const read = await readGraphql(port.processes, 'query($owner:String!,$name:String!){repository(owner:$owner,name:$name){pullRequests(states:OPEN,first:100){totalCount pageInfo{hasNextPage} nodes{number headRefName}}}}')
  const what = 'the open PRs are unreadable (gh api graphql)'
  if (!read.isOk) return fail(`${what}: ${read.error}`)
  const connection = read.value.pullRequests
  if (!isRecord(connection) || !Array.isArray(connection.nodes) || !isRecord(connection.pageInfo) || connection.pageInfo.hasNextPage !== false
    || connection.nodes.length !== connection.totalCount) return fail(`${what}: the PR connection is incomplete`)
  const pulls = connection.nodes.map(node => isRecord(node) && typeof node.number === 'number' && typeof node.headRefName === 'string' ? { number: node.number, head: node.headRefName } : null)
  return pulls.every(pull => pull !== null) ? succeed(pulls) : fail(`${what}: a PR node has no number or head branch`)
}
