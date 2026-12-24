import { locateWorktreeRoot } from '../lib/git'
import type { EnginePort } from './engine-port'

/** One child of a hand-over: its branch, and the commit to merge when the caller bound one, which the merge's message then names by its branch. */
export interface MergeEntry { branch: string; sha?: string }

/**
 * Words the refusal to compose a command for a parent whose worktree cannot be located, since a fallback would assume it is checked out nowhere.
 * @param parent - The parent branch.
 * @param error - Why the worktree list cannot be read.
 * @returns The refusal.
 */
export function describeUnlocated(parent: string, error: string): string {
  return `no command: the worktree list cannot be read (${error}), so whether a worktree holds ${quoteArgument(parent)} is unknown; check git worktree list --porcelain`
}

/**
 * Writes the user's merge of the children into their parent, one merge per child in the order given, in the worktree that holds the parent; no path is ever assumed.
 * @param port - The engine calls.
 * @param parent - The parent branch.
 * @param children - The children, merged in this order: a bound commit is merged as itself, under the message its branch's merge would carry,
 * so the command merges that commit whatever the branch points to when the user runs it.
 * @returns `git -C` merges in the parent's worktree, one switch to the parent followed by the merges when no worktree holds it, or no
 * command when the worktree list cannot be read.
 */
export async function composeMergeCommand(port: EnginePort, parent: string, children: MergeEntry[]): Promise<string> {
  const located = await locateWorktreeRoot(port.processes, parent)
  if (!located.isOk) return describeUnlocated(parent, located.error)
  const root = located.value
  const merges = children.map(({ branch, sha }) => `${root ? `git -C ${quoteArgument(root)}` : 'git'} merge --no-ff `
    + (sha ? `-m ${quoteMessage(`Merge branch '${branch}' into ${parent}`)} ${quoteArgument(sha)}` : quoteArgument(branch)))
  return [...root ? [] : [`git switch ${quoteArgument(parent)}`], ...merges].join(' && ')
}

/**
 * Quotes a merge message in double quotes, which keep its single-quoted branch name readable, unless it holds a character they would expand.
 * @param message - The message.
 * @returns The quoted message.
 */
function quoteMessage(message: string): string {
  return /["$`\\!]/.test(message) ? `'${message.replace(/'/g, `'\\''`)}'` : `"${message}"`
}

/**
 * Quotes a shell argument only when it holds a character the shell would interpret.
 * @param value - The argument.
 * @returns The argument, single-quoted when needed.
 */
export function quoteArgument(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`
}
