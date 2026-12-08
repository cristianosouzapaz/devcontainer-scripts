import type { EnginePort } from './engine-port'
import { readVerifyConfig } from './verify-config'
import type { ConfigResult } from './verify-config'

/** A content tree one call captured for a worktree. */
export interface TreeSnapshot { root: string; tree: string }

/** What one pane refresh takes from its call instead of reading again: the capture of the refresh's phase, and the config of a tree. */
export interface ViewReads { snapshot: TreeSnapshot | null; readConfig: (tree: string) => Promise<ConfigResult> }

/**
 * One run call's reads, handed down to its refreshes and gone with the call: the capture before the command serves the refreshes before
 * it, the capture after it, once one is made, the refreshes after it, and each tree's config is read once.
 */
export interface CallReads {
  /** The reads a refresh before the command shares. */
  before: () => ViewReads
  /** The reads a refresh after the command shares; with no capture after it, the refresh captures afresh, never the one before. */
  after: () => ViewReads
  /** Takes the capture made after the command. */
  capture: (after: TreeSnapshot) => void
}

/**
 * Starts one call's reads from the capture made before its command.
 * @param port - The engine calls the config is read with.
 * @param before - The capture made before the command.
 * @returns The call's reads.
 */
export function createCallReads(port: EnginePort, before: TreeSnapshot): CallReads {
  const configs = new Map<string, ConfigResult>()
  const state: { after: TreeSnapshot | null } = { after: null }
  /**
   * Reads a tree's config once; a tree is immutable, so its config is too, except a read that failed, which is never kept.
   * @param tree - The content tree.
   * @returns The config as read.
   */
  const readConfig = async (tree: string): Promise<ConfigResult> => {
    const held = configs.get(tree)
    if (held) return held
    const read = await readVerifyConfig(port, tree)
    if (read.kind !== 'unreadable') configs.set(tree, read)
    return read
  }
  return {
    before: () => ({ snapshot: before, readConfig }),
    after: () => ({ snapshot: state.after, readConfig }),
    capture: after => { state.after = after },
  }
}
