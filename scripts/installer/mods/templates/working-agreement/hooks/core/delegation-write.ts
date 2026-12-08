import { describePushRuleset, describeScope, recordPushGuard, widenScope } from '../domain/delegation'
import type { DelegateRequest, DelegationScope } from '../domain/delegation'
import type { EscalationTarget } from '../../types'
import { removeFile } from '../lib/files'
import { describeReadFailure } from '../domain/read-direction'
import type { Judgement, ReadFailure } from '../lib/read'
import { hasExitedZero } from '../lib/process'
import { fail, formatErrorLine, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { mergeUnique } from '../domain/records'
import type { EnginePort } from './engine-port'
import { stampHost } from './host'
import { atomicReplace } from './record-store'
import { updateUnits } from './branch-units'
import { readSession } from './session-records'
import { UnwrittenError } from './record-paths'
import { withRecordLock } from './session-memory'
import { isCoordinatorSession } from '../domain/coordinator'
import { readLiveDelegation, freshParents } from './delegation-coverage'
import { readLiveness } from './delegation-liveness'
import { scopePath, readOwnScope, readOwnScopeOrRefusal, readScopes } from './delegation'

/**
 * What publishing the escalation target did to this coordinator's scope: nothing to change; written, naming the target and the scope file;
 * not written, proven left as it was; or unknown, its write possibly landed; the last two with why, and with the target and file once
 * the write was tried.
 */
export type Publication = { kind: 'unchanged' } | { kind: 'written'; target: string; path: string }
  | { kind: 'not written' | 'unknown'; error: string; target?: string; path?: string }

/** What recording a step as delegated established: recorded, not delegated, or the read that left the delegation unknown. */
export type StepRecord = { kind: 'recorded' } | { kind: 'not-delegated' } | { kind: 'unreadable'; failure: ReadFailure }

/**
 * Reads the escalation target: the model this session's engine reports, `default` for the account's default.
 * @param port - The engine calls.
 * @returns The model, or the read's failure.
 */
async function readTarget(port: EnginePort): Promise<EscalationTarget> {
  const read = await settle(port.readModel())
  return read.isOk ? { model: read.value ?? 'default' } : { unknown: read.error }
}

/**
 * Records this process and the escalation target read now in a scope, or drops a stale process where the host exposes no full identity;
 * a failed read replaces the target with that failure, never keeping the last one read.
 * @param port - The engine calls.
 * @param scope - The scope.
 * @returns The scope with the current process and target.
 */
async function stampScope(port: EnginePort, scope: DelegationScope): Promise<DelegationScope> {
  const { host: staleHost, target: staleTarget, ...rest } = scope
  const host = await stampHost(port)
  return { ...rest, ...host ? { host } : {}, target: await readTarget(port) }
}

/**
 * Keeps this coordinator's scope naming its current process, herdr pane and escalation target, which a resume or a reload of the session
 * or a model change changes; outside herdr the scope names no pane, so a stale one is never read as this session's.
 * @param port - The engine calls.
 * @returns Once the scope names this process, pane and target, or at once outside a coordinator that delegates.
 * @throws When the scope cannot be read or written, the scope on disk left as it was or unknown.
 */
export function refreshScopeHost(port: EnginePort): Promise<void> {
  return withRecordLock(async () => {
    if (!isCoordinatorSession(await readSession(port))) return
    const scope = await readOwnScope(port)
    if (!scope) return
    const { environment, paneId } = await port.readHerdrEnv()
    const { paneId: stalePane, host, target, ...rest } = await stampScope(port, scope)
    // why: the keys keep the scope's own order, so an unchanged scope compares equal and is not rewritten.
    const stamped = { ...rest, ...environment === '1' && paneId ? { paneId } : {}, ...host ? { host } : {}, ...target ? { target } : {} }
    if (JSON.stringify(stamped) !== JSON.stringify(scope)) await atomicReplace(port, await scopePath(port, scope.sessionId), JSON.stringify(stamped))
  })
}

/**
 * Publishes the escalation target read now in this coordinator's scope before an escalation judgement, so the unit judges against the
 * target the coordinator judges against; only the target is written, and only when it changed.
 * @param port - The engine calls.
 * @returns Unchanged when the scope already holds the target or this session delegates nothing; written; not written, proven left as it was;
 * or unknown, when the write may have landed; it never throws.
 */
export function publishTarget(port: EnginePort): Promise<Publication> {
  return withRecordLock(async (): Promise<Publication> => {
    const read = await settle((async () => {
      if (!isCoordinatorSession(await readSession(port))) return null
      const scope = await readOwnScope(port)
      return scope ? { scope, target: await readTarget(port), path: await scopePath(port, scope.sessionId) } : null
    })())
    // why: a read before the write changed nothing.
    if (!read.isOk) return { kind: 'not written', error: read.error }
    if (!read.value) return { kind: 'unchanged' }
    const { scope, target, path } = read.value
    if (JSON.stringify(target) === JSON.stringify(scope.target)) return { kind: 'unchanged' }
    const named = 'model' in target ? target.model : `unknown (${target.unknown})`
    const written = await atomicReplace(port, path, JSON.stringify({ ...scope, target })).then(() => null, (error: unknown) => error)
    if (written === null) return { kind: 'written', target: named, path }
    return { kind: written instanceof UnwrittenError ? 'not written' : 'unknown', error: formatErrorLine(written), target: named, path }
  })
}

/**
 * Ends this coordinator's own scope and every scope whose coordinator is gone or cannot be judged, from any session,
 * and records in each delegated unit's transition log which session ended it.
 * @param port - The engine calls.
 * @returns The reply, or the failure of a removal.
 */
async function stopDelegation(port: EnginePort): Promise<Result<string>> {
  const sessionId = await port.readSessionId()
  const read = isCoordinatorSession(await readSession(port)) ? await readOwnScopeOrRefusal(port) : succeed(null)
  if (!read.isOk) return read
  const own = read.value
  // read site: delegation-write.stopDelegation
  const listing = await readScopes(port)
  const others = listing.kind === 'listed' ? listing.scopes.filter(scope => scope.sessionId !== sessionId) : []
  // why: a scope that cannot be read is never removed, as its coordinator may still run; the own scope, read above, is removed regardless.
  const unread = listing.kind === 'listed' ? listing.failures : [listing.failure]
  const note = unread.length ? [`Other scopes unreadable (${unread.map(describeReadFailure).join('; ')}), so none of them was removed`] : []
  const liveness = await Promise.all(others.map(scope => readLiveness(port, scope)))
  const orphaned = others.filter((_, index) => liveness[index] !== 'live')
  const ended = [...own ? [own] : [], ...orphaned]
  if (!ended.length) return succeed([others.length ? 'No delegation to stop here: every other coordinator still runs — stop each in its own session.' : 'No delegation to stop.', ...note].join('\n'))
  const lines: string[] = []
  for (const scope of ended) {
    const removed = hasExitedZero(await removeFile(port.processes, await scopePath(port, scope.sessionId)))
    if (!removed.isOk) return fail(`Delegation not stopped: ${removed.error}`)
    lines.push(scope === own ? 'Delegation stopped' : `Orphaned delegation of coordinator ${scope.sessionId} stopped`,
      `  ${'Scope'.padEnd(13)}${describeScope(scope, false)} → yours again`,
      `  ${'Ruleset'.padEnd(13)}${scope.pushRulesetFailure ? describePushRuleset(scope) : scope.isPushUnguarded ? 'no signed-commit ruleset (recommended)' : 'signed commits required'}`)
  }
  return succeed([...lines, ...note].join('\n'))
}

/**
 * Runs the user's `/flow delegate`: widens this coordinator's scope, or revokes it and every orphaned one.
 * @param port - The engine calls.
 * @param request - The parsed command.
 * @param pushGuard - Whether a GitHub ruleset requires signed commits, or the read that failed; the scope names the ruleset unless it does.
 * @returns The reply, or the refusal of a widening outside a coordinator session.
 */
export function runDelegate(port: EnginePort, request: DelegateRequest, pushGuard: Judgement = { kind: 'yes' }): Promise<Result<string>> {
  return withRecordLock(async () => {
    if (request.kind === 'stop') return stopDelegation(port)
    if (!isCoordinatorSession(await readSession(port))) return fail('/flow delegate needs a coordinator session — run /flow coordinate first, in a session with no flow.')
    const sessionId = await port.readSessionId()
    const read = await readOwnScopeOrRefusal(port)
    if (!read.isOk) return read
    const scope = read.value
    const path = await scopePath(port, sessionId)
    const { environment, paneId } = await port.readHerdrEnv()
    const widened = widenScope(scope, sessionId, request.issues, recordPushGuard(pushGuard), request.isTriage, request.instructions, environment === '1' && paneId ? paneId : scope?.paneId)
    await atomicReplace(port, path, JSON.stringify(await stampScope(port, widened)))
    return succeed(`Delegating ${describeScope(widened)} until /flow delegate stop.`)
  })
}

/**
 * Adds an issue this coordinator just created to its scope, while the scope covers created issues.
 * @param port - The engine calls.
 * @param issue - The created issue.
 * @returns Whether the issue joined the scope.
 */
export function addCreatedIssue(port: EnginePort, issue: number): Promise<boolean> {
  return withRecordLock(async () => {
    if (!isCoordinatorSession(await readSession(port))) return false
    const scope = await readOwnScope(port)
    if (!scope?.coversCreated) return false
    await atomicReplace(port, await scopePath(port, scope.sessionId), JSON.stringify(widenScope(scope, scope.sessionId, [issue])))
    return true
  })
}

/**
 * Records that this coordinator admitted an issue through an ancestor its scope holds, or takes it out again, so the judgements that never
 * read GitHub count the issue's unit as delegated exactly while it has one; an issue the scope holds itself is never listed.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @param isAdmitted - Whether the issue joins the list or leaves it.
 * @returns Once the scope file holds the change, or at once when it needs none.
 */
export function recordAdmitted(port: EnginePort, issue: number, isAdmitted: boolean): Promise<void> {
  return withRecordLock(async () => {
    const scope = await readOwnScope(port)
    if (!scope || scope.issues.includes(issue) || (scope.admitted ?? []).includes(issue) === isAdmitted) return
    const admitted = isAdmitted ? [...new Set([...scope.admitted ?? [], issue])].sort((a, b) => a - b) : (scope.admitted ?? []).filter(each => each !== issue)
    const kept = Object.fromEntries(Object.entries(scope).filter(([key]) => key !== 'admitted'))
    await atomicReplace(port, await scopePath(port, scope.sessionId), JSON.stringify({ ...kept, ...admitted.length ? { admitted } : {} }))
  })
}

/**
 * Reads this session's record for a step record, before any write.
 * @param port - The engine calls.
 * @returns The record, or the unreadable step record naming the read.
 */
async function readSessionRecord(port: EnginePort): Promise<{ isOk: true; value: Awaited<ReturnType<typeof readSession>> } | { isOk: false; error: StepRecord }> {
  const read = await settle(readSession(port))
  return read.isOk ? read : { isOk: false, error: { kind: 'unreadable', failure: { what: "this session's record", error: read.error.split('\n')[0] ?? '', check: '/flow status' } } }
}

/**
 * Records one of the user's steps as delegated when it was taken in a unit a running coordinator delegates.
 * A step taken while the unit is delegated is the coordinator's by the scope, whether its mod applied a relayed step or the composer
 * ran it, since text typed into a pane reads as the user's; one taken outside the scope stays the user's. The parents are read fresh,
 * before the record lock.
 * @param port - The engine calls.
 * @param command - The step's command, as the records and the pane show it.
 * @param isProbeForced - Whether a reachability probe that last failed runs again, as for a step the user typed.
 * @returns Recorded; not delegated; or unreadable with the read that left the delegation unknown, which records nothing.
 * @throws Only when the write fails, which may have landed; a read before it that fails is unreadable, since nothing was written.
 */
export async function recordDelegatedStep(port: EnginePort, command: string, isProbeForced: boolean): Promise<StepRecord> {
  const first = await readSessionRecord(port)
  if (!first.isOk) return first.error
  const before = first.value
  if (!before.unit) return { kind: 'not-delegated' }
  // read site: delegation-write.recordDelegatedStep
  const judged = await readLiveDelegation(port, before.issues, freshParents(isProbeForced))
  if (judged.kind === 'unreadable') return judged
  if (judged.kind === 'absent') return { kind: 'not-delegated' }
  return withRecordLock(async (): Promise<StepRecord> => {
    const read = await readSessionRecord(port)
    if (!read.isOk) return read.error
    const session = read.value
    if (!session.unit || JSON.stringify(session.issues) !== JSON.stringify(before.issues)) return { kind: 'not-delegated' }
    await updateUnits(port, session, unit => ({ ...unit, delegated: mergeUnique(unit.delegated ?? [], [command]) }))
    return { kind: 'recorded' }
  })
}
