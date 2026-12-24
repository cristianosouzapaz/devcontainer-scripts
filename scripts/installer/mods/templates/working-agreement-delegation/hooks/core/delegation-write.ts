import { describePushRuleset, describeScope, recordPushGuard, widenScope } from '../domain/delegation'
import type { DelegateRequest, DelegationScope } from '../domain/delegation'
import type { EscalationTarget } from '../../types'
import { removeFile } from '../lib/files'
import { describeReadFailure } from '../domain/read-direction'
import type { Judgement } from '../lib/read'
import { hasExitedZero } from '../lib/process'
import { fail, formatErrorLine, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'
import { readLayerIdentity } from './delegation-host'
import { atomicReplace } from './delegation-store'
import { readRecordsCommonDir } from './delegation-records'
import { UnwrittenError } from './record-paths-pure'
import { delegationMemory, withLayerLock } from './delegation-memory'
import { readSpawnRecord } from './spawn-record'
import { readLiveness } from './delegation-liveness'
import { isOwnCoordinator, scopePath, readOwnScope, readOwnScopeOrRefusal, readScopes } from './delegation'
import { readUnitHost } from './unit-host'

/**
 * What publishing the escalation target did to this coordinator's scope: nothing to change; written, naming the target and the scope file;
 * not written, proven left as it was; or unknown, its write possibly landed; the last two with why, and with the target and file once
 * the write was tried.
 */
export type Publication = { kind: 'unchanged' } | { kind: 'written'; target: string; path: string }
  | { kind: 'not written' | 'unknown'; error: string; target?: string; path?: string }

/**
 * Reads the escalation target: the model this session's engine reports, `default` for the account's default, and the escalation effort row.
 * @param port - The engine calls.
 * @returns The model with the effort when above high, or the read's failure: a failed listing or an effort row the mod does not know.
 */
async function readTarget(port: EnginePort): Promise<EscalationTarget> {
  const read = await settle(port.readEscalationTarget())
  return read.isOk ? read.value : { unknown: read.error }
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
  const host = await readLayerIdentity(port)
  return { ...rest, ...host ? { host } : {}, target: await readTarget(port) }
}

/**
 * Keeps this coordinator's scope naming its current process, unit host handle and escalation target, which a resume or a reload of the session
 * or a model change changes; with no unit host the scope names no handle, so a stale one is never read as this session's.
 * @param port - The engine calls.
 * @returns Once the scope names this process, host handle and target, or at once outside a coordinator that delegates.
 * @throws When the scope cannot be read or written, the scope on disk left as it was or unknown.
 */
export function refreshScopeHost(port: EnginePort): Promise<void> {
  return withLayerLock(async () => {
    if (!await isOwnCoordinator(port)) return
    const scope = await readOwnScope(port)
    if (!scope) return
    const hostHandle = await (await readUnitHost(port))?.ownHandle(port)
    const { hostHandle: staleHandle, host, target, ...rest } = await stampScope(port, scope)
    // why: the keys keep the scope's own order, so an unchanged scope compares equal and is not rewritten.
    const stamped = { ...rest, ...hostHandle ? { hostHandle } : {}, ...host ? { host } : {}, ...target ? { target } : {} }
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
  return withLayerLock(async (): Promise<Publication> => {
    const read = await settle((async () => {
      if (!await isOwnCoordinator(port)) return null
      const scope = await readOwnScope(port)
      return scope ? { scope, target: await readTarget(port), path: await scopePath(port, scope.sessionId) } : null
    })())
    // why: a read before the write changed nothing.
    if (!read.isOk) return { kind: 'not written', error: read.error }
    if (!read.value) return { kind: 'unchanged' }
    const { scope, target, path } = read.value
    if (JSON.stringify(target) === JSON.stringify(scope.target)) return { kind: 'unchanged' }
    const named = 'model' in target ? `${target.model}${target.effort ? `, effort ${target.effort}` : ''}` : `unknown (${target.unknown})`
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
  const read = await isOwnCoordinator(port) ? await readOwnScopeOrRefusal(port) : succeed(null)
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
  const rulesets = new Set<string>()
  for (const scope of ended) {
    const removed = hasExitedZero(await removeFile(port.processes, await scopePath(port, scope.sessionId)))
    if (!removed.isOk) return fail(`Delegation not stopped: ${removed.error}`)
    const ruleset = `  ${'Ruleset'.padEnd(13)}${scope.pushRulesetFailure ? describePushRuleset(scope) : scope.isPushUnguarded ? 'no signed-commit ruleset (recommended)' : 'signed commits required'}`
    // why: every scope reads the same repository's ruleset, so one answer repeated per scope says nothing new.
    lines.push(scope === own ? 'Delegation stopped' : `Orphaned delegation of coordinator ${scope.sessionId} stopped`,
      `  ${'Scope'.padEnd(13)}${describeScope(scope, false)} → yours again`, ...rulesets.has(ruleset) ? [] : [ruleset])
    rulesets.add(ruleset)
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
  return withLayerLock(async () => {
    if (request.kind === 'stop') return stopDelegation(port)
    if (!await isOwnCoordinator(port)) return fail('/flow delegate needs a coordinator session — run /flow coordinate first, in a session with no flow.')
    const sessionId = await port.readSessionId()
    const read = await readOwnScopeOrRefusal(port)
    if (!read.isOk) return read
    const scope = read.value
    const path = await scopePath(port, sessionId)
    const hostHandle = await (await readUnitHost(port))?.ownHandle(port)
    const widened = widenScope(scope, sessionId, request.issues, recordPushGuard(pushGuard), request.isTriage, request.instructions, hostHandle ?? scope?.hostHandle)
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
  return withLayerLock(async () => {
    if (!await isOwnCoordinator(port)) return false
    const scope = await readOwnScope(port)
    if (!scope?.coversCreated) return false
    await atomicReplace(port, await scopePath(port, scope.sessionId), JSON.stringify(widenScope(scope, scope.sessionId, [issue])))
    return true
  })
}

/**
 * Records that this coordinator admitted an issue its scope gate proved covered through an ancestor, or takes it out again, so the
 * judgements that never read GitHub count the issue's unit as delegated; an issue the scope holds itself is never listed.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @param isAdmitted - Whether the issue joins the list or leaves it.
 * @returns Once the scope file holds the change, or at once when it needs none.
 */
export function recordAdmitted(port: EnginePort, issue: number, isAdmitted: boolean): Promise<void> {
  return withLayerLock(async () => {
    const scope = await readOwnScope(port)
    if (!scope || scope.issues.includes(issue) || (scope.admitted ?? []).includes(issue) === isAdmitted) return
    await writeAdmitted(port, scope, isAdmitted ? [...scope.admitted ?? [], issue] : (scope.admitted ?? []).filter(each => each !== issue))
  })
}

/**
 * Renews the admissions from the parents the last refresh read: admits each issue whose spawn record is started and whose chain reaches a
 * scope issue, and takes out an admitted issue whose chain no longer reaches one; with that refresh failed, or no chain read for an
 * admitted issue, its admission stands as it was.
 * @param port - The engine calls.
 * @returns Once the scope file holds the change, or at once when it needs none.
 */
export function renewAdmissions(port: EnginePort): Promise<void> {
  const cache = delegationMemory.parents
  if (!cache || cache.error !== null) return Promise.resolve()
  return withLayerLock(async () => {
    const scope = await readOwnScope(port)
    const common = await readRecordsCommonDir(port)
    if (!scope || common.kind === 'unreadable') return
    const reaches = (issue: number): boolean | null => cache.chains.get(issue)?.some(ancestor => scope.issues.includes(ancestor)) ?? null
    const admitted = (scope.admitted ?? []).filter(issue => reaches(issue) !== false)
    for (const issue of cache.chains.keys()) {
      if (scope.issues.includes(issue) || admitted.includes(issue) || !reaches(issue)) continue
      const record = await readSpawnRecord(port, common.value, issue)
      if (record.kind === 'found' && record.value.isStarted) admitted.push(issue)
    }
    if ([...admitted].sort((a, b) => a - b).join() !== (scope.admitted ?? []).join()) await writeAdmitted(port, scope, admitted)
  })
}

/**
 * Writes a scope's admitted issues, sorted and each once, leaving out the key when none is left.
 * @param port - The engine calls.
 * @param scope - The scope as read under the layer's lock.
 * @param issues - The admitted issues.
 * @returns Once the scope file holds them.
 */
async function writeAdmitted(port: EnginePort, scope: DelegationScope, issues: number[]): Promise<void> {
  const admitted = [...new Set(issues)].sort((a, b) => a - b)
  const kept = Object.fromEntries(Object.entries(scope).filter(([key]) => key !== 'admitted'))
  await atomicReplace(port, await scopePath(port, scope.sessionId), JSON.stringify({ ...kept, ...admitted.length ? { admitted } : {} }))
}
