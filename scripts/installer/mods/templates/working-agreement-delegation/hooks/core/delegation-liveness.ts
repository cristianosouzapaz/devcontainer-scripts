import { holdsIssue } from '../domain/delegation'
import { formatIssueReferences } from '../domain/messages'
import type { DelegationScope } from '../domain/delegation'
import type { EscalationTarget, KnownEscalationTarget } from '../../types'
import type { SessionLiveness } from '../domain/process-host'
import { matchRead } from '../lib/read'
import { describeReadFailure } from '../domain/read-direction'
import { settle } from '../lib/result'
import type { EnginePort } from './engine-port'
import { explainSession, judgeSession } from './host-judge'
import { readRecordsCommonDir } from './delegation-records'
import { readLayerLiveness } from './delegation-host'
import { progressPath, readSpawnedSessionId, readUnitSession } from './spawn-record'
import { readScopes } from './delegation'

/** Whether a live coordinator can escalate an issue's unit, with the target it published, or why its liveness is unknown. */
export type EscalatorJudgement = { liveness: 'live'; target: EscalationTarget } | { liveness: 'gone' } | { liveness: 'unknown'; why: string }

/**
 * Finds the first issue a declaration would take from a running delegated unit: the live session, other than this one, that the spawn
 * record of an issue a live scope lists names. That unit holds its issue from its spawn, before it declares, and every other issue its
 * current declaration names; a native parent, a session no spawn record names and a session a handoff superseded hold nothing.
 * @param port - The engine calls.
 * @param issues - The issues to declare.
 * @returns The refusal naming the holding unit's session, or naming a record that could not be read, which never counts as not held;
 * null when no running delegated unit holds any of them.
 */
export async function findHeldIssue(port: EnginePort, issues: number[]): Promise<string | null> {
  const found = await settle(findHolder(port, issues))
  return found.isOk ? found.value : `Cannot tell whether ${formatIssueReferences(issues, ', ')} is held by a delegated unit: ${found.error}. Retry once it reads.`
}

/**
 * Finds the running delegated unit that holds one of the issues, as {@link findHeldIssue} describes, reading every record strictly.
 * @param port - The engine calls.
 * @param issues - The issues to declare.
 * @returns The refusal naming the holding unit's session, or null when none holds any of them.
 * @throws When a scope, spawn record or unit session record cannot be read, naming it.
 */
async function findHolder(port: EnginePort, issues: number[]): Promise<string | null> {
  const commonRead = await readRecordsCommonDir(port)
  // read site: delegation-liveness.findHolder
  if (commonRead.kind === 'unreadable') throw new Error(describeReadFailure(commonRead.failure))
  const common = commonRead.value
  const sessionId = await port.readSessionId()
  const listing = await readScopes(port)
  // why: any scope that cannot be read may be a live one listing an issue, so no issue can be judged free while one is unread.
  if (listing.kind === 'unreadable') throw new Error(describeReadFailure(listing.failure))
  const unread = listing.failures[0]
  if (unread) throw new Error(describeReadFailure(unread))
  const live: DelegationScope[] = []
  for (const scope of listing.scopes) {
    // why: a coordinator whose liveness is unknown delegates nothing, so its units hold nothing.
    if (await readLiveness(port, scope) === 'live') live.push(scope)
  }
  const listed = [...new Set(live.flatMap(scope => [...scope.issues, ...scope.admitted ?? []]))].sort((a, b) => a - b)
  for (const issue of issues.filter(each => listed.includes(each))) {
    const own = matchRead(await readSpawnedSessionId(port, issue), { found: id => id, absent: () => null,
      unreadable: failure => { throw new Error(`the record ${progressPath(common, issue)} could not be read (${failure.error})`) } })
    if (!own || own === sessionId || await readLayerLiveness(port, own) !== 'live') continue
    return `#${issue} is delegated: its unit runs in session ${own}. Work on it there, or ask the coordinator to retire it first.`
  }
  // why: the loop above judged the units of the declared issues from the same spawn records, so only the other units' records are read.
  for (const unit of listed.filter(each => !issues.includes(each))) {
    // why: no spawn, no declaration yet, or a session gone or of unknown liveness all hold nothing; a record that cannot be read throws.
    // why: a broken binding still holds every issue its session declares, so the hold guard reads that session whatever unit it declares.
    const read = await readUnitSession(port, unit, { live: true, isAnyUnit: true })
    if (!read.isOk || read.value.sessionId === sessionId) continue
    const held = issues.find(issue => issue !== unit && read.value.unit.issues.includes(issue))
    if (held) {
      return `#${held} is declared by the unit of #${unit}, which runs in session ${read.value.sessionId}. ` +
        `Work on it there, or ask the coordinator to take #${held} from that unit first.`
    }
  }
  return null
}

/**
 * Judges whether a scope's coordinator session still runs, from the process the scope records.
 * @param port - The engine calls.
 * @param scope - The scope.
 * @returns `live` for this session's own scope or a running recorded process, `gone` once that process ended or its pid was
 * reused, and `unknown` without a recorded process or outside its pid namespace and boot.
 */
export async function readLiveness(port: EnginePort, scope: DelegationScope): Promise<SessionLiveness> {
  return judgeSession(port, scope.sessionId, async () => scope.host)
}

/**
 * Judges whether a coordinator can escalate an issue's unit: by the escalation sweep's own predicate, a scope whose issues hold the
 * issue itself or admitted it through an ancestor, and whose coordinator runs; with the escalation target those live coordinators published.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @returns `live`, with the target or why it is unknown (a holding scope unread or of unknown liveness among them), when such a coordinator runs; `gone` when every scope holding the issue ended or
 * none holds it; and `unknown`, with why, when the scopes cannot be read or a holding scope's coordinator cannot be judged.
 */
export async function judgeEscalator(port: EnginePort, issue: number): Promise<EscalatorJudgement> {
  const listing = await readScopes(port)
  if (listing.kind === 'unreadable') return { liveness: 'unknown', why: `the delegation scopes cannot be read: ${describeReadFailure(listing.failure)}` }
  const whys: string[] = []
  const live: DelegationScope[] = []
  // why: the sweep escalates the scope's issues and the ones spawn admitted, so the judgement counts exactly those, never an ancestor it cannot see.
  for (const scope of listing.scopes.filter(each => holdsIssue(each, issue))) {
    const judged = await explainSession(port, scope.sessionId, async () => scope.host)
    if (judged.liveness === 'live') live.push(scope)
    if (judged.liveness === 'unknown') whys.push(`coordinator ${scope.sessionId}: ${judged.why}`)
  }
  whys.push(...listing.failures.map(failure => `the delegation scopes cannot be read: ${describeReadFailure(failure)}`))
  // why: a covering coordinator that cannot be judged or read may be live with another target, so the live ones' target alone is not known.
  if (live.length) return { liveness: 'live', target: whys.length ? { unknown: whys.join('; ') } : judgeTargets(live) }
  return whys.length ? { liveness: 'unknown', why: whys.join('; ') } : { liveness: 'gone' }
}

/**
 * Judges the escalation target of the live coordinators covering an issue: known only when each published the same model and effort.
 * @param scopes - The live covering scopes, at least one.
 * @returns The target, or why it is unknown: a coordinator that published none, a failed read, or conflicting targets.
 */
function judgeTargets(scopes: DelegationScope[]): EscalationTarget {
  const named = (scope: DelegationScope, text: string): string => scopes.length > 1 ? `coordinator ${scope.sessionId}: ${text}` : text
  const unknowns = scopes.flatMap(scope => !scope.target ? [named(scope, 'no escalation target is published in its delegation scope')]
    : 'unknown' in scope.target ? [named(scope, `the escalation target could not be read (${scope.target.unknown})`)] : [])
  if (unknowns.length) return { unknown: unknowns.join('; ') }
  const targets = scopes.map((scope): KnownEscalationTarget => scope.target && 'model' in scope.target ? scope.target : { model: '' })
  const words = targets.map(target => `${target.model}${target.effort ? ` effort ${target.effort}` : ''}`)
  if (new Set(words).size > 1) {
    return { unknown: `the live coordinators covering it publish conflicting escalation targets (${scopes.map((scope, index) => `${scope.sessionId}: ${words[index]}`).join(', ')})` }
  }
  return targets[0] ?? { model: '' }
}
