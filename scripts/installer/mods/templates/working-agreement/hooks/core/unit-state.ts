import { hasMovedSinceCut, judgeAncestry, readExactRef, readLocalBranchTips } from '../lib/git'
import type { GitState } from '../lib/git'
import { matchJudgement } from '../lib/read'
import type { Read } from '../lib/read'
import { isDeliveryPosition, isUnitFinished } from '../domain/step-states'
import { fail, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'
import { locatePosition } from './position'
import { readDeclaration, readDeclarations } from './record-declarations'
import { readMirrors } from './session-records'
import { readUnitSuccession } from './succession'
import type { Succession } from './succession'
import type { SessionMirror } from './session-records'
import type { Identity, SessionRecord, UnitEntry } from '../domain/records'
import { readGit, readGitShared } from './repository-pure'
import { describeReadFailure } from '../domain/read-direction'
import { readIntegrated, readLanding } from './decision-branch'
import { readUnit } from './branch-units'
import { readUnitFrozen } from './unit-slice'
import { readSessionLiveness } from './session-host'
import { describeNameAmbiguity, isNamedFor, readCollector, readDefaultBase, toBranchResult, unresolved } from './unit-state-pure'
import type { Base, DefaultBase, ResolveOptions, UnitBranch, UnitState } from './unit-state-pure'

/** Several local branches named for an issue, with nothing that singles one out: each resolver words it for what it consulted. */
export interface NameAmbiguity { kind: 'ambiguous'; matches: string[] }
/** What the declaration records name as an issue's unit branch, null for none, and the branches that declare it but no longer hold it. */
interface DeclaredMatch { found: UnitBranch | null; released: Set<string> }
/** Where one declaration of an issue stands: still holding it, or released as landed, frozen or integrated. */
type DeclaredStanding = 'holds' | 'landed' | 'frozen' | 'integrated'

/** An issue's unit state with its succession, null when it has no unit branch or the mirrors were not read, and whether a spawn record names it. */
export interface UnitView { state: Result<UnitState>; succession: Result<Succession> | null; isSpawned: boolean }

/** An issue's unit as the progress model reads it: none, recorded with its judged state, or a branch alone. */
export type UnitFactRead = { kind: 'none' } | { kind: 'recorded'; branch: string; state: UnitState } | { kind: 'inferred'; branch: string }

/** The standings a sharing port judged, by record, tip and issue, kept for that plan call or progress observation alone. */
const judgedStandings = new WeakMap<EnginePort, Map<string, Promise<Result<DeclaredStanding>>>>()

/**
 * Reads where an issue's unit is, by the same rule spawn uses to tell an integrated dependency, from the unit branch the resolver gives.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param base - The default branch's name and ref.
 * @param mirrors - Every session mirror, or why they are unreadable; needed only to judge a branch no spawn record names.
 * @param resolved - The issue's unit branch, as the caller's own resolver gave it.
 * @returns The unit's state, or why it is unknown: an unresolved branch, or a read the judgement needs that failed.
 */
export async function readUnitState(port: EnginePort, issue: number, base: DefaultBase, mirrors: Read<SessionMirror[]>, resolved: UnitBranch): Promise<Result<UnitState>> {
  return (await readUnitView(port, issue, base, mirrors, resolved)).state
}

/**
 * Reads where an issue's unit is together with its succession, so plan words the unit's state and its handoffs from one resolution.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param base - The default branch's name and ref.
 * @param mirrors - Every session mirror, or why they are unreadable.
 * @param resolved - The issue's unit branch, as the caller's own resolver gave it.
 * @returns The state; the succession, null with no unit branch or unread mirrors, or why it could not be read; and whether a spawn record names the unit.
 */
export async function readUnitView(port: EnginePort, issue: number, base: DefaultBase, mirrors: Read<SessionMirror[]>, resolved: UnitBranch): Promise<UnitView> {
  const succession = await readResolvedSuccession(port, issue, resolved, mirrors)
  const isSpawned = resolved.kind === 'found' && (resolved.value.isSpawned || !!resolved.value.session)
  return { state: await judgeUnitState(port, issue, resolved, base, mirrors, succession), succession, isSpawned }
}

/**
 * Reads the succession of an issue's resolved unit branch.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param resolved - The issue's unit branch.
 * @param mirrors - Every session mirror, or why they are unreadable.
 * @returns The succession, or why it could not be read; null with no unit branch or unread mirrors.
 */
async function readResolvedSuccession(port: EnginePort, issue: number, resolved: UnitBranch, mirrors: Read<SessionMirror[]>): Promise<Result<Succession> | null> {
  const listed = mirrors.kind === 'found' ? mirrors.value : mirrors.kind === 'absent' ? [] : null
  return resolved.kind === 'found' && listed ? settle(readUnitSuccession(port, issue, resolved.value, listed)) : null
}

/**
 * Reads an issue's unit with its provenance, for the progress model: recorded when a spawn record or a matching session declaration names
 * it, judged as readUnitState judges it; inferred when only a branch exists, which the caller judges by its own rule.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param base - The default branch's name and ref.
 * @param mirrors - Every session mirror, or why they are unreadable.
 * @param resolved - The issue's unit branch, as the caller's own resolver gave it.
 * @returns None, the recorded state with its branch, the inferred branch, or why it is unknown.
 */
export async function readUnitFact(port: EnginePort, issue: number, base: DefaultBase, mirrors: Read<SessionMirror[]>, resolved: UnitBranch): Promise<Result<UnitFactRead>> {
  if (resolved.kind === 'unknown') return fail(resolved.reason)
  if (resolved.kind === 'absent') return succeed({ kind: 'none' })
  const { branch, session, isSpawned } = resolved.value
  if (resolved.value.isIntegrated) return succeed({ kind: 'recorded', branch, state: 'integrated' })
  if (!session && !isSpawned && mirrors.kind === 'unreadable') return fail(`#${issue}'s unit state is unknown: ${describeReadFailure(mirrors.failure)}`)
  const succession = session || isSpawned ? undefined : await readResolvedSuccession(port, issue, resolved, mirrors)
  if (succession?.isOk && succession.value.kind === 'empty') return succeed({ kind: 'inferred', branch })
  const state = await judgeUnitState(port, issue, resolved, base, mirrors, succession)
  return state.isOk ? succeed({ kind: 'recorded', branch, state: state.value }) : state
}

/**
 * Judges where an issue's unit is from its resolved unit branch: a spawned unit by the session its spawn record names, a branch no spawn
 * record names by the head of its declaration's succession, or by the branch alone when that succession is empty.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param resolved - The issue's unit branch.
 * @param base - The default branch's name and ref.
 * @param mirrors - Every session mirror, or why they are unreadable.
 * @param read - The unit's succession as the caller read it, or why it could not be read; read here when the caller has not.
 * @returns The unit's state, or why it is unknown.
 */
async function judgeUnitState(port: EnginePort, issue: number, resolved: UnitBranch, base: DefaultBase, mirrors: Read<SessionMirror[]>,
  read?: Result<Succession> | null): Promise<Result<UnitState>> {
  if (resolved.kind === 'unknown') return fail(resolved.reason)
  if (resolved.kind === 'absent') return succeed('none')
  const { branch, session, isSpawned } = resolved.value
  // why: git already showed the declared unit integrated, and its session's position would read an unfinished flow as working.
  if (resolved.value.isIntegrated) return succeed('integrated')
  if (session || isSpawned) return settle(judgeRecord(port, branch, session, base))
  // why: only a branch no spawn record names is judged by the mirrors, so an unreadable mirror leaves just that unit unknown.
  if (mirrors.kind === 'unreadable') return fail(`#${issue}'s unit state is unknown: ${describeReadFailure(mirrors.failure)}`)
  const succession = read === undefined ? await readResolvedSuccession(port, issue, resolved, mirrors) : read
  if (!succession?.isOk) return fail(`#${issue}'s unit state is unknown: ${succession?.error ?? 'its succession was not read'}`)
  const judged = succession.value
  if (judged.kind === 'invalid') return fail(`#${issue}'s succession is unknown: ${judged.reason}`)
  return settle(judgeRecord(port, branch, judged.kind === 'valid' ? judged.head.session : null, base))
}

/**
 * Judges a unit branch's state from one session's record, or from the branch alone when no session record is known.
 * @param port - The engine calls.
 * @param branch - The unit branch.
 * @param record - The unit's session record, or null.
 * @param base - The default branch's name and ref.
 * @returns The state.
 * @throws When the declaration or a git read the judgement needs fails.
 */
async function judgeRecord(port: EnginePort, branch: string, record: SessionRecord | null, base: DefaultBase): Promise<UnitState> {
  const declaration = record?.unit ? await readDeclaration(port, record.unit) : null
  const isCollected = async (): Promise<boolean> => {
    const collector = await readCollector(port, branch, base.name, base.ref)
    // why: a collector that could not be read proves nothing, so the state is unknown, never integrated.
    if (collector && !collector.isReady) throw new Error(collector.reason)
    return collector !== null
  }
  if (!record?.unit || !declaration) return await isCollected() ? 'integrated' : 'working'
  const position = await locatePosition(port, { ...record, flow: declaration.flow, issues: record.unit.issues }, true)
  if (isUnitFinished(position) && !position?.current) return 'integrated'
  // why: a unit reopened on a branch its parent already holds is working toward new work until its session says otherwise.
  if (!isDeliveryPosition(position)) return 'working'
  return await isCollected() ? 'integrated' : 'finished'
}

/**
 * Resolves an issue's unit branch from the declarations and git alone: the branch a declaration of the issue still holds, else the one
 * local branch named `*\/<n>-*`; a failed read never falls through to a later step.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param options - Facts the caller already read.
 * @returns The branch with how it was found; absent when the issue has none, proven; unknown, naming why, when a read failed or the
 * facts do not single one branch out.
 */
export async function resolveUnitBranch(port: EnginePort, issue: number, options: ResolveOptions = {}): Promise<UnitBranch> {
  const resolved = await matchUnitBranch(port, issue, options)
  return resolved.kind === 'ambiguous' ? { kind: 'unknown', reason: describeNameAmbiguity(issue, resolved.matches, 'no declaration') } : resolved
}

/**
 * Resolves an issue's unit branch as resolveUnitBranch does, leaving a name ambiguity unworded for the caller.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param options - Facts the caller already read.
 * @returns The branch, absent or unknown as resolveUnitBranch gives it, or the branches named for the issue when more than one is.
 */
export async function matchUnitBranch(port: EnginePort, issue: number, options: ResolveOptions = {}): Promise<UnitBranch | NameAmbiguity> {
  const tips = options.tips ?? await readLocalBranchTips(port.processes)
  if (!tips) return unresolved({ what: 'the local branches', isPlural: true, error: 'git cannot list the refs', check: '`git for-each-ref refs/heads`' })
  const declared = await matchDeclared(port, issue, tips)
  if (!declared.isOk) return { kind: 'unknown', reason: declared.error }
  if (declared.value.found) return declared.value.found
  // why: a branch whose every declaration of the issue is released holds it for nothing, so no name match makes it the unit branch either.
  return matchName(issue, new Map([...tips].filter(([branch]) => !declared.value.released.has(branch))))
}

/**
 * Resolves the unit branch of an issue spawn never started from the declaration records: the one local branch, other than the default
 * branch, with a declaration of the issue that still holds it, whatever its name; with none, the first branch in sorted order whose unit is integrated. A
 * declaration no longer holds once its decision prose landed, its unit is frozen or its unit is integrated; a Follow-up child declares on
 * its holder's unit and never is one.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param tips - Every local branch tip.
 * @returns The branch, null when no declaration names it on such a branch, or unknown when two branches hold it; with the branches that
 * declare it and no longer hold it; the reason when a read fails.
 */
async function matchDeclared(port: EnginePort, issue: number, tips: Map<string, string>): Promise<Result<DeclaredMatch>> {
  const records = await settle(readDeclarations(port, { issue }))
  if (!records.isOk) return fail(`#${issue}'s unit branch is unknown: the declaration records cannot be read (${records.error})`)
  const declaring = records.value.filter(record => record.flow !== 'follow-up' && record.identity.issues.includes(issue) && tips.has(record.identity.branch))
  if (!declaring.length) return succeed({ found: null, released: new Set() })
  const git = await readGitShared(port)
  if (git.kind === 'unreadable') return fail(describeReadFailure(git.failure))
  const base = git.kind === 'found' ? git.value.base : null
  const named = declaring.filter(record => record.identity.branch !== base)
  const holding = new Set<string>()
  const integrated = new Set<string>()
  for (const { identity } of named) {
    const standing = await judgeShared(port, issue, identity, tips.get(identity.branch)!, git.kind === 'found' ? git.value : null)
    if (!standing.isOk) return fail(standing.error)
    if (standing.value === 'holds') holding.add(identity.branch)
    if (standing.value === 'integrated') integrated.add(identity.branch)
  }
  const released = new Set(named.map(record => record.identity.branch).filter(branch => !holding.has(branch)))
  if (holding.size > 1) return succeed({ found: { kind: 'unknown', reason: `#${issue}'s unit is ambiguous: ${[...holding].join(' and ')} both declare it` }, released })
  // why: an integrated unit holds nothing, but while no other branch holds its issue it is still the issue's unit, so plan and spawn read it as integrated.
  const [branch] = holding.size ? holding : [...integrated].sort()
  const isIntegrated = !holding.size && branch ? { isIntegrated: true as const } : {}
  return succeed({ found: branch ? { kind: 'found', value: { branch, session: null, isSpawned: false, how: 'declared' as const, ...isIntegrated } } : null, released })
}

/**
 * Tells whether a declaration no longer holds its issues: its decision prose landed, or its unit is frozen or integrated.
 * @param port - The engine calls.
 * @param identity - The declared branch and issues.
 * @returns Whether it is released, false when its branch is gone, or the read that failed.
 */
export async function readDeclarationReleased(port: EnginePort, identity: Identity): Promise<Result<boolean>> {
  const git = await readGit(port)
  if (git.kind === 'unreadable') return fail(describeReadFailure(git.failure))
  const tip = await readExactRef(port.processes, `refs/heads/${identity.branch}`)
  if (tip.kind === 'unreadable') return fail(describeReadFailure(tip.failure))
  if (tip.kind === 'absent') return succeed(false)
  const standing = await judgeDeclared(port, identity.issues[0] ?? 0, identity, tip.value.object, git.kind === 'found' ? git.value : null)
  return standing.isOk ? succeed(standing.value !== 'holds') : fail(standing.error)
}

/**
 * Judges a declaration's standing once per record and branch tip within one plan call or progress observation, through its sharing port;
 * any other port judges every time. A kept standing holds only because these calls write nothing.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param identity - The declared branch and issues.
 * @param tip - The branch's tip.
 * @param git - The checkout's repository and default branch, null when there is none.
 * @returns Where it stands, or the read that failed.
 */
function judgeShared(port: EnginePort, issue: number, identity: Identity, tip: string, git: GitState | null): Promise<Result<DeclaredStanding>> {
  if (!port.unshared) return judgeDeclared(port, issue, identity, tip, git)
  const standings = judgedStandings.get(port) ?? new Map<string, Promise<Result<DeclaredStanding>>>()
  judgedStandings.set(port, standings)
  const key = `${identity.branch}\0${identity.issues.join(',')}\0${tip}\0${issue}`
  const held = standings.get(key)
  if (held) return held
  const judged = judgeDeclared(port, issue, identity, tip, git)
  standings.set(key, judged)
  const forget = (): void => { if (standings.get(key) === judged) standings.delete(key) }
  // why: a failed judgement is never kept, so the next resolve in the call reads again, as the sharing port does with a failed read.
  void judged.then(result => { if (!result.isOk) forget() }, forget)
  return judged
}

/**
 * Judges where one declaration of an issue stands, in that order: its decision prose landed, its unit integrated, its unit frozen while no
 * session not proven ended keeps its entry, or still holding the issue; frozen is read from git alone, so no worktree is read.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param identity - The declared branch and issues.
 * @param tip - The branch's tip.
 * @param git - The checkout's repository and default branch, null when there is none.
 * @returns Where it stands, or the read that failed.
 */
async function judgeDeclared(port: EnginePort, issue: number, identity: Identity, tip: string, git: GitState | null): Promise<Result<DeclaredStanding>> {
  const landing = await readLanding(port, identity, tip)
  if (!landing.isOk) return fail(`whether #${issue}'s decision branch ${identity.branch} landed is unknown: ${landing.error}`)
  if (landing.value) return succeed('landed')
  // why: integrated is the cheaper read, and each of landed, integrated and frozen releases the record, so their order changes only the cost.
  const integrated = await readIntegrated(port, identity, tip)
  if (!integrated.isOk) return fail(`whether #${issue}'s unit on ${identity.branch} is integrated is unknown: ${integrated.error}`)
  if (integrated.value) return succeed('integrated')
  const unit = git ? await settle(readUnit(port, identity)) : null
  if (unit && !unit.isOk) return fail(`#${issue}'s unit on ${identity.branch} cannot be read (${unit.error})`)
  const frozen = unit?.isOk && git ? await readUnitFrozen(port, identity, unit.value, git, tip) : false
  if (typeof frozen !== 'boolean') return fail(`whether #${issue}'s unit on ${identity.branch} is frozen is unknown: ${frozen.error}`)
  if (!frozen) return succeed('holds')
  const kept = await isEntryKeptLive(port, issue, identity)
  return kept.isOk ? succeed(kept.value ? 'holds' : 'frozen') : fail(kept.error)
}

/**
 * Tells whether the mirror of a session not proven ended still keeps a frozen unit's entry, as a successor that declared another unit on
 * its branch does, so the issue is never freed for a second unit while that succession may run; an unknown liveness keeps it, failing closed.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param identity - The frozen unit's branch and issues.
 * @returns Whether one does, or the read that failed.
 */
async function isEntryKeptLive(port: EnginePort, issue: number, identity: Identity): Promise<Result<boolean>> {
  const mirrors = await readMirrors(port)
  if (mirrors.kind === 'unreadable') return fail(describeReadFailure(mirrors.failure))
  const onBranch = (units: UnitEntry[], isKept: boolean): boolean =>
    units.some(entry => entry.identity.branch === identity.branch && entry.identity.issues.includes(issue) === isKept)
  // why: only a successor that declared another unit on the branch keeps the frozen entry; the frozen unit's own session never does.
  const keeping = (mirrors.kind === 'found' ? mirrors.value : []).filter(({ session }) => onBranch(session.units, true) && onBranch(session.units, false))
  const live = await Promise.all(keeping.map(async ({ session }) => await readSessionLiveness(port, session.sessionId) !== 'gone'))
  return succeed(live.includes(true))
}

/**
 * Resolves an issue's unit branch by name: the one local branch named `*\/<n>-*`; refs outside refs/heads, such as a retirement's kept
 * ref, never count.
 * @param issue - The issue number.
 * @param tips - Every local branch tip.
 * @returns The branch; absent when none matches; the matches when more than one does.
 */
function matchName(issue: number, tips: Map<string, string>): UnitBranch | NameAmbiguity {
  const matches = [...tips.keys()].filter(branch => isNamedFor(issue, branch))
  if (matches.length > 1) return { kind: 'ambiguous', matches }
  const [branch] = matches
  return branch ? { kind: 'found', value: { branch, session: null, isSpawned: false, how: 'named' } } : { kind: 'absent' }
}

/**
 * Tells why a blocker's work is not yet in an integration branch, judged against that branch itself rather than the branch the
 * blocker was cut from, so a blocker cut from a sibling or merged by hand still counts.
 * @param port - The engine calls.
 * @param blocker - The blocker's issue number.
 * @param integration - The integration branch.
 * @param base - The default branch's name and ref; read here when not given.
 * @param mirrors - Every session mirror; read here when not given.
 * @param resolved - The blocker's unit branch, as the caller's own resolver gave it.
 * @returns What the unit waits for, or null when the blocker is integrated.
 */
export async function readIntegrationGap(port: EnginePort, blocker: number, integration: string, base: DefaultBase | null, mirrors: Read<SessionMirror[]> | null,
  resolved: UnitBranch): Promise<string | null> {
  const defaultBase = base ? succeed(base) : await readDefaultBase(port)
  if (!defaultBase.isOk) return defaultBase.error
  const branch = toBranchResult(resolved)
  if (!branch) return `its dependency #${blocker} has no unit branch yet`
  if (!branch.isOk) return branch.error
  const state = await judgeUnitState(port, blocker, resolved, defaultBase.value, mirrors ?? await readMirrors(port))
  if (!state.isOk) return state.error
  if (state.value !== 'finished' && state.value !== 'integrated') return `its dependency #${blocker}'s unit is ${state.value}`
  // why: a branch that never moved has no work of its own, so the integration branch holding its tip proves nothing.
  // read site: unit-state.readIntegrationGap.moved
  const moved = await hasMovedSinceCut(port.processes, branch.value)
  if (!moved.isOk) return moved.error
  if (!moved.value) return `its dependency #${blocker} is not integrated into ${integration} yet`
  // read site: unit-state.readIntegrationGap
  return matchJudgement<string | null>(await judgeAncestry(port.processes, `refs/heads/${branch.value}`, `refs/heads/${integration}`), {
    yes: () => null, no: () => `its dependency #${blocker} is not integrated into ${integration} yet`, unreadable: describeReadFailure })
}

/**
 * Picks where a new unit branch starts by its dependencies: the dependency's branch, or the branch that has integrated it, else the default branch.
 * @param port - The engine calls.
 * @param blockers - The issue's open blocked-by dependencies.
 * @param resolve - The caller's own resolver of the dependency's unit branch, cached when it resolves many issues.
 * @returns The base ref, or what the unit waits for.
 */
export async function resolveDependencyBase(port: EnginePort, blockers: number[], resolve: (issue: number) => Promise<UnitBranch>): Promise<Base> {
  const defaultBase = await readDefaultBase(port)
  if (!defaultBase.isOk) return { isReady: false, reason: defaultBase.error }
  const base = defaultBase.value
  const [blocker, ...others] = blockers
  if (blocker === undefined) return { isReady: true, ref: base.ref, parent: base.name }
  if (others.length) return { isReady: false, reason: `it is blocked by #${blockers.join(', #')}, and a child unit has one parent` }
  // read site: unit-state.resolveDependencyBase.branch
  const resolved = await resolve(blocker)
  const parent = toBranchResult(resolved)
  // why: when a dependent unit may start is the coordinator's call; a commit count does not say the dependency is ready.
  if (!parent) return { isReady: false, reason: `its dependency #${blocker} has no unit branch yet` }
  if (!parent.isOk) return { isReady: false, reason: parent.error }
  // why: a dependent built on unfinished work duplicates or conflicts with it; only a committed, verified unit is a base.
  // read site: unit-state.resolveDependencyBase
  const mirrors = await readMirrors(port)
  if (mirrors.kind === 'unreadable') return { isReady: false, reason: describeReadFailure(mirrors.failure) }
  const state = await judgeUnitState(port, blocker, resolved, base, mirrors)
  if (!state.isOk) return { isReady: false, reason: state.error }
  if (state.value !== 'finished' && state.value !== 'integrated') return { isReady: false, reason: `#${blocker}'s unit is ${state.value}` }
  return await readCollector(port, parent.value, base.name, base.ref) ?? { isReady: true, ref: `refs/heads/${parent.value}`, parent: parent.value }
}
