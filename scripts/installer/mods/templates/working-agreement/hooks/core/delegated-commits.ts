import { findHeavyTestRun } from '../domain/bash-guards-test-runs'
import { listScriptCandidates } from '../domain/bash-guards-commits'
import { findUnitPrWrite } from '../domain/bash-guards-github'
import { composeSignScript, groupChains, nameSignScript, parseDelegatedCommit } from '../domain/delegated-commits'
import type { DelegatedCommit, SigningBranch, SigningChain, SigningReturn } from '../domain/delegated-commits'
import { markForAgent } from '../domain/messages'
import { stop, unknown } from '../domain/outcome'
import type { Identity } from '../domain/records'
import { hashObject, judgeAncestry, listWorktrees, readDefaultRef, readGitOutput, readGitState, readGitText, readHeadRef, readParentBranch, readWorktreeStatus, runGit } from '../lib/git'
import { readBranchRulesets } from '../lib/github'
import { readJsonFile } from '../lib/json'
import { executeProcess } from '../lib/process'
import type { ProcessOutput } from '../lib/process'
import { fail, formatErrorLine, settle, succeed, unwrapOr } from '../lib/result'
import type { Result } from '../lib/result'
import { assertNever } from '../lib/read'
import { describeReadFailure } from '../domain/read-direction'
import type { Judgement, Read, ReadFailure } from '../lib/read'
import { runsGitCommit } from './command-judge'
import { denyUnapprovedCommit } from './approval-gate'
import { freshParents, readDelegation, readLiveDelegation, recordedParents } from './delegation-coverage'
import type { ParentSource } from './delegation-coverage'
import type { EnginePort } from './engine-port'
import { atomicReplace, listRecordNames } from './record-store'
import { readSession } from './session-records'
import { readCommonDir, recordsPath } from './record-paths'
import { readGit } from './repository'
import { readApprovedCommands } from './verify-config'

/** A delegated unit, as its session declares it. */
interface DelegatedUnit { kind: 'yes'; unit: Identity }

/** A failed read that leaves whether the unit is delegated unknown. */
interface UnreadableDelegation { kind: 'unreadable'; failure: ReadFailure }

/** The paths a worktree status lists as changed, and those of them whose change is staged. */
interface StatusPaths { changed: Set<string>; staged: Set<string> }

/** A delegated-commit record file that could not be read or parsed, with its own cause. */
interface UnreadableRecord { path: string; error: string }

/** The delegated-commit records that were read, and the record files that could not be. */
export interface DelegatedRecords { records: DelegatedCommit[]; unreadable: UnreadableRecord[] }

/** The delegated-commit records as read: found, possibly with unreadable files, or unreadable when they could not be listed. */
export type DelegatedRead = Exclude<Read<DelegatedRecords>, { kind: 'absent' }>

/** Whether a coordinator delegates this session's unit: the unit, no, or the parent read that failed. */
export type UnitJudgement = DelegatedUnit | { kind: 'no' } | UnreadableDelegation

/** The branch head a delegated commit recorded, and whether it was not recorded before. */
interface RecordedHead { sha: string; isNew: boolean }

// why: any unit session writes here and the coordinator reads every unit's records, so they live under the common directory; one file per change key means two writers never share a file.
const bucket = 'delegated'

/** What to read before retrying a delegated commit or parent merge that did not finish. */
export const commitCheck = 'git log -1 and git status'

/** A staging write a signal or a timeout ended: which paths it staged is unknown. */
class UncertainCommitError extends Error {}

/**
 * Judges whether a coordinator delegates this session's unit; each caller words an unreadable parent itself.
 * @param port - The engine calls.
 * @param source - Where the judgement takes each issue's native parent from.
 * @param isLiveOnly - Whether a scope whose coordinator is gone or cannot be judged delegates nothing, as for what delegation grants;
 * a guard passes false, so it holds until the scope is stopped.
 * @returns The unit, no for a coordinator, a session without a unit or one no scope delegates, or the read that failed.
 * @throws When the session cannot be read.
 */
export async function judgeDelegatedUnit(port: EnginePort, source: ParentSource, isLiveOnly = true): Promise<UnitJudgement> {
  const session = await readSession(port)
  if (!session.unit || session.role) return { kind: 'no' }
  // read site: delegated-commits.judgeDelegatedUnit
  const judged = await (isLiveOnly ? readLiveDelegation : readDelegation)(port, session.unit.issues, source)
  switch (judged.kind) {
    case 'found': return { kind: 'yes', unit: session.unit }
    case 'absent': return { kind: 'no' }
    case 'unreadable': return judged
    default: return assertNever(judged)
  }
}

/**
 * Words the refusal of a delegated tool whose delegation could not be read.
 * @param failure - The parent read that failed.
 * @param outcome - What the tool left undone, such as `nothing was committed and the work stays staged`.
 * @param tool - The tool to call again.
 * @returns The refusal.
 */
export const describeUnreadableDelegation = (failure: ReadFailure, outcome: string, tool: string): string =>
  `whether this unit is delegated could not be read (${describeReadFailure(failure)}); ${outcome}; call ${tool} again once GitHub answers, or send blocked.`

/**
 * Keys a commit by its change, which a rebase that keeps the parent's content keeps too.
 * @param port - The engine calls.
 * @param sha - The commit.
 * @returns The key, or why the change cannot be read.
 */
async function readChangeKey(port: EnginePort, sha: string): Promise<Result<string>> {
  // why: -m diffs a merge against each parent, which the user's re-signed merge keeps; a plain commit's diff is unchanged.
  const diff = await readGitText(port.processes, ['diff-tree', '-r', '--no-commit-id', '-m', sha])
  if (!diff.isOk) return diff
  // why: a run the host rejects throws, and a change that cannot be keyed is a failed read, never a crash of the slice that asked.
  const hashed = await settle(hashObject(port.processes, diff.value))
  if (!hashed.isOk) return hashed
  const run = hashed.value
  return run.exitCode === 0 && run.stdout.trim() ? succeed(run.stdout.trim()) : fail(run.stderr.trim() || `git hash-object exited ${run.exitCode}`)
}

/**
 * Reads which commits carry no signature.
 * @param port - The engine calls.
 * @param shas - The commits.
 * @returns The unsigned ones, or null when git cannot tell.
 */
async function readUnsigned(port: EnginePort, shas: string[]): Promise<string[] | null> {
  const marks = await readGitOutput(port.processes, ['log', '--no-walk', '--format=%H:%G?', ...shas])
  if (marks === null) return null
  const unsigned = new Set(marks.split('\n').filter(line => line.endsWith(':N')).map(line => line.slice(0, line.indexOf(':'))))
  return shas.filter(sha => unsigned.has(sha))
}

/**
 * Reads every delegated-commit record of the repository; a record file that cannot be read or parsed is named, never dropped.
 * @param port - The engine calls.
 * @returns The records and the unreadable files, or unreadable when the repository metadata cannot be located or the records directory
 * cannot be listed.
 */
export async function readDelegatedCommits(port: EnginePort): Promise<DelegatedRead> {
  // read site: delegated-commits.readDelegatedCommits
  const commonDir = await readCommonDir(port)
  if (commonDir.kind === 'absent') return { kind: 'unreadable', failure: { what: 'the git common directory', error: 'git did not name it', check: 'git rev-parse --git-common-dir' } }
  if (commonDir.kind === 'unreadable') return commonDir
  const common = commonDir.value
  const directory = recordsPath(common, bucket)
  const names = await settle(listRecordNames(port, directory))
  if (!names.isOk) return { kind: 'unreadable', failure: { what: `the delegated-commit records in ${directory}`, isPlural: true, error: names.error, check: directory } }
  const reads = await Promise.all(names.value.filter(name => name.endsWith('.json')).map(async name => {
    const path = recordsPath(common, bucket, name)
    const value = await readJsonFile(port.files, path).catch((error: unknown): Read<unknown> => ({ kind: 'unreadable', failure: { what: path, error: formatErrorLine(error), check: path } }))
    // why: a record removed since the listing is gone, not unreadable.
    if (value.kind === 'absent') return { path }
    if (value.kind === 'unreadable') return { path, error: value.failure.error }
    const record = parseDelegatedCommit(value.value)
    return record ? { path, record } : { path, error: 'its keys or values are not those of a delegated-commit record' }
  }))
  return { kind: 'found', value: {
    records: reads.flatMap(read => read.record ? [read.record] : []),
    unreadable: reads.flatMap(read => read.error === undefined ? [] : [{ path: read.path, error: read.error }]),
  } }
}

/**
 * Names the delegated-commit record files that could not be read, each with its cause, as one failed read.
 * @param records - The files and their causes.
 * @returns The failure.
 */
const describeUnreadableRecords = (records: UnreadableRecord[]): ReadFailure => ({ what: `${records.length} delegated-commit record(s)`, isPlural: true,
  error: records.map(record => `${record.path}: ${record.error}`).join(', '), check: records.map(record => record.path).join(' ') })

/**
 * Names the first script file a command runs through an interpreter that the repository does not track.
 * Known gaps of this accident guard: a script piped to an interpreter's stdin, an untracked file executed directly, a tracked script
 * edited to carry denied words, and a script only staged with git add, which ls-files already counts as tracked.
 * @param port - The engine calls.
 * @param command - The raw Bash command.
 * @returns The script's path, or undefined when every script it runs is tracked.
 */
async function findUntrackedScript(port: EnginePort, command: string): Promise<string | undefined> {
  const cwd = await port.readCwd()
  for (const candidates of listScriptCandidates(command)) {
    for (const candidate of candidates) {
      const path = candidate.startsWith('/') ? candidate : `${cwd}/${candidate}`
      const stat = await port.files.stat(path).catch(() => null)
      if (stat?.kind !== 'file') continue
      // why: git does not follow a symlinked directory, so a tracked script reached through one is asked about by its real path.
      if ((await runGit(port.processes, ['-C', cwd, 'ls-files', '--error-unmatch', '--', stat.realPath ?? path])).exitCode !== 0) return candidate
      break
    }
  }
  return undefined
}

/**
 * Refuses, in a delegated unit session, a Bash git commit, a heavy test run, a gh pr write or an untracked script; the closed list every session obeys is judged apart.
 * @param port - The engine calls.
 * @param command - The raw Bash command.
 * @returns The deny reason, or undefined when the command may run.
 */
export async function denyDelegatedCommand(port: EnginePort, command: string): Promise<string | undefined> {
  // read site: delegated-commits.denyDelegatedCommand
  // why: the guard runs before every Bash call, so it never reads GitHub: an issue with no recorded parent, like an unreadable session or scope, could hide a delegated unit, so the guard then applies as if it were one.
  const judged = await judgeDelegatedUnit(port, recordedParents('unreadable'), false).catch((): UnitJudgement => ({ kind: 'unreadable', failure: { what: 'the delegation records', error: 'unreadable', check: '/flow status' } }))
  if (judged.kind === 'no') return undefined
  const under = judged.kind === 'yes' ? 'Under delegation' : 'This unit may be delegated, so'
  // why: a unit that may be delegated is told which read left it unknown, as the issue sync not having recorded a parent yet.
  const doubt = judged.kind === 'unreadable' ? ` It may be delegated because ${describeReadFailure(judged.failure)}.` : ''
  const deny = (text: string): string => markForAgent(`${text}${doubt}`)
  if (await runsGitCommit(port, command)) return deny(`${under} a Bash git commit is refused before it runs: stage the work with git add, then commit it with the commit tool, `
    + 'which commits unsigned on this unit\'s branch and records it as delegated.')
  const approved = await readApprovedCommands(port)
  const heavy = findHeavyTestRun(command, approved.commands)
  // why: with the working tree's commands unknown, any command may be one of its checks, so none runs until the root reads again.
  if (!heavy && approved.unknown) return deny(`${under} this command is refused before it runs: whether it runs a Verify check cannot be told, since `
    + `${approved.unknown}. Run checks through the run and verify tools until the config reads again.`)
  if (heavy) return deny(`${under} a test run from Bash is refused before it runs (\`${heavy}\`): it would load the host outside the Verify queue `
    + 'and slow another unit\'s Verify past its timeouts. Run a targeted test through the run tool, which waits its turn in the queue, and the unit\'s own check through the verify tool.')
  const write = findUnitPrWrite(command)
  const script = write === undefined ? await findUntrackedScript(port, command) : undefined
  if (script) return deny(`${under} running an untracked script is refused before it runs (\`${script}\`): the guard cannot read a file's contents. `
    + 'Run its commands directly, or a script tracked in the repository; a commit goes through the commit tool.')
  return write === undefined ? undefined : deny(`${under} this command is refused before it runs (it names ${write}): `
    + 'a delegated unit only reads PRs; PR writes are the user\'s on their return.')
}

/**
 * Runs a git command that writes a commit, unsigned.
 * @param port - The engine calls.
 * @param command - The git arguments up to the subcommand.
 * @param rest - The arguments after it.
 * @param stdin - Optional standard input.
 * @returns The unmodified process output.
 */
export function runUnsignedGit(port: EnginePort, command: string[], rest: string[], stdin?: string): Promise<ProcessOutput> {
  // why: A delegated commit stays unsigned whatever commit.gpgsign says; the user's re-sign signs it on their return.
  return runGit(port.processes, [...command, '--no-gpg-sign', ...rest], stdin)
}

/**
 * Resolves a path as the filesystem reads it, following symlinks and `..`, even when its last part does not exist.
 * @param port - The engine calls.
 * @param path - The absolute path.
 * @returns The canonical path, or null when realpath exits without one.
 * @throws When realpath cannot run, so the commit tool answers that nothing is known to be staged rather than taking the path as outside.
 */
async function resolveRealPath(port: EnginePort, path: string): Promise<string | null> {
  const run = await executeProcess(port.processes, ['realpath', '-m', '--', path])
  return run.exitCode === 0 && run.stdout.trim() ? run.stdout.trim() : null
}

/**
 * Reads the paths a porcelain v2 status lists, and those whose change is staged.
 * @param status - The NUL-separated `status --porcelain=v2 -z` output.
 * @returns Every listed path, and the staged ones; an ignored path is not listed.
 */
function parseStatus(status: string): StatusPaths {
  const parsed: StatusPaths = { changed: new Set(), staged: new Set() }
  // why: a rename's original path is the record after it, so that record is read with the rename and never as an entry of its own.
  status.split('\0').reduce<string | null>((rename, record) => {
    const kind = rename === null ? record[0] : undefined
    // why: an ordinary entry carries eight fields before its path, a rename nine, an unmerged one ten.
    const fields = kind === '1' ? 8 : kind === '2' ? 9 : kind === 'u' ? 10 : kind === '?' ? 1 : 0
    const entry = rename ?? record
    const path = rename === null ? record.split(' ').slice(fields).join(' ') : record
    if (!fields && rename === null) return null
    parsed.changed.add(path)
    if (entry[0] === 'u' || ((entry[0] === '1' || entry[0] === '2') && entry[2] !== '.')) parsed.staged.add(path)
    return kind === '2' ? record : null
  }, null)
  return parsed
}

/**
 * Stages exactly the named paths of a delegated unit's worktree, or refuses before staging any.
 * @param port - The engine calls.
 * @param paths - The paths, absolute or relative to the worktree's top level.
 * @returns The refusal, or null once every path is staged.
 */
async function stagePaths(port: EnginePort, paths: string[]): Promise<string | null> {
  const top = await readGitOutput(port.processes, ['rev-parse', '--show-toplevel'])
  const root = top ? await resolveRealPath(port, top) : null
  const status = root ? await readWorktreeStatus(port.processes, root) : null
  if (!root || status === null) return 'git could not read this worktree or its status; nothing was staged or committed.'
  const resolved = await Promise.all(paths.map(async path => {
    // why: git status names paths from the top level, while the session's directory follows the Bash tool's cd.
    const absolute = path.startsWith('/') ? path : `${root}/${path}`
    const cut = absolute.replace(/\/+$/, '').lastIndexOf('/')
    const name = absolute.replace(/\/+$/, '').slice(cut + 1)
    // why: only the directory is resolved, so a tracked symlink is staged as the link, while `..` and a symlinked directory are judged where they really lead.
    const directory = name && name !== '.' && name !== '..' ? await resolveRealPath(port, absolute.slice(0, cut) || '/') : null
    const real = directory === null ? null : `${directory === '/' ? '' : directory}/${name}`
    return { path, relative: real?.startsWith(`${root}/`) ? real.slice(root.length + 1) : null }
  }))
  const outside = resolved.filter(entry => entry.relative === null).map(entry => `\`${entry.path}\``)
  if (outside.length) return `${outside.join(', ')} is not a file inside this unit's worktree ${root}; nothing was staged or committed.`
  const { changed, staged } = parseStatus(status)
  const unchanged = resolved.filter(entry => !changed.has(entry.relative ?? '')).map(entry => `\`${entry.path}\``)
  if (unchanged.length) return `${unchanged.join(', ')} has no change to commit; nothing was staged or committed.`
  const named = new Set(resolved.map(entry => entry.relative))
  const others = [...staged].filter(path => !named.has(path)).map(path => `\`${path}\``)
  if (others.length) return `the index already holds staged changes to ${others.join(', ')}, which paths does not name; `
    + 'nothing was staged or committed: name them in paths, or commit without paths.'
  const run = await runGit(port.processes, ['-C', root, '--literal-pathspecs', 'add', '--', ...resolved.map(entry => entry.relative ?? '')]).catch((error: unknown) => {
    throw new UncertainCommitError(`git add did not finish (${formatErrorLine(error)}), so which paths are staged is unknown and nothing was committed`)
  })
  return run.exitCode === 0 ? null : `git add failed, so some paths may be staged and nothing was committed: ${`${run.stdout}\n${run.stderr}`.trim()}`
}

/**
 * Commits the staged work of a delegated unit, unsigned, on its own branch checked out in this session's worktree, and records it as delegated.
 * Given paths, it first stages exactly those, refusing a path outside the worktree, one with no change, or another path already staged.
 * It runs in the hook process, so no Bash permission rule decides whether it runs.
 * @param port - The engine calls.
 * @param message - The commit message.
 * @param paths - The paths to stage before committing; absent, it commits what is staged.
 * @returns What was committed, or the refusal.
 */
export async function commitDelegated(port: EnginePort, message: string, paths?: string[]): Promise<Result<string>> {
  const judged = await judgeDelegatedUnit(port, freshParents(true))
  if (judged.kind === 'unreadable') return fail(describeUnreadableDelegation(judged.failure, 'nothing was committed and the work stays staged', 'commit'))
  if (judged.kind !== 'yes') return fail('only a delegated unit commits through this tool; elsewhere commits are the user\'s.')
  const unit = judged.unit
  const unapproved = await denyUnapprovedCommit(port)
  if (unapproved) return fail(unapproved)
  const elsewhere = await refuseOtherCheckout(port, unit.branch)
  if (elsewhere) return fail(elsewhere)
  const staging = paths ? await stagePaths(port, paths).catch((error: unknown) => error instanceof UncertainCommitError ? error : Promise.reject(error)) : null
  if (staging instanceof UncertainCommitError) return unknown(staging.message, commitCheck)
  if (staging) return fail(staging)
  const run = await runUnsignedGit(port, ['commit'], ['-F', '-'], message).catch((error: unknown) => formatErrorLine(error))
  // why: a commit a signal or a timeout ended may have landed before it was ended, so only the repository says whether it did.
  if (typeof run === 'string') return unknown(`git commit did not finish (${run}), so whether it committed is unknown and nothing is recorded as delegated`, commitCheck)
  if (run.exitCode !== 0) return fail(`git commit failed — stage the work with git add first: ${`${run.stdout}\n${run.stderr}`.trim()}`)
  const head = await recordHead(port, unit.branch, 'a commit')
  if (!head.isOk) return head
  return succeed(`Committed ${head.value.sha} on ${unit.branch}, unsigned and recorded as delegated; the user signs and pushes it on their return.`)
}

/**
 * Refuses a delegated unit's write unless its own branch is checked out in this session's worktree.
 * @param port - The engine calls.
 * @param branch - The unit's branch.
 * @returns The refusal, or null when the branch is checked out here.
 */
export async function refuseOtherCheckout(port: EnginePort, branch: string): Promise<string | null> {
  const head = await readHeadRef(port.processes)
  if (!head.isOk) return `git could not read which branch this worktree has checked out (${head.error}).`
  return head.value === `refs/heads/${branch}` ? null : `this worktree does not have the unit's branch ${branch} checked out.`
}

/**
 * Records the commit a delegated unit's write just made at HEAD as delegated.
 * @param port - The engine calls.
 * @param branch - The unit's branch.
 * @param made - The commit as the refusal names it, such as `a commit`.
 * @returns The commit's id and whether this write first recorded it, or a stop when it cannot be read or recorded, naming the common-directory read when that failed.
 */
export async function recordHead(port: EnginePort, branch: string, made: string): Promise<Result<RecordedHead>> {
  const sha = await readGitOutput(port.processes, ['rev-parse', 'HEAD'])
  const common = await readCommonDir(port)
  // read site: delegated-commits.recordHead
  if (common.kind === 'unreadable') return stop(`${made} was made on ${branch}; it is not recorded as delegated (${describeReadFailure(common.failure)}) — tell the user.`)
  const added = sha ? await recordDelegated(port, [sha], branch) : null
  return sha && added ? succeed({ sha, isNew: added.length > 0 }) : stop(`${made} was made on ${branch}; it is not recorded as delegated — tell the user.`)
}

/**
 * Records unsigned commits as delegated on a branch, each by its change, all of them or none; a record already in place is not written again.
 * @param port - The engine calls.
 * @param shas - The commits.
 * @param branch - The branch they were made on.
 * @returns The commits this write first recorded, or null when none can be recorded: a signed commit, an unreadable change or no repository records none.
 * @throws When the common directory is unreadable, or a record cannot be written.
 */
export async function recordDelegated(port: EnginePort, shas: string[], branch: string): Promise<string[] | null> {
  const read = await readCommonDir(port)
  // read site: delegated-commits.recordDelegated
  if (read.kind === 'unreadable') throw new Error(describeReadFailure(read.failure))
  if (read.kind === 'absent' || (await readUnsigned(port, shas))?.length !== shas.length) return null
  const common = read.value
  const records = await Promise.all(shas.map(async sha => ({ sha, key: unwrapOr(await readChangeKey(port, sha), null) })))
  if (records.some(record => record.key === null)) return null
  const added: string[] = []
  for (const { sha, key } of records) {
    const path = recordsPath(common, bucket, `${key}.json`)
    const text = JSON.stringify({ v: 1, key, sha, branch })
    if (await port.files.read(path).catch(() => null) === text) continue
    await atomicReplace(port, path, text)
    added.push(sha)
  }
  return added
}

/**
 * Tells whether a commit carries the change of a delegated-commit record, so a delegated commit keeps counting once the user re-signs it.
 * @param port - The engine calls.
 * @param sha - The commit.
 * @returns Whether a record holds its change; unreadable, naming the read, when its change or the records cannot be read, or when no
 * readable record holds it while a record file is unreadable.
 */
export async function isDelegatedChange(port: EnginePort, sha: string): Promise<Judgement> {
  const key = await readChangeKey(port, sha)
  if (!key.isOk) return { kind: 'unreadable', failure: { what: `the change of ${sha}`, error: key.error, check: `git diff-tree -r --no-commit-id -m ${sha}` } }
  const read = await readDelegatedCommits(port)
  if (read.kind === 'unreadable') return read
  if (read.value.records.some(record => record.key === key.value)) return { kind: 'yes' }
  return read.value.unreadable.length ? { kind: 'unreadable', failure: describeUnreadableRecords(read.value.unreadable) } : { kind: 'no' }
}

/**
 * Finds, after the user's re-sign, the commit that replaced a delegated commit a unit's recorded base names.
 * @param port - The engine calls.
 * @param base - The recorded base, no longer in the branch's history.
 * @param tip - The branch tip.
 * @returns The replacing commit; absent when the base was no delegated commit or no commit carries its change; unreadable when the records
 * or the commits above the base cannot be read, which never passes for a base that was no delegated commit.
 */
export async function remapDelegatedBase(port: EnginePort, base: string, tip: string): Promise<Read<string>> {
  // read site: delegated-commits.remapDelegatedBase
  const read = await readDelegatedCommits(port)
  if (read.kind === 'unreadable') return read
  // why: the base may be the commit an unreadable record holds, so searching only the readable ones could read it as no delegated commit.
  if (read.value.unreadable.length) return { kind: 'unreadable', failure: describeUnreadableRecords(read.value.unreadable) }
  const record = read.value.records.find(entry => entry.sha === base)
  if (!record) return { kind: 'absent' }
  const commits = await readGitText(port.processes, ['rev-list', tip, '--not', base])
  if (!commits.isOk) return { kind: 'unreadable', failure: { what: `the commits of ${tip} above ${base}`, isPlural: true, error: commits.error, check: `git rev-list ${tip} --not ${base}` } }
  for (const sha of commits.value.split('\n').filter(Boolean)) {
    const key = await readChangeKey(port, sha)
    if (!key.isOk) return { kind: 'unreadable', failure: { what: `the change of ${sha}`, error: key.error, check: `git diff-tree -r --no-commit-id -m ${sha}` } }
    if (key.value === record.key) return { kind: 'found', value: sha }
  }
  return { kind: 'absent' }
}

/**
 * Words whether the signatures can be verified on this machine, as the sign script decides it when it runs.
 * @param port - The engine calls.
 * @param root - A worktree of the repository, or null for the current one.
 * @returns `on`, or `off` with the reason.
 */
async function readVerifyMode(port: EnginePort, root: string | null): Promise<string> {
  const config = (key: string): Promise<string | null> => readGitOutput(port.processes, ['-C', root ?? '.', 'config', key])
  const format = await config('gpg.format') ?? 'openpgp'
  if (format === 'ssh') return await config('gpg.ssh.allowedSignersFile') ? 'on' : 'off (no allowedSignersFile)'
  if (format !== 'openpgp') return `off (gpg.format ${format})`
  const keys = await executeProcess(port.processes, ['gpg', '--list-keys']).catch(() => null)
  return keys?.exitCode === 0 && keys.stdout.trim() ? 'on' : 'off (no keyring)'
}

/**
 * Lists the commits a rev-list names.
 * @param port - The engine calls.
 * @param args - The rev-list arguments.
 * @param what - The commits, as a failure names them.
 * @returns The commits, or the failed read.
 */
async function listCommits(port: EnginePort, args: string[], what: string): Promise<string[] | ReadFailure> {
  const read = await readGitText(port.processes, ['rev-list', ...args])
  return read.isOk ? read.value.split('\n').filter(Boolean) : { what, isPlural: true, error: read.error, check: `git rev-list ${args.join(' ')}` }
}

/**
 * Reads which commits carry no signature, as a failed read when git cannot tell.
 * @param port - The engine calls.
 * @param shas - The commits.
 * @param branch - The branch they are read for.
 * @returns The unsigned ones, or the failed read.
 */
async function listUnsigned(port: EnginePort, shas: string[], branch: string): Promise<string[] | ReadFailure> {
  const unsigned = await readUnsigned(port, shas)
  return unsigned ?? { what: `the signatures of ${branch}'s commits`, isPlural: true, error: 'git log could not read them', check: `git log --no-walk --format=%H:%G? ${shas.join(' ')}` }
}

/**
 * Reads the branch a branch was cut from, as a failed read when its reflog or the named branch cannot be read.
 * @param port - The engine calls.
 * @param branch - The branch.
 * @param base - The default branch, which is never a parent.
 * @returns The parent, null when the reflog proves none, or the failed read.
 */
async function readParent(port: EnginePort, branch: string, base: string): Promise<string | null | ReadFailure> {
  const parent = await readParentBranch(port.processes, branch, base)
  return parent.isOk ? parent.value : { what: `the parent branch of ${branch}`, error: parent.error, check: `git reflog refs/heads/${branch}` }
}

/**
 * Tells a failed read from the value a signing read gives.
 * @param value - The value or the failure.
 * @returns Whether it is the failure.
 */
const isFailure = (value: unknown): value is ReadFailure => typeof value === 'object' && value !== null && !Array.isArray(value) && 'check' in value

/**
 * Reads the facts of one chain: its commits above the default branch, how many are unsigned and which children have commits outside the head.
 * @param port - The engine calls.
 * @param head - The chain's head.
 * @param children - The branches merged into the head.
 * @param defaultRef - The default branch's ref.
 * @returns The chain, or the first read that failed, which never passes for no commit or no stray.
 */
async function readChain(port: EnginePort, head: SigningBranch, children: SigningBranch[], defaultRef: string): Promise<SigningChain | ReadFailure> {
  const shas = await listCommits(port, [`refs/heads/${head.branch}`, '--not', defaultRef], `the commits of ${head.branch} above ${defaultRef}`)
  if (isFailure(shas)) return shas
  const extras = await Promise.all(children.map(async child => ({ branch: child.branch,
    commits: await listCommits(port, [`refs/heads/${child.branch}`, '--not', `refs/heads/${head.branch}`], `the commits of ${child.branch} outside ${head.branch}`) })))
  const failed = extras.map(extra => extra.commits).find(isFailure)
  if (failed) return failed
  const strays = extras.flatMap(extra => isFailure(extra.commits) || !extra.commits.length ? [] : [{ branch: extra.branch, commits: extra.commits.map(sha => sha.slice(0, 7)) }])
  const unsigned = await listUnsigned(port, shas, head.branch)
  if (isFailure(unsigned)) return unsigned
  return { branch: head.branch, root: head.root, commits: shas.length, unsigned: unsigned.length, children: children.map(child => child.branch), strays }
}

/**
 * Plans the signing of every branch still holding unsigned delegated commits and writes the sign script under the records; while any
 * record file cannot be read, it plans nothing and writes no script, and names the files.
 * @param port - The engine calls.
 * @returns The plan; no plan with the unreadable record files; absent when nothing is left to sign; unreadable when the repository,
 * the worktrees, the records, the default branch's ref, a parent branch, a branch's history, a chain's commits, the signatures or a
 * merge cannot be read.
 */
async function readSigningReturn(port: EnginePort): Promise<Read<SigningReturn>> {
  // read site: delegated-commits.readSigningReturn
  const unreadable = (failure: ReadFailure): Read<SigningReturn> => ({ kind: 'unreadable', failure })
  const state = await readGitState(port.processes, await port.readPluginRoot())
  if (state.kind === 'unreadable') return state
  // why: outside a repository nothing was committed under delegation here, so nothing is left to sign.
  if (state.kind === 'absent') return { kind: 'absent' }
  const git = state.value
  const worktrees = await listWorktrees(port.processes)
  if (!worktrees.isOk) return unreadable({ what: 'the worktree list', error: worktrees.error, check: 'git worktree list --porcelain' })
  const commonDir = await readCommonDir(port)
  if (commonDir.kind === 'absent') return unreadable({ what: 'the git common directory', error: 'git did not name it', check: 'git rev-parse --git-common-dir' })
  if (commonDir.kind === 'unreadable') return commonDir
  const common = commonDir.value
  const read = await readDelegatedCommits(port)
  if (read.kind === 'unreadable') return read
  const { records, unreadable: unreadableRecords } = read.value
  // why: the sign script re-creates every commit above the base, and which of them an unreadable record holds cannot be known, so no chain is proven safe to sign.
  if (unreadableRecords.length) return { kind: 'found', value: { plan: null, unreadable: unreadableRecords.map(record => record.path) } }
  const ref = await readDefaultRef(port.processes, git.base)
  if (ref.kind === 'unreadable') return ref
  // why: with neither origin's copy nor the local branch proven to exist, the local name is the base git would resolve.
  const defaultRef = ref.kind === 'found' ? ref.value : `refs/heads/${git.base}`
  const recorded = new Set(records.map(record => record.sha))
  const named = [...new Set(records.map(record => record.branch))]
  // why: A parent that merged a child, even by fast-forward, carries the child's unsigned commits without a record of its own.
  const parents = await Promise.all(named.map(async branch => [branch, await readParent(port, branch, git.base)] as const))
  const parentFailure = parents.map(([, parent]) => parent).find(isFailure)
  if (parentFailure) return unreadable(parentFailure)
  const parentOf = new Map(parents.flatMap(([branch, parent]) => isFailure(parent) ? [] : [[branch, parent] as const]))
  const pending = await Promise.all([...new Set([...named, ...[...parentOf.values()].filter(parent => parent !== null)])].map(async branch => {
    const history = await listCommits(port, [`refs/heads/${branch}`, '--not', defaultRef], `the history of ${branch} above ${defaultRef}`)
    if (isFailure(history)) return history
    const held = history.filter(sha => recorded.has(sha))
    const unsigned = held.length ? await listUnsigned(port, held, branch) : []
    if (isFailure(unsigned)) return unsigned
    return unsigned.length ? { branch, root: worktrees.value.find(wt => wt.branch === `refs/heads/${branch}`)?.root ?? null } : null
  }))
  const pendingFailure = pending.find(isFailure)
  if (pendingFailure) return unreadable(pendingFailure)
  const signing = pending.flatMap(entry => entry === null || isFailure(entry) ? [] : [entry])
  const names = signing.map(entry => entry.branch)
  const branches = await Promise.all(signing.map(async (entry): Promise<SigningBranch | ReadFailure> => {
    const parent = parentOf.has(entry.branch) ? parentOf.get(entry.branch) : await readParent(port, entry.branch, git.base)
    if (isFailure(parent)) return parent
    if (!parent || !names.includes(parent)) return { ...entry, parent: null, isMerged: false }
    const merged = await judgeAncestry(port.processes, entry.branch, parent)
    return merged.kind === 'unreadable' ? merged.failure : { ...entry, parent, isMerged: merged.kind === 'yes' }
  }))
  const branchFailure = branches.find(isFailure)
  if (branchFailure) return unreadable(branchFailure)
  const chains = await Promise.all(groupChains(branches.flatMap(branch => isFailure(branch) ? [] : [branch])).map(({ head, children }) => readChain(port, head, children, defaultRef)))
  const chainFailure = chains.find(isFailure)
  if (chainFailure) return unreadable(chainFailure)
  const chainsRead = chains.flatMap(chain => isFailure(chain) ? [] : [chain])
  if (!chainsRead.length) return { kind: 'absent' }
  const path = recordsPath(common, 'sign', nameSignScript(chainsRead.map(chain => chain.branch)))
  // why: The script is rewritten on every summary, so what the user reviews is what the summary counted.
  await executeProcess(port.processes, ['mkdir', '-p', '--', recordsPath(common, 'sign')])
  await atomicReplace(port, path, composeSignScript(chainsRead, git.base))
  const plan = { base: git.base, verify: await readVerifyMode(port, chainsRead[0]?.root ?? null), path, chains: chainsRead }
  return { kind: 'found', value: { plan, unreadable: [] } }
}

/**
 * Reads the signing return for the user's reply, where a read that throws is unreadable, never nothing to sign.
 * @param port - The engine calls.
 * @returns The signing return as read.
 */
export async function readSigning(port: EnginePort): Promise<Read<SigningReturn>> {
  const read = await settle(readSigningReturn(port))
  return read.isOk ? read.value : { kind: 'unreadable', failure: { what: 'the signing plan', error: read.error, check: '/flow status' } }
}

/**
 * Tells whether a GitHub ruleset on the default branch requires signed commits, so an unsigned push would be refused.
 * @param port - The engine calls.
 * @returns Yes when pushes are guarded, no when they are not or outside a repository, or the git or GitHub read that failed.
 */
export async function readPushGuard(port: EnginePort): Promise<Judgement> {
  const git = await readGit(port)
  // read site: delegated-commits.readPushGuard
  if (git.kind !== 'found') return git.kind === 'absent' ? { kind: 'no' } : git
  const base = git.value.base
  const rulesets = await readBranchRulesets(port.processes, base)
  if (!rulesets.isOk) return { kind: 'unreadable', failure: { what: `the rulesets of ${base}`, isPlural: true, error: rulesets.error, check: `gh api repos/{owner}/{repo}/rules/branches/${base}` } }
  return { kind: rulesets.value.some(ruleset => ruleset.types.includes('required_signatures')) ? 'yes' : 'no' }
}
