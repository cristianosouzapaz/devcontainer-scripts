import type { UncheckedReason, ViolationFact } from '../../types'
import { turnFactPrefix } from '../domain/records'
import { describeReadFailure } from '../domain/read-direction'
import { captureContentTree, listWorktrees, readExactRef, readGitState, readGitText } from '../lib/git'
import { moduleState } from '../lib/module-state'
import type { ReadFailure } from '../lib/read'
import { fail, formatError } from '../lib/result'
import { logFailure } from './best-effort'
import type { EnginePort } from './engine-port'
import { refreshView } from './pane-view'
import { temporaryPath } from './record-store'
import { readCommonDir, recordsPath } from './record-paths'
import { recordViolations } from './violation-store'

/** The default branch's fingerprints, by worktree root and by its ref, or the read that failed; outside a repository there are none to take. */
type Fingerprint = { kind: 'read'; prints: Record<string, string> } | { kind: 'unreadable'; failure: ReadFailure } | { kind: 'outside' }

/** The fingerprints a turn started with, or the read that failed then, and whether an agent Bash call ran in it. */
interface TurnWatch { turnId: string; start: number; started: Exclude<Fingerprint, { kind: 'outside' }>; hasBash: boolean }

/** The turn this load watches; a reload mid-turn starts with none, so that turn records nothing. */
const watch = moduleState((): { turn: TurnWatch | null } => ({ turn: null }))

/**
 * Fingerprints one worktree by its status, its HEAD and its content tree, read in that order.
 * @param port - The engine calls.
 * @param root - The worktree's root.
 * @param common - The git common directory, which holds the temporary index.
 * @returns The root and its fingerprint, or the first read that failed with its command as the check.
 */
async function fingerprintWorktree(port: EnginePort, root: string, common: string): Promise<readonly [string, string] | ReadFailure> {
  const what = `the fingerprint of ${root}`
  const statusArgs = ['-C', root, 'status', '--porcelain=v2', '-z', '--untracked-files=all']
  const status = await readGitText(port.processes, statusArgs)
  if (!status.isOk) return { what, error: status.error, check: ['git', ...statusArgs].join(' ') }
  const headArgs = ['-C', root, 'rev-parse', 'HEAD']
  const head = await readGitText(port.processes, headArgs)
  if (!head.isOk) return { what, error: head.error, check: ['git', ...headArgs].join(' ') }
  const tree = await captureContentTree(port.processes, root, await temporaryPath(port, recordsPath(common, 's')))
  // why: the tree is captured through a temporary index in several steps; a dry-run add meets the same index and content without writing.
  if (!tree.isOk) return { what, error: tree.error, check: `git -C ${root} add -A --dry-run` }
  return [root, `${head.value} ${tree.value} ${status.value}`] as const
}

/**
 * Fingerprints the default branch: its ref, so a branch checked out nowhere is still compared, and each worktree where it is checked
 * out, by its status, its HEAD, and the tree of its tracked and untracked, non-ignored content, which stands for the hashes of
 * `git diff HEAD` and of the untracked files.
 * @param port - The engine calls.
 * @returns The fingerprints, or why there are none.
 */
async function fingerprintDefaultBranch(port: EnginePort): Promise<Fingerprint> {
  const git = await readGitState(port.processes, await port.readPluginRoot())
  if (git.kind === 'absent') return { kind: 'outside' }
  if (git.kind === 'unreadable') return git
  const read = await readCommonDir(port)
  // read site: default-branch-watch.fingerprintDefaultBranch
  if (read.kind === 'unreadable') return read
  if (read.kind === 'absent') return { kind: 'unreadable', failure: { what: 'the git common directory', error: 'git did not name it', check: 'git rev-parse --git-common-dir' } }
  const common = read.value
  const ref = `refs/heads/${git.value.base}`
  const tip = await readExactRef(port.processes, ref)
  if (tip.kind === 'unreadable') return tip
  const listed = await listWorktrees(port.processes)
  if (!listed.isOk) return { kind: 'unreadable', failure: { what: 'the worktree list', error: listed.error, check: 'git worktree list --porcelain' } }
  const prints = await Promise.all(listed.value.filter(worktree => worktree.branch === ref).map(root => fingerprintWorktree(port, root.root, common)))
  const failed = prints.find((print): print is ReadFailure => 'what' in print)
  if (failed) return { kind: 'unreadable', failure: failed }
  return { kind: 'read', prints: { ...Object.fromEntries(prints.filter((print): print is readonly [string, string] => !('what' in print))), [ref]: tip.kind === 'found' ? tip.value.object : '' } }
}

/**
 * Words a fingerprint that threw as the read that failed.
 * @param error - What was thrown.
 * @returns The failed fingerprint.
 */
const failFingerprint = (error: unknown): Fingerprint =>
  ({ kind: 'unreadable', failure: { what: 'the default branch fingerprint', error: formatError(error), check: 'git status' } })

/**
 * Words the reason a turn went unchecked: which end's fingerprint failed, and the read that failed with its check.
 * @param end - The turn's end whose read failed.
 * @param failure - The failed read.
 * @returns The reason.
 */
const describeTreesFailure = (end: 'before' | 'after', failure: ReadFailure): UncheckedReason => `trees read failed ${end}: ${describeReadFailure(failure)}`

/**
 * Notes that an agent Bash call runs in the watched turn, which alone lets a change of the default branch count as a violation.
 */
export function markBashRan(): void {
  if (watch.turn) watch.turn.hasBash = true
}

/**
 * Fingerprints the default branch as a turn starts; outside a git repository the turn is not watched, and a failed read is kept so the
 * turn's end can say the turn went unchecked.
 * @param port - The engine calls.
 * @param turnId - The starting turn.
 */
export async function watchTurnStart(port: EnginePort, turnId: string): Promise<void> {
  watch.turn = null
  try {
    const start = await port.now()
    const read = await fingerprintDefaultBranch(port).catch(failFingerprint)
    if (read.kind !== 'outside') watch.turn = { turnId, start, started: read, hasBash: false }
  } catch (error) {
    // why: the watch never holds the turn's start; a turn it could not open is simply not watched, and the debug log says why.
    logFailure(port, 'default-branch watch', fail(formatError(error)))
  }
}

/**
 * Records, as the watched turn ends, a violation for each default-branch worktree, or the branch's ref, whose fingerprint changed during
 * a turn that ran an agent Bash call, such as a `sed -i` or a script's commit there, and shows it in the pane; when either end could not
 * be read, the turn is recorded as unchecked rather than passed over.
 * @param port - The engine calls.
 * @param turnId - The ending turn.
 */
export async function checkTurnEnd(port: EnginePort, turnId: string): Promise<void> {
  const turn = watch.turn
  watch.turn = null
  if (!turn || turn.turnId !== turnId || !turn.hasBash) return
  try {
    await recordTurnFacts(port, turn)
  } catch (error) {
    // why: the check never holds the turn's end; a record that cannot be written is named in the debug log.
    logFailure(port, 'default-branch check', fail(formatError(error)))
  }
}

/**
 * Compares the default branch at a watched turn's end with its start, and records and shows what changed, or that the turn went unchecked.
 * @param port - The engine calls.
 * @param turn - The watched turn, which ran an agent Bash call.
 */
async function recordTurnFacts(port: EnginePort, turn: TurnWatch): Promise<void> {
  const turnId = turn.turnId
  const after = await fingerprintDefaultBranch(port).catch(failFingerprint)
  if (after.kind === 'outside') return
  const toolUseId = `${turnFactPrefix}${turnId}`
  const before = turn.started
  const reasons = [...before.kind === 'unreadable' ? [describeTreesFailure('before', before.failure)] : [],
    ...after.kind === 'unreadable' ? [describeTreesFailure('after', after.failure)] : []]
  const facts: ViolationFact[] = before.kind === 'unreadable' || after.kind === 'unreadable'
    ? [{ kind: 'unchecked', fact: { toolUseId, reasons } }]
    : [...new Set([...Object.keys(before.prints), ...Object.keys(after.prints)])].flatMap((root): ViolationFact[] => {
      const was = before.prints[root]
      const now = after.prints[root]
      return was !== undefined && now !== undefined && was !== now ? [{ kind: 'default-tree', fact: { root, before: was, after: now } }] : []
    })
  // why: a worktree's change already names where the branch moved, so its ref's change adds nothing; the ref alone tells a move no worktree shows.
  const shown = facts.some(fact => fact.kind === 'default-tree' && !fact.fact.root.startsWith('refs/'))
    ? facts.filter(fact => fact.kind !== 'default-tree' || !fact.fact.root.startsWith('refs/')) : facts
  if (!shown.length) return
  await recordViolations(port, shown, { toolUseId, start: turn.start, end: await port.now() })
  await refreshView(port, { isQuiet: true })
}
