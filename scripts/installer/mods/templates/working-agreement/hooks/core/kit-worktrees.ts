import { judgeAncestry, listWorktrees, readGitOutput, readWorktreeStatus } from '../lib/git'
import { hasExitedZero, runProcess } from '../lib/process'
import { fail, formatErrorLine } from '../lib/result'
import { describeReadFailure } from '../domain/read-direction'
import { logFailure } from './best-effort'
import type { EnginePort } from './engine-port'
import { judgeInert, readCommonDir } from './record-paths'
import { readRepositoryRoot } from './repository-pure'

/** How a kit worktree creation ended: at the checkout made, left to Claude Code's default creator, or blocked with why. */
export type KitCreation = { kind: 'created'; path: string } | { kind: 'default' } | { kind: 'blocked'; reason: string }

/** How a kit worktree removal ended: removed, not this session's and left to the chain, or blocked with why. */
export type KitRemoval = { kind: 'removed' } | { kind: 'unowned' } | { kind: 'blocked'; reason: string }

/** The project root when the environment names none, as the live-copy reader takes it. */
const defaultProjectRoot = '/workspace'
/** The kit's schema marker under the project root: present only where the kit set the project up. */
const schemaMarker = '.metadata/.schema-version'

/**
 * Creates Claude Code's worktree under the kit's project root when the kit's schema marker is there, from the chat checkout's HEAD, on
 * `worktree-<name>`, locked with this session's reason; with no marker Claude Code's default creator applies.
 * @param port - The engine calls.
 * @param name - The worktree name Claude Code chose.
 * @param cwd - The directory the hook runs in, inside the repository.
 * @returns The checkout made, the default creator's turn, or a block naming what failed and what to check.
 */
export async function createKitWorktree(port: EnginePort, name: string, cwd: string): Promise<KitCreation> {
  const root = await readKitRoot(port)
  if (!root) return { kind: 'default' }
  const common = await readCommonDir(port)
  if (common.kind !== 'found') return { kind: 'blocked', reason: `the worktree ${name} was not created: ${common.kind === 'absent' ? 'this session is in no git repository' : describeReadFailure(common.failure)}` }
  const repo = common.value.replace(/\/\.git\/?$/, '').split('/').pop() ?? 'repo'
  const path = `${root}/.worktrees/${repo}/worktree-${name}`
  const added = hasExitedZero(await runProcess(port.processes, ['git', '-C', cwd, 'worktree', 'add', '-b', `worktree-${name}`, path, 'HEAD']))
  if (!added.isOk) return { kind: 'blocked', reason: `git worktree add for ${name} at ${path} failed (${added.error}); check \`git worktree list\` before creating it again` }
  const locked = hasExitedZero(await runProcess(port.processes, ['git', '-C', cwd, 'worktree', 'lock', '--reason', await ownReason(port), path]))
  if (!locked.isOk) return { kind: 'blocked', reason: `${path} was created but not locked as this session's (${locked.error}); remove it with \`git worktree remove ${path}\` before creating it again` }
  return { kind: 'created', path }
}

/**
 * Removes a worktree locked as this session's, which Claude Code has already confirmed for removal, then its branch when merged.
 * @param port - The engine calls.
 * @param path - The checkout path Claude Code removes.
 * @returns Removed when it was this session's worktree and is gone, unowned for any other path, blocked when the worktree list cannot be
 * read or the removal fails.
 */
export async function removeKitWorktree(port: EnginePort, path: string): Promise<KitRemoval> {
  const listed = await listWorktrees(port.processes)
  if (!listed.isOk) return { kind: 'blocked', reason: `${path} was not removed: \`git worktree list\` cannot be read (${listed.error})` }
  const reason = await ownReason(port)
  const worktree = listed.value.find(entry => entry.root === path && entry.lockReason === reason)
  if (!worktree) return { kind: 'unowned' }
  const removed = await removeOwn(port, path, worktree.branch)
  return removed ? { kind: 'blocked', reason: `${path} may be partially removed: ${removed}; check \`git worktree list\`` } : { kind: 'removed' }
}

/**
 * Removes this session's worktrees that hold no work: a clean checkout locked as this session's whose HEAD the chat's HEAD contains.
 * A worktree with work stays.
 * @param port - The engine calls.
 * @returns Once every removable worktree is gone.
 */
export async function sweepKitWorktrees(port: EnginePort): Promise<void> {
  // why: an inert session is in no repository, so it owns no worktree.
  if ((await judgeInert(port)).kind === 'inert') return
  const read = await readRepositoryRoot(port)
  // read site: kit-worktrees.sweepKitWorktrees.root
  // why: without the root the session's own checkout cannot be told from the others, so the sweep removes nothing until a later run reads it.
  if (read.kind === 'unreadable') return logFailure(port, 'worktree sweep', fail(describeReadFailure(read.failure)))
  const root = read.kind === 'found' ? read.value : null
  const listed = await listWorktrees(port.processes)
  if (!listed.isOk) return logFailure(port, 'worktree sweep', listed)
  const reason = await ownReason(port)
  for (const worktree of listed.value.filter(each => each.lockReason === reason && each.root !== root)) {
    if (await readWorktreeStatus(port.processes, worktree.root) !== '') continue
    // read site: kit-worktrees.sweepKitWorktrees.ancestry
    if ((await judgeAncestry(port.processes, worktree.head, 'HEAD')).kind !== 'yes') continue
    const removed = await removeOwn(port, worktree.root, worktree.branch)
    if (removed) logFailure(port, 'worktree sweep', fail(removed))
  }
}

/**
 * Reads the kit's project root when its schema marker is there.
 * @param port - The engine calls.
 * @returns The root, or null with no marker, or one that cannot be read.
 */
async function readKitRoot(port: EnginePort): Promise<string | null> {
  const root = (await port.readProjectRoot?.())?.replace(/\/+$/, '') || defaultProjectRoot
  const hasMarker = await port.files.exists(`${root}/${schemaMarker}`).catch((thrown: unknown) => {
    port.logDebug(`working-agreement: the kit's schema marker under ${root} could not be read, so no worktree is routed: ${formatErrorLine(thrown)}`)
    return false
  })
  return hasMarker ? root : null
}

/**
 * Names the lock reason that marks a worktree as this session's.
 * @param port - The engine calls.
 * @returns The reason.
 */
async function ownReason(port: EnginePort): Promise<string> {
  return `wa:${await port.readSessionId()}`
}

/**
 * Unlocks and removes a worktree of this session's, then deletes its branch when merged.
 * @param port - The engine calls.
 * @param path - The worktree.
 * @param branch - Its branch ref, empty when detached.
 * @returns Why it was not removed, or null once it is gone.
 */
async function removeOwn(port: EnginePort, path: string, branch: string): Promise<string | null> {
  for (const args of [['worktree', 'unlock', path], ['worktree', 'remove', '--force', path]]) {
    const run = hasExitedZero(await runProcess(port.processes, ['git', ...args]))
    if (!run.isOk) return `git ${args.slice(0, 2).join(' ')} failed (${run.error})`
  }
  if (branch) await readGitOutput(port.processes, ['branch', '-d', branch.replace(/^refs\/heads\//, '')])
  return null
}
