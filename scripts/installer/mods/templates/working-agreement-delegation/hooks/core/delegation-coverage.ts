import { coversIssues, describeScope } from '../domain/delegation'
import { formatIssueReferences } from '../domain/messages'
import type { DelegationLookup, DelegationScope } from '../domain/delegation'
import { assertNever, matchJudgement, matchRead } from '../lib/read'
import { describeReadFailure } from '../domain/read-direction'
import type { Judgement, Read, ReadFailure } from '../lib/read'
import { readAncestors, readCause } from '../lib/hierarchy'
import { fail, formatErrorLine, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { readOwnRecord } from './core-read'
import type { EnginePort } from './engine-port'
import { explainSession } from './host-judge'
import { readRecordsCommonDir, layerPath } from './delegation-records'
import { delegationMemory } from './delegation-memory'
import { isAbsent } from '../lib/files'
import { moduleState } from '../lib/module-state'
import { createQueue } from '../lib/queue'
import { progressPath, readSpawnedSessionId } from './spawn-record'
import type { ScopesRead } from './delegation'
import { readOwnScopeRecord, readScopes } from './delegation'

/** The parents refreshes this load started, and the latest whose result the cache holds. */
interface RefreshCount { started: number; landed: number }

/** What an issue with no recorded parent gets: a fresh read, or unreadable where no read may run. */
type MissingParent = 'read' | 'unreadable'

/** A judgement that takes each parent fresh from GitHub, probing again after a failed probe when the call is explicit. */
interface FreshParents { kind: 'fresh'; isProbeForced: boolean }

/** A judgement that takes each parent the layer's last parents refresh read, at its session start and tick. */
interface RecordedParents { kind: 'recorded'; ifMissing: MissingParent }

/** Where a delegation judgement takes each issue's native parent from. */
export type ParentSource = FreshParents | RecordedParents

/** An issue's ancestor chain as one judgement established it complete, nearest first, empty for none. */
interface KnownParent { kind: 'known'; chain: number[] }

/** An issue's native parent that one judgement could not read. */
interface UnreadableParent { kind: 'unreadable'; failure: ReadFailure }

/** What one judgement established about an issue's native parent. */
type ParentAnswer = KnownParent | UnreadableParent

/** The native parents of one judgement, each taken from its source at most once. */
export interface ParentLookup { parentOf: (issues: number[]) => Promise<Map<number, ParentAnswer>> }

/** An issue a unit tool addresses, and the words its refusals name it by before the number, such as `the follow-up's issue`; none names it `#N` alone. */
export interface ScopeTarget { issue: number; role?: string }

/** What a refused unit tool would have done, and the user's command for it, empty where the user has none. */
export interface ScopeAction { action: string; command: string }

// why: the session start's refresh and the ticks' overlap, since a tick does not wait for the last one, so a result older than the cache's is dropped.
const refreshes: RefreshCount = moduleState(() => ({ started: 0, landed: 0 }))

/** The queue in which the core is told who merges the unit, by the start, each prompt and each tick. */
const mergerQueue = moduleState(() => ({ run: createQueue() }))

/**
 * Judges the issues one unit tool call addresses against this coordinator's own scope, before the tool reads or changes anything else: one
 * read of the scope, and one fresh read of the native parents of the issues it does not list. A refusal states only what was read.
 * @param port - The engine calls.
 * @param targets - The addressed issues, in the order they are judged.
 * @param refused - What the tool would have done, and the user's command for it.
 * @returns The scope, or the refusal of the first issue it does not delegate.
 */
export async function requireInScope(port: EnginePort, targets: ScopeTarget[], refused: ScopeAction): Promise<Result<DelegationScope>> {
  // read site: delegation-coverage.requireInScope
  const own = await readOwnScopeRecord(port)
  if (own.kind === 'unreadable') return fail(`${describeReadFailure(own.failure)}; nothing was changed`)
  if (own.kind === 'absent') return fail(`this coordinator delegates nothing; ${refused.action} is the user's`)
  const scope = own.value
  // why: an issue the scope does not list is refused whatever its parent, so only the first one's parent is read.
  const missed = targets.find(target => !scope.issues.includes(target.issue))
  if (!missed) return succeed(scope)
  const { issue, role } = missed
  const subject = role ? `${role} #${issue}` : `#${issue}`
  const judged = await coversUnit(scope, targets.map(target => target.issue), lookUpParents(port, freshParents(true)))
  if (judged.kind === 'yes') return succeed(scope)
  if (judged.kind === 'unreadable') return fail(`cannot tell whether ${subject} is covered through an ancestor: ${describeReadFailure(judged.failure)}; nothing was changed`)
  return fail(`${subject} is not in this coordinator's scope (${describeScope(scope, false)}); ${refused.action} is the user's${refused.command}`)
}

/**
 * Judges whether this session is the one spawn started for one of a unit's issues: a scope delegates that session only, never another
 * one that declares the same issues, even in the unit's own worktree.
 * @param port - The engine calls.
 * @param issues - The unit's issues.
 * @returns `yes` when a spawn record names this session, else `unreadable` when one could not be read, else `no`.
 */
async function judgeSpawnedSession(port: EnginePort, issues: number[]): Promise<Judgement> {
  const sessionId = await port.readSessionId()
  const failures: ReadFailure[] = []
  for (const issue of issues) {
    const read = await readSpawnedSessionId(port, issue)
    if (read.kind === 'found' && read.value === sessionId) return { kind: 'yes' }
    if (read.kind === 'unreadable') failures.push(read.failure)
  }
  const failure = failures[0]
  return failure ? { kind: 'unreadable', failure } : { kind: 'no' }
}

/**
 * Judges whether a covering scope's coordinator still runs, keeping why when that cannot be told.
 * @param port - The engine calls.
 * @param scope - The scope.
 * @returns `yes` for a live coordinator, `no` for a gone one, `unreadable` with why for one whose liveness is unknown.
 */
async function judgeCoordinator(port: EnginePort, scope: DelegationScope): Promise<Judgement> {
  const judged = await explainSession(port, scope.sessionId, async () => scope.host)
  switch (judged.liveness) {
    case 'live': return { kind: 'yes' }
    case 'gone': return { kind: 'no' }
    case 'unknown': return { kind: 'unreadable', failure: { what: `the process of coordinator-${scope.sessionId}`, error: judged.why, check: `that session ${scope.sessionId} still runs in its unit host` } }
    default: return assertNever(judged)
  }
}

/**
 * Finds the scope that delegates this session's unit, in any coordinator of the repository, whether or not its coordinator still runs:
 * a guard that delegation adds holds until the scope is stopped.
 * @param port - The engine calls.
 * @param issues - The unit's issues.
 * @param source - Where the judgement takes each issue's native parent from.
 * @returns The covering scope; absent when no scope covers the unit or this session is not the one spawn started for it; unreadable
 * when a record that could have decided it could not be read.
 */
export async function readDelegation(port: EnginePort, issues: number[], source: ParentSource): Promise<Read<DelegationScope>> {
  return readSpawnedCover(port, issues, () => readCoveringScope(port, issues, source))
}

/**
 * Finds a scope that covers a unit, whichever session asks and whether or not its coordinator still runs.
 * @param port - The engine calls.
 * @param issues - The unit's issues.
 * @param source - Where the judgement takes each issue's native parent from.
 * @returns The first covering scope; absent when none covers it; unreadable when none covers it and a scope or parent could not be read.
 */
export async function readCoveringScope(port: EnginePort, issues: number[], source: ParentSource): Promise<Read<DelegationScope>> {
  return judgeScopes(port, await readScopes(port), issues, lookUpParents(port, source), false)
}

/**
 * Judges, as a display does, whether a live coordinator delegates this session's unit, a throw included as unreadable.
 * @param port - The engine calls.
 * @param issues - The unit's issues.
 * @param source - Where the judgement takes each issue's native parent from.
 * @returns `yes`, `no`, or `unreadable` with the read that failed.
 */
export async function judgeLiveDelegated(port: EnginePort, issues: number[], source: ParentSource): Promise<Judgement> {
  const read = await readLiveDelegation(port, issues, source).catch((error: unknown): Read<DelegationScope> =>
    ({ kind: 'unreadable', failure: { what: 'the delegation records', isPlural: true, error: formatErrorLine(error), check: '/flow report' } }))
  return matchRead<DelegationScope, Judgement>(read, { found: () => ({ kind: 'yes' }), absent: () => ({ kind: 'no' }), unreadable: failure => ({ kind: 'unreadable', failure }) })
}

/**
 * Tells the core who merges this session's unit: its coordinator while a live one delegates it, else the user, also while that cannot be
 * read. The core forgets it unless it is told again. Calls run one at a time, so the core hears their judgements in the order they were asked.
 * @param port - The engine calls.
 * @returns Once the core took it.
 * @throws When the core did not take it, naming why.
 */
export function tellMerger(port: EnginePort): Promise<void> {
  return mergerQueue.run(async () => {
    const own = await settle(readOwnRecord(port))
    const isDelegated = own.isOk && (await judgeLiveDelegated(port, own.value.issues, recordedParents('read'))).kind === 'yes'
    const told = await port.applyUserStep({ form: 'merger', by: isDelegated ? 'the coordinator' : null })
    if (told.kind === 'refused' || told.kind === 'unfinished') throw new Error(told.why)
  })
}

/**
 * Looks up whether this session is its unit's delegated session, as {@link readDelegation} does, and says why not.
 * @param port - The engine calls.
 * @param issues - The unit's issues.
 * @param source - Where the judgement takes each issue's native parent from.
 * @returns The covering scope, or the reason none delegates this session; a failed read is unreadable, never not delegated.
 */
export async function lookUpDelegation(port: EnginePort, issues: number[], source: ParentSource): Promise<DelegationLookup> {
  // read site: delegation-coverage.lookUpDelegation
  const commonRead = await readRecordsCommonDir(port)
  if (commonRead.kind === 'unreadable') return { kind: 'unreadable', failure: commonRead.failure }
  const common = commonRead.value
  const current = await port.readSessionId()
  const recorded: { issue: number; path: string; session: string | null }[] = []
  const failures: ReadFailure[] = []
  for (const issue of issues) {
    const read = await readSpawnedSessionId(port, issue)
    if (read.kind === 'found' && read.value === current) return lookUpScope(port, issues, source)
    if (read.kind === 'unreadable') failures.push(read.failure)
    recorded.push({ issue, path: progressPath(common, issue), session: read.kind === 'found' ? read.value : null })
  }
  const failure = failures[0]
  if (failure) return { kind: 'unreadable', failure }
  const other = recorded.find(entry => entry.session)
  if (other?.session) return { kind: 'other-session', issue: other.issue, path: other.path, recorded: other.session, current }
  return { kind: 'no-record', issues, paths: recorded.map(entry => entry.path) }
}

/**
 * Finds the scope that covers this session's unit: a live coordinator's decides, a gone one's shows only when no live one covers the
 * unit, and one whose liveness is unknown leaves it unreadable.
 * @param port - The engine calls.
 * @param issues - The unit's issues.
 * @param source - Where the judgement takes each issue's native parent from.
 * @returns The covering scope, no scope, or the failed read with where to check it.
 */
async function lookUpScope(port: EnginePort, issues: number[], source: ParentSource): Promise<DelegationLookup> {
  const listing = await readScopes(port)
  const parents = lookUpParents(port, source)
  const live = await judgeScopes(port, listing, issues, parents, true)
  const shown = live.kind === 'absent' ? await judgeScopes(port, listing, issues, parents, false) : live
  return matchRead<DelegationScope, DelegationLookup>(shown, { found: scope => ({ kind: 'scope', scope }), absent: () => ({ kind: 'no-scope', issues }),
    unreadable: failure => ({ kind: 'unreadable', failure }) })
}

/**
 * Finds the scope that delegates this session's unit and whose coordinator still runs, for the actions only delegation allows.
 * @param port - The engine calls.
 * @param issues - The unit's issues.
 * @param source - Where the judgement takes each issue's native parent from.
 * @returns The covering live scope; absent when none covers the unit, every covering coordinator is gone or spawn did not start this
 * session; unreadable when a record that could have decided it, or a covering coordinator's liveness, could not be read.
 */
export async function readLiveDelegation(port: EnginePort, issues: number[], source: ParentSource): Promise<Read<DelegationScope>> {
  return readSpawnedCover(port, issues, () => readLiveScope(port, issues, source))
}

/**
 * Names a judgement that takes each parent fresh from GitHub, as one that grants power or writes a record does.
 * @param isProbeForced - Whether a reachability probe that last failed runs again, as an explicit call's does; otherwise a judgement
 * made while the probe says GitHub is unreachable is unreadable at once.
 * @returns The source.
 */
export const freshParents = (isProbeForced: boolean): ParentSource => ({ kind: 'fresh', isProbeForced })

/**
 * Names a judgement that takes each parent the issue sync recorded.
 * @param ifMissing - What an issue with no recorded parent gets: a fresh read, or unreadable where no read may run.
 * @returns The source.
 */
export const recordedParents = (ifMissing: MissingParent): ParentSource => ({ kind: 'recorded', ifMissing })

/**
 * Tells whether a scope delegates a unit: each issue the unit resolves is in the scope or is a native sub-issue of one that is, since
 * a group's unit declares the group's sub-issues beside it. An issue the scope holds needs no parent, so no GitHub call is made then.
 * @param scope - The scope.
 * @param issues - The unit's issues.
 * @param parents - The parents of the judgement this scope is part of.
 * @returns `yes`, `no`, or `unreadable` when no parent says no and one could not be read; a unit with no issues is never delegated.
 */
export async function coversUnit(scope: DelegationScope, issues: number[], parents: ParentLookup): Promise<Judgement> {
  const missed = issues.filter(issue => !scope.issues.includes(issue))
  if (!issues.length) return { kind: 'no' }
  if (!missed.length) return { kind: 'yes' }
  const answers = await parents.parentOf(missed)
  const failures: ReadFailure[] = []
  for (const issue of missed) {
    const answer = answers.get(issue)
    if (!answer) throw new Error(`no parent answer for #${issue}`)
    switch (answer.kind) {
      case 'known':
        if (!answer.chain.some(ancestor => scope.issues.includes(ancestor))) return { kind: 'no' }
        break
      case 'unreadable':
        failures.push(answer.failure)
        break
      default: return assertNever(answer)
    }
  }
  const failure = failures[0]
  return failure ? { kind: 'unreadable', failure } : { kind: 'yes' }
}

/**
 * Judges a unit against scopes as one existential judgement: a scope holding every issue decides with no read; the others share one read
 * of the parents they lack, made only once no such scope decides.
 * @param port - The engine calls.
 * @param listing - The scopes, in the order a tie is decided, and the files that could not be read.
 * @param issues - The unit's issues.
 * @param parents - The judgement's parents, or null when the issues are no unit's, so only a scope holding them all covers them.
 * @param isLiveOnly - Whether only a scope whose coordinator is live decides; a gone one's is skipped.
 * @returns The first deciding scope; else unreadable when a scope file, a parent or a covering coordinator's liveness could not be read;
 * else absent.
 */
async function judgeScopes(port: EnginePort, listing: ScopesRead, issues: number[], parents: ParentLookup | null, isLiveOnly: boolean): Promise<Read<DelegationScope>> {
  if (listing.kind === 'unreadable') return listing
  if (!issues.length) return { kind: 'absent' }
  const failures = [...listing.failures]
  const liveness = new Map<DelegationScope, Judgement>()
  const judgeLive = async (scope: DelegationScope): Promise<Judgement> => {
    const judged = liveness.get(scope) ?? (isLiveOnly ? await judgeCoordinator(port, scope) : { kind: 'yes' as const })
    liveness.set(scope, judged)
    return judged
  }
  const decides = async (scope: DelegationScope): Promise<boolean> => {
    const judged = await judgeLive(scope)
    if (judged.kind === 'unreadable') failures.push(judged.failure)
    return judged.kind === 'yes'
  }
  const direct = listing.scopes.filter(scope => coversIssues(scope, issues))
  for (const scope of direct) if (await decides(scope)) return { kind: 'found', value: scope }
  // why: a gone coordinator's scope never decides a live lookup, so it is dropped before the parents it lacks are read.
  const others = parents ? listing.scopes.filter(scope => !direct.includes(scope)) : []
  const rest: DelegationScope[] = []
  for (const scope of others) if ((await judgeLive(scope)).kind !== 'no') rest.push(scope)
  const lacked = issues.filter(issue => rest.some(scope => !scope.issues.includes(issue)))
  if (parents && rest.length && lacked.length) await parents.parentOf(lacked)
  for (const scope of rest) {
    const judged = parents ? await coversUnit(scope, issues, parents) : { kind: 'no' as const }
    if (judged.kind === 'unreadable') failures.push(judged.failure)
    else if (judged.kind === 'yes' && await decides(scope)) return { kind: 'found', value: scope }
  }
  const failure = failures[0]
  return failure ? { kind: 'unreadable', failure } : { kind: 'absent' }
}

/**
 * Starts the parents of one judgement: each is taken from its source at most once, and a fresh read covers together every
 * issue asked for together.
 * @param port - The engine calls.
 * @param source - Where the parents come from.
 * @returns The judgement's parents.
 */
export function lookUpParents(port: EnginePort, source: ParentSource): ParentLookup {
  const known = new Map<number, ParentAnswer>()
  // why: the cache is taken once per judgement, so a refresh landing meanwhile never mixes two refreshes in one verdict.
  const cache = delegationMemory.parents
  return {
    parentOf: async issues => {
      const asked = [...new Set(issues)]
      if (source.kind === 'recorded' && cache?.error === null) {
        for (const issue of asked.filter(each => !known.has(each))) {
          const chain = cache.chains.get(issue)
          if (chain !== undefined) known.set(issue, { kind: 'known', chain })
        }
      }
      const unread = asked.filter(issue => !known.has(issue))
      if (unread.length && source.kind === 'recorded' && source.ifMissing === 'unreadable') {
        // why: no read ran, so the failure names the parents refresh that holds no chain, never GitHub; a chain from before a failed refresh is no current evidence.
        for (const issue of unread) {
          known.set(issue, { kind: 'unreadable', failure: { what: `the ancestor chain of ${formatIssueReferences(unread, ', ')}`,
            error: cache?.error ? `the parents refresh's last read failed: ${cache.error}` : 'not yet read by the parents refresh', check: '/flow report' } })
        }
      } else if (unread.length) {
        const read = await readFreshParents(port, unread, source)
        for (const issue of unread) {
          const chain = read.isOk ? read.value.get(issue) : undefined
          known.set(issue, chain !== undefined ? { kind: 'known', chain } : { kind: 'unreadable', failure: {
            what: `the ancestor chain of ${formatIssueReferences(unread, ', ')} on GitHub`, error: read.isOk ? 'unreadable gh output' : readCause(read.error), check: `gh issue view ${unread[0] ?? issue}` } })
        }
      }
      return new Map(asked.map(issue => [issue, known.get(issue)!]))
    },
  }
}

/**
 * Refreshes the layer's parents cache from GitHub, at its session start and tick: the complete ancestor chain of this session's unit's
 * issues and, in a coordinator, of every issue a spawn record names, read together. A failed read keeps no chain and names why, so a
 * judgement then reads afresh or answers unreadable, never "no parent".
 * @param port - The engine calls.
 * @param isCoordinator - Whether this session is a coordinator, whose spawned units are refreshed too.
 * @returns Once the cache is replaced, or at once when a refresh started later already replaced it.
 */
export async function refreshParents(port: EnginePort, isCoordinator: boolean): Promise<void> {
  refreshes.started += 1
  const count = refreshes.started
  const issues = await listRefreshedIssues(port, isCoordinator).then(succeed, (error: unknown) => fail(formatErrorLine(error)))
  const read = !issues.isOk ? issues : issues.value.length
    ? await readFreshParents(port, issues.value, { kind: 'fresh', isProbeForced: false }).catch((error: unknown) => fail(formatErrorLine(error)))
    : succeed(new Map<number, number[]>())
  const at = await port.now()
  if (count < refreshes.landed) return
  refreshes.landed = count
  delegationMemory.parents = read.isOk ? { at, chains: read.value, error: null } : { at, chains: new Map(), error: readCause(read.error) }
}

/**
 * Lists the issues a parents refresh reads: this session's unit's, and in a coordinator every issue a spawn record names.
 * @param port - The engine calls.
 * @param isCoordinator - Whether this session is a coordinator.
 * @returns The issues, each once.
 * @throws When the unit's declaration or the spawn records cannot be read.
 */
async function listRefreshedIssues(port: EnginePort, isCoordinator: boolean): Promise<number[]> {
  const own = (await port.readFlow({ form: 'session', fields: ['unit.declaration'] }))['unit.declaration']
  if (own?.kind === 'unreadable') throw new Error(own.why)
  const spawned: number[] = []
  if (isCoordinator) {
    const common = await readRecordsCommonDir(port)
    if (common.kind === 'unreadable') throw new Error(describeReadFailure(common.failure))
    // why: the bucket exists only once a unit was spawned.
    const names = await port.files.list(layerPath(common.value, 'spawn')).catch(async (error: unknown) => {
      if (await isAbsent(port.files, layerPath(common.value, 'spawn'))) return []
      throw error
    })
    spawned.push(...names.flatMap(({ name }) => /^(\d+)\.json$/.exec(name) ? [Number(name.slice(0, -'.json'.length))] : []))
  }
  return [...new Set([...own?.kind === 'found' ? own.value.identity.issues : [], ...spawned])]
}

/**
 * Reads the complete ancestor chains of issues from GitHub together, unless the reachability probe says GitHub is unreachable.
 * @param port - The engine calls.
 * @param issues - The issues.
 * @param source - The source the read is for, which says whether a probe that last failed runs again.
 * @returns Each issue's ancestors, nearest first, empty for none; or the read that failed or was incomplete.
 */
async function readFreshParents(port: EnginePort, issues: number[], source: ParentSource): Promise<Result<Map<number, number[]>>> {
  const isProbeForced = source.kind === 'fresh' && source.isProbeForced
  const asked = (await port.readFlow({ form: 'session', fields: ['github'], ...isProbeForced && delegationMemory.probe?.status !== 'connected' ? { isProbeForced } : {} })).github
  // why: a status the core cannot give proves no outage, so GitHub itself is asked.
  const github = asked?.kind === 'found' ? asked.value : 'unknown'
  delegationMemory.probe = { at: await port.now(), status: github }
  if (github === 'unreachable' || github === 'unauth') return fail(`GitHub is ${github === 'unauth' ? 'not authenticated' : 'unreachable'}`)
  const read = await readAncestors(port.processes, issues)
  return read.isOk ? succeed(new Map([...read.value].map(([issue, chain]) => [issue, chain.map(ancestor => ancestor.number)]))) : read
}

/**
 * Finds a scope for this session's unit only when this session is the one spawn started for it.
 * @param port - The engine calls.
 * @param issues - The unit's issues.
 * @param find - Finds the scope once the session is the spawned unit.
 * @returns What find returns; absent for no issues or a session spawn did not start; unreadable when a spawn record that could name
 * this session could not be read.
 */
async function readSpawnedCover(port: EnginePort, issues: number[], find: () => Promise<Read<DelegationScope>>): Promise<Read<DelegationScope>> {
  if (!issues.length) return { kind: 'absent' }
  return matchJudgement<Promise<Read<DelegationScope>>>(await judgeSpawnedSession(port, issues), { yes: find, no: () => Promise.resolve({ kind: 'absent' }),
    unreadable: failure => Promise.resolve({ kind: 'unreadable', failure }) })
}

/**
 * Finds a scope covering issues whose coordinator still runs, whichever session asks: for what any session may know, never for an
 * action only delegation allows.
 * @param port - The engine calls.
 * @param issues - The issues.
 * @param source - Where the judgement takes each issue's native parent from when the issues are a unit's, which a scope also covers
 * through their native parents; null for issues that are no unit's.
 * @returns The covering live scope; absent when none covers them or every covering coordinator is gone; unreadable when a scope file, a
 * parent or a covering coordinator's liveness could not be read and no live scope covers them.
 */
export async function readLiveScope(port: EnginePort, issues: number[], source: ParentSource | null): Promise<Read<DelegationScope>> {
  return judgeScopes(port, await readScopes(port), issues, source ? lookUpParents(port, source) : null, true)
}
