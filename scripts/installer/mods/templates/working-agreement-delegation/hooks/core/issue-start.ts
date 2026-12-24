import type { WorkingAgreementFlow } from '../../types'
import { triageLabels } from '../domain/issue-fields'
import { findDecisionLabel, isIntegrationIssue, nameIssues } from '../domain/hierarchy'
import { readGraphql } from '../lib/github'
import { isRecord } from '../lib/guards'
import { isLiveIssue, readAncestors, readBlockers, readChildren } from '../lib/hierarchy'
import type { HierarchyIssue } from '../lib/hierarchy'
import { toStringOrEmpty } from '../lib/json'
import { fail, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { DeliveredContext } from './delivered-label'
import type { EnginePort } from './engine-port'
import { describeHeld } from './hierarchy-pure'
import { toBranchResult } from './unit-state-pure'
import { resolveSpawnedBranch } from './unit-resolver'
import type { Base, UnitBranch } from './unit-state-pure'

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

/** An issue only the core's start judgement can settle: its facts, its ancestor chain, its open blockers and every issue whose unit branch that judgement needs. */
interface AskedStart { kind: 'asked'; issue: number; facts: Omit<IssueStart, 'blockers' | 'conflicts' | 'base'>; chain: HierarchyIssue[]; open: HierarchyIssue[]; needed: number[] }

/** An issue whose start its own facts settled or a read failed, or one the core still judges. */
type PreparedStart = { kind: 'settled'; start: Result<IssueStart> } | AskedStart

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
 * Reads issues' native hierarchy from GitHub and judges, by spawn's rules, whether a new unit branch may start for each and from where: a
 * container with no unit is refused, other than the integration issue; an issue with a holder starts from the holder's unit branch once
 * every other open blocker is integrated there; one held at a branchless integration issue waits; one with neither starts by its blockers.
 * Where it starts is the core's judgement, asked for every issue in one call. An issue's own `delivered` label is the caller's to judge.
 * @param port - The engine calls.
 * @param items - The issues, each with its fields when the caller already read them.
 * @param context - What the blockers' `delivered` labels are judged against, with the caller's resolver.
 * @returns Each issue's title, state, labels, open blockers, native parent and its unit branch, and base, or why a read is unreadable or incomplete.
 */
export async function readIssueStarts(port: EnginePort, items: { issue: number; known?: IssueFields }[], context: DeliveredContext): Promise<Map<number, Result<IssueStart>>> {
  const prepared = new Map<number, PreparedStart>()
  for (const { issue, known } of items) prepared.set(issue, await prepareStart(port, issue, known))
  const answers = await askStarts(port, [...prepared.values()].filter(each => each.kind === 'asked'), context, new Map())
  return new Map([...prepared].map(([issue, each]) => [issue, each.kind === 'settled' ? each.start : settleStart(each, answers.get(issue))]))
}

/**
 * Reads what one issue's start needs beyond the core's judgement, and settles the issue its own state, labels or children keep from starting.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param known - The issue's fields when the caller already read them.
 * @returns The settled start, or what the core judges it from.
 */
async function prepareStart(port: EnginePort, issue: number, known?: IssueFields): Promise<PreparedStart> {
  const settled = (start: Result<IssueStart>): PreparedStart => ({ kind: 'settled', start })
  const read = known ? succeed(known) : await readIssueFields(port, issue)
  if (!read.isOk) return settled(read)
  const { title, isOpen, labels } = read.value
  const self: HierarchyIssue = { number: issue, state: isOpen ? 'OPEN' : 'CLOSED', stateReason: null, labels }
  const refuse = (reason: string): PreparedStart => settled(succeed({ title, isOpen, labels, blockers: [], conflicts: new Map(), parent: undefined, parentBranch: undefined,
    base: { isReady: false, reason } }))
  if (!isOpen) return refuse(`#${issue} is closed`)
  const decision = findDecisionLabel(self)
  if (decision) return refuse(`#${issue} is a decision ticket (${decision}), and only an implementation ticket gets a unit`)
  const triage = labels.find(label => triageLabels.includes(label))
  if (triage !== 'ready-for-agent') return refuse(`#${issue} is ${triage ?? 'not triaged'}, and only a ready-for-agent issue gets a unit: triage stays the user's unless /flow delegate triage hands it over`)
  const [chains, children, blockedBy] = await Promise.all([readAncestors(port.processes, [issue]), readChildren(port.processes, [issue]), readBlockers(port.processes, issue)])
  if (!chains.isOk) return settled(chains)
  if (!children.isOk) return settled(children)
  if (!blockedBy.isOk) return settled(blockedBy)
  const chain = chains.value.get(issue) ?? []
  const open = blockedBy.value.filter(blocker => blocker.state === 'OPEN')
  const parent = chain[0]?.number
  // read site: issue-start.prepareStart.parent
  const parentBranch = parent === undefined ? undefined : toBranchResult(await resolveSpawnedBranch(port, parent))
  const facts = { title, isOpen, labels, parent, parentBranch }
  const live = (children.value.get(issue) ?? []).filter(isLiveIssue)
  if (live.length && !isIntegrationIssue(self)) {
    // read site: issue-start.prepareStart.container
    const own = await resolveSpawnedBranch(port, issue)
    if (own.kind === 'unknown') return settled(fail(own.reason))
    // why: a split issue's work lands through its children, so a unit of its own would start empty; one that had a unit before keeps it.
    if (own.kind === 'absent') return settled(waitFor({ facts, open }, `#${issue} is a container: spawn its children: ${nameIssues(live.filter(child => child.state === 'OPEN').map(child => child.number))}`))
  }
  return { kind: 'asked', issue, facts, chain, open, needed: [...chain, ...open].map(each => each.number) }
}

/**
 * Asks the core where each issue would start, in one call, resolving here every unit branch it needs: it names those it lacks, which are
 * resolved and passed in the next call. Each further call resolves at least one more issue, so the exchange ends.
 * @param port - The engine calls.
 * @param asked - The issues.
 * @param context - The caller's resolver and the units its host runs.
 * @param known - The unit branches resolved so far.
 * @returns The core's last answer for each issue.
 */
async function askStarts(port: EnginePort, asked: AskedStart[], context: DeliveredContext, known: Map<number, UnitBranch>): Promise<Map<number, WorkingAgreementFlow['start']>> {
  if (!asked.length) return new Map()
  const branches = new Map(known)
  for (const issue of asked.flatMap(each => each.needed)) if (!branches.has(issue)) branches.set(issue, await context.resolve(issue))
  const live = context.live.isOk ? { kind: 'found' as const, value: context.live.value.map(({ issue, path }) => ({ issue, path })) } : { kind: 'unknown' as const, reason: context.live.error }
  const { list } = await port.readFlow({ form: 'list', calls: asked.map(({ chain, open, needed }) => ({ form: 'start', chain, blockers: open, live,
    resolved: [...new Set(needed)].map((issue): [number, UnitBranch] => [issue, branches.get(issue)!]) })) })
  const answers = new Map(asked.map(({ issue }, index) => [issue, list?.[index]?.start]))
  const again = asked.flatMap(each => {
    const answer = answers.get(each.issue)
    const missing = answer?.kind === 'found' && answer.value.kind === 'unresolved' ? answer.value.issues.filter(issue => !each.needed.includes(issue)) : []
    return missing.length ? [{ ...each, needed: [...each.needed, ...missing] }] : []
  })
  return new Map([...answers, ...await askStarts(port, again, context, branches)])
}

/**
 * Words the core's judgement of an issue as spawn and plan read it.
 * @param asked - The issue.
 * @param answer - The core's answer.
 * @returns The start, or why it is unknown.
 */
function settleStart(asked: AskedStart, answer: WorkingAgreementFlow['start']): Result<IssueStart> {
  const { issue, facts } = asked
  if (answer?.kind !== 'found') return fail(answer?.kind === 'unreadable' ? answer.why : 'the core gave no answer for the start form')
  const start = answer.value
  if (start.kind === 'unresolved') return fail(`the core still asks for the unit branches of ${nameIssues(start.issues)}, which it was given`)
  if (start.kind === 'held') return waitFor(asked, `#${issue} waits, ${describeHeld(start.issue)}: spawn #${start.issue}, or create its integration branch, then run plan and spawn again`)
  const { base, blockers } = start
  return succeed({ ...facts, blockers, conflicts: new Map(start.conflicts), base: base.isReady ? base : { isReady: false, reason: `#${issue} waits: ${base.reason}` } })
}

/**
 * Builds the start of an issue that waits with all its open blockers.
 * @param asked - The issue's facts and open blockers.
 * @param reason - What it waits for.
 * @returns The start.
 */
function waitFor({ facts, open }: Pick<AskedStart, 'facts' | 'open'>, reason: string): Result<IssueStart> {
  return succeed({ ...facts, blockers: open.map(blocker => blocker.number), conflicts: new Map(), base: { isReady: false, reason } })
}
