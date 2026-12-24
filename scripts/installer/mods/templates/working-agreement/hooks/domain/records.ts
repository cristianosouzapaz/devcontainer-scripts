import type { ApprovedRed, CreatedIssue, GithubStatus, IssueInfo, Identity, ObservedEndRecord, SessionRecord, Unit, UnitEntry, UnitRecord, VerifyEvidence, VerifyRecord, RunRecord, Violation } from '../../types'
import { hasOnlyKeys, isStringArray, isFiniteNumber, isNonEmptyString, isSafeInteger, isRecord } from '../lib/guards'
import { flowDefinitions } from './flow-definitions'
import { parseHost } from './process-host'

export type { CreatedIssue, GithubStatus, Identity, IssueInfo, ObservedEndRecord, ProducingClaim, PullRequest, SessionRecord, Unit, UnitEntry, UnitRecord } from '../../types'

/** Holds a chat's record with what is derived as it is read: the flow and issues from the shared declaration. */
export interface Session extends SessionRecord { flow: string | null; issues: number[] }

/** The red an approval pins, or why none pins: no red before the diagnosis, several matching argvs (listed), or none matching the citation (every red listed). */
export type RedPin = { kind: 'pinned'; red: RunRecord } | { kind: 'none' | 'ambiguous' | 'unmatched'; reds: string[][] }

/** The prefix a turn-end fact's call id carries, which tells a check spanning a whole turn apart from a fact a single call recorded. */
export const turnFactPrefix = 'turn '
const githubStatuses: GithubStatus[] = ['connected', 'unreachable', 'unauth', 'unknown']
// why: Every run of a unit is written into its record on each write; the bounds keep that record small while a red-to-green loop and the regression tests beside it still fit.
const runsPerArgv = 10
const totalRuns = 50
const listedReds = 5

/** A GitHub issue comment's URL, as a decision, a diagnosis or a review names one. */
export const commentUrl = /^https:\/\/\S+#issuecomment-\d+$/

/**
 * Identifies issue facts or their read failure.
 * @param value - The decoded value.
 * @returns Whether the issue record is valid.
 */
function isIssueInfo(value: unknown): value is IssueInfo {
  return isRecord(value) && ((hasOnlyKeys(value, ['error']) && typeof value.error === 'string')
  || (hasOnlyKeys(value, ['state', 'title', 'url', 'labels', 'subIssues', 'comments', 'parent', 'ancestors', 'ancestorsFailure'])
    && (value.ancestorsFailure === undefined || (isRecord(value.ancestorsFailure) && hasOnlyKeys(value.ancestorsFailure, ['error']) && typeof value.ancestorsFailure.error === 'string'))
    && (value.ancestors === undefined || (Array.isArray(value.ancestors) && value.ancestors.every(ancestor => isSafeInteger(ancestor) && ancestor > 0)))
    && (value.parent === undefined || value.parent === null || (typeof value.parent === 'number' && Number.isInteger(value.parent)))
    && (value.state === undefined || typeof value.state === 'string') && typeof value.title === 'string'
    && (value.url === undefined || typeof value.url === 'string') && isStringArray(value.labels)
      && (value.comments === undefined || (isRecord(value.comments) && hasOnlyKeys(value.comments, ['error']) && typeof value.comments.error === 'string')
        || (Array.isArray(value.comments) && value.comments.every(comment => isRecord(comment) && hasOnlyKeys(comment, ['url', 'createdAt'])
          && isNonEmptyString(comment.url) && typeof comment.createdAt === 'string' && Number.isFinite(Date.parse(comment.createdAt)))))
      && (value.subIssues === undefined || (isRecord(value.subIssues) && hasOnlyKeys(value.subIssues, ['error']) && typeof value.subIssues.error === 'string')
        || (Array.isArray(value.subIssues) && value.subIssues.every(subIssue => isRecord(subIssue)
          && hasOnlyKeys(subIssue, ['number', 'state', 'labels', 'writeId']) && isSafeInteger(subIssue.number) && Number(subIssue.number) > 0
          && typeof subIssue.state === 'string' && isStringArray(subIssue.labels) && (subIssue.writeId === undefined || subIssue.writeId === null || typeof subIssue.writeId === 'string'))))))
}

/**
 * Identifies a branch and its ordered issue numbers.
 * @param value - The decoded value.
 * @returns Whether the identity is valid.
 */
function isIdentity(value: unknown): value is Identity {
  return isRecord(value) && hasOnlyKeys(value, ['branch', 'issues']) && isNonEmptyString(value.branch) && Array.isArray(value.issues)
    && value.issues.every((issue, index, issues) => isSafeInteger(issue) && issue > 0 && (index === 0 || issues[index - 1] < issue))
}

/**
 * Identifies complete verification evidence.
 * @param value - The decoded value.
 * @returns Whether the verification record is valid.
 */
function isVerifyRecord(value: unknown): value is VerifyRecord {
  if (!isRecord(value) || !hasOnlyKeys(value, ['tree', 'base', 'configBlob', 'commands', 'outcome', 'runId', 'at', 'stage', 'reused'])
    || !(value.stage === 'unit' || value.stage === 'gate') || !hasRunStamp(value) || !(value.base === null || (typeof value.base === 'string' && !!value.base))
    || typeof value.configBlob !== 'string' || !value.configBlob || !Array.isArray(value.commands)
    || !value.commands.every(command => isStringArray(command) && command.length > 0 && command.every(arg => !!arg.length)) || !isRecord(value.outcome)
    || !(value.reused === undefined || (Array.isArray(value.reused) && value.reused.every(isReusedCommand)))) return false
  return isOutcome(value.outcome)
}

/**
 * Identifies a gate command a recorded pass answered from an earlier gate record.
 * @param value - The decoded value.
 * @returns Whether it names the command, its tree and its run id.
 */
function isReusedCommand(value: unknown): boolean {
  return isRecord(value) && hasOnlyKeys(value, ['argv', 'tree', 'runId']) && isStringArray(value.argv) && value.argv.length > 0
    && typeof value.tree === 'string' && !!value.tree && typeof value.runId === 'string' && !!value.runId
}

/**
 * Identifies a recorded process outcome.
 * @param outcome - The decoded value.
 * @returns Whether the outcome is valid.
 */
function isOutcome(outcome: unknown): outcome is VerifyRecord['outcome'] {
  return isRecord(outcome) && ((outcome.kind === 'pass' && hasOnlyKeys(outcome, ['kind']))
    || (outcome.kind === 'fail' && hasOnlyKeys(outcome, ['kind', 'code', 'signal']) && (outcome.code === null || Number.isInteger(outcome.code))
      && (outcome.signal === null || typeof outcome.signal === 'string'))
    || (outcome.kind === 'timeout' && hasOnlyKeys(outcome, ['kind', 'minutes']) && isFiniteNumber(outcome.minutes) && outcome.minutes > 0))
}

/**
 * Identifies complete Diagnose evidence.
 * @param value - The decoded value.
 * @returns Whether the command record is valid.
 */
function isRunRecord(value: unknown): value is RunRecord {
  return isRecord(value) && hasOnlyKeys(value, ['argv', 'tree', 'outcome', 'runId', 'at']) && hasRunIdentity(value)
    && isRecord(value.outcome) && isOutcome(value.outcome)
}

/**
 * Identifies the red an approval pins.
 * @param value - The decoded value.
 * @returns Whether the pinned red is valid.
 */
function isApprovedRed(value: unknown): value is ApprovedRed {
  return isRecord(value) && hasOnlyKeys(value, ['argv', 'tree', 'runId', 'at']) && hasRunIdentity(value)
}

/**
 * Checks the fields that identify a run: its command, content and time.
 * @param value - The decoded record.
 * @returns Whether every identifying field is valid.
 */
function hasRunIdentity(value: Record<string, unknown>): boolean {
  return isStringArray(value.argv) && value.argv.length > 0 && value.argv.every(arg => !!arg.length)
    && hasRunStamp(value)
}

/**
 * Identifies the stamp every run carries: the content it ran on, its id and its time.
 * @param value - The decoded record.
 * @returns Whether the tree, run id and time are valid.
 */
function hasRunStamp(value: Record<string, unknown>): boolean {
  return typeof value.tree === 'string' && !!value.tree && typeof value.runId === 'string' && /^[a-zA-Z0-9-]+$/.test(value.runId) && isFiniteNumber(value.at)
}

/**
 * Identifies a chat contribution and its evidence.
 * @param value - The decoded value.
 * @returns Whether the unit entry is valid.
 */
function isUnit(value: unknown): value is UnitEntry {
  // why: 'delegated', which the steps a delegated unit took were recorded under before every unit's steps were, is a key an entry may carry and nothing reads.
  return isRecord(value) && hasOnlyKeys(value, ['identity', 'skills', 'verifyRuns', 'runs', 'approval', 'approvedRed', 'generation', 'base', 'baseBranch', 'skips', 'delegated', 'steps', 'authorized', 'verifyApproved', 'redVerifies', 'created', 'claim', 'carriedFrom']) && isIdentity(value.identity) && isStringArray(value.skills)
    && (value.carriedFrom === undefined || isNonEmptyString(value.carriedFrom))
    && (value.created === undefined || (Array.isArray(value.created) && value.created.every(isCreatedIssue)))
    && (value.claim === undefined || isProducingClaim(value.claim))
    && (value.steps === undefined || isStringArray(value.steps))
    && (value.authorized === undefined || isStringArray(value.authorized))
    && (value.redVerifies === undefined || (Number.isInteger(value.redVerifies) && Number(value.redVerifies) >= 0))
    && Array.isArray(value.verifyRuns) && value.verifyRuns.every(isVerifyRecord)
    && Array.isArray(value.runs) && value.runs.every(isRunRecord)
    && ['approval', 'generation', 'base', 'baseBranch'].every(key => value[key] === undefined || typeof value[key] === 'string')
    && (value.approvedRed === undefined || (value.approval !== undefined && isApprovedRed(value.approvedRed)))
    && (value.verifyApproved === undefined || (isRecord(value.verifyApproved) && hasOnlyKeys(value.verifyApproved, ['tree', 'base'])
      && isNonEmptyString(value.verifyApproved.tree) && (value.verifyApproved.base === null || isNonEmptyString(value.verifyApproved.base))))
    && (value.base === undefined || !!value.base) && (value.baseBranch === undefined || (!!value.base && !!value.baseBranch))
    && (value.skips === undefined || (Array.isArray(value.skips) && value.skips.every(skip => isRecord(skip) && hasOnlyKeys(skip, ['step', 'reason'])
      && typeof skip.step === 'string' && !!skip.step.trim() && typeof skip.reason === 'string' && !!skip.reason.trim())))
}

/**
 * Identifies an issue a unit created: its write id, its number once known, and whether it is the issue the flow produced.
 * @param value - The decoded value.
 * @returns Whether it is one.
 */
function isCreatedIssue(value: unknown): value is CreatedIssue {
  return isRecord(value) && hasOnlyKeys(value, ['writeId', 'number', 'isProduced']) && isNonEmptyString(value.writeId)
    && (value.number === undefined || (isSafeInteger(value.number) && Number(value.number) > 0)) && (value.isProduced === undefined || value.isProduced === true)
}

/**
 * Identifies a producing create's claim: its flow, step, kind, write id, owning call and time, with its issues page and number once known.
 * @param value - The decoded value.
 * @returns Whether it is one.
 */
function isProducingClaim(value: unknown): boolean {
  return isRecord(value) && hasOnlyKeys(value, ['flow', 'step', 'kind', 'writeId', 'call', 'at', 'page', 'number'])
    && ['flow', 'step', 'kind', 'writeId', 'call'].every(key => isNonEmptyString(value[key])) && isFiniteNumber(value.at)
    && (value.page === undefined || isNonEmptyString(value.page)) && (value.number === undefined || (isSafeInteger(value.number) && Number(value.number) > 0))
}

/**
 * Identifies a guarantee fact and its attribution.
 * @param value - The decoded value.
 * @returns Whether the violation is valid.
 */
function isViolation(value: unknown): value is Violation {
  if (!isRecord(value) || !hasOnlyKeys(value, ['kind', 'fact', 'factId', 'toolUseIds', 'start', 'end', 'sessionId', 'count'])
    || typeof value.factId !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.factId) || !isStringArray(value.toolUseIds) || !value.toolUseIds.length
    || !value.toolUseIds.every(isTurnId) || !isFiniteNumber(value.start) || !isFiniteNumber(value.end)
    || value.end < value.start || typeof value.sessionId !== 'string' || !value.sessionId || !isRecord(value.fact)) return false
  const fact = value.fact
  if (value.kind === 'default-tree') return value.count === undefined && hasOnlyKeys(fact, ['root', 'before', 'after'])
    && ['root', 'before', 'after'].every(key => typeof fact[key] === 'string' && !!fact[key])
  return value.kind === 'unchecked' && isSafeInteger(value.count) && Number(value.count) >= 1 && hasOnlyKeys(fact, ['toolUseId', 'reasons'])
    && typeof fact.toolUseId === 'string' && value.toolUseIds.includes(fact.toolUseId)
    && isStringArray(fact.reasons) && fact.reasons.length > 0 && fact.reasons.every(reason => /^trees read failed (?:before|after): ./.test(reason))
}

/**
 * Identifies a turn-end check's attribution id: the turn prefix followed by the turn's id.
 * @param id - The attribution id.
 * @returns Whether it names a turn.
 */
const isTurnId = (id: string): boolean => id.startsWith(turnFactPrefix) && id.length > turnFactPrefix.length

/**
 * Identifies a complete disk session without filling missing fields.
 * @param value - The decoded JSON.
 * @returns Whether the complete session is valid.
 */
function isSessionRecord(value: unknown): value is SessionRecord {
  // why: 'role', which `/flow coordinate` wrote before the layer kept the role, is the one key a record may carry and nothing reads.
  if (!isRecord(value) || !hasOnlyKeys(value, ['v', 'sessionId', 'unit', 'units', 'info', 'blocked', 'gh', 'isLong', 'handoff', 'handoffNotice', 'handoffCorrection', 'claim', 'carried', 'skills', 'created', 'violations', 'role']) || value.v !== 1 || typeof value.sessionId !== 'string' || !value.sessionId
    || !(value.unit === null || isIdentity(value.unit)) || !Array.isArray(value.units) || !value.units.every(isUnit)
    || !isRecord(value.info)
    || !isRecord(value.blocked) || !hasOnlyKeys(value.blocked, ['edits']) || !isSafeInteger(value.blocked.edits) || Number(value.blocked.edits) < 0
    || !isGithubStatus(value.gh) || typeof value.isLong !== 'boolean'
    || (value.violations !== undefined && (!Array.isArray(value.violations) || !value.violations.every(item => isViolation(item) && item.sessionId === value.sessionId)))
    || (value.skills !== undefined && !isStringArray(value.skills))
    || (value.created !== undefined && (!Array.isArray(value.created) || !value.created.every(isCreatedIssue)))
    || (value.handoff !== undefined && !isHandoffState(value.handoff))
    || (value.handoffNotice !== undefined && !isHandoffNotice(value.handoffNotice))
    || (value.claim !== undefined && !isHandoffClaim(value.claim)) || (value.carried !== undefined && !isNonEmptyString(value.carried))
    || (value.handoffCorrection !== undefined && !(isRecord(value.handoffCorrection) && hasOnlyKeys(value.handoffCorrection, ['key', 'kind', 'mailId'])
      && isNonEmptyString(value.handoffCorrection.key) && isNonEmptyString(value.handoffCorrection.kind) && isOptionalMailId(value.handoffCorrection.mailId)))) return false
  return true
}

/**
 * Identifies where a session's handoff stands: running, with its key, origin, start, document, bound turn, claim mark, retry mark, prompt id and
 * buffered error kind, or failed, with its
 * reason, retry mark, origin mark and the API error that ended its turn.
 * @param value - The decoded JSON.
 * @returns Whether it is one.
 */
function isHandoffState(value: unknown): boolean {
  if (!isRecord(value) || (value.isRetry !== undefined && value.isRetry !== true)) return false
  if (value.state === 'running') {
    return hasOnlyKeys(value, ['state', 'key', 'isAutomatic', 'startedAt', 'document', 'heard', 'trail', 'turnId', 'isClaimed', 'isRetry', 'promptId', 'failure'])
      && isNonEmptyString(value.key) && typeof value.isAutomatic === 'boolean' && isFiniteNumber(value.startedAt) && isNonEmptyString(value.document)
      && (value.heard === undefined || isNonEmptyString(value.heard)) && (value.trail === undefined || isStringArray(value.trail))
      && (value.turnId === undefined || isNonEmptyString(value.turnId)) && (value.isClaimed === undefined || value.isClaimed === true)
      && (value.promptId === undefined || isNonEmptyString(value.promptId)) && (value.failure === undefined || isNonEmptyString(value.failure))
  }
  const api = value.apiError
  return value.state === 'failed' && hasOnlyKeys(value, ['state', 'key', 'reason', 'isRetry', 'isAutomatic', 'apiError']) && typeof value.reason === 'string'
    && (value.isAutomatic === undefined || value.isAutomatic === true)
    && (value.key === undefined || isNonEmptyString(value.key))
    && (api === undefined || (isRecord(api) && hasOnlyKeys(api, ['key', 'promptId', 'kind']) && isNonEmptyString(api.key)
      && (api.promptId === undefined || isNonEmptyString(api.promptId)) && (api.kind === undefined || isNonEmptyString(api.kind))))
}

/**
 * Identifies a claimed handoff: its key, document, origin and, when it was read, the claiming process.
 * @param value - The decoded JSON.
 * @returns Whether it is one.
 */
function isHandoffClaim(value: unknown): boolean {
  return isRecord(value) && hasOnlyKeys(value, ['key', 'document', 'isAutomatic', 'host', 'root']) && isNonEmptyString(value.key) && isNonEmptyString(value.document)
    && typeof value.isAutomatic === 'boolean' && (value.host === undefined || parseHost(value.host) !== null) && (value.root === undefined || isNonEmptyString(value.root))
}

/**
 * Identifies an owed handoff notice.
 * @param value - The decoded JSON.
 * @returns Whether it is one.
 */
function isHandoffNotice(value: unknown): boolean {
  if (!isRecord(value) || !isNonEmptyString(value.key)) return false
  if (value.kind === 'pending') {
    return hasOnlyKeys(value, ['kind', 'key', 'document', 'isAutomatic', 'isSubmitted']) && isNonEmptyString(value.document) && typeof value.isAutomatic === 'boolean'
      && (value.isSubmitted === undefined || value.isSubmitted === true)
  }
  if (value.kind === 'continued') return hasOnlyKeys(value, ['kind', 'key', 'document', 'mailId']) && isNonEmptyString(value.document) && isOptionalMailId(value.mailId)
  return value.kind === 'failed' && hasOnlyKeys(value, ['kind', 'key', 'reason', 'isOutcomeWorded', 'mailId']) && typeof value.reason === 'string'
    && (value.isOutcomeWorded === undefined || value.isOutcomeWorded === true) && isOptionalMailId(value.mailId)
}

/**
 * Identifies the optional mail id an owed handoff text is sent under.
 * @param value - The decoded value.
 * @returns Whether it is absent or a non-empty string.
 */
function isOptionalMailId(value: unknown): boolean {
  return value === undefined || isNonEmptyString(value)
}

/**
 * Identifies a shared declaration without accepting retired flows.
 * @param value - The decoded JSON.
 * @returns Whether the declaration is valid.
 */
function isUnitRecord(value: unknown): value is UnitRecord {
  return isRecord(value) && hasOnlyKeys(value, ['v', 'identity', 'flow', 'generation']) && value.v === 1 && isIdentity(value.identity) && typeof value.flow === 'string'
    && (value.generation === undefined || typeof value.generation === 'string') && Object.hasOwn(flowDefinitions.flows, value.flow)
}

/**
 * Identifies a recognized GitHub reachability state.
 * @param value - The decoded status.
 * @returns Whether the status is recognized.
 */
function isGithubStatus(value: unknown): value is GithubStatus {
  return githubStatuses.some(status => status === value)
}

/**
 * Validates a complete disk session without filling missing fields; a cached issue info row that fails validation is left out.
 * @param value - The decoded JSON.
 * @returns The valid record without its invalid info rows, or null.
 */
export function parseSession(value: unknown): SessionRecord | null {
  if (!isSessionRecord(value)) return null
  // why: info rows are a cache of GitHub reads, tolerated as a cache: a row that fails validation is left out and read again by the next sync, so one invalid row never makes the whole record unreadable.
  const info: Record<string, IssueInfo> = Object.fromEntries(Object.entries(value.info).filter(([, row]) => isIssueInfo(row)))
  return { ...value, info }
}

/**
 * Validates a shared declaration without accepting retired flows.
 * @param value - The decoded JSON.
 * @returns The valid declaration, or null.
 */
export function parseUnitRecord(value: unknown): UnitRecord | null {
  return isUnitRecord(value) ? value : null
}

/**
 * Validates an observed slice end record with exactly its keys.
 * @param value - The decoded JSON.
 * @returns The valid record, or null.
 */
export function parseObservedEnd(value: unknown): ObservedEndRecord | null {
  return isRecord(value) && hasOnlyKeys(value, ['v', 'identity', 'generation', 'end']) && value.v === 1 && isIdentity(value.identity)
    && isNonEmptyString(value.generation) && isNonEmptyString(value.end) ? { v: 1, identity: value.identity, generation: value.generation, end: value.end } : null
}

/**
 * Validates a repository-wide Verify evidence record with exactly its keys.
 * @param value - The decoded JSON.
 * @returns The valid record, or null.
 */
export function parseVerifyEvidence(value: unknown): VerifyEvidence | null {
  return isRecord(value) && hasOnlyKeys(value, ['v', 'run', 'origin']) && value.v === 1 && isVerifyRecord(value.run) && isIdentity(value.origin)
    ? { v: 1, run: value.run, origin: value.origin } : null
}

/**
 * Builds a chat record before its first declaration.
 * @param sessionId - The engine session id.
 * @returns An empty session with derived flow fields.
 */
export const createEmptySession = (sessionId: string): Session => ({
  v: 1, sessionId, unit: null, units: [], flow: null, issues: [], info: {},
  blocked: { edits: 0 }, gh: 'unknown', isLong: false,
})

/**
 * Builds a unit with no evidence yet.
 * @returns The empty evidence.
 */
export const createEmptyUnit = (): Unit => ({ skills: [], verifyRuns: [], runs: [] })

/**
 * Joins two lists of names, such as skills or delegated steps, each name once, in first-seen order.
 *
 * @param recorded - The names already on record.
 * @param added - The names to add.
 * @returns The union of both lists.
 */
export const mergeUnique = (recorded: string[], added: string[]): string[] => [...new Set([...recorded, ...added])]

/**
 * Joins two lists of created issues, one entry per write id, keeping the number and the produced mark either list knows.
 * @param recorded - The entries already on record.
 * @param added - The entries to add.
 * @returns The union, in first-seen order.
 */
export function mergeCreated(recorded: CreatedIssue[], added: CreatedIssue[]): CreatedIssue[] {
  const merged = new Map<string, CreatedIssue>()
  for (const entry of [...recorded, ...added]) {
    const known = merged.get(entry.writeId)
    const number = known?.number ?? entry.number
    merged.set(entry.writeId, { writeId: entry.writeId, ...(number === undefined ? {} : { number }), ...(known?.isProduced || entry.isProduced ? { isProduced: true } : {}) })
  }
  return [...merged.values()]
}

/**
 * Settles a unit's claim against its created issues, as merged from every chat: a numberless claim whose write id is on record without a
 * number was released, so it is dropped; one on record with a number takes that number. A chat that still holds the claim it released
 * elsewhere, or holds it without the number another chat recorded, never brings it back.
 * @param unit - The merged unit.
 * @returns The unit with its claim settled.
 */
export function settleClaim<T extends Pick<Unit, 'claim' | 'created'>>(unit: T): T {
  const claim = unit.claim
  const entry = claim && claim.number === undefined ? unit.created?.find(created => created.writeId === claim.writeId) : undefined
  if (!claim || !entry) return unit
  if (entry.number !== undefined) return { ...unit, claim: { ...claim, number: entry.number } }
  const { claim: released, ...rest } = unit
  return rest as T
}

/**
 * Orders runs newest first, breaking time ties by run id so the order never depends on input order.
 * @param a - One run.
 * @param b - The other run.
 * @returns The sort comparison.
 */
const newestFirst = (a: RunRecord, b: RunRecord): number => b.at - a.at || (a.runId < b.runId ? 1 : a.runId > b.runId ? -1 : 0)

/**
 * Finds the earliest failing run, the reference Diagnose measures its comment against.
 * @param runs - The unit's command history.
 * @returns The earliest failing run, if any.
 */
export const findEarliestRed = (runs: RunRecord[]): RunRecord | undefined =>
  runs.filter(run => run.outcome.kind !== 'pass').sort(newestFirst).at(-1)

/**
 * Pins the red a diagnosis posted at a time was written on, among the reds the records hold strictly before it. A cited argv matches
 * exactly; a cited text matches each argv joined by spaces, and is ambiguous when it matches more than one distinct argv. With no
 * citation, the red pins only when one distinct argv failed before the time, so a later probe never stands in for it silently.
 * @param runs - The unit's command history.
 * @param before - The time the red must come strictly before.
 * @param cited - The red the approval cites: its exact argv, its argv joined by spaces, or nothing.
 * @returns The latest run of the pinned argv, or why none pins, with the reds that collide or, when none matches, every distinct red before the time, newest first.
 */
export function pinDiagnosedRed(runs: RunRecord[], before: number, cited?: string[] | string): RedPin {
  const reds = runs.filter(run => run.outcome.kind !== 'pass' && run.at < before).sort(newestFirst)
  // why: a Map keeps the last value set for a key, so the reds go in oldest first and each argv keeps its newest run.
  const distinct = [...new Map([...reds].reverse().map(run => [JSON.stringify(run.argv), run])).values()].sort(newestFirst)
  const matches = cited === undefined ? distinct
    : distinct.filter(run => typeof cited === 'string' ? run.argv.join(' ') === cited : JSON.stringify(run.argv) === JSON.stringify(cited))
  if (matches.length === 1) return { kind: 'pinned', red: matches[0]! }
  if (!distinct.length) return { kind: 'none', reds: [] }
  return matches.length ? { kind: 'ambiguous', reds: matches.map(run => run.argv) } : { kind: 'unmatched', reds: distinct.map(run => run.argv) }
}

/**
 * Reads a cited red written as its argv in JSON, the form that carries it exactly.
 * @param text - The text after the diagnosis URL.
 * @returns The argv, or null when the text is no non-empty JSON array of strings.
 */
export function parseArgvJson(text: string): string[] | null {
  try {
    const value: unknown = JSON.parse(text)
    return Array.isArray(value) && value.length > 0 && value.every(item => typeof item === 'string') ? value as string[] : null
  } catch {
    return null
  }
}

/**
 * Words why an approval pins no red, naming the reds the records hold before the diagnosis and how to cite one.
 * @param pin - The failed pin.
 * @param diagnosis - The diagnosis comment's URL.
 * @param cite - Words how the approval cites a red, given the argv JSON of one the records hold.
 * @param cited - The red the approval cited, if any.
 * @returns The reason.
 */
export function describeUnpinned(pin: Exclude<RedPin, { kind: 'pinned' }>, diagnosis: string, cite: (example: string) => string, cited?: string[] | string): string {
  const named = typeof cited === 'string' ? cited : JSON.stringify(cited)
  const how = cite(JSON.stringify(pin.reds[0] ?? []))
  if (pin.kind === 'none') return `${diagnosis} precedes the unit's red run, so it diagnoses no red`
  if (pin.kind === 'unmatched') return `the unit's records hold no red run of \`${named}\` before the diagnosis; the reds they hold before it are: ${describeReds(pin.reds)}`
  return cited === undefined ? `several red commands precede the diagnosis: ${describeReds(pin.reds)}; ${how}`
    : `\`${named}\` matches several red commands before the diagnosis: ${describeReds(pin.reds)}; ${how}`
}

/**
 * Lists red argvs as JSON, the form a citation names exactly, clipped to the newest few.
 * @param reds - The argvs, newest first.
 * @returns The list.
 */
function describeReds(reds: string[][]): string {
  const shown = reds.slice(0, listedReds).map(argv => JSON.stringify(argv)).join(', ')
  return reds.length > listedReds ? `${shown} and ${reds.length - listedReds} more` : shown
}

/**
 * Keeps, newest first across chat contributions, each argv's newest runs and its earliest red, newest argvs first up to a
 * total cap; the unit's earliest red survives the cap, so a red no approval pins yet stays the Diagnose reference.
 * @param runs - The contributed runs.
 * @returns The bounded command history.
 */
export function retainRuns(runs: RunRecord[]): RunRecord[] {
  const ordered = [...new Map(runs.map(run => [run.runId, run])).values()].sort(newestFirst)
  const argvs = [...new Set(ordered.map(run => JSON.stringify(run.argv)))]
  const kept = argvs.flatMap(argv => {
    const history = ordered.filter(run => JSON.stringify(run.argv) === argv)
    const red = findEarliestRed(history)
    const newest = history.slice(0, runsPerArgv)
    return red && !newest.includes(red) ? [...newest.slice(0, -1), red] : newest
  })
  const red = findEarliestRed(ordered)
  const capped = kept.slice(0, totalRuns)
  return (red && !capped.includes(red) ? [...capped.slice(0, -1), red] : capped).sort(newestFirst)
}

/**
 * Serializes a unit identity so equivalent identities read the same.
 * @param identity - The identity.
 * @returns Its branch and issues as one string.
 */
export function canonicalIdentity(identity: Identity): string {
  return JSON.stringify({ branch: identity.branch, issues: identity.issues })
}

/**
 * Words a unit identity as its branch and every issue it holds, so a reader never takes one identity for another.
 * @param identity - The identity.
 * @returns `<branch> for #a, #b`, or `<branch> for no issues`.
 */
export const formatIdentity = (identity: Identity): string =>
  `${identity.branch} for ${identity.issues.length ? identity.issues.map(issue => `#${issue}`).join(', ') : 'no issues'}`

/**
 * Compares canonical unit identities.
 * @param left - One identity.
 * @param right - The other identity.
 * @returns Whether both name the same branch and exact issue set.
 */
export const sameIdentity = (left: Identity, right: Identity): boolean => canonicalIdentity(left) === canonicalIdentity(right)
