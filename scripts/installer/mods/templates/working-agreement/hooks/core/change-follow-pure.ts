import { hashObject, readGitText } from '../lib/git'
import { fail, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'

/** A commit's change: its key, which a rebase or a re-sign that keeps the parent's content keeps too, and whether it changes nothing. */
interface Change { key: string; isEmpty: boolean }

/**
 * Reads a commit's change, its diff against each parent.
 * @param port - The engine calls.
 * @param sha - The commit.
 * @returns The change, or why it cannot be read.
 */
export async function readChange(port: EnginePort, sha: string): Promise<Result<Change>> {
  // why: -m diffs a merge against each parent, which the user's re-signed merge keeps; a root commit has no parent and prints nothing.
  const diff = await readGitText(port.processes, ['diff-tree', '-r', '--no-commit-id', '-m', sha])
  if (!diff.isOk) return diff
  // why: a run the host rejects throws, and a change that cannot be keyed is a failed read, never a crash of the slice that asked.
  const hashed = await settle(hashObject(port.processes, diff.value))
  if (!hashed.isOk) return hashed
  const run = hashed.value
  return run.exitCode === 0 && run.stdout.trim() ? succeed({ key: run.stdout.trim(), isEmpty: diff.value === '' }) : fail(run.stderr.trim() || `git hash-object exited ${run.exitCode}`)
}
