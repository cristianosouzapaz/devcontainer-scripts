import type { IssueComment } from '../../types'
import { filterRecords, parseJson, toStringOrEmpty } from './json'
import { isNonEmptyString, isRecord } from './guards'
import { parseClosingIssues } from './closing-keywords'
import { isActiveRule, isCheckRun, isClosingPullRequest, isComparison, isCompleteConnection, isCrossReference, isPullRequestCandidate, isReferencingPullRequest, isRequiredCheckRule, isRuleset, isStatus, isWorkflowRun } from './github-rows'
import type { PullRequestRow } from './github-rows'
import { callGh, isOutcomeUnknown, notFound, readGhOutput } from './gh-call'
import type { GhEffect } from './gh-call'
import type { ProcessPort } from './process'
import { fail, firstLineOf, succeed } from './result'
import type { Result } from './result'

/** A gh failure, marked when a write it made may have landed, and when its failed request never left. */
export interface GhRunFailure { isOk: false; error: string; isOutcomeUnknown?: true; isNeverSent?: true }
/** What gh printed, or why it failed. */
type GhRunResult = Exclude<Result<string>, { isOk: false }> | GhRunFailure

/** An issue comment with its body as composed, and the id of the write that made it when the mod wrote it once. */
export interface MarkedComment { url: string; body: string; writeId: string | null }

/** A row a write made once may have made, as its readback identifies it. */
export interface WrittenRow { url: string; writeId: string | null }

/** A text split from the hidden marker a write made once appends. */
interface MarkedText { text: string; writeId: string | null }

/** A repository label as the labels endpoint reads it. */
export interface RepositoryLabel { name: string; color: string; description: string }

/** An issue comment with its body, as a fresh read for an approval reads it. */
export interface BodiedComment extends IssueComment { body: string }

/** A comment with who wrote it and when, as a delegated decision's check reads it. */
export interface AuthoredComment extends MarkedComment { createdAt: string; author: string }

/** Whether gh reaches GitHub: logged in and answering, not logged in, or not answering. */
type GithubAccess = 'connected' | 'unauth' | 'unreachable'
/** Holds GitHub reachability and the reason it is unavailable. */
export type GithubProbe = GithubConnected | GithubUnavailable
interface GithubConnected { status: 'connected'; error: null }
interface GithubUnavailable { status: Exclude<GithubAccess, 'connected'>; error: string }

/** An issue's facts as one read answered them; `parent` is null for no native parent, and absent when the answer did not carry it. */
export interface IssueSnapshot { state: string; title: string; url: string; labels: string[]; parent?: number | null }

/** A same-repository PR from a unit's head branch, into the base it names, with the issues it closes there. */
export interface PullRequestCandidate { number: number; state: string; url: string; headRefOid: string; baseRefName: string; closingIssuesReferences: number[] }

/** An immutable comparison of two GitHub commits. */
export interface Comparison { status: string; aheadBy: number }

type CommitCheckState = 'passing' | 'failing' | 'pending'

/** A named check or status reduced to the state the unit judges. */
export interface CommitCheck { name: string; state: CommitCheckState }

/** The default branch's required contexts and an unavailable-rules response retained for status. */
export interface RequiredChecks { contexts: string[]; error?: string }
/** Holds an active branch ruleset and the current user's bypass permission. */
export interface BranchRuleset { id: number; types: string[]; bypass: string | null }

/** An issue's closing PR that can host a Follow-up. */
export interface ClosingPullRequest { number: number; state: string; headRefName: string }

interface GraphqlFailures { fallback?: string; unreadable?: string; errors?: string }
/** The repository a GraphQL read answered for, with GitHub's default branch when it has one. */
interface RepositoryIdentity { nameWithOwner: string; defaultBranch: string | null }

/** How long the reachability probe may take: it runs on every refresh that has no cached answer. */
const probeTimeoutMs = 8000
// why: gh writes and reads several GitHub objects per call; the default 15 s is too tight on a slow API.
const writeTimeoutMs = 60000

/** How every write marker starts, so a body that already holds one is refused before it is sent. */
export const writeMarkerStart = '<!-- wa-write:'

// why: only the exact suffix a write appends is a marker; the same text anywhere else stays part of the body.
const writeMarkerSuffix = /\n<!-- wa-write:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}) -->$/

/**
 * Reads one REST endpoint with its response head and selected failure policy.
 * @param processes - The process runner.
 * @param endpoint - The REST path.
 * @param decode - The successful body decoder.
 * @param isOptional - Whether HTTP 404 means absence and other failures retain the first stderr line.
 * @returns The decoded body, null for an optional HTTP 404, or the selected HTTP-status or stderr failure.
 */
async function readRest<T>(processes: ProcessPort, endpoint: string, decode: (body: unknown) => Result<T>, isOptional = false): Promise<Result<T | null>> {
  const call = await callGh(processes, ['api', '--include', endpoint])
  const run = call.run
  if (!run.isOk || (call.failure !== null && !['not-found', 'permanent'].includes(call.failure))) {
    const failed = readGhOutput(call)
    return failed.isOk ? fail('unreadable gh output') : failed
  }
  const { stdout, stderr, exitCode } = run.value
  const split = /\r?\n\r?\n/.exec(stdout)
  const status = /^HTTP\/\S+ (\d{3})\b/.exec(stdout)?.[1]
  const body = split ? stdout.slice(split.index + split[0].length) : ''
  const data = parseJson(body)
  if (exitCode === 0) return data.isOk ? decode(data.value) : fail('unreadable gh output')
  if (isOptional) return status === '404' ? succeed(null) : fail(stderr.trim().split('\n')[0] || 'exited non-zero')
  if (!status) return fail(stderr.trim() || 'exited non-zero')
  return fail(`HTTP ${status} · ${data.isOk && isRecord(data.value) && typeof data.value.message === 'string' ? data.value.message : body.trim()}`)
}

/**
 * Rejects branch-rule responses that cannot support required-check discovery.
 * @param processes - The engine's process runner.
 * @param base - The target branch name.
 * @returns The branch-rule records, or a process or response failure.
 */
async function readBranchRules(processes: ProcessPort, base: string): Promise<Result<Record<string, unknown>[]>> {
  const data = await readRest(processes, `repos/{owner}/{repo}/rules/branches/${encodeURIComponent(base)}`, succeed)
  if (!data.isOk) return data
  return Array.isArray(data.value) && data.value.every(isRecord) ? succeed(filterRecords(data.value)) : fail('unreadable gh output')
}

/**
 * Asks GitHub who is logged in, to tell whether gh can reach it.
 *
 * @param processes - The engine's process runner.
 * @returns Connected, unauth when gh asks for a login, or unreachable on any other failure.
 */
export async function probeGithub(processes: ProcessPort): Promise<GithubProbe> {
  const call = await callGh(processes, ['api', 'user', '--jq', '.login'], 'read', probeTimeoutMs)
  const run = call.run
  if (call.failure === null) return { status: 'connected', error: null }
  const read = readGhOutput(call)
  return { status: run.isOk && /auth login|not logged|authenticat/i.test(run.value.stderr) ? 'unauth' : 'unreachable', error: read.isOk ? '' : read.error }
}

/**
 * Reads an issue.
 *
 * @param processes - The engine's process runner.
 * @param issue - The issue number.
 * @returns Its state, title, web address and labels, or a failure with gh's first error line.
 */
export async function readIssue(processes: ProcessPort, issue: number): Promise<Result<IssueSnapshot>> {
  const query = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){issue(number:${issue}){state title url labels(first:100){nodes{name}} parent{number}}}}`
  const repository = await readGraphql(processes, query, [], { fallback: notFound })
  if (!repository.isOk) return repository
  const fields = isRecord(repository.value.issue) ? repository.value.issue : null
  if (!fields) return fail('unreadable gh output')
  // why: only a parent GitHub answered as null is no parent; an answer without the field says nothing about it.
  const parent = isRecord(fields.parent) && typeof fields.parent.number === 'number' ? fields.parent.number : fields.parent === null ? null : undefined
  return succeed({ state: toStringOrEmpty(fields.state), title: toStringOrEmpty(fields.title), url: toStringOrEmpty(fields.url),
    labels: filterRecords(isRecord(fields.labels) ? fields.labels.nodes : null).map(label => toStringOrEmpty(label.name)), ...parent === undefined ? {} : { parent } })
}

/**
 * Reads the write id each sub-issue's body carries, which tells a sub-issue this session created apart from one made elsewhere.
 * @param processes - The engine's process runner.
 * @param issue - The parent.
 * @returns Each sub-issue's write id by number, null for none, or gh's first error line.
 */
export async function readSubIssueWriteIds(processes: ProcessPort, issue: number): Promise<Result<Map<number, string | null>>> {
  const read = await readGraphql(processes, `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){i${issue}:issue(number:${issue}){subIssues(first:100){nodes{number body}}}}}`)
  if (!read.isOk) return read
  const fields = read.value[`i${issue}`]
  const connection = isRecord(fields) ? fields.subIssues : null
  const nodes = filterRecords(isRecord(connection) ? connection.nodes : null)
  if (!isRecord(connection) || !nodes.every(node => typeof node.number === 'number')) return fail('unreadable gh output')
  return succeed(new Map(nodes.map(node => [Number(node.number), readMarkedBody(node.body).writeId])))
}

/**
 * Reads the write id an issue's body carries, the marker a write made once appends.
 * @param processes - The engine's process runner.
 * @param issue - The issue number.
 * @returns The write id, null when the body carries none, or the read failure.
 */
export async function readIssueWriteId(processes: ProcessPort, issue: number): Promise<Result<string | null>> {
  const read = readGhOutput(await callGh(processes, ['api', `repos/{owner}/{repo}/issues/${issue}`, '--jq', '.body']))
  return read.isOk ? succeed(splitWriteMarker(read.value.stdout.replace(/\n$/, '')).writeId) : fail(`cannot read the body of #${issue}: ${read.error}`)
}

/**
 * Reads issue comment identities and creation times across every REST page.
 * @param processes - The engine's process runner.
 * @param issue - The declared issue number.
 * @returns Its comments or a read failure.
 */
export async function readIssueComments(processes: ProcessPort, issue: number): Promise<Result<IssueComment[]>> {
  const rows = await readRows(processes, ['gh', 'api', `repos/{owner}/{repo}/issues/${issue}/comments`, '--paginate', '--jq', '.[] | {url: .html_url, createdAt: .created_at}'], 'unreadable issue comments')
  if (!rows.isOk) return rows
  const comments: IssueComment[] = []
  for (const row of rows.value) {
    if (!isNonEmptyString(row.url) || typeof row.createdAt !== 'string' || !Number.isFinite(Date.parse(row.createdAt))) return fail('unreadable issue comments')
    comments.push({ url: row.url, createdAt: row.createdAt })
  }
  return succeed(comments)
}

/**
 * Reads an issue's comments fresh with their bodies, across every page, so a reader can tell a delegated record from a diagnosis.
 * @param processes - The engine's process runner.
 * @param issue - The issue number.
 * @returns The comments, or the read failure, worded as the comments read without bodies words it.
 */
export async function readBodiedComments(processes: ProcessPort, issue: number): Promise<Result<BodiedComment[]>> {
  const rows = await readRows(processes, ['gh', 'api', `repos/{owner}/{repo}/issues/${issue}/comments`, '--paginate', '--jq', '.[] | {url: .html_url, createdAt: .created_at, body}'],
    'unreadable issue comments')
  if (!rows.isOk) return rows
  const comments: BodiedComment[] = []
  for (const row of rows.value) {
    if (!isNonEmptyString(row.url) || typeof row.createdAt !== 'string' || !Number.isFinite(Date.parse(row.createdAt))) return fail('unreadable issue comments')
    comments.push({ url: row.url, createdAt: row.createdAt, body: toStringOrEmpty(row.body) })
  }
  return succeed(comments)
}

/**
 * Reads an issue's comments with their bodies, across every page.
 * @param processes - The engine's process runner.
 * @param issue - The issue number.
 * @returns The comments, or the read failure.
 */
export async function readMarkedComments(processes: ProcessPort, issue: number): Promise<Result<MarkedComment[]>> {
  const rows = await readRows(processes, ['gh', 'api', `repos/{owner}/{repo}/issues/${issue}/comments`, '--paginate', '--jq', '.[] | {url: .html_url, body}'])
  return rows.isOk ? succeed(rows.value.map(row => ({ url: toStringOrEmpty(row.url), ...readMarkedBody(row.body) })))
    : fail(`cannot read the comments of #${issue}: ${rows.error}`)
}

/**
 * Reads every comment of an issue fresh, with its body, author and creation time.
 * @param processes - The engine's process runner.
 * @param issue - The issue number.
 * @returns The comments, or the read failure.
 */
async function readAuthoredComments(processes: ProcessPort, issue: number): Promise<Result<AuthoredComment[]>> {
  const rows = await readRows(processes, ['gh', 'api', `repos/{owner}/{repo}/issues/${issue}/comments`, '--paginate', '--jq',
    '.[] | {url: .html_url, body, createdAt: .created_at, author: .user.login}'])
  return rows.isOk ? succeed(rows.value.map(row => ({ url: toStringOrEmpty(row.url), ...readMarkedBody(row.body), createdAt: toStringOrEmpty(row.createdAt),
    author: toStringOrEmpty(row.author) })))
    : fail(`cannot read the comments of #${issue}: ${rows.error}`)
}

/**
 * Reads one comment of an issue fresh, with its author and creation time.
 * @param processes - The engine's process runner.
 * @param issue - The issue number.
 * @param url - The comment's URL.
 * @returns The comment, or why it cannot be read or is not on the issue.
 */
export async function readAuthoredComment(processes: ProcessPort, issue: number, url: string): Promise<Result<AuthoredComment>> {
  const comments = await readAuthoredComments(processes, issue)
  if (!comments.isOk) return comments
  const comment = comments.value.find(each => each.url === url)
  if (!comment) return fail(`${url} is not a comment of #${issue}`)
  if (!Number.isFinite(Date.parse(comment.createdAt))) return fail(`${url} has no readable creation time`)
  return succeed(comment)
}

/**
 * Lists the repository's newest issues, as a readback of an issue create looks for its write.
 * @param processes - The engine's process runner.
 * @returns Each issue's URL and the id of the write that made it, or the read failure.
 */
export async function readCreatedIssues(processes: ProcessPort): Promise<Result<WrittenRow[]>> {
  const rows = await readRows(processes, ['gh', 'api', 'repos/{owner}/{repo}/issues?state=all&sort=created&direction=desc&per_page=30', '--jq', '.[] | {url: .html_url, body}'])
  return rows.isOk ? succeed(rows.value.map(row => ({ url: toStringOrEmpty(row.url), writeId: readMarkedBody(row.body).writeId }))) : rows
}

/**
 * Reads one repository label by name; a description the API gives as null reads as empty, and a missing or wrongly typed field fails the
 * read, so it is never compared as an empty value.
 * @param processes - The engine's process runner.
 * @param name - The label's name.
 * @returns The label, null when GitHub has none by that name, or the read failure.
 */
export async function readLabel(processes: ProcessPort, name: string): Promise<Result<RepositoryLabel | null>> {
  return readRest(processes, `repos/{owner}/{repo}/labels/${encodeURIComponent(name)}`, body => isRecord(body) && typeof body.name === 'string'
    && typeof body.color === 'string' && (typeof body.description === 'string' || body.description === null)
    ? succeed({ name: body.name, color: body.color, description: body.description ?? '' }) : fail('unreadable gh output'), true)
}

/**
 * Appends the hidden marker of a write made once to its body, as the exact inverse of {@link splitWriteMarker}.
 * @param text - The body as composed.
 * @param writeId - The write's id, a lowercase uuid.
 * @returns The body as sent.
 */
export const appendWriteMarker = (text: string, writeId: string): string => `${text}\n${writeMarkerStart}${writeId} -->`

/**
 * Splits the hidden marker of a write made once from a body: only the exact suffix a write appends is removed.
 * @param text - The body as GitHub stores it.
 * @returns The body as composed, and the write's id, or null when the body carries no marker.
 */
function splitWriteMarker(text: string): MarkedText {
  const marker = writeMarkerSuffix.exec(text)
  return marker ? { text: text.slice(0, marker.index), writeId: marker[1] ?? null } : { text, writeId: null }
}

/**
 * Reads a body field of a gh row, splitting its write marker.
 * @param body - The row's body field.
 * @returns The body as composed and the write's id.
 */
function readMarkedBody(body: unknown): Omit<MarkedComment, 'url'> {
  const split = splitWriteMarker(toStringOrEmpty(body))
  return { body: split.text, writeId: split.writeId }
}

/**
 * Reads the login gh is authenticated as.
 * @param processes - The engine's process runner.
 * @returns The login, or the read failure.
 */
export async function readGhLogin(processes: ProcessPort): Promise<Result<string>> {
  const run = readGhOutput(await callGh(processes, ['api', 'user', '--jq', '.login']))
  if (!run.isOk) return fail(`cannot read the gh login: ${run.error}`)
  const login = run.value.stdout.trim()
  return login ? succeed(login) : fail('gh printed no login')
}

/**
 * Runs gh with the retries its effect allows, failing on a non-zero exit with the failure's real cause.
 * @param processes - The engine's process runner.
 * @param args - The gh arguments.
 * @param effect - What the call may change; a read gets the read timeout, a write the longer write timeout.
 * @returns What gh printed, or the failure; `isOutcomeUnknown` marks a failed write that may have landed, `isNeverSent` one
 * whose failed request never left.
 */
export async function runGh(processes: ProcessPort, args: string[], effect: GhEffect = 'idempotent'): Promise<GhRunResult> {
  const call = await callGh(processes, args, effect, effect === 'read' ? undefined : writeTimeoutMs)
  const run = readGhOutput(call)
  if (run.isOk) return succeed(run.value.stdout)
  if (!isOutcomeUnknown(call)) return run
  return call.failure === 'never-sent' ? { ...run, isOutcomeUnknown: true, isNeverSent: true } : { ...run, isOutcomeUnknown: true }
}

/**
 * Opens an issue in the browser.
 *
 * @param processes - The engine's process runner.
 * @param issue - The issue number.
 * @returns Success, or a failure with gh's first error line.
 */
export async function openIssueInBrowser(processes: ProcessPort, issue: number): Promise<Result<undefined>> {
  const call = await callGh(processes, ['issue', 'view', String(issue), '--web'])
  // why: the pane shows a failed open as one row, so its note keeps gh's first stderr line; the call's class is already read from all of it.
  const firstLine = call.run.isOk ? { ...call, run: { ...call.run, value: { ...call.run.value, stderr: firstLineOf(call.run.value.stderr.trim()) } } } : call
  const run = readGhOutput(firstLine)
  return run.isOk ? succeed(undefined) : run
}

/**
 * Lists all candidate PRs from a head branch, into any base, without guessing when the capped response may be incomplete.
 * @param processes - The process runner.
 * @param branch - The unit's head branch.
 * @returns Same-repository candidates, or an unreadable-list failure.
 */
export async function listPullRequests(processes: ProcessPort, branch: string): Promise<Result<PullRequestCandidate[]>> {
  const query = 'query($owner:String!,$name:String!,$head:String!){repository(owner:$owner,name:$name){nameWithOwner defaultBranchRef{name} pullRequests(headRefName:$head,states:[OPEN,MERGED,CLOSED],first:100){nodes{number state url headRefOid baseRefName body isCrossRepository closingIssuesReferences(first:100){nodes{number} pageInfo{hasNextPage endCursor}}} pageInfo{hasNextPage}}}}'
  const repository = await readGraphql(processes, query, [`head=${branch}`], {
    unreadable: 'PR candidate list incomplete or unreadable', errors: 'unreadable gh output',
  })
  if (!repository.isOk) return repository
  const identity = readRepositoryIdentity(repository.value)
  if (!identity) return fail('unreadable gh output')
  const connection = repository.value.pullRequests
  if (!isCompleteConnection(connection) || !Array.isArray(connection.nodes)) return fail('PR candidate list incomplete or unreadable')
  const rows: unknown[] = connection.nodes
  const candidates: PullRequestRow[] = []
  for (const row of rows) {
    const candidate = isRecord(row) && typeof row.number === 'number' && Number.isSafeInteger(row.number) && row.number > 0 ? { ...row, state: String(row.state) } : row
    if (!isPullRequestCandidate(candidate)) return fail('unreadable gh output')
    // why: a PR may close more than a hundred issues, as a milestone's does, so its references are paged until complete rather than refused.
    const references = candidate.closingIssuesReferences
    const page: unknown = references.pageInfo
    if (!isRecord(page) || typeof page.hasNextPage !== 'boolean') return fail('PR candidate list incomplete or unreadable')
    const rest = page.hasNextPage ? await readClosingPages(processes, candidate.number, page.endCursor, []) : succeed([])
    if (!rest.isOk) return rest
    candidates.push({ ...candidate, closingIssuesReferences: { ...references, nodes: [...references.nodes, ...rest.value.map(number => ({ number }))] } })
  }
  return succeed(candidates.filter(row => row.isCrossRepository === false).map(row => {
    const linked = row.closingIssuesReferences.nodes.map(issue => issue.number)
    return { number: row.number, state: row.state, url: row.url, headRefOid: row.headRefOid, baseRefName: row.baseRefName,
      closingIssuesReferences: row.baseRefName === identity.defaultBranch ? linked
        : [...new Set([...linked, ...parseClosingIssues(row.body, identity.nameWithOwner)])] }
  }))
}

/**
 * Reads the closing issue references of a PR from a cursor on, one page after another until GitHub has no next page.
 * @param processes - The process runner.
 * @param pullRequest - The PR's number.
 * @param cursor - Where this page starts.
 * @param earlier - The issue numbers the earlier pages held.
 * @returns Every issue number past the first page, or an unreadable-list failure.
 */
async function readClosingPages(processes: ProcessPort, pullRequest: number, cursor: unknown, earlier: number[]): Promise<Result<number[]>> {
  if (typeof cursor !== 'string' || !cursor) return fail('PR candidate list incomplete or unreadable')
  const read = await readGraphql(processes, `query($owner:String!,$name:String!,$cursor:String){repository(owner:$owner,name:$name){pullRequest(number:${pullRequest}){`
    + 'closingIssuesReferences(first:100,after:$cursor){nodes{number} pageInfo{hasNextPage endCursor}}}}}', [`cursor=${cursor}`], { unreadable: 'PR candidate list incomplete or unreadable' })
  if (!read.isOk) return read
  const references = isRecord(read.value.pullRequest) ? read.value.pullRequest.closingIssuesReferences : null
  const nodes = isRecord(references) && Array.isArray(references.nodes) ? references.nodes : null
  const page = isRecord(references) && isRecord(references.pageInfo) ? references.pageInfo : null
  const numbers = nodes?.map(node => isRecord(node) && typeof node.number === 'number' ? node.number : null)
  if (!numbers || !numbers.every((number): number is number => number !== null) || typeof page?.hasNextPage !== 'boolean') return fail('PR candidate list incomplete or unreadable')
  const all = [...earlier, ...numbers]
  return page.hasNextPage ? readClosingPages(processes, pullRequest, page.endCursor, all) : succeed(all)
}

/**
 * Compares commit ancestry on GitHub; a commit not pushed yet has no comparison.
 * @param processes - The process runner.
 * @param from - The ancestor SHA.
 * @param to - The candidate descendant SHA.
 * @returns The comparison, null for HTTP 404, or an unreadable comparison failure.
 */
export async function compareCommits(processes: ProcessPort, from: string, to: string): Promise<Result<Comparison | null>> {
  return readRest(processes, `repos/{owner}/{repo}/compare/${from}...${to}`, body => {
    const value = isRecord(body) ? { ...body, status: String(body.status) } : body
    return isComparison(value) ? succeed({ status: value.status, aheadBy: value.ahead_by }) : fail('unreadable gh output')
  }, true)
}

/**
 * Reads the latest check runs and every commit status, without the misleading combined state for zero statuses; with
 * neither, reads the GitHub Actions workflow runs instead and reports each one not yet completed as pending.
 * @param processes - The process runner.
 * @param sha - The slice end SHA.
 * @returns Named check states, or a failure when any endpoint read is unreadable.
 */
export async function readCommitChecks(processes: ProcessPort, sha: string): Promise<Result<CommitCheck[]>> {
  const checks = await readRows(processes, ['gh', 'api', '--paginate', `repos/{owner}/{repo}/commits/${sha}/check-runs`, '--jq', '.check_runs[] | {name, status, conclusion}'])
  if (!checks.isOk) return checks
  const statuses = await readRows(processes, ['gh', 'api', '--paginate', `repos/{owner}/{repo}/commits/${sha}/status`, '--jq', '.statuses[] | {context, state}'])
  if (!statuses.isOk) return statuses
  if (!checks.value.every(isCheckRun)) return fail('unreadable gh output')
  if (!statuses.value.every(isStatus)) return fail('unreadable gh output')
  // why: GitHub Actions creates a workflow run on the push or PR event, before its first check run, so zero checks with a run not yet completed is CI starting, not a repository without CI.
  if (!checks.value.length && !statuses.value.length) {
    const runs = await readRows(processes, ['gh', 'api', '--paginate', `repos/{owner}/{repo}/actions/runs?head_sha=${sha}`, '--jq', '.workflow_runs[] | {name, path, status}'])
    if (!runs.isOk) return runs
    if (!runs.value.every(isWorkflowRun)) return fail('unreadable gh output')
    return succeed(runs.value.filter(row => row.status !== 'completed').map((row): CommitCheck => ({ name: row.name ?? row.path, state: 'pending' })))
  }
  return succeed([
    ...checks.value.map((row): CommitCheck => ({ name: row.name, state: row.status !== 'completed' ? 'pending'
      : row.conclusion !== null && ['success', 'neutral', 'skipped'].includes(row.conclusion) ? 'passing' : 'failing' })),
    ...statuses.value.map((row): CommitCheck => ({ name: row.context, state: row.state === 'success' ? 'passing' : row.state === 'pending' ? 'pending' : 'failing' })),
  ])
}

/**
 * Tells whether a queued or in-progress GitHub Actions job of this repository asks for a runner with one of the labels.
 * @param processes - The process runner.
 * @param labels - The runner labels that identify the machine's runner.
 * @returns Whether such a job exists, or a failure when any read is unreadable.
 */
export async function readLabelledJobs(processes: ProcessPort, labels: string[]): Promise<Result<boolean>> {
  const active = ['queued', 'in_progress']
  const runs = await Promise.all(active.map(status => readRows(processes, ['gh', 'api', '--paginate', `repos/{owner}/{repo}/actions/runs?status=${status}`, '--jq', '.workflow_runs[] | {id}'])))
  const failed = runs.find(run => !run.isOk)
  if (failed && !failed.isOk) return failed
  for (const id of new Set(runs.flatMap(run => run.isOk ? run.value.map(row => row.id) : []))) {
    const jobs = await readRows(processes, ['gh', 'api', '--paginate', `repos/{owner}/{repo}/actions/runs/${String(id)}/jobs`, '--jq', '.jobs[] | {status, labels}'])
    if (!jobs.isOk) return jobs
    if (jobs.value.some(job => active.includes(String(job.status)) && Array.isArray(job.labels) && job.labels.some(label => labels.includes(String(label))))) return succeed(true)
  }
  return succeed(false)
}

/**
 * Reads rule-required checks, retaining GitHub's unavailable-feature error without interpreting its wording.
 * @param processes - The process runner.
 * @param base - The default branch.
 * @returns Required contexts; HTTP 403 and 404 mean no rule-required contexts.
 */
export async function readRequiredChecks(processes: ProcessPort, base: string): Promise<Result<RequiredChecks>> {
  const result = await readBranchRules(processes, base)
  if (!result.isOk) return /^HTTP (403|404)\b/.test(result.error) ? succeed({ contexts: [], error: result.error }) : result
  const rules = result.value.filter(rule => rule.type === 'required_status_checks')
  if (!rules.every(isRequiredCheckRule)) return fail('unreadable gh output')
  return succeed({ contexts: rules.flatMap(rule => rule.parameters.required_status_checks.map(check => check.context)) })
}

/**
 * Reads active branch rules and the current user's bypass permission for status.
 * @param processes - The process runner.
 * @param base - The default branch.
 * @returns Active rulesets, or a read failure.
 */
export async function readBranchRulesets(processes: ProcessPort, base: string): Promise<Result<BranchRuleset[]>> {
  const rules = await readBranchRules(processes, base)
  if (!rules.isOk) return rules
  const grouped = new Map<number, string[]>()
  const active = rules.value.map(rule => ({ ...rule, ruleset_id: Number(rule.ruleset_id) })).filter(isActiveRule)
  for (const rule of active) grouped.set(rule.ruleset_id, [...(grouped.get(rule.ruleset_id) ?? []), typeof rule.type === 'string' ? rule.type : 'unknown'])
  // why: GitHub's ruleset list leaves current_user_can_bypass null; only the single-ruleset read carries it.
  const rulesets = await Promise.all([...grouped.keys()].map(id => readRest(processes, `repos/{owner}/{repo}/rulesets/${id}`, succeed)))
  const failure = rulesets.find(ruleset => !ruleset.isOk)
  if (failure && !failure.isOk) return failure
  return succeed([...grouped.entries()].map(([id, types], index) => {
    const ruleset = rulesets[index]
    const row = ruleset?.isOk ? ruleset.value : null
    return { id, types, bypass: isRuleset(row) && typeof row.current_user_can_bypass === 'string' ? row.current_user_can_bypass : null }
  }))
}

/**
 * Reads whether the default branch has classic protection enabled for status.
 * @param processes - The process runner.
 * @param base - The default branch.
 * @returns Whether classic protection is enabled, or a read failure.
 */
export async function readBranchProtection(processes: ProcessPort, base: string): Promise<Result<boolean>> {
  const data = await readRest(processes, `repos/{owner}/{repo}/branches/${encodeURIComponent(base)}`, succeed)
  if (!data.isOk) return data
  // why: GitHub sets `protected` for a ruleset too, so only `protection.enabled` tells the classic rule alone.
  const protection = isRecord(data.value) ? data.value.protection : null
  return isRecord(protection) && typeof protection.enabled === 'boolean' ? succeed(protection.enabled) : fail('unreadable gh output')
}

/**
 * Reads an issue's closing PRs, including merged PRs and refusing a partial connection or timeline.
 * GitHub links a closing keyword only for a PR into the default branch, so a PR into another base closes the issue when its body says so.
 * @param processes - The process runner.
 * @param issue - The declared issue number.
 * @returns Open or merged PRs based in this repository, or an unreadable-connection failure.
 */
export async function readClosingPullRequests(processes: ProcessPort, issue: number): Promise<Result<ClosingPullRequest[]>> {
  const fields = 'number state headRefName isCrossRepository baseRepository{nameWithOwner}'
  const query = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){nameWithOwner defaultBranchRef{name} issue(number:${issue}){closedByPullRequestsReferences(first:100,includeClosedPrs:true){nodes{${fields}} pageInfo{hasNextPage}} timelineItems(itemTypes:[CROSS_REFERENCED_EVENT],first:100){nodes{... on CrossReferencedEvent{source{__typename ... on PullRequest{${fields} baseRefName body}}}} pageInfo{hasNextPage}}}}}`
  const result = await readGraphql(processes, query)
  if (!result.isOk) return result
  const identity = readRepositoryIdentity(result.value)
  if (!identity) return fail('unreadable gh output')
  const [owner, name] = identity.nameWithOwner.split('/')
  if (!owner || !name) return fail('unreadable repository')
  const issueData = isRecord(result.value.issue) ? result.value.issue : null
  const connection = issueData?.closedByPullRequestsReferences
  const timeline = issueData?.timelineItems
  if (!isCompleteConnection(connection) || !Array.isArray(connection.nodes) || !connection.nodes.every(isClosingPullRequest)
    || !isCompleteConnection(timeline) || !Array.isArray(timeline.nodes) || !timeline.nodes.every(isCrossReference)) return fail('closing PR list incomplete or unreadable')
  const sources: unknown[] = timeline.nodes.map(event => event.source).filter(source => source.__typename === 'PullRequest')
  if (!sources.every(isReferencingPullRequest)) return fail('closing PR list incomplete or unreadable')
  const referenced = sources.filter(row => row.baseRefName !== identity.defaultBranch && parseClosingIssues(row.body, identity.nameWithOwner).includes(issue))
  const closing = [...connection.nodes, ...referenced].filter((row, index, rows) => rows.findIndex(other => other.number === row.number) === index)
  return succeed(closing.filter(row => row.isCrossRepository === false && row.baseRepository.nameWithOwner === identity.nameWithOwner
    && ['OPEN', 'MERGED'].includes(row.state)).map(row => ({ number: row.number, state: row.state, headRefName: row.headRefName })))
}

/**
 * Reads which repository a GraphQL read answered for.
 * @param repository - The repository payload.
 * @returns Its name and default branch, or null when the name is unreadable.
 */
function readRepositoryIdentity(repository: Record<string, unknown>): RepositoryIdentity | null {
  if (typeof repository.nameWithOwner !== 'string') return null
  const ref = repository.defaultBranchRef
  return { nameWithOwner: repository.nameWithOwner, defaultBranch: isRecord(ref) && typeof ref.name === 'string' ? ref.name : null }
}

/**
 * Validates line-delimited GitHub output before exposing its records.
 * @param processes - The engine's process runner.
 * @param args - The GitHub command and arguments.
 * @param unreadable - The failure message for malformed rows.
 * @returns The parsed records, or a process or response failure.
 */
async function readRows(processes: ProcessPort, args: string[], unreadable = 'unreadable gh output'): Promise<Result<Record<string, unknown>[]>> {
  const run = readGhOutput(await callGh(processes, args.slice(1)))
  if (!run.isOk) return run
  const rows = run.value.stdout.trim() ? run.value.stdout.trim().split('\n').map(parseJson) : []
  if (!rows.every(row => row.isOk && isRecord(row.value))) return fail(unreadable)
  return succeed(rows.flatMap(row => row.isOk && isRecord(row.value) ? [row.value] : []))
}

/**
 * Limits GraphQL results to a readable repository payload and preserves failure policy.
 * @param processes - The engine's process runner.
 * @param query - The repository query.
 * @param variables - The additional GraphQL variable assignments.
 * @param failures - The messages for command, GraphQL and payload failures.
 * @returns The repository payload, or the corresponding failure.
 */
export async function readGraphql(processes: ProcessPort, query: string, variables: string[] = [], failures: GraphqlFailures = {}): Promise<Result<Record<string, unknown>>> {
  const run = readGhOutput(await callGh(processes, ['api', 'graphql', '-F', 'owner={owner}', '-F', 'name={repo}', ...variables.flatMap(value => ['-f', value]), '-f', `query=${query}`]), failures.fallback)
  if (!run.isOk) return run
  const data = parseJson(run.value.stdout)
  if (data.isOk && isRecord(data.value) && data.value.errors !== undefined) return fail(failures.errors ?? failures.unreadable ?? 'unreadable gh output')
  return data.isOk && isRecord(data.value) && isRecord(data.value.data) && isRecord(data.value.data.repository)
    ? succeed(data.value.data.repository) : fail(failures.unreadable ?? 'unreadable gh output')
}
