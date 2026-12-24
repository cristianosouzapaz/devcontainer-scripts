import { readGitState, readRoot, rootFailure } from '../lib/git'
import type { GitState } from '../lib/git'
import type { Read } from '../lib/read'
import type { EnginePort } from './engine-port'

/** The repository state each sharing port read, kept for that plan call or progress observation alone. */
const sharedGit = new WeakMap<EnginePort, Promise<Read<GitState>>>()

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
 * Reads the working tree's git state once per plan call or progress observation through its sharing port; any other port reads every time.
 * @param port - The engine calls.
 * @returns The state; absent outside a repository; unreadable with the first field read that failed and its check.
 */
export function readGitShared(port: EnginePort): Promise<Read<GitState>> {
  if (!port.unshared) return readGit(port)
  const held = sharedGit.get(port)
  if (held) return held
  const read = readGit(port)
  sharedGit.set(port, read)
  const forget = (): void => { if (sharedGit.get(port) === read) sharedGit.delete(port) }
  // why: a failed read is never kept, so the next reader in the call reads again, as the sharing port does with a failed read.
  void read.then(result => { if (result.kind === 'unreadable') forget() }, forget)
  return read
}
