import { findParentBranch, hasMovedSinceCut, isMovedSinceCut, judgeAncestry, listWorktrees, readDefaultRef, readLocalBranchTips, readReflog } from '../lib/git'
import { matchJudgement } from '../lib/read'
import type { Read, ReadFailure } from '../lib/read'
import { executeProcess } from '../lib/process'
import { readGraphql } from '../lib/github'
import { isDeliveryPosition, isUnitFinished } from '../domain/step-states'
import { isRecord } from '../lib/guards'
import { fail, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'
import { locatePosition } from './position'
import { readDeclaration } from './record-declarations'
import { readMirrors } from './session-records'
import { readRecordsCommonDir } from './record-paths'
import { readUnitSuccession } from './succession'
import type { Succession } from './succession'
import type { SessionMirror } from './session-records'
import type { SessionRecord } from '../domain/records'
import { outsideHerdr } from './herdr-worktrees'
import { readRestoreBranches } from './retire-archives'
import { readSpawnRecord, resolveUnitSession } from './spawn-record'
import type { Progress, UnitSession } from './spawn-record'
import { describeHerdrFailure, readUnitHost } from './unit-host'
import type { UnitWorkspace } from './unit-host'
import { readGit } from './repository'
import { describeReadFailure } from '../domain/read-direction'

/** Where an issue's unit is: no branch yet, a branch being worked, finished and awaiting its Integrate or PR, or merged into its parent. */
export type UnitState = 'none' | 'working' | 'finished' | 'integrated'

/** What a lookup established: the value, its proven absence, or why it is unknown, a failed read or facts that single out nothing, named. */
type Lookup<T> = { kind: 'found'; value: T } | { kind: 'absent' } | { kind: 'unknown'; reason: string }

/**
 * A resolved unit branch: the session its spawn record names, when that session declared it, whether a spawn record exists, the
 * workspace's other branch when the caller compared them and they disagree, and the spawn record as the resolver read it, null when it
 * read none, so a caller judges against that one read.
 */
interface FoundBranch { branch: string; session: UnitSession | null; isSpawned: boolean; workspace?: WorkspaceBranch; progress?: Progress | null }

/** An issue's unit branch, absent when it has none, or unknown, ambiguous or unreadable with the reason. */
export type UnitBranch = Lookup<FoundBranch>

/** An issue's unit state with its succession, null when it has no unit branch or the mirrors were not read, and whether a spawn record names it. */
export interface UnitView { state: Result<UnitState>; succession: Result<Succession> | null; isSpawned: boolean }

/** A unit workspace's checkout and the branch git reports there. */
interface WorkspaceBranch { path: string; branch: string }

/**
 * Facts a caller already read, so the resolver does not read them again: the local branch tips; the spawned workspaces, or the listing
 * as read, a failed one included; the issue's title, or why the caller's read of it failed; whether to read the workspace even when the
 * session record names the branch, to name a disagreement; whether a session that declares another unit, a broken binding, is passed
 * over for the workspace or name fallback instead of making the unit unknown; and the branch itself when the caller already resolved it,
 * which is then judged without resolving again.
 */
export interface ResolveOptions {
  tips?: Map<string, string>
  workspaces?: UnitWorkspace[]
  listed?: Result<UnitWorkspace[]>
  title?: string
  titleFailure?: string
  isCompared?: boolean
  isBindingSkipped?: boolean
  resolved?: UnitBranch
}

/** An issue's unit as the progress model reads it: none, recorded with its judged state, or a branch alone. */
export type UnitFactRead = { kind: 'none' } | { kind: 'recorded'; branch: string; state: UnitState } | { kind: 'inferred'; branch: string }

/** Where a new unit branch starts, with the branch it is cut from, or what it waits for. */
export type Base = { isReady: true; ref: string; parent: string } | { isReady: false; reason: string }

/** The repository's default branch, by name and by the ref it resolves through. */
export interface DefaultBase { name: string; ref: string }

/** A Conventional Commit title prefix, its type captured. */
const conventionalPrefix = /^([a-z]+)(\([^)]*\))?!?:\s*/i

/**
 * Reads where an issue's unit is, by the same rule spawn uses to tell an integrated dependency, from the unit branch the resolver gives.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param base - The default branch's name and ref.
 * @param mirrors - Every session mirror, or why they are unreadable; needed only to judge a branch no spawn record names.
 * @param options - Facts the caller already read, so the resolver does not read them again.
 * @returns The unit's state, or why it is unknown: an unresolved branch, or a read the judgement needs that failed.
 */
export async function readUnitState(port: EnginePort, issue: number, base: DefaultBase, mirrors: Read<SessionMirror[]>, options: ResolveOptions = {}): Promise<Result<UnitState>> {
  return (await readUnitView(port, issue, base, mirrors, options)).state
}

/**
 * Reads where an issue's unit is together with its succession, so plan words the unit's state and its handoffs from one resolution.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param base - The default branch's name and ref.
 * @param mirrors - Every session mirror, or why they are unreadable.
 * @param options - Facts the caller already read.
 * @returns The state; the succession, null with no unit branch or unread mirrors, or why it could not be read; and whether a spawn record names the unit.
 */
export async function readUnitView(port: EnginePort, issue: number, base: DefaultBase, mirrors: Read<SessionMirror[]>, options: ResolveOptions = {}): Promise<UnitView> {
  const resolved = options.resolved ?? await resolveUnitBranch(port, issue, options)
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
 * @param options - Facts the caller already read.
 * @returns None, the recorded state with its branch, the inferred branch, or why it is unknown.
 */
export async function readUnitFact(port: EnginePort, issue: number, base: DefaultBase, mirrors: Read<SessionMirror[]>, options: ResolveOptions = {}): Promise<Result<UnitFactRead>> {
  const resolved = options.resolved ?? await resolveUnitBranch(port, issue, options)
  if (resolved.kind === 'unknown') return fail(resolved.reason)
  if (resolved.kind === 'absent') return succeed({ kind: 'none' })
  const { branch, session, isSpawned } = resolved.value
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
  // why: a unit reopened on a branch its parent already holds is working toward new work until its session says otherwise; a Verify set aside only frees the pane, so a tip no Verify ran on is never finished for spawn and plan.
  if (!isDeliveryPosition(position)) return 'working'
  return await isCollected() ? 'integrated' : 'finished'
}

/**
 * Resolves an issue's unit branch from its spawn facts: the session its spawn record names, else its `wa-spawn:<n>` workspace's checkout,
 * else the exact name spawn gives it; with no spawn record, the one local branch named `*\/<n>-*` that no retirement archived. A branch a
 * step names counts only when the local branch listing holds it, and a failed read never falls through to a later step.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param options - Facts the caller already read.
 * @returns The branch with how it was found; absent when the issue has none, proven; unknown, naming why, when a read failed or the
 * facts do not single one branch out.
 */
export async function resolveUnitBranch(port: EnginePort, issue: number, options: ResolveOptions = {}): Promise<UnitBranch> {
  const tips = options.tips ?? await readLocalBranchTips(port.processes)
  if (!tips) return unresolved({ what: 'the local branches', isPlural: true, error: 'git cannot list the refs', check: '`git for-each-ref refs/heads`' })
  const commonRead = await readRecordsCommonDir(port)
  if (commonRead.kind === 'unreadable') return unresolved(commonRead.failure)
  const common = commonRead.value
  // read site: unit-state.resolveUnitBranch
  const record = await readSpawnRecord(port, common, issue)
  if (record.kind === 'unreadable') return unresolved(record.failure)
  if (record.kind === 'absent') {
    const named = await matchName(port, issue, tips)
    return named.kind === 'found' ? { kind: 'found', value: { ...named.value, progress: null } } : named
  }
  const declared = await readSpawnedUnit(port, issue, record.value, options.isBindingSkipped ?? false)
  if (!declared.isOk) return { kind: 'unknown', reason: declared.error }
  const session = declared.value && tips.has(declared.value.unit.branch) ? declared.value : null
  if (session && !options.isCompared) return { kind: 'found', value: { branch: session.unit.branch, session, isSpawned: true, progress: record.value } }
  const seen = await readWorkspaceBranch(port, issue, tips, options.listed ?? (options.workspaces ? succeed(options.workspaces) : undefined))
  // why: the session wins only over a workspace branch that was read; a comparison that failed proves nothing about the checkout spawn would resume in.
  if (seen.kind === 'unknown') return seen
  if (session) {
    // why: the session record wins; the workspace's other branch is only named, so the caller can say both.
    const other = seen.kind === 'found' && seen.value.branch !== session.unit.branch ? { workspace: seen.value } : {}
    return { kind: 'found', value: { branch: session.unit.branch, session, isSpawned: true, progress: record.value, ...other } }
  }
  if (seen.kind === 'found') return { kind: 'found', value: { branch: seen.value.branch, session: null, isSpawned: true, progress: record.value } }
  return matchTitle(port, issue, tips, options.title === undefined ? options.titleFailure === undefined ? undefined : fail(options.titleFailure) : succeed(options.title))
}

/**
 * Reads the unit session a spawn record names, when that session has declared a unit of the issue.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param progress - The issue's spawn record.
 * @param isBindingSkipped - Whether a session that declares another unit counts as none.
 * @returns The session's record; null when the record names no session, it has declared nothing yet, or it declares another unit and
 * that is skipped; or why the unit is unknown: the session declares another unit, a broken binding, or its record is unreadable.
 */
async function readSpawnedUnit(port: EnginePort, issue: number, progress: Progress, isBindingSkipped: boolean): Promise<Result<UnitSession | null>> {
  const sessionId = progress.sessionId ?? null
  const resolved = await settle(resolveUnitSession(port, issue, progress))
  if (!resolved.isOk) return fail(`#${issue}'s unit session ${sessionId ?? '(none named)'} is unreadable: ${resolved.error}`)
  const read = resolved.value
  if (read.kind === 'other-unit') return isBindingSkipped ? succeed(null) : fail(read.reason)
  return succeed(read.kind === 'found' ? read.session : null)
}

/**
 * Reads the branch checked out in an issue's `wa-spawn:<n>` workspace, compared with git's worktree listing on canonical paths.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param tips - Every local branch tip.
 * @param listed - The spawned workspaces as the caller listed them, a failed listing included; read here when the caller has not.
 * @returns The workspace's checkout and branch; absent when there is no workspace, its checkout is not listed or detached, or its branch is
 * not a local branch; unknown when the host, the worktrees or a path cannot be read, there are two workspaces, or the branch is not one of
 * the issue's unit branches.
 */
async function readWorkspaceBranch(port: EnginePort, issue: number, tips: Map<string, string>, listed?: Result<UnitWorkspace[]>): Promise<Lookup<WorkspaceBranch>> {
  const host = listed ? null : await readUnitHost(port)
  if (!listed && !host) return { kind: 'unknown', reason: `#${issue}'s unit workspace is unreadable (no host): ${outsideHerdr}, so its wa-spawn:${issue} workspace cannot be read` }
  const workspaces = listed ?? await settle(host ? host.list(port) : Promise.resolve([]))
  if (!workspaces.isOk) return unresolved(describeHerdrFailure(issue, workspaces.error))
  const own = workspaces.value.filter(workspace => workspace.issue === issue)
  if (own.length > 1) {
    return unresolved({ what: `#${issue}'s unit workspace`, error: `herdr lists ${own.length} workspaces labelled wa-spawn:${issue}: `
      + own.map(workspace => `${workspace.workspaceId} (${workspace.path})`).join(', '), check: '`herdr workspace list`' })
  }
  const [workspace] = own
  if (!workspace) return { kind: 'absent' }
  const worktrees = await listWorktrees(port.processes)
  if (!worktrees.isOk) return unresolved({ what: 'the git worktrees', isPlural: true, error: worktrees.error, check: '`git worktree list --porcelain`' })
  const path = await readCanonicalPath(port, workspace.path)
  if (!path.isOk) return unresolved({ what: `the path of #${issue}'s workspace checkout`, error: path.error, check: `\`realpath -m -- ${workspace.path}\`` })
  for (const worktree of worktrees.value) {
    const root = await readCanonicalPath(port, worktree.root)
    if (!root.isOk) return unresolved({ what: `the path of worktree ${worktree.root}`, error: root.error, check: `\`realpath -m -- ${worktree.root}\`` })
    if (root.value !== path.value) continue
    // why: a detached checkout names no branch, so the workspace tells nothing of the unit branch.
    const branch = worktree.branch.replace(/^refs\/heads\//, '')
    if (!worktree.branch || !tips.has(branch)) return { kind: 'absent' }
    const read = await readGit(port)
    // read site: unit-state.readWorkspaceBranch
    if (read.kind === 'unreadable') return unresolved(read.failure)
    if (read.kind === 'absent') return unresolved({ what: 'the repository state', error: 'git cannot read it', check: '`git status`' })
    const git = read.value
    if (branch === git.base || !isNamedFor(issue, branch)) {
      return { kind: 'unknown', reason: `#${issue}'s unit branch is unknown: its workspace checkout ${workspace.path} is on ${branch}, which is not a unit branch of #${issue}` }
    }
    return { kind: 'found', value: { path: workspace.path, branch } }
  }
  return { kind: 'absent' }
}

/**
 * Resolves a spawned unit's branch with neither a declared session nor a workspace: the local branch whose name is exactly the one spawn gives it.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param tips - Every local branch tip.
 * @param title - The issue's title, or why the caller's read of it failed; read here when the caller has not.
 * @returns The branch; absent when no branch is named `*\/<n>-*`, so GitHub is not read; unknown when the title cannot be read or no
 * candidate has the exact name, naming the fix.
 */
async function matchTitle(port: EnginePort, issue: number, tips: Map<string, string>, title?: Result<string>): Promise<UnitBranch> {
  const candidates = [...tips.keys()].filter(branch => isNamedFor(issue, branch))
  if (!candidates.length) return { kind: 'absent' }
  const read = title ?? await readIssueTitle(port, issue)
  if (!read.isOk) return unresolved({ what: `#${issue}'s title`, error: read.error, check: `\`gh issue view ${issue} --json title\`` })
  const exact = nameUnitBranch(issue, read.value)
  if (candidates.includes(exact)) return { kind: 'found', value: { branch: exact, session: null, isSpawned: true } }
  return { kind: 'unknown', reason: `#${issue}'s unit branch is unknown: its spawn record names no declared session and no workspace holds it, and none of `
    + `${candidates.join(', ')} is the exact name spawn gives it, ${exact}; if one is its unit branch, rename it with \`git branch -m ${candidates[0]} ${exact}\`` }
}

/**
 * Resolves the unit branch of an issue spawn never started, such as a manual integration branch: the one local branch named `*\/<n>-*`,
 * leaving out the restore branches its retirements named.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param tips - Every local branch tip.
 * @returns The branch; absent when none matches; unknown when an archive is unreadable or more than one branch matches.
 */
async function matchName(port: EnginePort, issue: number, tips: Map<string, string>): Promise<UnitBranch> {
  const restores = await readRestoreBranches(port, issue)
  if (restores.kind === 'unreadable') return unresolved(restores.failure)
  const restored = restores.kind === 'found' ? restores.value : new Set<string>()
  const matches = [...tips.keys()].filter(branch => isNamedFor(issue, branch) && !restored.has(branch))
  if (matches.length > 1) {
    return { kind: 'unknown', reason: `#${issue}'s unit branch is ambiguous: no spawn record names it, and ${matches.join(', ')} all match */${issue}-*; rename or delete all but one` }
  }
  const [branch] = matches
  return branch ? { kind: 'found', value: { branch, session: null, isSpawned: false } } : { kind: 'absent' }
}

/**
 * Turns a resolved unit branch into the result its callers judge a base from.
 * @param resolved - The resolved branch.
 * @returns The branch, undefined when the issue has none, or why it is unknown.
 */
export function toBranchResult(resolved: UnitBranch): Result<string> | undefined {
  if (resolved.kind === 'absent') return undefined
  return resolved.kind === 'found' ? succeed(resolved.value.branch) : fail(resolved.reason)
}

/**
 * Tells whether a branch is named for an issue: `<n>-` starts its name or follows its last slash.
 * @param issue - The issue number.
 * @param branch - The branch name.
 * @returns Whether it is.
 */
export function isNamedFor(issue: number, branch: string): boolean {
  return branch.slice(branch.lastIndexOf('/') + 1).startsWith(`${issue}-`)
}

/**
 * Words an unresolved unit branch from the read that failed.
 * @param failure - The failed read.
 * @returns The unknown outcome.
 */
function unresolved(failure: ReadFailure): { kind: 'unknown'; reason: string } {
  return { kind: 'unknown', reason: describeReadFailure(failure) }
}

/**
 * Reads an issue's title from GitHub.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @returns The title, or why it is unreadable.
 */
async function readIssueTitle(port: EnginePort, issue: number): Promise<Result<string>> {
  const read = await readGraphql(port.processes, `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){issue(number:${issue}){title}}}`)
  if (!read.isOk) return read
  const title = isRecord(read.value.issue) ? read.value.issue.title : undefined
  return typeof title === 'string' ? succeed(title) : fail('unreadable gh output')
}

/**
 * Resolves a path as the filesystem reads it, following symlinks and `..`, even when its last part does not exist.
 * @param port - The engine calls.
 * @param path - The path.
 * @returns The canonical path, or why realpath gave none.
 */
async function readCanonicalPath(port: EnginePort, path: string): Promise<Result<string>> {
  const run = await settle(executeProcess(port.processes, ['realpath', '-m', '--', path]))
  if (!run.isOk) return run
  const resolved = run.value.stdout.trim()
  return run.value.exitCode === 0 && resolved ? succeed(resolved) : fail(run.value.stderr.trim() || `realpath exited ${run.value.exitCode}`)
}

/**
 * Reads the repository's default branch by name and by the ref it resolves through.
 * @param port - The engine calls.
 * @returns The default branch, or why the repository state or its ref is unreadable.
 */
export async function readDefaultBase(port: EnginePort): Promise<Result<DefaultBase>> {
  const read = await readGit(port)
  // read site: unit-state.readDefaultBase
  if (read.kind === 'unreadable') return fail(describeReadFailure(read.failure))
  if (read.kind === 'absent') return fail('the repository state is unreadable')
  const git = read.value
  const ref = await readDefaultRef(port.processes, git.base)
  if (ref.kind === 'unreadable') return fail(describeReadFailure(ref.failure))
  return succeed({ name: git.base, ref: ref.kind === 'found' ? ref.value : `refs/heads/${git.base}` })
}

/**
 * Tells why a blocker's work is not yet in an integration branch, judged against that branch itself rather than the branch the
 * blocker was cut from, so a blocker cut from a sibling or merged by hand still counts.
 * @param port - The engine calls.
 * @param blocker - The blocker's issue number.
 * @param integration - The integration branch.
 * @param base - The default branch's name and ref.
 * @param mirrors - Every session mirror.
 * @param known - The blocker's unit branch, when the caller already resolved it.
 * @returns What the unit waits for, or null when the blocker is integrated.
 */
export async function readIntegrationGap(port: EnginePort, blocker: number, integration: string, base: DefaultBase, mirrors: Read<SessionMirror[]>,
  known?: UnitBranch): Promise<string | null> {
  // read site: unit-state.readIntegrationGap.branch
  const resolved = known ?? await resolveUnitBranch(port, blocker)
  const branch = toBranchResult(resolved)
  if (!branch) return `its dependency #${blocker} has no unit branch yet`
  if (!branch.isOk) return branch.error
  const state = await judgeUnitState(port, blocker, resolved, base, mirrors)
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
 * @param resolve - Resolves the dependency's unit branch; a caller that resolves many issues passes its cached resolver.
 * @returns The base ref, or what the unit waits for.
 */
export async function resolveDependencyBase(port: EnginePort, blockers: number[], resolve: (issue: number) => Promise<UnitBranch> = issue => resolveUnitBranch(port, issue)): Promise<Base> {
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

/**
 * Finds the branch that already holds an integrated dependency's work, where its dependents start instead of from the dependency's own branch.
 * @param port - The engine calls.
 * @param branch - The dependency's unit branch.
 * @param defaultBranch - The default branch's name.
 * @param defaultRef - The default branch's ref.
 * @returns The branch the dependency was cut from, when it contains the dependency's tip, else null; not ready, with the reason, when its reflog
 * or that branch cannot be read.
 */
export async function readCollector(port: EnginePort, branch: string, defaultBranch: string, defaultRef: string): Promise<Base | null> {
  const unreadable = (reason: string): Base => ({ isReady: false, reason })
  // why: one reflog read answers both whether the branch moved and where it was cut from.
  const reflog = await readReflog(port.processes, branch)
  if (!reflog.isOk) return unreadable(reflog.error)
  if (!isMovedSinceCut(reflog.value)) return null
  const found = await findParentBranch(port.processes, reflog.value, branch, defaultBranch)
  if (!found.isOk) return unreadable(found.error)
  const parent = found.value
  const ref = parent ? `refs/heads/${parent}` : defaultRef
  // read site: unit-state.readCollector
  return matchJudgement<Base | null>(await judgeAncestry(port.processes, `refs/heads/${branch}`, ref), {
    yes: () => ({ isReady: true, ref, parent: parent ?? defaultBranch }), no: () => null,
    unreadable: failure => ({ isReady: false, reason: describeReadFailure(failure) }) })
}

/**
 * Names the unit branch spawn cuts for an issue: `<type>/<n>-<slug>`, typed by the title's Conventional Commit prefix, `<n>-<slug>` without one.
 * @param issue - The issue number.
 * @param title - The issue title.
 * @returns The branch name.
 */
export function nameUnitBranch(issue: number, title: string): string {
  const type = title.match(conventionalPrefix)?.[1]?.toLowerCase()
  return `${type ? `${type}/` : ''}${issue}-${slugify(title)}`
}

/**
 * Turns an issue title into a branch slug, without its Conventional Commit prefix.
 * @param title - The issue title.
 * @returns Lowercase words joined by hyphens, at most 40 characters.
 */
function slugify(title: string): string {
  const words = title.replace(conventionalPrefix, '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
  const slug = words.reduce((kept, word) => !kept ? word : `${kept}-${word}`.length <= 40 ? `${kept}-${word}` : kept, '')
  return slug.slice(0, 40) || 'unit'
}
