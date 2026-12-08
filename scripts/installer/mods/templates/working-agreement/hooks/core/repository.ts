import { captureContentTree, readGitState, readRoot, rootFailure } from '../lib/git'
import type { GitState } from '../lib/git'
import type { Read } from '../lib/read'
import { fail, unwrapOr } from '../lib/result'
import { describeReadFailure } from '../domain/read-direction'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'
import { originalPort } from './read-port'
import { temporaryPath } from './record-store'
import { readCommonDir, recordsPath } from './record-paths'

/**
 * Reads the repository root.
 * @param port - The engine calls.
 * @returns The root; absent outside a repository; unreadable when git and the discovery walk cannot tell.
 */
export async function readRepositoryRoot(port: EnginePort): Promise<Read<string>> {
  const root = await readRoot(port.processes, await port.readPluginRoot())
  return !root.isOk ? { kind: 'unreadable', failure: rootFailure(root.error) } : root.value === null ? { kind: 'absent' } : { kind: 'found', value: root.value }
}

/**
 * Reads the working tree's git state.
 * @param port - The engine calls.
 * @returns The state; absent outside a repository; unreadable with the first field read that failed and its check.
 */
export async function readGit(port: EnginePort): Promise<Read<GitState>> {
  return readGitState(port.processes, await port.readPluginRoot())
}

/**
 * Reads the key that identifies the working tree's content.
 *
 * @param port - The engine calls.
 * @param root - The worktree root; the chat checkout when omitted.
 * @returns The key, or null when git cannot tell.
 */
export async function readWorkingTreeKey(port: EnginePort, root?: string): Promise<string | null> {
  return unwrapOr(await readWorkingTree(port, root), null)
}

/**
 * Reads the key that identifies the working tree's content, naming why it could not be read.
 *
 * @param shared - The engine calls; a sharing port is read through its unshared port.
 * @param root - The worktree root; the chat checkout when omitted.
 * @returns The key, or the error of the step that failed.
 */
export async function readWorkingTree(shared: EnginePort, root?: string): Promise<Result<string>> {
  // why: a capture writes a temporary index, so it never runs through a port that reuses reads.
  const port = originalPort(shared)
  const read = await readCommonDir(port)
  // read site: repository.readWorkingTree
  if (read.kind === 'unreadable') return fail(describeReadFailure(read.failure))
  if (read.kind === 'absent') return fail('the repository metadata cannot be located')
  const common = read.value
  return captureContentTree(port.processes, root ?? await port.readCwd(), await temporaryPath(port, recordsPath(common, 's')))
}
