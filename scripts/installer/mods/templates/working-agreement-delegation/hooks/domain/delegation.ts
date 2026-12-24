import type { DelegationScope, EscalationTarget, FlowRow } from '../../types'

import { hasOnlyKeys, isNonEmptyString, isRecord, isSafeInteger } from '../lib/guards'
import { matchJudgement } from '../lib/read'
import type { Judgement, ReadFailure } from '../lib/read'
import { fail, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { appendInstructions, formatIssueReferences } from './messages'
import { coreToolPrefix, toolPrefix } from './plugin'
import { parseHost } from './process-host'
import type { SessionLiveness } from './process-host'
import { describeReadFailure } from './read-direction'
import { toFlowRow } from './rows'
import { contractRule } from './review-table'

export type { DelegationScope } from '../../types'

/** A scope's ruleset keys: none when signed commits are required, `isPushUnguarded` without such a ruleset, or the failed read. */
type PushRuleset = Pick<DelegationScope, 'isPushUnguarded' | 'pushRulesetFailure'>

/** A printed number, or range of numbers, with how many issues it names. */
interface IssueRange { text: string; count: number }

/**
 * What `/flow delegate` asks: revoke the scope, or add the named issues (none names the issues the coordinator creates),
 * handing over their triage too after `triage`, with the user's free text after the numbers.
 */
export type DelegateRequest = { kind: 'stop' } | { kind: 'add'; issues: number[]; isTriage: boolean; instructions: string }

/**
 * Why this session is or is not a unit's delegated session: the scope that delegates it; a spawn record that names another session; no
 * spawn record naming any session; no scope covering the unit; or a read that failed, with the file to check.
 */
export type DelegationLookup = { kind: 'scope'; scope: DelegationScope }
  | { kind: 'other-session'; issue: number; path: string; recorded: string; current: string }
  | { kind: 'no-record'; issues: number[]; paths: string[] }
  | { kind: 'no-scope'; issues: number[] }
  | { kind: 'unreadable'; failure: ReadFailure }

/** Words how a unit's coordinator stands on its Delegation row. */
export const coordinatorStates: Record<SessionLiveness, string> = { live: 'on', gone: 'coordinator session gone', unknown: 'coordinator liveness unknown' }

const usage = 'Usage: /flow delegate [#n …] [text] | /flow delegate triage #n … [text] | /flow delegate stop.'
/** Triage labels the coordinator and delegated units never set or remove, even with triage handed over. */
const userOnlyTriage = ['ready-for-human', 'wontfix']

/**
 * Validates a delegation scope read from disk with exactly its keys.
 * @param value - The decoded JSON.
 * @returns The scope, or null.
 */
export function parseScope(value: unknown): DelegationScope | null {
  if (!isRecord(value)) return null
  const host = value.host === undefined ? undefined : parseHost(value.host)
  const target = value.target === undefined ? undefined : parseTarget(value.target)
  return hasOnlyKeys(value, ['v', 'sessionId', 'issues', 'coversCreated', 'isPushUnguarded', 'pushRulesetFailure', 'triage', 'instructions', 'hostHandle', 'host', 'target', 'admitted'])
    && value.v === 1 && isNonEmptyString(value.sessionId)
    && Array.isArray(value.issues) && value.issues.every(issue => isSafeInteger(issue) && issue > 0) && typeof value.coversCreated === 'boolean'
    && (value.isPushUnguarded === undefined || value.isPushUnguarded === true)
    && (value.pushRulesetFailure === undefined || isNonEmptyString(value.pushRulesetFailure) && value.isPushUnguarded === undefined)
    && (value.triage === undefined || Array.isArray(value.triage) && value.triage.length > 0 && value.triage.every(issue => isSafeInteger(issue) && issue > 0))
    && (value.instructions === undefined || Array.isArray(value.instructions) && value.instructions.length > 0 && value.instructions.every(isNonEmptyString))
    && (value.admitted === undefined || Array.isArray(value.admitted) && value.admitted.length > 0 && value.admitted.every(issue => isSafeInteger(issue) && issue > 0))
    && (value.hostHandle === undefined || isNonEmptyString(value.hostHandle)) && host !== null && target !== null
    ? { v: 1, sessionId: value.sessionId, issues: value.issues as number[], coversCreated: value.coversCreated, ...(value.isPushUnguarded ? { isPushUnguarded: true as const } : {}),
      ...(isNonEmptyString(value.pushRulesetFailure) ? { pushRulesetFailure: value.pushRulesetFailure } : {}),
      ...(value.triage ? { triage: value.triage as number[] } : {}), ...(value.instructions ? { instructions: value.instructions as string[] } : {}),
      ...(value.hostHandle ? { hostHandle: value.hostHandle } : {}), ...(host ? { host } : {}), ...(target ? { target } : {}),
      ...(value.admitted ? { admitted: value.admitted as number[] } : {}) } : null
}

/**
 * Validates a scope's escalation target: exactly a model, with an effort above high or none, or exactly the read's failure.
 * @param value - The decoded JSON.
 * @returns The target, or null.
 */
function parseTarget(value: unknown): EscalationTarget | null {
  if (!isRecord(value)) return null
  const { effort } = value
  if (hasOnlyKeys(value, ['model', 'effort']) && isNonEmptyString(value.model) && (effort === undefined || effort === 'xhigh' || effort === 'max')) {
    return { model: value.model, ...effort ? { effort } : {} }
  }
  return hasOnlyKeys(value, ['unknown']) && isNonEmptyString(value.unknown) ? { unknown: value.unknown } : null
}

/**
 * Reads the text after `/flow delegate`: the issue numbers first, then the user's free text, kept verbatim.
 * @param text - The command's arguments after the subcommand, trimmed.
 * @returns The request, or the usage when `triage` names no issue.
 */
export function parseDelegateRequest(text: string): Result<DelegateRequest> {
  if (text === 'stop') return succeed({ kind: 'stop' })
  const [, triage = '', numbers = '', instructions = ''] = /^(triage(?:\s+|$))?((?:#?[1-9]\d*(?:\s+|$))*)([\s\S]*)$/.exec(text) ?? []
  const issues = numbers.split(/\s+/).filter(Boolean).map(word => Number(word.replace('#', '')))
  if (triage && !issues.length) return fail(usage)
  return succeed({ kind: 'add', issues, isTriage: Boolean(triage), instructions })
}

/**
 * Records what the push guard read established in a scope's keys: nothing when a ruleset requires signed commits.
 * @param guard - Whether a ruleset requires signed commits, or the read that failed.
 * @returns The scope's ruleset keys.
 */
export function recordPushGuard(guard: Judgement): PushRuleset {
  return matchJudgement<PushRuleset>(guard, { yes: () => ({}), no: () => ({ isPushUnguarded: true }), unreadable: failure => ({ pushRulesetFailure: describeReadFailure(failure) }) })
}

/**
 * Keeps a scope's own ruleset answer, in whichever of its three states it is.
 * @param scope - The scope, or null before the first `/flow delegate`.
 * @returns The scope's ruleset keys.
 */
function keepPushRuleset(scope: DelegationScope | null): PushRuleset {
  return { ...scope?.isPushUnguarded ? { isPushUnguarded: true as const } : {}, ...scope?.pushRulesetFailure ? { pushRulesetFailure: scope.pushRulesetFailure } : {} }
}

/**
 * Widens a scope by a request; a request without numbers makes it cover the issues the coordinator creates from then on.
 * @param scope - The current scope, or null before the first `/flow delegate`.
 * @param sessionId - The coordinator session.
 * @param issues - The issues to add.
 * @param ruleset - Whether a ruleset requires signed commits, as the scope records it; the scope's own answer when omitted.
 * @param isTriage - Whether the issues' triage is handed over too.
 * @param instructions - The user's free text, recorded after the scope's earlier ones; empty records none.
 * @param hostHandle - The coordinator's own unit host handle; the scope's own when omitted.
 * @returns The widened scope.
 */
export function widenScope(scope: DelegationScope | null, sessionId: string, issues: number[], ruleset = keepPushRuleset(scope), isTriage = false,
  instructions = '', hostHandle = scope?.hostHandle): DelegationScope {
  const triage = mergeIssues(scope?.triage ?? [], isTriage ? issues : [])
  const recorded = [...scope?.instructions ?? [], ...instructions ? [instructions] : []]
  // why: an issue the user now delegates itself is in the scope by its own number, so it leaves the admitted ones.
  const admitted = (scope?.admitted ?? []).filter(issue => !issues.includes(issue))
  return { v: 1, sessionId, issues: mergeIssues(scope?.issues ?? [], issues), coversCreated: (scope?.coversCreated ?? false) || !issues.length,
    ...ruleset, ...triage.length ? { triage } : {}, ...recorded.length ? { instructions: recorded } : {},
    ...hostHandle ? { hostHandle } : {}, ...scope?.host ? { host: scope.host } : {}, ...scope?.target ? { target: scope.target } : {},
    ...admitted.length ? { admitted } : {} }
}

/**
 * Writes the prompt `/flow delegate` submits to the coordinator; the same request always writes the same bytes.
 * @param issues - The issues the request named; none means the issues the coordinator creates.
 * @param instructions - The user's free text, appended verbatim; empty appends nothing.
 * @returns The prompt.
 */
export function composeDelegatePrompt(issues: number[], instructions: string): string {
  const named = issues.length ? `the delegated issues ${formatIssueReferences(issues, ' ')}` : 'each issue you create, once it exists,'
  return appendInstructions(`Start ${named} with ${toolPrefix}spawn, in blocked-by order, which ${toolPrefix}plan shows with the base each would get: an issue no open issue blocks first, ` +
    'and an issue another one blocks only once its blocker\'s unit has a commit, so its unit starts from that branch. Spawn refuses an issue that is not ready-for-agent: leave it until it is. ' +
    'Give each unit its rules in spawn\'s instructions, so its first turn starts with them: a unit_prompt sent after spawn waits behind that turn. ' +
    `Answer each unit's question through the delegated-decision path: post the decision on its issue with ${coreToolPrefix}issue_comment ` +
    `in a body whose first line is "## Delegated decision", then send the choice to the unit with ${toolPrefix}send, an answer in reply to its question; the unit posts none. ` +
    `An approval, skip, follow-up or retirement goes through its own tool, which records its decision itself. ${contractRule}`, instructions)
}

/**
 * Merges two issue lists without repeats, ascending.
 * @param kept - The issues already listed.
 * @param added - The issues to add.
 * @returns The merged list.
 */
const mergeIssues = (kept: number[], added: number[]): number[] => [...new Set([...kept, ...added])].sort((a, b) => a - b)

/**
 * Judges a triage label change on an existing issue by the coordinator or a delegated unit: `ready-for-human` and `wontfix` stay the user's,
 * and `ready-for-agent` is set or removed only where the user handed the triage over.
 * @param from - The issue's triage label now, undefined for an issue that has none.
 * @param to - The triage label asked for.
 * @param isHandedOver - Whether the user handed this issue's triage over.
 * @returns The refusal, naming what it refuses, or undefined when the change is allowed.
 */
export function judgeTriageChange(from: string | undefined, to: string, isHandedOver: boolean): string | undefined {
  if (from === to) return undefined
  const reserved = [from, to].find(label => label !== undefined && userOnlyTriage.includes(label))
  if (reserved) return refuseUserOnly(reserved)
  if (isHandedOver || isTriageAllowedUnhanded(from, to)) return undefined
  const refused = to === 'ready-for-agent' ? 'setting ready-for-agent stays the user\'s'
    : from === 'ready-for-agent' ? 'removing ready-for-agent stays the user\'s' : 'an issue with no triage label takes needs-triage first'
  return `triage stays the user's: ${refused}; the user may hand this issue's triage to the coordinator with /flow delegate triage. ` +
    'Until then leave the triage as it is and propose the change: a coordinator in a delegated decision at cost medium, so the user reviews it; a unit in a question to its coordinator.'
}

/**
 * Judges the triage label a new issue is created with by the coordinator: `ready-for-human` and `wontfix` stay the user's,
 * and anything but `needs-triage` needs triage handed over.
 * @param to - The triage label asked for.
 * @param isHandedOver - Whether the user handed any triage over.
 * @returns The refusal, or undefined when the label is allowed.
 */
export function judgeTriageCreate(to: string, isHandedOver: boolean): string | undefined {
  if (userOnlyTriage.includes(to)) return refuseUserOnly(to)
  return isHandedOver || isTriageAllowedUnhanded(undefined, to) ? undefined : 'triage stays the user\'s: without /flow delegate triage, an issue is created as needs-triage.'
}

/**
 * Refuses a `ready-for-human` or `wontfix` change, which stays the user's even with triage handed over.
 * @param label - The reserved label.
 * @returns The refusal.
 */
const refuseUserOnly = (label: string): string =>
  `${label} stays the user's to set or remove, even with triage handed over: propose it in a delegated decision at cost medium, so the user reviews it, and leave the issue as it is.`

/**
 * Tells whether a triage change needs no hand-over: an unlabeled or new issue takes only `needs-triage`, and `ready-for-agent` is never set or removed.
 * @param from - The issue's triage label now, undefined for none.
 * @param to - The triage label asked for.
 * @returns Whether the change is allowed without the hand-over.
 */
const isTriageAllowedUnhanded = (from: string | undefined, to: string): boolean =>
  from === undefined ? to === 'needs-triage' : from !== 'ready-for-agent' && to !== 'ready-for-agent'

/**
 * Tells whether a scope delegates a unit: every issue the unit resolves must be in it, so a unit with none is never delegated.
 * @param scope - The scope.
 * @param issues - The unit's issues.
 * @returns Whether the unit is delegated.
 */
export const coversIssues = (scope: DelegationScope, issues: number[]): boolean => issues.length > 0 && issues.every(issue => scope.issues.includes(issue))

/**
 * Tells whether a scope holds an issue or admitted it through an ancestor, which is what a judgement that never reads GitHub can know.
 * @param scope - The scope.
 * @param issue - The issue.
 * @returns Whether the scope's issues or its admitted issues hold it.
 */
export const holdsIssue = (scope: DelegationScope, issue: number): boolean => scope.issues.includes(issue) || (scope.admitted ?? []).includes(issue)

/**
 * Words a scope's ruleset answer where it is not the safe one.
 * @param scope - The scope.
 * @returns `no signed-commit ruleset`, `signed-commit ruleset unknown: <reason>`, or empty when signed commits are required.
 */
export function describePushRuleset(scope: DelegationScope): string {
  return scope.pushRulesetFailure ? `signed-commit ruleset unknown: ${scope.pushRulesetFailure}` : scope.isPushUnguarded ? 'no signed-commit ruleset' : ''
}

/**
 * Lists issue numbers, a run of three or more consecutive ones as a range, so a wide scope stays a few lines.
 * @param issues - The issue numbers, ascending.
 * @returns The numbers, `#<first>–#<last>` for a run.
 */
function formatIssueRanges(issues: number[]): string {
  return listIssueRanges(issues).map(range => range.text).join(' ')
}

/**
 * Splits issue numbers into what a surface prints: each number, and a run of three or more consecutive ones as a range.
 * @param issues - The issue numbers, ascending.
 * @returns The numbers and ranges, in order.
 */
export function listIssueRanges(issues: readonly number[]): IssueRange[] {
  const runs = issues.reduce<number[][]>((found, issue) => {
    const last = found.at(-1)
    return last && last.at(-1) === issue - 1 ? [...found.slice(0, -1), [...last, issue]] : [...found, [issue]]
  }, [])
  return runs.flatMap(run => run.length >= 3 ? [{ text: `#${run[0]}–#${run.at(-1)}`, count: run.length }] : run.map(issue => ({ text: `#${issue}`, count: 1 })))
}

/**
 * Words a coordinator's scope as its report rows: what it delegates, then the issues whose triage it handed over.
 * @param scope - The coordinator's scope.
 * @returns The Delegating row, and a Triage row while triage is handed over.
 */
export function scopeRows(scope: DelegationScope): FlowRow[] {
  const value = [formatIssueRanges(scope.issues), scope.coversCreated ? 'issues it creates' : '', describePushRuleset(scope)].filter(Boolean).join(' · ')
  return [toFlowRow({ kind: 'delegating', value }), ...scope.triage?.length ? [toFlowRow({ kind: 'triage', value: formatIssueRanges(scope.triage) })] : []]
}

/**
 * Names what a scope delegates, as the coordinator's `/flow status` shows it.
 * @param scope - The scope.
 * @param isRulesetShown - Whether the missing ruleset is named too.
 * @returns The issues, the created ones while the scope covers them, and `no signed-commit ruleset` without one.
 */
export function describeScope(scope: DelegationScope, isRulesetShown = true): string {
  const named = formatIssueReferences(scope.issues, ' ')
  const triage = scope.triage && formatIssueReferences(scope.triage, ' ')
  return [named, scope.coversCreated ? 'issues it creates' : '', triage ? `triage ${triage}` : '', isRulesetShown ? describePushRuleset(scope) : ''].filter(Boolean).join(' · ')
}

/**
 * Words a delegation scope that names no issue yet.
 * @param scope - The coordinator's scope, if any.
 * @returns The sentence, which says when the coordinator takes the issues it creates.
 */
export function describeEmptyScope(scope: DelegationScope | null | undefined): string {
  return scope?.coversCreated ? 'This coordinator delegates the issues it creates; none yet.' : 'This coordinator delegates no issue.'
}

/**
 * Words a coordinator's own scope that cannot be read, as its Delegating row in `/flow report` and on its lines in `/flow status`.
 * @param failure - The failed read.
 * @returns The row's text, which says the sweeps stop until the scope reads.
 */
export function describeUnreadableScope(failure: ReadFailure): string {
  return `unreadable · ${describeReadFailure(failure)}; its units are not checked for stalls, escalated or closed until it reads`
}

/**
 * Words a role that cannot be read, as the displays show it: unknown, never no coordinator.
 * @param error - The failed read, which names the role record it could not read.
 * @returns The text.
 */
export function describeUnreadableRole(error: string): string {
  return `role unknown: ${error}; the coordinator guards deny every call they judge until it reads`
}

/**
 * Words why a spawned unit session that took steps finds no delegation, each reason with how to check it.
 * @param lookup - The lookup, any kind but a scope or no spawn record.
 * @returns The Delegation row's text.
 */
export function describeNoDelegation(lookup: Exclude<DelegationLookup, { kind: 'scope' | 'no-record' }>): string {
  if (lookup.kind === 'other-session') {
    return `not delegated · the spawn record for #${lookup.issue} (${lookup.path}) names session ${lookup.recorded}, not this session ${lookup.current}`
  }
  if (lookup.kind === 'no-scope') {
    return `not delegated · no coordinator's scope covers ${formatIssueReferences(lookup.issues, ', ')}; check delegation/ under working-agreement in git rev-parse --git-common-dir`
  }
  return `unreadable · ${describeReadFailure(lookup.failure)}`
}
