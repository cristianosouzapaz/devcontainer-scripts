import { stop, unknown } from '../domain/outcome'
import { checkIssueFields, closeReasons, findRemovalConflict, listSetupLabels, parseIssuesConfig, reviewLabel, setupHint } from '../domain/issue-fields'
import type { IssueInput, IssuesConfig, LabelSpec } from '../domain/issue-fields'
import { judgeUnlanded, readBackFailedWrite } from '../lib/gh-call'
import { appendWriteMarker, readCreatedIssues, readGhLogin, readGraphql, readLabel, readMarkedComments, runGh, writeMarkerStart } from '../lib/github'
import type { GhRunFailure, WrittenRow } from '../lib/github'
import { isRecord } from '../lib/guards'
import { filterRecords, toStringOrEmpty } from '../lib/json'
import type { ProcessPort } from '../lib/process'
import { fail, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'
import { readRepositoryRoot } from './repository'
import { configPath, isVerifyApproved, readRepositoryConfig } from './verify-config'

/** The repository's label names and the native issue types GitHub reports, empty where it has none. */
interface RepoFacts { labels: Set<string>; issueTypes: string[] }

/** An issue as read back after a write. */
interface IssueState {
  state: string; stateReason: string; labels: string[]; assignees: string[]; parent: number | null; blockedBy: number[]; milestone: string | null; milestoneState: string | null
  issueType: string | null
}

/** The milestone a new parent gives an issue: its open one, with the parent it came from, or none, with a note naming a closed one left out. */
interface Inheritance { milestone: string | null; from: number | null; note: string }

/** The native issue type a type resolves to: one the repository offers and the write sets, or one it lacks and the write skips. */
type NativeType = { kind: 'set'; name: string } | { kind: 'skipped'; name: string }

/** A created issue's requested assignees as its read-back shows them: those it does not carry, and what could not be read back. */
interface AssigneeCheck { missing: string[]; unread: string[] }

/** What an edit asked for: labels added and removed, assignees and blockers added and removed, parent, milestone and native type, and the fields no read-back shows. */
interface EditRequest {
  added: string[]; removed: string[]; assignees: string[]; removedAssignees: string[]; parent: number | undefined; isParentRemoved: boolean
  blockedBy: number[]; removedBlockedBy: number[]; milestone: string | undefined; isMilestoneRemoved: boolean; type: string | undefined; unread: string[]
}

/**
 * A create or edit's outcome, with the issue it wrote, which stands even when its read-back failed; `isSent` marks a create whose gh
 * command ran, which may have landed even when it reports nothing written, and `page` names the issues page to check it on then.
 */
export interface IssueWrite { result: Result<string>; written: number | null; isSent?: boolean; page?: string }

/** The fields of an issue an edit guard judges, as read before the edit. */
export interface GuardedIssue { labels: string[]; parent: number | null }

/** Refuses an edit from the issue as it stands before it, or lets it through with undefined. */
export type EditGuard = (current: GuardedIssue) => Promise<string | undefined>

/** An edit's outcome, with the delegated decision it rested on when one was posted. */
export interface EditWrite extends IssueWrite { decision?: string }

/**
 * Records the delegated decision an edit rests on once every check passed, just before the edit: its URL, or none when the edit needs no
 * decision; a failure stops the edit, which then applies nothing.
 */
export type EditDecision = (current: string[]) => Promise<Result<string | undefined>>

/** What a write must have left on the issue; every field left out is not checked, and a null parent or milestone must be unset. */
interface Expected {
  assignee?: boolean; labels?: string[]; absentLabels?: string[]; absentAssignees?: string[]; parent?: number | null; blockedBy?: number[]; absentBlockedBy?: number[]
  milestone?: string | null; issueType?: string; state?: string; stateReason?: string
}

/** Lists what a write may have made. */
type WrittenList = (processes: ProcessPort) => Promise<Result<WrittenRow[]>>

/** What a read-back found: the write, nothing that rules it out, or nothing. */
type Landed = { kind: 'found'; url: string } | { kind: 'uncertain' } | { kind: 'none' }

/** What a review-label edit did: applied, refused with gh's error, or unknown with the phrase that says what may have changed and where to check. */
export type LabelEdit = { kind: 'applied' } | { kind: 'refused' | 'unknown'; error: string }

/** A write made once: the URL it made, with gh's error when gh failed after it landed, or why it failed, whether gh ran and whether it may have landed. */
type OnceWrite = { isOk: true; url: string; error?: string } | { isOk: false; error: string; isSent: boolean; isUncertain: boolean }

/** GitHub's limit on an issue or comment body, in characters. */
const bodyLimit = 65536
// why: the type labels are Conventional Commit types, which never share a name with GitHub's native types.
const defaultNativeTypes: Record<string, string> = { fix: 'Bug', feat: 'Feature' }
const fallbackNativeType = 'Task'
const noInheritance: Inheritance = { milestone: null, from: null, note: '' }

/**
 * Reads the `issues` section from the working tree's config when the user approved that exact blob, as for Verify, so an agent
 * cannot relax the rules by editing the file; otherwise the strict built-in defaults apply.
 * @param port - The engine calls.
 * @returns The config, or why the file cannot be used.
 */
export async function readIssuesConfig(port: EnginePort): Promise<Result<IssuesConfig>> {
  // read site: issue-write.readIssuesConfig
  const config = await readRepositoryConfig(port, await readRepositoryRoot(port))
  if (config.kind === 'invalid' || config.kind === 'unreadable') return fail(`${configPath}: ${config.fact}`)
  return succeed(config.kind === 'valid' && await isVerifyApproved(port, config.blob) ? config.config.issues : parseIssuesConfig(undefined))
}

/**
 * Reads the repository's labels and native issue types.
 * @param processes - The engine's process runner.
 * @returns The facts, or the read failure.
 */
async function readRepoFacts(processes: ProcessPort): Promise<Result<RepoFacts>> {
  const labels = await readLabelNames(processes)
  if (!labels.isOk) return labels
  const types = await readGraphql(processes, 'query($owner:String!,$name:String!){repository(owner:$owner,name:$name){issueTypes(first:50){nodes{name}}}}')
  if (!types.isOk) return fail(`cannot read the repository issue types: ${types.error}`)
  const issueTypes = filterRecords(isRecord(types.value.issueTypes) ? types.value.issueTypes.nodes : null).map(node => toStringOrEmpty(node.name))
  return succeed({ labels: new Set(labels.value), issueTypes })
}

/**
 * Reads the names of the repository's labels.
 * @param processes - The engine's process runner.
 * @returns The names, or the read failure.
 */
async function readLabelNames(processes: ProcessPort): Promise<Result<string[]>> {
  const labels = await runGh(processes, ['api', 'repos/{owner}/{repo}/labels', '--paginate', '--jq', '.[].name'], 'read')
  return labels.isOk ? succeed(labels.value.split('\n').filter(Boolean)) : fail(`cannot read the repository labels: ${labels.error}`)
}

/**
 * Checks that the repository carries the delegated-review label a decision needs.
 * @param processes - The engine's process runner.
 * @returns Why a decision cannot be posted, or undefined when the label exists.
 */
export async function findMissingReviewLabel(processes: ProcessPort): Promise<string | undefined> {
  const labels = await readLabelNames(processes)
  if (!labels.isOk) return labels.error
  return labels.value.includes(reviewLabel) ? undefined : `The repository lacks the label ${reviewLabel} — ${setupHint}.`
}

/**
 * Reads back the fields an issue write sets.
 * @param processes - The engine's process runner.
 * @param issue - The issue number.
 * @returns The issue's state, or the read failure.
 */
async function readIssueState(processes: ProcessPort, issue: number): Promise<Result<IssueState>> {
  const query = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){issue(number:${issue}){state stateReason ` +
    'labels(first:100){nodes{name}} assignees(first:20){nodes{login}} parent{number} blockedBy(first:50){nodes{number}} milestone{title state} issueType{name}}}}'
  const read = await readGraphql(processes, query, [], { fallback: 'not found' })
  if (!read.isOk) return fail(`cannot read #${issue} back: ${read.error}`)
  const fields = read.value.issue
  if (!isRecord(fields)) return fail(`cannot read #${issue} back: unreadable gh output`)
  const nodes = (connection: unknown) => filterRecords(isRecord(connection) ? connection.nodes : null)
  return succeed({
    state: toStringOrEmpty(fields.state), stateReason: toStringOrEmpty(fields.stateReason),
    labels: nodes(fields.labels).map(node => toStringOrEmpty(node.name)), assignees: nodes(fields.assignees).map(node => toStringOrEmpty(node.login)),
    parent: isRecord(fields.parent) && typeof fields.parent.number === 'number' ? fields.parent.number : null,
    blockedBy: nodes(fields.blockedBy).map(node => Number(node.number)),
    milestone: isRecord(fields.milestone) && typeof fields.milestone.title === 'string' ? fields.milestone.title : null,
    milestoneState: isRecord(fields.milestone) ? toStringOrEmpty(fields.milestone.state) : null,
    issueType: isRecord(fields.issueType) && typeof fields.issueType.name === 'string' ? fields.issueType.name : null,
  })
}

/**
 * Reads the issue back and names every field the write did not leave as asked.
 * @param processes - The engine's process runner.
 * @param issue - The issue number.
 * @param expected - What the write must have left.
 * @returns Nothing when the issue matches, or the mismatches.
 */
async function confirm(processes: ProcessPort, issue: number, expected: Expected): Promise<Result<IssueState>> {
  const read = await readIssueState(processes, issue)
  if (!read.isOk) return read
  const actual = read.value
  const name = (value: string | number | null, prefix = ''): string => value === null ? 'unset' : `${prefix}${value}`
  const mismatches = [
    ...(expected.labels ?? []).filter(label => !actual.labels.includes(label)).map(label => `label ${label} missing`),
    ...(expected.absentLabels ?? []).filter(label => actual.labels.includes(label)).map(label => `label ${label} still set`),
    ...(expected.assignee && !actual.assignees.length ? ['no assignee'] : []),
    ...(expected.absentAssignees ?? []).filter(login => hasLogin(actual.assignees, login)).map(login => `assignee ${login} still assigned`),
    ...(expected.parent === undefined || actual.parent === expected.parent ? [] : [`parent is ${name(actual.parent, '#')}, not ${name(expected.parent, '#')}`]),
    ...(expected.blockedBy ?? []).filter(number => !actual.blockedBy.includes(number)).map(number => `not blocked by #${number}`),
    ...(expected.absentBlockedBy ?? []).filter(number => actual.blockedBy.includes(number)).map(number => `still blocked by #${number}`),
    ...(expected.milestone === undefined || actual.milestone === expected.milestone ? [] : [`milestone is ${name(actual.milestone)}, not ${name(expected.milestone)}`]),
    ...(expected.issueType === undefined || actual.issueType === expected.issueType ? [] : [`native type is ${name(actual.issueType)}, not ${expected.issueType}`]),
    ...(expected.state === undefined || actual.state === expected.state ? [] : [`state is ${actual.state}, not ${expected.state}`]),
    ...(expected.stateReason === undefined || actual.stateReason === expected.stateReason ? [] : [`state reason is ${actual.stateReason || 'unset'}, not ${expected.stateReason}`]),
  ]
  return mismatches.length ? fail(`#${issue} does not match what was written: ${mismatches.join('; ')}`) : succeed(actual)
}

/**
 * Resolves the native issue type for a type: issues.nativeTypes first, then fix to Bug, feat to Feature and any other type to Task.
 * @param config - The issues config.
 * @param facts - The repository facts.
 * @param type - The issue's type.
 * @returns The native type, set when the repository offers it and skipped when not, or undefined when the write sets no type.
 */
function resolveNativeType(config: IssuesConfig, facts: RepoFacts, type: string | undefined): NativeType | undefined {
  if (type === undefined) return undefined
  const name = config.nativeTypes[type] ?? defaultNativeTypes[type] ?? fallbackNativeType
  const offered = facts.issueTypes.find(candidate => candidate.toLowerCase() === name.toLowerCase())
  return offered ? { kind: 'set', name: offered } : { kind: 'skipped', name }
}

/**
 * Names a native type the write skipped, which the result must never leave silent.
 * @param type - The resolved native type, if any.
 * @returns The note, empty when none was skipped.
 */
const describeSkippedType = (type: NativeType | undefined): string =>
  type?.kind === 'skipped' ? `; native type ${type.name} skipped: the repository does not offer it` : ''

/**
 * Names every change an edit applied: what the read-back shows, by comparing the issue before and after it, and the title, body and
 * project from the call, since no read-back shows them.
 * @param before - The issue as read before the edit.
 * @param after - The issue as read back after it.
 * @param input - The call's fields, for the title, body and project it replaced or added.
 * @param inheritedFrom - The parent whose milestone the edit inherited, or null when it inherited none.
 * @returns The changes after a colon, or that nothing changed.
 */
function describeEdit(before: IssueState, after: IssueState, input: IssueInput, inheritedFrom: number | null): string {
  const changes = [
    ...before.labels.filter(label => !after.labels.includes(label)).map(label => `label ${label} removed`),
    ...before.assignees.filter(login => !hasLogin(after.assignees, login)).map(login => `assignee ${login} removed`),
    ...before.blockedBy.filter(number => !after.blockedBy.includes(number)).map(number => `no longer blocked by #${number}`),
    ...(before.parent !== null && after.parent === null ? [`parent #${before.parent} removed`] : []),
    ...(before.milestone !== null && after.milestone === null ? [`milestone ${before.milestone} removed`] : []),
    ...(after.milestone !== null && after.milestone !== before.milestone ? [`milestone ${after.milestone}${inheritedFrom === null ? '' : ` (from #${inheritedFrom})`}`] : []),
    ...(after.issueType !== null && after.issueType !== before.issueType ? [`native type ${after.issueType}`] : []),
    ...after.labels.filter(label => !before.labels.includes(label)).map(label => `label ${label} added`),
    ...after.assignees.filter(login => !hasLogin(before.assignees, login)).map(login => `assignee ${login} added`),
    ...after.blockedBy.filter(number => !before.blockedBy.includes(number)).map(number => `blocked by #${number}`),
    ...(after.parent !== null && after.parent !== before.parent ? [`parent #${after.parent}`] : []),
    ...(input.title ? ['title replaced'] : []), ...(input.sections ? ['body replaced'] : []), ...(input.project ? [`added to project ${input.project}`] : []),
    ...(before.state !== 'OPEN' && after.state === 'OPEN' ? ['reopened'] : []),
  ]
  return `: ${changes.length ? changes.join(', ') : 'nothing changed'}`
}

/**
 * Reads the milestone a sub-issue takes from its parent: only an open one, since gh resolves a milestone among the open ones alone.
 * @param processes - The engine's process runner.
 * @param parent - The parent issue's number.
 * @returns The parent's open milestone, none with a note when it is closed, none when it has none, or the read failure.
 */
async function readParentMilestone(processes: ProcessPort, parent: number): Promise<Result<Inheritance>> {
  const read = await readIssueState(processes, parent)
  if (!read.isOk) return fail(`cannot read the milestone of parent #${parent}: ${read.error}`)
  const { milestone, milestoneState } = read.value
  if (milestone === null) return succeed(noInheritance)
  if (milestoneState === 'OPEN') return succeed({ milestone, from: parent, note: '' })
  if (milestoneState === 'CLOSED') return succeed({ ...noInheritance, note: `; parent #${parent}'s milestone ${milestone} is closed, not inherited` })
  return fail(`cannot read the milestone of parent #${parent}: the state of milestone ${milestone} is unreadable`)
}

/**
 * Appends a note to a call's outcome, keeping a stop or an unfinished call what it is.
 * @param result - The outcome.
 * @param note - The note, starting with its separator; empty leaves the outcome as it is.
 * @returns The outcome with the note.
 */
const addNote = (result: Result<string>, note: string): Result<string> =>
  !note ? result : result.isOk ? succeed(`${result.value}${note}`) : { ...result, error: `${result.error}${note}` }

/**
 * Repeats a flag once per value.
 * @param flag - The gh flag.
 * @param values - Its values.
 * @returns The arguments.
 */
const repeat = (flag: string, values: readonly (string | number)[]): string[] => values.flatMap(value => [flag, String(value)])

/**
 * Words a refused issue write, which wrote no issue.
 * @param error - Why the write was refused.
 * @returns The refusal.
 */
function refuse(error: string): IssueWrite {
  return { result: fail(error), written: null }
}

/**
 * Tells whether a list of GitHub logins holds a login, which GitHub matches regardless of case and reads back in the account's own spelling.
 * @param logins - The logins, as a read-back gives them.
 * @param login - The login asked about.
 * @returns Whether it is there.
 */
const hasLogin = (logins: readonly string[], login: string): boolean => logins.some(each => each.toLowerCase() === login.toLowerCase())

/**
 * Judges a failed edit by reading the issue back after the settle wait, since gh may fail after some of its requests landed: a change
 * found on the issue makes it a stop naming what was and was not applied; none a refusal, or an unfinished call when the edit may still
 * land; an issue that cannot be read back, or fields no read-back shows, an unfinished call.
 * @param processes - The engine's process runner.
 * @param number - The issue number.
 * @param before - The issue as read before the edit.
 * @param asked - The edit's requests: what it adds, removes and sets, and the fields no read-back shows.
 * @param sent - gh's failure.
 * @returns The stop, refusal or unfinished call.
 */
async function judgeFailedEdit(processes: ProcessPort, number: number, before: IssueState, asked: EditRequest, sent: GhRunFailure): Promise<Result<string>> {
  const failed = `gh issue edit failed: ${sent.error}`
  const unsure = `gh issue edit may have been applied: ${sent.error}`
  const check = `#${number} on GitHub before editing it again`
  const after = await readBackFailedWrite(processes, reader => readIssueState(reader, number))
  if (!after.isOk) return unknown(`${unsure}; ${after.error}`, check)
  const { labels, assignees, parent, blockedBy, milestone, issueType } = after.value
  // why: gh resolves @me to the token's login, so the read-back can only check it once the login is known.
  const me = [...asked.assignees, ...asked.removedAssignees].includes('@me') ? await readGhLogin(processes) : null
  const resolve = (logins: string[]): string[] => logins.flatMap(login => login !== '@me' ? [login] : me?.isOk ? [me.value] : [])
  const unreadFields = [...asked.unread, ...me && !me.isOk ? ['assignee @me'] : []]
  const changes = [
    ...asked.added.map(label => ({ what: `label ${label} added`, isApplied: labels.includes(label) })),
    ...asked.removed.map(label => ({ what: `label ${label} removed`, isApplied: !labels.includes(label) })),
    ...resolve(asked.assignees).filter(login => !hasLogin(before.assignees, login)).map(login => ({ what: `assignee ${login}`, isApplied: hasLogin(assignees, login) })),
    ...resolve(asked.removedAssignees).filter(login => hasLogin(before.assignees, login)).map(login => ({ what: `assignee ${login} removed`, isApplied: !hasLogin(assignees, login) })),
    ...(asked.parent && asked.parent !== before.parent ? [{ what: `parent #${asked.parent}`, isApplied: parent === asked.parent }] : []),
    ...(asked.isParentRemoved && before.parent !== null ? [{ what: `parent #${before.parent} removed`, isApplied: parent === null }] : []),
    ...asked.blockedBy.filter(blocker => !before.blockedBy.includes(blocker)).map(blocker => ({ what: `blocked by #${blocker}`, isApplied: blockedBy.includes(blocker) })),
    ...asked.removedBlockedBy.filter(blocker => before.blockedBy.includes(blocker)).map(blocker => ({ what: `no longer blocked by #${blocker}`, isApplied: !blockedBy.includes(blocker) })),
    ...(asked.milestone && asked.milestone !== before.milestone ? [{ what: `milestone ${asked.milestone}`, isApplied: milestone === asked.milestone }] : []),
    ...(asked.isMilestoneRemoved && before.milestone !== null ? [{ what: `milestone ${before.milestone} removed`, isApplied: milestone === null }] : []),
    ...(asked.type && asked.type !== before.issueType ? [{ what: `native type ${asked.type}`, isApplied: issueType === asked.type }] : []),
  ]
  const applied = changes.filter(change => change.isApplied).map(change => change.what)
  const missing = changes.filter(change => !change.isApplied).map(change => change.what)
  const unread = unreadFields.length ? `${unreadFields.join(', ')} not read back; ` : ''
  if (applied.length) return stop(`#${number}: ${applied.join(', ')} applied; ${missing.length ? `${missing.join(', ')} not applied; ` : ''}${unread}${failed}`)
  if (unread) return unknown(`${unsure}; nothing the read-back shows was applied, and ${unreadFields.join(', ')} cannot be read back`, check)
  return judgeUnlanded(sent) === 'unknown' ? unknown(`${unsure}; the read-back shows none of it`, check) : fail(`${failed}; nothing was applied`)
}

/**
 * Creates an issue after checking every field, then reads it back.
 * @param port - The engine calls.
 * @param config - The issues config.
 * @param input - The call's fields.
 * @param writeId - The id the body's write marker carries, which a producing create's claim holds.
 * @returns The new issue's URL, or the refusal or failure, with the issue once it exists and whether gh ran.
 */
export async function createIssue(port: EnginePort, config: IssuesConfig, input: IssueInput, writeId: string = crypto.randomUUID()): Promise<IssueWrite> {
  if (input.title === undefined || input.sections === undefined || input.triage === undefined) return refuse('title, kind, sections and triage are required.')
  const assignees = input.assignees ?? ['@me']
  if (!assignees.length) return refuse('At least one assignee is required (default @me).')
  const facts = await readRepoFacts(port.processes)
  if (!facts.isOk) return refuse(facts.error)
  const checked = checkIssueFields(config, input, facts.value.labels)
  if (!checked.isOk) return refuse(checked.error)
  // why: a sub-issue belongs to its parent's milestone unless the call names one; the configured milestone is only the default for issues without either.
  const inherited = input.parent && !input.milestone ? await readParentMilestone(port.processes, input.parent) : succeed(noInheritance)
  if (!inherited.isOk) return refuse(inherited.error)
  const milestone = input.milestone ?? inherited.value.milestone ?? config.milestone
  const project = input.project ?? config.project
  const native = resolveNativeType(config, facts.value, input.type)
  const type = native?.kind === 'set' ? native.name : undefined
  const extra = `${inherited.value.note}${describeSkippedType(native)}`
  const created = await writeOnce(port, ['issue', 'create', '--title', input.title,
    ...repeat('--label', checked.value.labels), ...repeat('--assignee', assignees),
    ...(milestone ? ['--milestone', milestone] : []), ...(project ? ['--project', project] : []), ...(type ? ['--type', type] : []),
    ...(input.parent ? ['--parent', String(input.parent)] : []), ...repeat('--blocked-by', input.blockedBy ?? [])], checked.value.body ?? '', false, readCreatedIssues, writeId)
  if (!created.isOk) {
    const issues = created.isSent ? await readIssuesUrl(port.processes) : ''
    return { result: created.isUncertain ? unknown(`gh issue create may have been written: ${created.error}${extra}`, `${issues} before creating it again`)
      : fail(`gh issue create failed: ${created.error}${extra}`), written: null, isSent: created.isSent, ...created.isSent ? { page: issues } : {} }
  }
  const url = created.url
  const number = Number(/\/issues\/(\d+)$/.exec(url)?.[1])
  // why: gh exited zero, so the issue most likely exists; only its number is unknown.
  if (!number) return { result: unknown(`gh issue create printed no issue URL: ${url || 'nothing'}${extra}`,`${await readIssuesUrl(port.processes)} before creating it again`), written: null, isSent: true }
  const confirmed = await confirm(port.processes, number, { assignee: true, labels: checked.value.labels, ...(input.parent ? { parent: input.parent } : {}),
    ...(input.blockedBy ? { blockedBy: input.blockedBy } : {}), ...(milestone ? { milestone } : {}), ...(type ? { issueType: type } : {}) })
  const from = inherited.value.from === null ? '' : ` (from #${inherited.value.from})`
  const set = [...milestone ? [`milestone ${milestone}${from}`] : [], ...type ? [`native type ${type}`] : []]
  const notes = `${set.length ? ` with ${set.join(' and ')}` : ''}${extra}`
  if (created.error === undefined) return { result: confirmed.isOk ? succeed(`Created ${url}${notes}`) : stop(`Created ${url}, but ${confirmed.error}${extra}`), written: number }
  // why: after gh failed only the read-back is established; confirm checks just one assignee, and the project goes unread.
  const assigned = await checkAssignees(port.processes, number, assignees)
  const unread = [...project ? ['project'] : [], ...assigned.unread]
  const gaps = [...unread.length ? [`${unread.join(', ')} not read back`] : [], ...assigned.missing.map(login => `assignee ${login} not applied`), ...confirmed.isOk ? [] : [confirmed.error]]
  const failed = `gh issue create failed: ${created.error}`
  if (gaps.length) return { result: stop(`Created ${url}; ${gaps.join('; ')}; ${failed}${extra}`), written: number }
  return { result: succeed(`Created ${url}${notes}; its labels, assignees, parent, blockers, milestone and native type read back, its body is not read back, and ${failed}`), written: number }
}

/**
 * Checks each requested assignee of a created issue on its read-back, resolving @me to the gh login, as confirm checks only that one exists.
 * @param processes - The engine's process runner.
 * @param number - The issue number.
 * @param assignees - The requested logins, @me included.
 * @returns The logins the issue does not carry, and what could not be read back.
 */
async function checkAssignees(processes: ProcessPort, number: number, assignees: string[]): Promise<AssigneeCheck> {
  const state = await readIssueState(processes, number)
  if (!state.isOk) return { missing: [], unread: ['assignees'] }
  const me = assignees.includes('@me') ? await readGhLogin(processes) : null
  const logins = assignees.flatMap(login => login !== '@me' ? [login] : me?.isOk ? [me.value] : [])
  return { missing: logins.filter(login => !hasLogin(state.value.assignees, login)), unread: me && !me.isOk ? ['assignee @me'] : [] }
}

/**
 * Judges a failed reopen by reading the issue back after the settle wait: a reopen that landed makes it a stop; one that left the issue
 * closed an unfinished call when it may still land, otherwise a refusal, or a stop when an edit made before it landed; an issue that
 * cannot be read back an unfinished call.
 * @param processes - The engine's process runner.
 * @param number - The issue number.
 * @param isEdited - Whether an edit of other fields succeeded before the reopen.
 * @param sent - gh's failure.
 * @returns The stop, refusal or unfinished call.
 */
async function judgeFailedReopen(processes: ProcessPort, number: number, isEdited: boolean, sent: GhRunFailure): Promise<Result<string>> {
  const failed = `gh issue reopen failed: ${sent.error}`
  const unsure = `gh issue reopen may have been applied: ${sent.error}`
  const check = `#${number} on GitHub before reopening it again`
  const edited = isEdited ? `Edited #${number}; ` : ''
  const after = await readBackFailedWrite(processes, reader => readIssueState(reader, number))
  if (!after.isOk) return unknown(`${edited}${unsure}; ${after.error}`, check)
  if (after.value.state === 'OPEN') return stop(`${edited}#${number} is open; ${failed}`)
  if (judgeUnlanded(sent) === 'unknown') return unknown(`${edited}${unsure}; #${number} still reads closed`, check)
  return isEdited ? stop(`${edited}#${number} is still closed; ${failed}`) : fail(`${failed}; #${number} is still closed`)
}

/**
 * Edits an issue so it still carries every required field, then reads it back.
 * @param port - The engine calls.
 * @param config - The issues config.
 * @param input - The call's fields.
 * @param guard - What may refuse the edit once the issue's labels are read.
 * @param decide - Records the decision the edit rests on, after every check and before the edit.
 * @returns The confirmation, or the refusal or failure, with the decision posted before the edit.
 */
export async function editIssue(port: EnginePort, config: IssuesConfig, input: IssueInput, guard?: EditGuard, decide?: EditDecision): Promise<EditWrite> {
  if (input.number === undefined) return refuse('number is required.')
  const conflict = findRemovalConflict(config, input)
  if (conflict) return refuse(conflict)
  const current = await readIssueState(port.processes, input.number)
  if (!current.isOk) return refuse(current.error)
  const refusal = await guard?.({ labels: current.value.labels, parent: current.value.parent })
  if (refusal) return refuse(refusal)
  if (!current.value.assignees.length && !input.assignees?.length) return refuse(`#${input.number} has no assignee: pass assignees (e.g. @me).`)
  const removedAssignees = input.removeAssignees ?? []
  const me = removedAssignees.includes('@me') ? await readGhLogin(port.processes) : null
  if (me && !me.isOk) return refuse(`removeAssignees names @me, but the gh login cannot be read (${me.error}), so the assignees left cannot be told.`)
  const absentAssignees = removedAssignees.flatMap(login => login !== '@me' ? [login] : me?.isOk ? [me.value] : [])
  // why: every issue needs an assignee, so an edit may replace the last one but never leave none.
  const isUnassigning = removedAssignees.length > 0 && !input.assignees?.length && current.value.assignees.every(login => hasLogin(absentAssignees, login))
  if (isUnassigning) return refuse(`removeAssignees would leave #${input.number} with no assignee, which every issue needs: add the replacement in assignees in the same call.`)
  const facts = await readRepoFacts(port.processes)
  if (!facts.isOk) return refuse(facts.error)
  const checked = checkIssueFields(config, input, facts.value.labels, current.value.labels)
  if (!checked.isOk) return refuse(checked.error)
  // why: only a new parent brings its milestone, so re-sending the parent never undoes a removeMilestone; an issue that has a milestone keeps it.
  const isInheriting = input.parent !== undefined && input.parent !== current.value.parent && !input.milestone && !input.removeMilestone && current.value.milestone === null
  const inherited = isInheriting && input.parent ? await readParentMilestone(port.processes, input.parent) : succeed(noInheritance)
  if (!inherited.isOk) return refuse(inherited.error)
  const milestone = input.milestone ?? inherited.value.milestone ?? undefined
  const labels = checked.value.labels.filter(label => !input.removeLabels?.includes(label))
  const added = labels.filter(label => !current.value.labels.includes(label))
  const removed = current.value.labels.filter(label => !labels.includes(label))
  const native = resolveNativeType(config, facts.value, input.type)
  const type = native?.kind === 'set' ? native.name : undefined
  const extra = `${inherited.value.note}${describeSkippedType(native)}`
  const removedBlockedBy = input.removeBlockedBy ?? []
  const flags = [
    ...(input.title ? ['--title', input.title] : []), ...(checked.value.body === undefined ? [] : ['--body', checked.value.body]),
    ...repeat('--add-label', added), ...repeat('--remove-label', removed), ...repeat('--add-assignee', input.assignees ?? []), ...repeat('--remove-assignee', removedAssignees),
    ...(milestone ? ['--milestone', milestone] : []), ...(input.removeMilestone ? ['--remove-milestone'] : []),
    ...(input.project ? ['--add-project', input.project] : []), ...(type && type !== current.value.issueType ? ['--type', type] : []),
    ...(input.parent && input.parent !== current.value.parent ? ['--parent', String(input.parent)] : []), ...(input.removeParent ? ['--remove-parent'] : []),
    ...repeat('--add-blocked-by', input.blockedBy ?? []), ...repeat('--remove-blocked-by', removedBlockedBy)]
  const decided = await decide?.(current.value.labels)
  if (decided && !decided.isOk) return { result: decided, written: null }
  const decision = decided?.value ? { decision: decided.value } : {}
  // why: gh issue edit refuses an empty flag list when not interactive, which must not block a bare reopen.
  const edited = flags.length ? await runGh(port.processes, ['issue', 'edit', String(input.number), ...flags]) : succeed('')
  if (!edited.isOk) {
    const unread = [input.title && 'title', checked.value.body !== undefined && 'body', input.project && 'project'].filter((field): field is string => typeof field === 'string')
    const asked = { added, removed, assignees: input.assignees ?? [], removedAssignees, parent: input.parent, isParentRemoved: input.removeParent === true,
      blockedBy: input.blockedBy ?? [], removedBlockedBy, milestone, isMilestoneRemoved: input.removeMilestone === true, type, unread }
    return { result: addNote(await judgeFailedEdit(port.processes, input.number, current.value, asked, edited), extra), written: input.number, ...decision }
  }
  if (input.state === 'open') {
    const reopened = await runGh(port.processes, ['issue', 'reopen', String(input.number)])
    if (!reopened.isOk) return { result: addNote(await judgeFailedReopen(port.processes, input.number, flags.length > 0, reopened), extra), written: input.number, ...decision }
  }
  const confirmed = await confirm(port.processes, input.number, { assignee: true, labels, absentLabels: removed, absentAssignees,
    ...(input.parent ? { parent: input.parent } : {}), ...(input.removeParent ? { parent: null } : {}),
    ...(input.blockedBy ? { blockedBy: input.blockedBy } : {}), absentBlockedBy: removedBlockedBy,
    ...(milestone ? { milestone } : {}), ...(input.removeMilestone ? { milestone: null } : {}), ...(type ? { issueType: type } : {}),
    ...(input.state === 'open' ? { state: 'OPEN' } : {}) })
  if (!confirmed.isOk) return { result: stop(`Edited #${input.number}, but ${confirmed.error}${extra}`), written: input.number, ...decision }
  return { result: succeed(`Edited #${input.number}${describeEdit(current.value, confirmed.value, input, inherited.value.from)}${extra}`), written: input.number, ...decision }
}

/**
 * Closes an issue with a state reason, then reads it back.
 * @param port - The engine calls.
 * @param input - The call's fields.
 * @returns The confirmation, or the failure.
 */
export async function closeIssue(port: EnginePort, input: IssueInput): Promise<Result<string>> {
  if (input.number === undefined) return fail('number is required.')
  const reason = input.reason ?? 'completed'
  if (!closeReasons.includes(reason)) return fail(`reason must be one of: ${closeReasons.join(', ')}.`)
  if (reason === 'duplicate' && input.duplicateOf === undefined) return fail('A duplicate needs duplicateOf.')
  const closing = ['issue', 'close', String(input.number), '--reason', reason, ...(input.duplicateOf ? ['--duplicate-of', String(input.duplicateOf)] : [])]
  if (input.comment) return closeWithComment(port, input.number, reason, input.comment, closing)
  const closed = await runGh(port.processes, closing)
  if (!closed.isOk) return judgeFailedClose(port.processes, input.number, reason, closed)
  const confirmed = await confirm(port.processes, input.number, { state: 'CLOSED', stateReason: toStateReason(reason) })
  return confirmed.isOk ? succeed(`Closed #${input.number} as ${reason}`) : stop(`Closed #${input.number}, but ${confirmed.error}`)
}

/**
 * Closes an issue with a comment as gh does, in two writes the mod proves: the comment, then a plain close. An issue already closed
 * is refused before any write, since gh would post nothing; results name what the issue reads now, never who closed it.
 * @param port - The engine calls.
 * @param number - The issue.
 * @param reason - The state reason asked.
 * @param comment - The closing comment.
 * @param closing - The plain close's gh arguments.
 * @returns The comment and the state read back, a refusal, a stop naming the posted comment, or an unfinished call.
 */
async function closeWithComment(port: EnginePort, number: number, reason: string, comment: string, closing: string[]): Promise<Result<string>> {
  const before = await readIssueState(port.processes, number)
  if (!before.isOk) return before
  if (before.value.state === 'CLOSED') return fail(`#${number} is already closed (as ${describeStateReason(before.value.stateReason)}); nothing was posted`)
  const posted = await postComment(port, number, comment)
  if (!posted.isOk) {
    const isUnsure = 'isUnknown' in posted && 'check' in posted && typeof posted.check === 'string'
    return isUnsure ? unknown(`the closing comment may have been posted (${posted.error}); this call did not close #${number}`, String(posted.check)) : posted
  }
  const closed = await runGh(port.processes, closing)
  if (!closed.isOk) return judgeFailedClose(port.processes, number, reason, closed, posted.value)
  const after = await readIssueState(port.processes, number)
  if (!after.isOk) return stop(`Posted ${posted.value}; ${after.error}`)
  const reads = `Posted ${posted.value}; #${number} reads ${describeState(after.value)}`
  if (after.value.state !== 'CLOSED') return stop(`${reads}, not closed as ${reason}`)
  return after.value.stateReason === toStateReason(reason) ? succeed(reads) : stop(`${reads}, not ${reason}`)
}

/**
 * Turns a close reason into the state reason GitHub reads back.
 * @param reason - The close reason, such as `not planned`.
 * @returns The state reason, such as `NOT_PLANNED`.
 */
const toStateReason = (reason: string): string => reason.toUpperCase().replace(' ', '_')

/**
 * Words a state reason as a close reason.
 * @param stateReason - The state reason GitHub reads back.
 * @returns The close reason, or `unset`.
 */
const describeStateReason = (stateReason: string): string => stateReason.toLowerCase().replace('_', ' ') || 'unset'

/**
 * Words an issue's state as it reads now.
 * @param state - The issue's state.
 * @returns `open`, or `closed as <reason>`.
 */
const describeState = (state: IssueState): string => state.state === 'CLOSED' ? `closed as ${describeStateReason(state.stateReason)}` : 'open'

/**
 * Judges a failed close without a comment by reading the issue back after the settle wait: closed with the reason asked is a stop naming
 * gh's error; not closed so an unfinished call when the close may still land, otherwise a refusal; an issue that cannot be read back an
 * unfinished call.
 * @param processes - The engine's process runner.
 * @param number - The issue number.
 * @param reason - The state reason asked.
 * @param sent - gh's failure.
 * @param posted - The closing comment's URL when the close follows one, which every answer then leads with.
 * @returns The stop, refusal or unfinished call.
 */
async function judgeFailedClose(processes: ProcessPort, number: number, reason: string, sent: GhRunFailure, posted?: string): Promise<Result<string>> {
  const unsure = `gh issue close may have been applied: ${sent.error}`
  const check = `#${number} on GitHub before closing it again`
  const lead = posted === undefined ? '' : `Posted ${posted}; `
  const after = await readBackFailedWrite(processes, reader => readIssueState(reader, number))
  if (!after.isOk) return posted === undefined ? unknown(`${unsure}; ${after.error}`, check) : stop(`${lead}${unsure}; ${after.error}; check ${check}`)
  const { state, stateReason } = after.value
  const reads = `#${number} reads ${describeState(after.value)}`
  if (state === 'CLOSED' && stateReason === toStateReason(reason)) {
    return stop(posted === undefined ? `Closed #${number} as ${reason}, but gh issue close failed: ${sent.error}` : `${lead}${reads}; gh issue close failed: ${sent.error}`)
  }
  const isUnsure = judgeUnlanded(sent) === 'unknown'
  if (posted !== undefined) return stop(isUnsure ? `${lead}${unsure}; ${reads}; check ${check}` : `${lead}gh issue close failed: ${sent.error}; ${reads}`)
  return isUnsure ? unknown(`${unsure}; ${reads}`, check) : fail(`gh issue close failed: ${sent.error}; ${reads}`)
}

/**
 * Posts a comment once: a transient failure is read back, never repeated blindly.
 * @param port - The engine calls.
 * @param number - The issue.
 * @param body - The comment's markdown.
 * @returns The comment's URL; a failure when nothing was posted; an unknown outcome when it may have been.
 */
export async function postComment(port: EnginePort, number: number, body: string): Promise<Result<string>> {
  // why: addComment is gh's only request for a comment, so a comment is a single write.
  const posted = await writeOnce(port, ['issue', 'comment', String(number)], body, true, processes => readCommentRows(processes, number))
  if (!posted.isOk) {
    return posted.isUncertain ? unknown(`gh issue comment may have been written: ${posted.error}`, `${await readIssuesUrl(port.processes)}/${number} before posting it again`)
      : fail(`gh issue comment failed: ${posted.error}`)
  }
  if (!posted.url.includes('#issuecomment-')) {
    return unknown(`gh issue comment printed no comment URL: ${posted.url || 'nothing'}`, `${await readIssuesUrl(port.processes)}/${number} before posting it again`)
  }
  return succeed(posted.url)
}

/**
 * Adds or removes the delegated-review label; a failed edit is read back after the settle wait.
 * @param processes - The engine's process runner.
 * @param number - The issue.
 * @param flag - --add-label or --remove-label.
 * @returns Applied when gh succeeded or the labels read back as asked; unknown when they do not and the edit may still land, or the
 * read-back fails; refused otherwise.
 */
export async function editReviewLabel(processes: ProcessPort, number: number, flag: '--add-label' | '--remove-label'): Promise<LabelEdit> {
  const edited = await runGh(processes, ['issue', 'edit', String(number), flag, reviewLabel])
  if (edited.isOk) return { kind: 'applied' }
  const isAdd = flag === '--add-label'
  const after = await readBackFailedWrite(processes, reader => readIssueState(reader, number))
  if (after.isOk && after.value.labels.includes(reviewLabel) === isAdd) return { kind: 'applied' }
  if (after.isOk && judgeUnlanded(edited) === 'refused') return { kind: 'refused', error: edited.error }
  const cause = after.isOk ? edited.error : `${edited.error}; ${after.error}`
  return { kind: 'unknown', error: `${reviewLabel} may have been ${isAdd ? 'added to' : 'removed from'} #${number} (${cause}): check with gh issue view ${number} --json labels` }
}

/**
 * Creates or updates every configured label; re-running changes nothing.
 * @param port - The engine calls.
 * @returns The labels set, or the first failure.
 */
export async function setUpLabels(port: EnginePort): Promise<Result<string>> {
  const config = await readIssuesConfig(port)
  if (!config.isOk) return config
  const labels = listSetupLabels(config.value)
  const done: string[] = []
  for (const [name, spec] of labels) {
    const set = await runGh(port.processes, ['label', 'create', name, '--force',
      ...(spec.color ? ['--color', spec.color] : []), ...(spec.description ? ['--description', spec.description] : [])])
    const verdict = set.isOk ? succeed(name) : await judgeFailedLabel(port.processes, name, spec, set)
    if (!verdict.isOk) return done.length ? stop(`Labels set up: ${done.join(', ')}; ${verdict.error}`) : verdict
    done.push(name)
  }
  return succeed(`Labels set up: ${done.join(', ')}`)
}

/**
 * Judges a failed label create by reading the label back: present with every requested field is set, comparing the color without
 * its `#` and case and the description exactly; absent or different is judged as any failed write is; an unreadable readback is unknown.
 * @param processes - The engine's process runner.
 * @param name - The label.
 * @param spec - Its requested color and description.
 * @param sent - gh's failure.
 * @returns The label's name when set, or the refusal or unfinished call.
 */
async function judgeFailedLabel(processes: ProcessPort, name: string, spec: LabelSpec, sent: GhRunFailure): Promise<Result<string>> {
  const unsure = `gh label create ${name} may have been applied: ${sent.error}`
  const check = `gh label list --search "${name}"`
  const read = await readBackFailedWrite(processes, reader => readLabel(reader, name))
  if (!read.isOk) return unknown(`${unsure}; ${read.error}`, check)
  const label = read.value
  const isAsked = label !== null && label.name.toLowerCase() === name.toLowerCase()
    && (spec.color === undefined || label.color.replace(/^#/, '').toLowerCase() === spec.color.toLowerCase())
    && (spec.description === undefined || label.description === spec.description)
  if (isAsked) return succeed(name)
  const reads = label === null ? 'it reads back absent' : 'it reads back with another style'
  return judgeUnlanded(sent) === 'unknown' ? unknown(`${unsure}; ${reads}`, check) : fail(`gh label create ${name} failed: ${sent.error}`)
}

/**
 * Makes a write that a repeat would duplicate, once: it is never sent again. The body carries a hidden marker with a fresh id, and a
 * failed write is read back by that marker alone. A write found is done; a single write whose request never left, or that failed for
 * good, and reads back none is refused; anything else is uncertain.
 * @param port - The engine calls.
 * @param args - The gh arguments, without the body.
 * @param body - The body as composed.
 * @param isSingleWrite - Whether the gh command makes this write as its one request, as `issue comment` does and `issue create` does not.
 * @param list - Lists what the write may have made.
 * @param writeId - The id the marker carries.
 * @returns The URL gh printed or the readback found, or the failure, whether gh ran and whether the write may have landed.
 */
async function writeOnce(port: EnginePort, args: string[], body: string, isSingleWrite: boolean, list: WrittenList, writeId: string = crypto.randomUUID()): Promise<OnceWrite> {
  if (body.includes(writeMarkerStart)) return { isOk: false, error: `the body contains a write marker (\`${writeMarkerStart}\`); remove it`, isSent: false, isUncertain: false }
  const marked = appendWriteMarker(body, writeId)
  if (marked.length > bodyLimit) {
    return { isOk: false, error: `the body is ${body.length} characters, ${marked.length} with its write marker, past GitHub's ${bodyLimit}-character limit`, isSent: false, isUncertain: false }
  }
  const sent = await runGh(port.processes, [...args, '--body', marked], 'once')
  if (sent.isOk) return { isOk: true, url: sent.value.trim().split('\n').pop() ?? '' }
  const landed = await findLanded(port.processes, writeId, list)
  if (landed.kind === 'found') return { isOk: true, url: landed.url, error: sent.error }
  // why: one gh command may send several requests, so only a single write that never left, or failed for good, is ruled out by none.
  const isRuledOut = isSingleWrite && landed.kind === 'none' && (!sent.isOutcomeUnknown || sent.isNeverSent === true)
  return { isOk: false, error: sent.error, isSent: true, isUncertain: !isRuledOut }
}

/**
 * Reads back a write whose outcome is unknown, after a short settle wait, by its marker alone: exactly one row carrying the write's id
 * is the write; none is none; more than one, or a readback that fails, is uncertain.
 * @param processes - The engine's process runner.
 * @param writeId - The write's id.
 * @param list - Lists what the write may have made.
 * @returns The landed write's URL, uncertain, or none.
 */
async function findLanded(processes: ProcessPort, writeId: string, list: WrittenList): Promise<Landed> {
  const written = await readBackFailedWrite(processes, list)
  if (!written.isOk) return { kind: 'uncertain' }
  const matches = written.value.filter(each => each.writeId === writeId)
  if (matches.length === 1 && matches[0]) return { kind: 'found', url: matches[0].url }
  return matches.length ? { kind: 'uncertain' } : { kind: 'none' }
}

/**
 * Lists an issue's comments as a readback identifies them.
 * @param processes - The engine's process runner.
 * @param issue - The issue number.
 * @returns The comments, or the read failure.
 */
async function readCommentRows(processes: ProcessPort, issue: number): Promise<Result<WrittenRow[]>> {
  const comments = await readMarkedComments(processes, issue)
  return comments.isOk ? succeed(comments.value.map(comment => ({ url: comment.url, writeId: comment.writeId }))) : comments
}

/**
 * Reads the repository's issues page, where a user checks a write that may have landed.
 * @param processes - The engine's process runner.
 * @returns Its URL, or a pointer to it when the repository cannot be read.
 */
async function readIssuesUrl(processes: ProcessPort): Promise<string> {
  const repository = await readGraphql(processes, 'query($owner:String!,$name:String!){repository(owner:$owner,name:$name){url}}')
  return repository.isOk && typeof repository.value.url === 'string' ? `${repository.value.url}/issues` : "the repository's issues"
}
