import { executeProcess, hasExitedZero, runProcess } from './process'
import { removeFile } from './files'
import { describeReadFailure } from '../domain/read-direction'
import { matchJudgement } from './read'
import type { Judgement, Read, ReadFailure } from './read'
import type { ProcessOutput, ProcessPort, ProcessResult } from './process'
import { fail, succeed } from './result'
import type { Result } from './result'

/** The checkout branch, HEAD, default branch and upstream state. */
export interface GitState { root: string; branch: string; head: string; base: string; isUpToDate: boolean }

/**
 * Describes a checkout listed by git, retaining full branch refs and detached HEADs; a prunable one's directory is gone, and a locked one
 * carries its lock reason.
 */
export interface Worktree { root: string; head: string; branch: string; isPrunable: boolean; lockReason?: string }

/** Where a branch was proven cut from: the default branch, a local branch, or nothing its reflog proves. */
export type Origin = { kind: 'default' } | { kind: 'branch'; branch: string } | { kind: 'unproven' }

/** A reflog entry: when it was written, in epoch seconds, the commit the ref then pointed to, and its subject. */
interface ReflogEntry { at: number; commit: string; subject: string }

/** A ref git listed: the object it names, and the ref it points to when it is symbolic, else empty. */
export interface ExactRef { object: string; symref: string }

/** A read that answered or failed, with no absence of its own to prove. */
type Answer<T> = Exclude<Read<T>, { kind: 'absent' }>

/** What the mod's discovery walk proved once git failed: no repository, with the walk's stop, or why it proved nothing. */
export type Discovery = { kind: 'absent'; stop: string } | { kind: 'failed'; gitError: string; reason: string }

/** The script that proves no repository is around the working directory, shipped with the mod. */
const discoveryScript = 'git-discovery.pl'

/** The remote's symbolic default ref, the first default-branch candidate. */
const originHead = 'refs/remotes/origin/HEAD'

/** The refs tried, in order, for the default branch. */
const baseCandidates = [originHead, 'refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/heads/main', 'refs/heads/master']

/** The listing format of an exact-ref read: name, object and symbolic target, which git leaves empty for a plain ref. */
const exactRefFormat = '--format=%(refname) %(objectname) %(symref)'

/** The tree git writes from an empty index, by repository object format. */
const emptyTrees = new Map([
  ['sha1', '4b825dc642cb6eb9a060e54bf8d69288fbee4904'],
  ['sha256', '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321'],
])

/**
 * Prevents read-only git probes from taking optional repository locks.
 * @param args - The git subcommand and arguments.
 * @returns The git invocation with optional locks disabled.
 */
function gitArgv(args: string[]): string[] {
  return ['git', '--no-optional-locks', ...args]
}

/**
 * Runs the mod's discovery walk after a failed git read, which alone proves "outside a repository": git answers that case and a
 * broken repository with the same exit and words.
 * @param processes - The engine's process runner.
 * @param pluginRoot - The mod's install directory, which holds `scripts/git-discovery.pl`.
 * @param failed - git's failed answer.
 * @returns Absent only on the walk's exact `absent <stop>` line with exit 0 and nothing on stderr; failed otherwise, naming git's first stderr line and the walk's answer.
 */
export async function discoverRepository(processes: ProcessPort, pluginRoot: string, failed: ProcessOutput): Promise<Discovery> {
  const gitError = failed.stderr.trim().split('\n')[0] || `git exited ${failed.exitCode}`
  const walk = await runProcess(processes, ['perl', `${pluginRoot}/scripts/${discoveryScript}`])
  const stop = walk.isOk && walk.value.exitCode === 0 && !walk.value.stderr ? /^absent (root|ceiling|mount)\n?$/.exec(walk.value.stdout)?.[1] : undefined
  if (stop) return { kind: 'absent', stop }
  const reason = !walk.isOk ? walk.error
    : walk.value.exitCode !== 0 ? `${discoveryScript} exited ${walk.value.exitCode}${walk.value.stderr.trim() ? `: ${walk.value.stderr.trim().split('\n')[0]}` : ''}`
      : [walk.value.stdout.trim(), walk.value.stderr.trim()].filter(Boolean).join(' / ') || `${discoveryScript} printed nothing`
  return { kind: 'failed', gitError, reason }
}

/**
 * Reads the repository root, proving "outside a repository" with the mod's discovery walk once git failed.
 *
 * @param processes - The engine's process runner.
 * @param pluginRoot - The mod's install directory, which holds `scripts/git-discovery.pl`.
 * @returns The root, null when the walk proves no repository is there, or a failure naming git's error and the walk's reason.
 */
export async function readRoot(processes: ProcessPort, pluginRoot: string): Promise<Result<string | null>> {
  const run = await runProcess(processes, gitArgv(['rev-parse', '--show-toplevel']))
  if (!run.isOk) return run
  if (run.value.exitCode === 0) return succeed(run.value.stdout.trim())
  const discovery = await discoverRepository(processes, pluginRoot, run.value)
  return discovery.kind === 'absent' ? succeed(null) : fail(`${discovery.gitError}; the discovery walk answered: ${discovery.reason}`)
}

/**
 * Tells whether the checkout is a linked worktree: its own git directory is not the common one, whatever symlinks or bare layout the paths take.
 * @param processes - The engine's process runner.
 * @returns True in a linked worktree; false in the main checkout, outside a repository or when git cannot run.
 */
export async function isLinkedWorktree(processes: ProcessPort): Promise<boolean> {
  const run = await runProcess(processes, gitArgv(['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir']))
  const [own, common] = run.isOk && run.value.exitCode === 0 ? run.value.stdout.trim().split('\n') : []
  return !!own && !!common && own !== common
}

/**
 * Names a failed repository-root read with the command that verifies it.
 * @param error - Why the root read failed.
 * @returns The failure.
 */
export const rootFailure = (error: string): ReadFailure => ({ what: 'the repository root', error, check: 'git rev-parse --show-toplevel' })

/**
 * Fails a read with what it read and the command that verifies it.
 * @param what - The fact read.
 * @param args - The git arguments that verify it.
 * @param error - Why the read failed.
 * @returns The unreadable read.
 */
const failRead = (what: string, args: string[], error: string): Answer<never> =>
  ({ kind: 'unreadable', failure: { what, error, check: ['git', ...args].join(' ') } })

/**
 * Runs a git read that answers only on exit 0 with nothing on stderr: a non-zero exit, a signal,
 * a timeout or any warning is a failure carrying git's first stderr line, or else the exit.
 * @param processes - The engine's process runner.
 * @param args - The git arguments.
 * @param what - The fact read, which a failure names.
 * @returns The untrimmed stdout, or the failure.
 */
async function readStrict(processes: ProcessPort, args: string[], what: string): Promise<Answer<string>> {
  const run = await runProcess(processes, gitArgv(args))
  if (!run.isOk) return failRead(what, args, run.error)
  const { exitCode, stdout, stderr } = run.value
  if (exitCode === 0 && !stderr) return { kind: 'found', value: stdout }
  return failRead(what, args, stderr.trim().split('\n')[0] || `git exited ${exitCode}`)
}

/**
 * Reads one exact ref through git's listing, which never expands a name: a tag or a longer ref is never taken for it.
 * @param processes - The engine's process runner.
 * @param ref - The full ref name.
 * @returns The ref's object and symbolic target; absent when git lists no such ref, a dangling symbolic one included; unreadable on
 * any other answer, a warning beside a listed ref included.
 */
export async function readExactRef(processes: ProcessPort, ref: string): Promise<Read<ExactRef>> {
  const args = ['for-each-ref', exactRefFormat, ref]
  const listed = await readStrict(processes, args, `the ref ${ref}`)
  if (listed.kind === 'unreadable') return listed
  const lines = listed.value.split('\n').filter(Boolean)
  const fields = lines.map(line => line.split(' '))
  const malformed = lines.find((_, index) => fields[index]?.length !== 3 || !fields[index]?.[0] || !fields[index]?.[1])
  if (malformed !== undefined) return failRead(`the ref ${ref}`, args, `git listed an unexpected line: ${malformed}`)
  // why: a pattern also matches the refs below it (refs/heads/x lists refs/heads/x/y), so only the line naming the ref itself is it.
  const exact = fields.find(([name]) => name === ref)
  return exact ? { kind: 'found', value: { object: exact[1] ?? '', symref: exact[2] ?? '' } } : { kind: 'absent' }
}

/**
 * Renames a failed read to the fact its caller reads.
 * @param read - The failed read.
 * @param what - The caller's fact.
 * @returns The same failure, naming that fact.
 */
const renameFailure = (read: Extract<Read<unknown>, { kind: 'unreadable' }>, what: string): Answer<never> =>
  ({ kind: 'unreadable', failure: { ...read.failure, what } })

/**
 * Reads the checkout's branch: its name, which an unborn branch has too, or `HEAD` for a detached HEAD, which only
 * `rev-parse --symbolic-full-name HEAD` printing `HEAD` proves.
 * @param processes - The engine's process runner.
 * @returns The branch, or the failure of `git symbolic-ref -q HEAD`, or of the fallback when symbolic-ref exited 1 silently.
 */
async function readCheckoutBranch(processes: ProcessPort): Promise<Answer<string>> {
  const what = 'the checkout branch'
  const args = ['symbolic-ref', '-q', 'HEAD']
  const symbolic = await readStrict(processes, args, what)
  const named = symbolic.kind === 'found' ? symbolic.value.match(/^refs\/heads\/(\S+)\n?$/)?.[1] : undefined
  if (named) return { kind: 'found', value: named }
  const full = await readStrict(processes, ['rev-parse', '--symbolic-full-name', 'HEAD'], what)
  if (full.kind === 'found' && full.value === 'HEAD\n') return { kind: 'found', value: 'HEAD' }
  // why: a silent exit 1 is symbolic-ref's own answer for a detached HEAD, so only the fallback could decide, and its failure is the state's.
  if (full.kind === 'unreadable' && symbolic.kind === 'unreadable' && symbolic.failure.error === 'git exited 1') return full
  return symbolic.kind === 'unreadable' ? symbolic : failRead(what, args, `git printed ${JSON.stringify(symbolic.value)}`)
}

/**
 * Reads the commit HEAD names: the branch's object, empty for an unborn branch, or a detached HEAD's commit.
 * @param processes - The engine's process runner.
 * @param branch - The checkout's branch, `HEAD` when detached.
 * @returns The commit, or the failed read.
 */
async function readCheckoutHead(processes: ProcessPort, branch: string): Promise<Answer<string>> {
  if (branch !== 'HEAD') {
    const read = await readExactRef(processes, `refs/heads/${branch}`)
    return read.kind === 'unreadable' ? renameFailure(read, 'HEAD') : { kind: 'found', value: read.kind === 'found' ? read.value.object : '' }
  }
  const args = ['rev-parse', '--verify', '-q', 'HEAD']
  const read = await readStrict(processes, args, 'HEAD')
  if (read.kind === 'unreadable') return read
  const id = read.value.trim()
  return /^\S+$/.test(id) ? { kind: 'found', value: id } : failRead('HEAD', args, `git printed ${JSON.stringify(read.value)}`)
}

/**
 * Reads the remote's default ref: the branch `refs/remotes/origin/HEAD` points to when that branch exists. When symbolic-ref
 * names no target, the listing must prove there is no symbolic origin/HEAD, so a killed symbolic-ref never passes for its absence.
 * @param processes - The engine's process runner.
 * @returns The target ref; absent when origin/HEAD is absent, plain or dangling; or the failed read.
 */
async function readOriginHead(processes: ProcessPort): Promise<Read<string>> {
  const args = ['symbolic-ref', '-q', originHead]
  const symbolic = await readStrict(processes, args, originHead)
  const target = symbolic.kind === 'found' ? symbolic.value.match(/^(refs\/\S+)\n?$/)?.[1] : undefined
  if (target) {
    const read = await readExactRef(processes, target)
    return read.kind === 'found' ? { kind: 'found', value: target } : read
  }
  const listed = await readExactRef(processes, originHead)
  if (listed.kind === 'unreadable') return listed
  if (listed.kind === 'absent' || !listed.value.symref) return { kind: 'absent' }
  return symbolic.kind === 'unreadable' ? symbolic : failRead(originHead, args, `git printed ${JSON.stringify(symbolic.value)}`)
}

/**
 * Reads the default branch: the first candidate git lists, `main` when every candidate is proven absent.
 * @param processes - The engine's process runner.
 * @returns The branch name, or the failed candidate read.
 */
export async function readBaseBranch(processes: ProcessPort): Promise<Answer<string>> {
  for (const candidate of baseCandidates) {
    const read: Read<string> = candidate === originHead ? await readOriginHead(processes)
      : await readExactRef(processes, candidate).then(listed => listed.kind === 'found' ? { kind: 'found', value: candidate } : listed)
    if (read.kind === 'unreadable') return renameFailure(read, `the default-branch candidate ${candidate}`)
    if (read.kind === 'found') return { kind: 'found', value: read.value.replace(/^refs\/(?:remotes\/origin|heads)\//, '') }
  }
  return { kind: 'found', value: 'main' }
}

/**
 * Reads whether a branch is level with its upstream; no upstream and a gone one are proven by git's listing, so false there is a fact.
 * @param processes - The engine's process runner.
 * @param branch - The checkout's branch, which has a commit.
 * @returns Whether the branch has an upstream holding its tip, or the failed read.
 */
async function readIsUpToDate(processes: ProcessPort, branch: string): Promise<Answer<boolean>> {
  const what = `the upstream of ${branch}`
  const ref = `refs/heads/${branch}`
  const args = ['for-each-ref', '--format=%(refname) %(upstream)', ref]
  const listed = await readStrict(processes, args, what)
  if (listed.kind === 'unreadable') return listed
  const line = listed.value.split('\n').map(text => text.split(' ')).find(([name]) => name === ref)
  if (line?.length !== 2) return failRead(what, args, `git listed no line for ${ref}`)
  const upstream = line[1] ?? ''
  if (!upstream) return { kind: 'found', value: false }
  const read = await readExactRef(processes, upstream)
  if (read.kind === 'unreadable') return renameFailure(read, what)
  if (read.kind === 'absent') return { kind: 'found', value: false }
  const countArgs = ['rev-list', '--count', `${read.value.object}..HEAD`]
  const count = await readStrict(processes, countArgs, what)
  if (count.kind === 'unreadable') return count
  return /^\d+\n?$/.test(count.value) ? { kind: 'found', value: Number(count.value) === 0 } : failRead(what, countArgs, `git printed ${JSON.stringify(count.value)}`)
}

/**
 * Reads the checkout: its root, branch, HEAD, default branch, and whether it is level with its upstream. Each field is read so that
 * git's own answer of absence is told from a read that failed, and the first failure, in that order, is the state's.
 *
 * @param processes - The engine's process runner.
 * @param pluginRoot - The mod's install directory, for the discovery walk.
 * @returns The checkout; absent outside a repository; unreadable with the first read that failed.
 */
export async function readGitState(processes: ProcessPort, pluginRoot: string): Promise<Read<GitState>> {
  const root = await readRoot(processes, pluginRoot)
  if (!root.isOk) return { kind: 'unreadable', failure: rootFailure(root.error) }
  if (root.value === null) return { kind: 'absent' }
  const branch = await readCheckoutBranch(processes)
  if (branch.kind === 'unreadable') return branch
  const head = await readCheckoutHead(processes, branch.value)
  if (head.kind === 'unreadable') return head
  const base = await readBaseBranch(processes)
  if (base.kind === 'unreadable') return base
  const isUpToDate: Answer<boolean> = branch.value !== 'HEAD' && head.value ? await readIsUpToDate(processes, branch.value) : { kind: 'found', value: false }
  if (isUpToDate.kind === 'unreadable') return isUpToDate
  return { kind: 'found', value: { root: root.value, branch: branch.value, head: head.value, base: base.value, isUpToDate: isUpToDate.value } }
}

/**
 * Reads the branch ref the worktree's HEAD names, telling a detached HEAD from a read git could not make.
 * @param processes - The process runner.
 * @returns The ref, such as `refs/heads/main`, null for a detached HEAD, or why git could not read it.
 */
export async function readHeadRef(processes: ProcessPort): Promise<Result<string | null>> {
  const run = await runProcess(processes, gitArgv(['symbolic-ref', '-q', 'HEAD']))
  if (!run.isOk) return run
  // why: symbolic-ref -q exits 1 with no output for a detached HEAD; any other failure is a read git could not make.
  if (run.value.exitCode > 1) return fail(run.value.stderr.trim() || `git exited ${run.value.exitCode}`)
  return succeed(run.value.exitCode === 0 ? run.value.stdout.trim() : null)
}

/**
 * Reads a git fact only when the command succeeds.
 * @param processes - The process runner.
 * @param args - The git arguments.
 * @returns The trimmed output, or null on failure.
 */
export async function readGitOutput(processes: ProcessPort, args: string[]): Promise<string | null> {
  const run = hasExitedZero(await runProcess(processes, gitArgv(args)))
  return run.isOk ? run.value.stdout.trim() : null
}

/**
 * Lists the paths a merge of two commits would leave conflicted, without touching any worktree or index.
 * @param processes - The process runner.
 * @param ours - The commit merged into.
 * @param theirs - The commit merged.
 * @returns The conflicted paths, empty for a clean merge, or null when git exits otherwise.
 * @throws When git could not run, was ended by a signal or timed out: the merge's state is then unknown, never clean or conflicted.
 */
export async function readMergeConflicts(processes: ProcessPort, ours: string, theirs: string): Promise<string[] | null> {
  // why: merge-tree exits 1 on a conflict, printing the merged tree's id and then one conflicted path per line.
  const run = await runGit(processes, ['merge-tree', '--write-tree', '--name-only', '--no-messages', ours, theirs])
  if (run.exitCode !== 0 && run.exitCode !== 1) return null
  return run.exitCode === 0 ? [] : [...new Set(run.stdout.split('\n').slice(1).filter(Boolean))]
}

/**
 * Judges whether a commit is in another's history, telling git's own "no" from a read git could not make.
 * @param processes - The process runner.
 * @param base - The possible ancestor.
 * @param tip - The descendant.
 * @returns yes, no, or unreadable with the failed read.
 */
export async function judgeAncestry(processes: ProcessPort, base: string, tip: string): Promise<Judgement> {
  const args = ['merge-base', '--is-ancestor', base, tip]
  const run = await runProcess(processes, gitArgv(args))
  // why: merge-base --is-ancestor documents exit 1 as "not an ancestor"; any other failure, a timeout included, answers nothing.
  if (run.isOk && run.value.exitCode === 0) return { kind: 'yes' }
  if (run.isOk && run.value.exitCode === 1) return { kind: 'no' }
  const error = run.isOk ? run.value.stderr.trim() || `git exited ${run.value.exitCode}` : run.error
  return { kind: 'unreadable', failure: { what: `whether ${base} is in ${tip}'s history`, error, check: ['git', ...args].join(' ') } }
}

/**
 * Tells whether git answers that the repository holds no object by this id; any other answer, or none, is not proof of absence.
 * @param processes - The process runner.
 * @param sha - The object id.
 * @returns Whether git answered `<sha> missing`.
 */
export async function isObjectMissing(processes: ProcessPort, sha: string): Promise<boolean> {
  const probe = await runProcess(processes, gitArgv(['cat-file', '--batch-check']), undefined, { stdin: `${sha}\n` })
  return probe.isOk && probe.value.exitCode === 0 && probe.value.stdout.trim() === `${sha} missing`
}

/**
 * Judges whether any merged pull request's head is in a commit's history; only git's `missing` answer in a complete repository proves
 * an unreadable head absent, so never delivered.
 * @param processes - The process runner.
 * @param heads - The merged PRs' head commits, as GitHub names them.
 * @param tip - The branch tip.
 * @returns Whether one is delivered, or why a head is no commit id or its delivery cannot be told.
 */
export async function judgeDelivered(processes: ProcessPort, heads: string[], tip: string): Promise<Result<boolean>> {
  const malformed = heads.find(sha => !/^[0-9a-f]{40}$/.test(sha))
  if (malformed !== undefined) return fail(`a merged pull request's head ${JSON.stringify(malformed)} is not a commit id`)
  const judged = await Promise.all(heads.map(async head => {
    const ancestry = await judgeAncestry(processes, head, tip)
    if (ancestry.kind !== 'unreadable') return succeed(ancestry.kind === 'yes')
    if (!await isObjectMissing(processes, head)) return fail(describeReadFailure(ancestry.failure))
    // why: a complete repository holds every commit HEAD reaches, but a shallow one may lack a commit beyond its boundary.
    const shallow = await runProcess(processes, gitArgv(['rev-parse', '--is-shallow-repository']))
    const answer = shallow.isOk && shallow.value.exitCode === 0 ? shallow.value.stdout.trim() : null
    if (answer === 'false') return succeed(false)
    if (answer === 'true') return fail(`the merged pull request's head ${head} is not in this repository, which is shallow, so it may lie beyond the shallow boundary; check git fetch origin ${head}`)
    const error = !shallow.isOk ? shallow.error : shallow.value.exitCode === 0 ? `git printed ${JSON.stringify(shallow.value.stdout.trim())}` : shallow.value.stderr.trim() || `git exited ${shallow.value.exitCode}`
    return fail(describeReadFailure({ what: 'whether this repository is shallow', error, check: 'git rev-parse --is-shallow-repository' }))
  }))
  const failed = judged.find(judgement => !judgement.isOk)
  return failed ?? succeed(judged.some(judgement => judgement.isOk && judgement.value))
}

/**
 * Judges whether a ref exists, telling git's own "no such ref" from a read git could not make.
 * @param processes - The process runner.
 * @param ref - The full ref name.
 * @returns yes, no, or unreadable with the failed read.
 */
export async function judgeRefPresence(processes: ProcessPort, ref: string): Promise<Judgement> {
  const args = ['rev-parse', '--verify', '--quiet', ref]
  const run = await runProcess(processes, gitArgv(args))
  // why: rev-parse --verify --quiet exits 1 with no output for a ref that does not exist.
  if (run.isOk && run.value.exitCode === 0) return { kind: 'yes' }
  if (run.isOk && run.value.exitCode === 1) return { kind: 'no' }
  const error = run.isOk ? run.value.stderr.trim() || `git exited ${run.value.exitCode}` : run.error
  return { kind: 'unreadable', failure: { what: `whether ${ref} exists`, error, check: ['git', ...args].join(' ') } }
}

/**
 * Tests ancestry, throwing when git cannot answer, so an unread history never passes for a no.
 * @param processes - The process runner.
 * @param base - The possible ancestor.
 * @param tip - The descendant.
 * @returns Whether base is reachable from tip.
 * @throws When git cannot tell, naming the read and its check.
 */
export async function isAncestor(processes: ProcessPort, base: string, tip: string): Promise<boolean> {
  return matchJudgement(await judgeAncestry(processes, base, tip), { yes: () => true, no: () => false, unreadable: failure => { throw new Error(describeReadFailure(failure)) } })
}

/**
 * Stages tracked and untracked content in a temporary index, copying the existing index when present and excluding ignored files.
 * @param processes - The process runner.
 * @param root - The worktree holding the branch.
 * @param temporary - The unique temporary index path under the common metadata directory.
 * @returns The content tree, or null if any command fails or the temporary index vanished during the capture.
 */
export async function readContentTree(processes: ProcessPort, root: string, temporary: string): Promise<string | null> {
  const captured = await captureContentTree(processes, root, temporary)
  return captured.isOk ? captured.value : null
}

/**
 * Stages tracked and untracked content in a temporary index, as readContentTree does, naming why a capture failed.
 * @param processes - The process runner.
 * @param root - The worktree holding the branch.
 * @param temporary - The unique temporary index path under the common metadata directory.
 * @returns The content tree, or the failing step's error.
 */
export async function captureContentTree(processes: ProcessPort, root: string, temporary: string): Promise<Result<string>> {
  const paths = hasExitedZero(await runProcess(processes, gitArgv(['-C', root, 'rev-parse', '--path-format=absolute', '--git-path', 'index', '--show-object-format'])))
  if (!paths.isOk) return paths
  const [index, format] = paths.value.stdout.trim().split('\n')
  if (!index) return fail(`git names no index for ${root}`)
  const stamp = `${temporary}.stamp`
  const live = `${temporary}.live`
  try {
    const directory = temporary.slice(0, temporary.lastIndexOf('/'))
    const made = hasExitedZero(await runProcess(processes, ['mkdir', '-p', '--', directory]))
    if (!made.isOk) return made
    // why: git rechecks by content an entry written in the index's own mtime second, so a copy with a later mtime would trust stale stat data; stamping before copying means an index swapped in between can only leave the copy older, rechecking more. The copy and stamp may thus be days old, so the fresh live marker, touched first, keeps another chat's sweep off the running capture.
    const copied = hasExitedZero(await runProcess(processes, ['sh', '-c', 'touch -- "$4" && if [ -e "$1" ]; then touch -r "$1" "$3" && cp -- "$1" "$2" && touch -r "$3" "$2"; fi', 'copy-index', index, temporary, stamp, live]))
    if (!copied.isOk) return copied
    const command = ['env', `GIT_INDEX_FILE=${temporary}`, ...gitArgv(['-c', 'core.splitIndex=false', '-C', root])]
    const added = hasExitedZero(await runProcess(processes, [...command, 'add', '-A']))
    if (!added.isOk) return added
    const tree = hasExitedZero(await runProcess(processes, [...command, 'write-tree']))
    if (!tree.isOk) return tree
    const content = tree.value.stdout.trim()
    if (content !== emptyTrees.get(format ?? '')) return succeed(content)
    // why: git reads an index deleted under it as empty and recreates it, so the empty tree of a worktree holding files is the only trace of that deletion.
    const listed = hasExitedZero(await runProcess(processes, gitArgv(['-C', root, 'ls-files', '-z', '-t', '--cached', '--deleted', '--others', '--exclude-standard'])))
    if (!listed.isOk) return listed
    // why: --deleted lists each tracked file missing from the worktree a second time, so files are present only when entries outnumber twice the deletions.
    const entries = listed.value.stdout.split('\0').filter(Boolean)
    return entries.length > 2 * entries.filter(entry => entry.startsWith('R ')).length ? fail('its index was deleted while it was read') : succeed(content)
  } finally {
    await removeFile(processes, temporary, `${temporary}.lock`, stamp, live)
  }
}

/**
 * Tells whether a tree holds a path, from a listing git completed, so absence is never inferred from a failed read.
 * @param processes - The process runner.
 * @param tree - The tree or commit.
 * @param path - The path from the tree's root.
 * @returns Whether the path is in the tree, or the listing's error.
 */
export async function hasTreePath(processes: ProcessPort, tree: string, path: string): Promise<Result<boolean>> {
  const listed = hasExitedZero(await runProcess(processes, gitArgv(['ls-tree', '--name-only', tree, '--', path])), `git ls-tree exited non-zero on ${tree}`)
  return listed.isOk ? succeed(listed.value.stdout.split('\n').includes(path)) : listed
}

/**
 * Tells whether git lists a worktree at a path, from a listing git completed.
 * @param processes - The process runner.
 * @param path - The worktree's path.
 * @returns Whether it is listed, or the listing's error.
 */
export async function isWorktreeListed(processes: ProcessPort, path: string): Promise<Result<boolean>> {
  const listed = hasExitedZero(await runProcess(processes, gitArgv(['worktree', 'list', '--porcelain'])), 'git worktree list exited non-zero')
  return listed.isOk ? succeed(listed.value.stdout.split('\n').includes(`worktree ${path}`)) : listed
}

/**
 * Executes git without optional locks, preserving rejected runs and non-zero exits.
 * @param processes - The engine's process runner.
 * @param args - The git arguments.
 * @param stdin - Optional standard input.
 * @returns The unmodified process output.
 */
export function runGit(processes: ProcessPort, args: string[], stdin?: string): Promise<ProcessOutput> {
  return executeProcess(processes, gitArgv(args), stdin === undefined ? {} : { stdin })
}

/**
 * Runs git, keeping a run it could not finish apart from its exit: a write a signal or a timeout ended may have landed.
 * @param processes - The engine's process runner.
 * @param args - The git arguments.
 * @returns The output whatever the exit, or the process failure with its kind.
 */
export function runGitProcess(processes: ProcessPort, args: string[]): Promise<ProcessResult> {
  return runProcess(processes, gitArgv(args))
}

/**
 * Reads every listed worktree without inferring a branch for detached HEADs.
 * @param processes - The engine's process runner.
 * @returns The worktrees, or null when git cannot list them.
 */
export async function readWorktrees(processes: ProcessPort): Promise<Worktree[] | null> {
  const listed = await listWorktrees(processes)
  return listed.isOk ? listed.value : null
}

/**
 * Reads every listed worktree, naming why the list could not be read.
 * @param processes - The engine's process runner.
 * @returns The worktrees, or the list's failure.
 */
export async function listWorktrees(processes: ProcessPort): Promise<Result<Worktree[]>> {
  const run = hasExitedZero(await runProcess(processes, gitArgv(['worktree', 'list', '--porcelain'])))
  if (!run.isOk) return fail(run.error)
  return succeed(run.value.stdout.trim().split('\n\n').filter(Boolean).map(block => {
    const lines = block.split('\n')
    return { root: lines.find(line => line.startsWith('worktree '))?.slice(9) ?? '',
      head: lines.find(line => line.startsWith('HEAD '))?.slice(5) ?? '',
      branch: lines.find(line => line.startsWith('branch '))?.slice(7) ?? '',
      isPrunable: lines.some(line => line === 'prunable' || line.startsWith('prunable ')),
      ...lines.some(line => line.startsWith('locked ')) ? { lockReason: lines.find(line => line.startsWith('locked '))?.slice(7) ?? '' } : {} }
  }))
}

/**
 * Reads a worktree's status with untracked files, so an empty text means a clean worktree.
 * @param processes - The engine's process runner.
 * @param root - The worktree; the current one when absent.
 * @returns The NUL-separated porcelain status, or null when git cannot read it.
 */
export async function readWorktreeStatus(processes: ProcessPort, root?: string): Promise<string | null> {
  return readGitOutput(processes, [...(root === undefined ? [] : ['-C', root]), 'status', '--porcelain=v2', '-z', '--untracked-files=all'])
}

/**
 * Finds the worktree that holds a branch, as `git worktree list` reports it.
 * @param processes - The engine's process runner.
 * @param branch - The branch name.
 * @returns The worktree's root, or undefined when no worktree holds the branch or the list is unreadable.
 */
export async function findWorktreeRoot(processes: ProcessPort, branch: string): Promise<string | undefined> {
  return (await readWorktrees(processes))?.find(worktree => worktree.branch === `refs/heads/${branch}`)?.root
}

/**
 * Finds the worktree that holds a branch, telling a branch checked out nowhere from a list that could not be read.
 * @param processes - The engine's process runner.
 * @param branch - The branch name.
 * @returns The worktree's root, undefined when no worktree holds the branch, or the list's failure.
 */
export async function locateWorktreeRoot(processes: ProcessPort, branch: string): Promise<Result<string | undefined>> {
  const listed = await listWorktrees(processes)
  return listed.isOk ? succeed(listed.value.find(worktree => worktree.branch === `refs/heads/${branch}`)?.root) : listed
}

/**
 * Reads the names of every local branch, so a missing branch is told apart from a failed read.
 * @param processes - The engine's process runner.
 * @returns The local branch names, or null when git cannot list the refs.
 */
export async function readLocalBranches(processes: ProcessPort): Promise<Set<string> | null> {
  const tips = await readLocalBranchTips(processes)
  return tips && new Set(tips.keys())
}

/**
 * Reads every local branch with its tip, as the refs stand now.
 * @param processes - The engine's process runner.
 * @returns The tip of each local branch by name, or null when git cannot list the refs.
 */
export async function readLocalBranchTips(processes: ProcessPort): Promise<Map<string, string> | null> {
  const text = await readGitOutput(processes, ['for-each-ref', '--format=%(refname) %(objectname)'])
  return text === null ? null : new Map(text.split('\n').flatMap(line => line.startsWith('refs/heads/')
    ? [[line.slice('refs/heads/'.length, line.lastIndexOf(' ')), line.slice(line.lastIndexOf(' ') + 1)] as const] : []))
}

/**
 * Selects the remote default ref when git lists it, otherwise its local ref.
 * @param processes - The engine's process runner.
 * @param base - The default branch name.
 * @returns The full ref used for a merge base; absent when git lists neither copy; or the failed read.
 */
export async function readDefaultRef(processes: ProcessPort, base: string): Promise<Read<string>> {
  for (const ref of [`refs/remotes/origin/${base}`, `refs/heads/${base}`]) {
    const read = await readExactRef(processes, ref)
    if (read.kind === 'unreadable') return renameFailure(read, `the default ref ${ref}`)
    if (read.kind === 'found') return { kind: 'found', value: ref }
  }
  return { kind: 'absent' }
}

/**
 * Reads the subjects of a branch's reflog, newest first.
 * @param processes - The engine's process runner.
 * @param branch - The branch whose reflog is read.
 * @returns The entries, none when the reflog is absent or expired, or why git could not read it, naming the reflog and its check.
 */
export async function readReflog(processes: ProcessPort, branch: string): Promise<Result<string[]>> {
  const read = await readGitText(processes, ['log', '--walk-reflogs', '--format=%gs', `refs/heads/${branch}`, '--'])
  if (!read.isOk) return fail(`the reflog of ${branch} is unreadable: ${read.error}; check git reflog refs/heads/${branch}`)
  return succeed(read.value ? read.value.split('\n') : [])
}

/**
 * Tells whether a branch moved after it was cut: a branch never moved since is contained in its parent too, yet holds no work
 * the parent took, and only its reflog tells it from a fast-forward.
 * @param reflog - The branch's reflog entries.
 * @returns Whether the reflog holds more than the branch's creation; false when it is absent or expired.
 */
export const isMovedSinceCut = (reflog: string[]): boolean => reflog.length > 1

/**
 * Tells whether a branch moved after it was cut, from its reflog.
 * @param processes - The engine's process runner.
 * @param branch - The branch whose reflog is read.
 * @returns Whether it moved, false when the reflog is absent or expired, or why git could not read it.
 */
export async function hasMovedSinceCut(processes: ProcessPort, branch: string): Promise<Result<boolean>> {
  const reflog = await readReflog(processes, branch)
  return reflog.isOk ? succeed(isMovedSinceCut(reflog.value)) : reflog
}

/**
 * Reads the branch a branch was cut from, its origin as readOrigin proves it.
 * @param processes - The engine's process runner.
 * @param branch - The branch whose reflog is read.
 * @param defaultBranch - The default branch, which is never a parent branch.
 * @returns The parent branch, null when the origin is the default branch or unproven, or why git could not tell.
 */
export async function readParentBranch(processes: ProcessPort, branch: string, defaultBranch: string): Promise<Result<string | null>> {
  const reflog = await readReflog(processes, branch)
  const origin = reflog.isOk ? await readOrigin(processes, reflog.value, branch, defaultBranch) : reflog
  return origin.isOk ? succeed(origin.value.kind === 'branch' ? origin.value.branch : null) : origin
}

/**
 * Finds the branch a branch was cut from in a reflog its caller already read for other facts too.
 * @param processes - The engine's process runner.
 * @param reflog - The branch's reflog entries, newest first.
 * @param branch - The branch.
 * @param defaultBranch - The default branch, which is never a parent branch.
 * @returns The parent branch, null as readParentBranch gives it, or why git could not tell whether that branch exists.
 */
export async function findParentBranch(processes: ProcessPort, reflog: string[], branch: string, defaultBranch: string): Promise<Result<string | null>> {
  const name = reflog.at(-1)?.match(/^branch: Created from (.+)$/)?.[1]
  if (!name || name === branch || name === defaultBranch) return succeed(null)
  // why: show-ref names only an exact ref, so a revision start point such as par~1 never passes for a branch; it exits 1 for no such ref.
  const shown = await readGitAnswer(processes, ['show-ref', '--verify', '--quiet', `refs/heads/${name}`], [1])
  if (!shown.isOk) return fail(`whether branch ${name} exists is unreadable: ${shown.error}; check git show-ref --verify refs/heads/${name}`)
  return succeed(shown.value === null ? null : name)
}

/**
 * Reads where a branch was proven cut from by its oldest reflog entry, the line spawn writes: the default branch, a local branch, or
 * unproven when the entry is absent or expired, names a revision or the branch itself, or names a branch that no longer exists. An entry
 * naming HEAD, as a plain `git switch -c` writes it, is the branch HEAD was on then, as the HEAD reflogs tell it.
 * @param processes - The engine's process runner.
 * @param reflog - The branch's reflog entries, newest first.
 * @param branch - The branch.
 * @param defaultBranch - The default branch.
 * @returns The origin, or why git could not tell whether the named branch exists.
 */
export async function readOrigin(processes: ProcessPort, reflog: string[], branch: string, defaultBranch: string): Promise<Result<Origin>> {
  const named = reflog.at(-1)?.match(/^branch: Created from (.+)$/)?.[1]
  const start = named === 'HEAD' ? await readHeadStart(processes, branch) : succeed(named ?? null)
  if (!start.isOk) return start
  if (start.value === defaultBranch) return succeed({ kind: 'default' })
  if (!start.value) return succeed({ kind: 'unproven' })
  const found = await findParentBranch(processes, [`branch: Created from ${start.value}`], branch, defaultBranch)
  if (!found.isOk) return found
  return succeed(found.value ? { kind: 'branch', branch: found.value } : { kind: 'unproven' })
}

/**
 * Reads the branch HEAD was on when a branch was created from HEAD: the checkout `git switch -c` writes beside the creation entry, in the
 * same second and onto the same commit, with no earlier move of that HEAD in that second, names where HEAD moved from. Every worktree that
 * holds such a checkout must name the same; a later checkout onto the branch never counts, so an expired creation checkout leaves it unproven.
 * @param processes - The engine's process runner.
 * @param branch - The branch created from HEAD.
 * @returns The branch HEAD was on, null when no reflog tells it or two disagree, or why git could not read the branch's reflog or list the worktrees.
 */
async function readHeadStart(processes: ProcessPort, branch: string): Promise<Result<string | null>> {
  const created = await readGitText(processes, ['log', '--walk-reflogs', '--date=unix', '--format=%gd%x09%H%x09%gs', `refs/heads/${branch}`, '--'])
  if (!created.isOk) return fail(`the reflog of ${branch} is unreadable: ${created.error}; check git reflog refs/heads/${branch}`)
  const creation = parseReflogEntry(created.value.split('\n').at(-1) ?? '')
  if (!creation) return succeed(null)
  const listed = hasExitedZero(await runProcess(processes, gitArgv(['worktree', 'list', '--porcelain'])), 'git worktree list exited non-zero')
  if (!listed.isOk) return fail(`the worktrees are unreadable: ${listed.error}; check git worktree list --porcelain`)
  const paths = listed.value.stdout.split('\n').filter(line => line.startsWith('worktree ')).map(line => line.slice('worktree '.length))
  const starts = new Set<string>()
  for (const path of paths) {
    // why: a worktree whose HEAD reflog cannot be read only tells nothing; a start no reflog proves stays unproven, which refuses.
    const read = await readGitText(processes, ['-C', path, 'log', '--walk-reflogs', '--date=unix', '--format=%gd%x09%H%x09%gs', 'HEAD', '--'])
    const entries = read.isOk ? read.value.split('\n').map(parseReflogEntry) : []
    entries.forEach((entry, index) => {
      const from = entry?.subject.match(/^checkout: moving from (\S+) to (\S+)$/)
      const older = entries[index + 1]
      // why: a move of HEAD earlier in the same second could have left the branch HEAD was on at creation, so it leaves the start unproven.
      if (from?.[2] === branch && from[1] && entry?.at === creation.at && entry.commit === creation.commit && older && older.at < creation.at) starts.add(from[1])
    })
  }
  return succeed(starts.size === 1 ? [...starts][0] ?? null : null)
}

/**
 * Parses one reflog line as `--date=unix --format=%gd%x09%H%x09%gs` prints it.
 * @param line - The line.
 * @returns The entry's time in epoch seconds, the commit the ref then pointed to and its subject, or null for a line of another shape.
 */
function parseReflogEntry(line: string): ReflogEntry | null {
  const parsed = line.match(/^\S+@\{(\d+)\}\t(\S+)(?:\t(.*))?$/)
  return parsed?.[1] && parsed[2] ? { at: Number(parsed[1]), commit: parsed[2], subject: parsed[3] ?? '' } : null
}

/**
 * Reads a tip's fork point on a branch: the newest commit of the branch's first-parent chain that the tip reaches.
 * The local branch and its origin copy are both read and the newer fork point wins, so a stale copy of either never
 * pulls the base back; when the two have diverged, the local one wins.
 * @param processes - The engine's process runner.
 * @param branch - The base branch's name.
 * @param tip - The commit whose history is searched.
 * @returns The fork point, null when neither copy of the branch exists or shares history with the tip, or the first failed read, the
 * local copy's before the origin copy's.
 */
export async function readForkPoint(processes: ProcessPort, branch: string, tip: string): Promise<Result<string | null>> {
  const [local, remote] = await Promise.all([readFirstParentFork(processes, `refs/heads/${branch}`, tip), readFirstParentFork(processes, `refs/remotes/origin/${branch}`, tip)])
  if (!local.isOk) return local
  if (!remote.isOk) return remote
  if (!local.value || !remote.value || local.value === remote.value) return succeed(local.value ?? remote.value)
  const [older, newer] = [local.value, remote.value]
  return matchJudgement<Result<string | null>>(await judgeAncestry(processes, older, newer), {
    yes: () => succeed(newer), no: () => succeed(older), unreadable: failure => fail(describeReadFailure(failure)) })
}

/**
 * Walks a ref's first-parent chain down to the first commit the tip reaches.
 * @param processes - The engine's process runner.
 * @param ref - The full ref name.
 * @param tip - The commit whose history ends the walk.
 * @returns The first reached commit, null when git lists no such ref or its chain never meets the tip's history, or why git could not walk it.
 */
async function readFirstParentFork(processes: ProcessPort, ref: string, tip: string): Promise<Result<string | null>> {
  const listed = await readExactRef(processes, ref)
  if (listed.kind === 'unreadable') return fail(describeReadFailure(listed.failure))
  if (listed.kind === 'absent') return succeed(null)
  const head = listed.value.object
  // why: The walk lists the chain commits the tip does not reach, newest first; the last one's first parent is the fork point.
  const walk = await readGitText(processes, ['rev-list', '--first-parent', '--parents', head, '--not', tip])
  if (!walk.isOk) return walk
  return succeed(walk.value ? walk.value.split('\n').at(-1)?.split(' ')[1] ?? null : head)
}

/**
 * Counts the commits a unit declared at the branch tip does not own: those not on its base nor delivered by a merged PR, whose head
 * absent locally is skipped.
 * @param processes - The engine's process runner.
 * @param heads - The merged PRs' head commits, as GitHub names them.
 * @param head - The branch tip.
 * @param baseRef - The base branch's ref.
 * @returns The count, or why a head is no commit id or git could not count.
 */
export async function countExcludedCommits(processes: ProcessPort, heads: string[], head: string, baseRef: string): Promise<Result<number>> {
  const malformed = heads.find(sha => !/^[0-9a-f]{40}$/.test(sha))
  if (malformed !== undefined) return fail(`a merged pull request's head ${JSON.stringify(malformed)} is not a commit id`)
  // why: --ignore-missing applies to the revisions parsed after it, so the merged heads git lacks are skipped while the tip and base must resolve.
  const args = ['rev-list', '--count', head, '--not', baseRef, '--ignore-missing', ...heads]
  const read = await readStrict(processes, args, 'the commits already on this branch that this unit does not own')
  if (read.kind === 'unreadable') return fail(`${read.failure.error}; check ${read.failure.check}`)
  return /^\d+\n?$/.test(read.value) ? succeed(Number(read.value)) : fail(`git printed ${JSON.stringify(read.value)}; check git ${args.join(' ')}`)
}

/**
 * Reads the best common ancestor of two resolved refs.
 * @param processes - The engine's process runner.
 * @param one - A resolved ref.
 * @param other - Another.
 * @returns The merge base, null when they share no history, or why git could not tell.
 */
export async function readMergeBase(processes: ProcessPort, one: string, other: string): Promise<Result<string | null>> {
  // why: merge-base exits 1 when the two share no history.
  return readGitAnswer(processes, ['merge-base', one, other], [1])
}

/**
 * Reads a git fact that a successful run always prints.
 * @param processes - The engine's process runner.
 * @param args - The git arguments.
 * @returns The trimmed output, or why git could not read it.
 */
export async function readGitText(processes: ProcessPort, args: string[]): Promise<Result<string>> {
  const read = await readGitAnswer(processes, args)
  return read.isOk ? succeed(read.value ?? '') : read
}

/**
 * Runs a git read, telling the exits its caller documents as an absent fact from a read git could not make.
 * @param processes - The engine's process runner.
 * @param args - The git arguments.
 * @param absent - The exit codes that mean the fact is absent.
 * @returns The trimmed output, null for an absent fact, or git's error.
 */
async function readGitAnswer(processes: ProcessPort, args: string[], absent: number[] = []): Promise<Result<string | null>> {
  const run = await runProcess(processes, gitArgv(args))
  if (!run.isOk) return run
  if (run.value.exitCode === 0) return succeed(run.value.stdout.trim())
  if (absent.includes(run.value.exitCode)) return succeed(null)
  return fail(run.value.stderr.trim().split('\n')[0] || `git exited ${run.value.exitCode}`)
}

/**
 * Reads whether a local branch exists.
 * @param processes - The engine's process runner.
 * @param branch - The branch.
 * @returns Whether `refs/heads/<branch>` exists, or why git could not tell.
 */
export async function readBranchExists(processes: ProcessPort, branch: string): Promise<Result<boolean>> {
  // why: show-ref --verify exits 1 for no such ref, and anything else is a read git could not make.
  const shown = await readGitAnswer(processes, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], [1])
  return shown.isOk ? succeed(shown.value !== null) : shown
}

/**
 * Lists the local branches and retired unit refs that still hold a commit.
 * @param processes - The engine's process runner.
 * @param sha - The commit.
 * @returns The full names of the refs under `refs/heads/` or `refs/retired/` that contain it, none for a commit git no longer has, or why
 * git could not tell.
 */
export async function readHoldingRefs(processes: ProcessPort, sha: string): Promise<Result<string[]>> {
  // why: for-each-ref --contains fails on a commit git lacks, and a gc'd commit is held by no ref.
  const known = await readGitAnswer(processes, ['rev-parse', '-q', '--verify', '--end-of-options', `${sha}^{commit}`], [1])
  if (!known.isOk) return known
  if (known.value === null) return succeed([])
  const listed = await readGitAnswer(processes, ['for-each-ref', '--contains', sha, '--format=%(refname)', 'refs/heads', 'refs/retired'])
  return listed.isOk ? succeed((listed.value ?? '').split('\n').filter(Boolean)) : listed
}

/**
 * Hashes exact text with the repository's object format without writing an object.
 * @param processes - The engine's process runner.
 * @param text - The exact standard input.
 * @returns The unmodified process output.
 */
export function hashObject(processes: ProcessPort, text: string): Promise<ProcessOutput> {
  return runGit(processes, ['hash-object', '--stdin'], text)
}

/**
 * Reads NUL-delimited changed paths with literal pathspec environment overrides disabled, matching the filters from the
 * repository root whatever directory the session is in.
 * @param processes - The engine's process runner.
 * @param base - The base tree.
 * @param tree - The unit tree.
 * @param paths - The glob filters.
 * @returns The unmodified process output.
 */
export function diffPaths(processes: ProcessPort, base: string, tree: string, paths: string[]): Promise<ProcessOutput> {
  return executeProcess(processes, ['env', 'GIT_LITERAL_PATHSPECS=0', 'GIT_GLOB_PATHSPECS=0', 'GIT_ICASE_PATHSPECS=0',
    ...gitArgv(['-c', 'core.quotePath=false', '-c', 'diff.relative=false', 'diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', base, tree,
    '--', ...paths.map(path => `:(top,glob)${path}`)])])
}
