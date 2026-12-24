import { listWorktrees, readLocalBranchTips } from '../lib/git'
import { readGraphql } from '../lib/github'
import { isRecord } from '../lib/guards'
import { executeProcess } from '../lib/process'
import { fail, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'
import { readRecordsCommonDir } from './delegation-records'
import { readGit } from './repository-pure'
import { readSpawnRecord, resolveUnitSession } from './spawn-record'
import type { Progress } from './spawn-record'
import { describeNameAmbiguity, isNamedFor, nameUnitBranch, unresolved } from './unit-state-pure'
import type { ResolveOptions, UnitState } from './unit-state-pure'
import type { FoundBranch, Lookup, UnitSession, WorkspaceBranch, WorkingAgreementField, WorkingAgreementFlow, WorkingAgreementFlowCall } from '../../types'

/** A unit branch as the delegation layer resolves it, with the spawn record it read, null when it read none. */
export type SpawnedBranch = Lookup<FoundBranch & { progress?: Progress | null }>

/** An issue's op-1 answer, with the resolution the core judged it from. */
export interface SpawnedFlow { resolved: SpawnedBranch; flow: WorkingAgreementFlow }

/**
 * Facts a caller already read, beyond the core's: the issue's title, or why the caller's read of it failed; whether to read the recorded
 * checkout even when the session record names the branch, to name a disagreement; and whether a session that declares another unit, a
 * broken binding, is passed over for the workspace or name fallback instead of making the unit unknown.
 */
export interface SpawnResolveOptions extends ResolveOptions {
  title?: string
  titleFailure?: string
  isCompared?: boolean
  isBindingSkipped?: boolean
}

/**
 * Reads an issue's unit state through the core's op 1, judged from the delegation layer's own resolution, its spawn record first.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param options - Facts the caller already read.
 * @returns The state, none when the issue has no unit, or why it is unknown.
 */
export async function readSpawnedState(port: EnginePort, issue: number, options: SpawnResolveOptions = {}): Promise<Result<UnitState>> {
  const resolved = await resolveSpawnedBranch(port, issue, options)
  return judgeState(await port.readFlow({ form: 'issue', issue, resolved, fields: ['unit.identity'] }))
}

/**
 * Reads several issues' op-1 fields in one list call of the core, each judged from the delegation layer's own resolution, so a record the
 * issues share is read once.
 * @param port - The engine calls.
 * @param items - The issues, each with its title when read, or the resolution the caller already made.
 * @param fields - The fields each issue answers; `declarers` is answered once, for the session.
 * @returns Each issue's resolution and answer; an issue the core gave no answer for has every field unreadable, naming why; with
 * `declarers` named, the declarers beside them.
 */
export async function readSpawnedFlows(port: EnginePort, items: { issue: number; title?: string; resolved?: SpawnedBranch }[], fields: WorkingAgreementField[]):
Promise<Map<number, SpawnedFlow> & { declarers?: WorkingAgreementFlow['declarers'] }> {
  const resolved: SpawnedBranch[] = []
  for (const { issue, title, resolved: known } of items) resolved.push(known ?? await resolveSpawnedBranch(port, issue, title === undefined ? {} : { title }))
  const named = fields.filter(field => field !== 'declarers')
  // why: the declarers come last, so the mirrors the items' successions read are not read again for them.
  const { list } = await port.readFlow({ form: 'list', calls: [...items.map(({ issue }, index) => ({ form: 'issue' as const, issue, resolved: resolved[index]!, fields: named })),
    ...fields.includes('declarers') ? [{ form: 'session' as const, fields: ['declarers' as const] }] : []] })
  const missing = Object.fromEntries(fields.map(field => [field, { kind: 'unreadable', why: 'the core gave no answer for the list form' }])) as WorkingAgreementFlow
  const flows = new Map(items.map(({ issue }, index) => [issue, { resolved: resolved[index]!, flow: list?.[index] ?? missing }]))
  const { declarers } = fields.includes('declarers') ? list?.[items.length] ?? missing : {}
  return Object.assign(flows, declarers ? { declarers } : {})
}

/**
 * Asks the core, in one list call, what the resolution of each issue's unit branch asks it: the record of the session its spawn record
 * names, or, with no spawn record, the branch the core matches; a sharing port then answers each resolution from it. What fails here is
 * asked again by the resolution that needs it, which words the failure.
 * @param port - A sharing port.
 * @param issues - The issues.
 * @returns Once asked.
 */
export async function primeResolutions(port: EnginePort, issues: number[]): Promise<void> {
  const common = await readRecordsCommonDir(port)
  if (common.kind === 'unreadable') return
  const own = await port.readSessionId()
  const calls = (await Promise.all(issues.map(async (issue): Promise<WorkingAgreementFlowCall[]> => {
    const record = await readSpawnRecord(port, common.value, issue)
    if (record.kind === 'absent') return [{ form: 'named', issue }]
    const session = record.kind === 'found' ? record.value.sessionId : undefined
    return session && session !== own ? [{ form: 'mirror', session }] : []
  }))).flat()
  if (calls.length) await settle(port.readFlow({ form: 'list', calls }))
}

/**
 * Judges a unit's state from an op-1 answer's `unit.identity`.
 * @param flow - The answer.
 * @returns The state, none when the issue has no unit, or why it is unknown.
 */
export function judgeState(flow: WorkingAgreementFlow): Result<UnitState> {
  const read = flow['unit.identity']
  if (!read || read.kind === 'unreadable') return fail(read?.why ?? 'the core gave no answer for unit.identity')
  return succeed(read.kind === 'found' ? read.value.state : 'none')
}

/**
 * Resolves an issue's unit branch for the delegation layer, from its spawn facts first: the session its spawn record names, else its
 * workspace's checkout, else the exact name spawn gives it; with no spawn record, the core's resolution, a name ambiguity worded as naming
 * neither. A branch a step names counts only when the local branch listing holds it, and a failed read never falls through to a later
 * step.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param options - Facts the caller already read.
 * @returns The branch with the spawn record read; absent when the issue has none, proven; unknown, naming why, when a read failed or the
 * facts do not single one branch out.
 */
export async function resolveSpawnedBranch(port: EnginePort, issue: number, options: SpawnResolveOptions = {}): Promise<SpawnedBranch> {
  const tips = options.tips ?? await readLocalBranchTips(port.processes)
  if (!tips) return unresolved({ what: 'the local branches', isPlural: true, error: 'git cannot list the refs', check: '`git for-each-ref refs/heads`' })
  const commonRead = await readRecordsCommonDir(port)
  if (commonRead.kind === 'unreadable') return unresolved(commonRead.failure)
  // read site: unit-resolver.resolveSpawnedBranch
  const record = await readSpawnRecord(port, commonRead.value, issue)
  if (record.kind === 'unreadable') return unresolved(record.failure)
  if (record.kind === 'absent') {
    const { named } = await port.readFlow({ form: 'named', issue })
    if (named?.kind !== 'found') return { kind: 'unknown', reason: named?.kind === 'unreadable' ? named.why : `the core gave no answer for #${issue}'s unit branch` }
    const core = named.value
    if (core.kind === 'ambiguous') return { kind: 'unknown', reason: describeNameAmbiguity(issue, core.matches, 'no spawn record or declaration') }
    return core.kind === 'found' ? { kind: 'found', value: { ...core.value, progress: null } } : core
  }
  const declared = await readSpawnedUnit(port, issue, record.value, options.isBindingSkipped ?? false)
  if (!declared.isOk) return { kind: 'unknown', reason: declared.error }
  const session = declared.value && tips.has(declared.value.unit.branch) ? declared.value : null
  if (session && !options.isCompared) return { kind: 'found', value: { branch: session.unit.branch, session, isSpawned: true, progress: record.value } }
  const seen = await readWorkspaceBranch(port, issue, tips, record.value.path)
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
 * Reads the branch checked out in the checkout an issue's spawn record names, compared with git's worktree listing on canonical paths.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param tips - Every local branch tip.
 * @param recorded - The checkout the spawn record names, if any.
 * @returns The checkout and its branch; absent when none is recorded, the checkout is not listed or detached, or its branch is
 * not a local branch; unknown when the worktrees or a path cannot be read, or the branch is not one of
 * the issue's unit branches.
 */
async function readWorkspaceBranch(port: EnginePort, issue: number, tips: Map<string, string>, recorded: string | undefined): Promise<Lookup<WorkspaceBranch>> {
  if (!recorded) return { kind: 'absent' }
  const workspace = { path: recorded }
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
    // read site: unit-resolver.readWorkspaceBranch
    if (read.kind === 'unreadable') return unresolved(read.failure)
    if (read.kind === 'absent') return unresolved({ what: 'the repository state', error: 'git cannot read it', check: '`git status`' })
    const git = read.value
    if (branch === git.base || !isNamedFor(issue, branch)) {
      return { kind: 'unknown', reason: `#${issue}'s unit branch is unknown: its workspace checkout ${workspace.path} is on ${branch}, which is not a unit branch of #${issue} and may hold #${issue}'s uncommitted work; check it out on #${issue}'s unit branch or set it aside by hand` }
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
async function matchTitle(port: EnginePort, issue: number, tips: Map<string, string>, title?: Result<string>): Promise<SpawnedBranch> {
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
