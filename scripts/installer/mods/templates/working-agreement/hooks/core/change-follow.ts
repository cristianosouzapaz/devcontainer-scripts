import { readGitText } from '../lib/git'
import { moduleState } from '../lib/module-state'
import type { Read } from '../lib/read'
import { succeed } from '../lib/result'
import type { EnginePort } from './engine-port'
import { readChange } from './change-follow-pure'

/** Cache: the followed commit of each (gone commit, tip) pair, or null for none; a pure function of the object store, so a reload may drop it. */
const memo = moduleState(() => ({ followed: new Map<string, string | null>() }))

/**
 * Finds the one commit above a gone commit that carries its change; it never guesses, so zero, two or more carriers and an empty change
 * find none.
 * @param port - The engine calls.
 * @param gone - The commit no longer in the tip's history.
 * @param tip - The branch tip.
 * @returns The carrier, absent when there is not exactly one, or unreadable naming the git read that failed.
 */
export async function followChange(port: EnginePort, gone: string, tip: string): Promise<Read<string>> {
  const known = memo.followed.get(`${gone} ${tip}`)
  if (known !== undefined) return known === null ? { kind: 'absent' } : { kind: 'found', value: known }
  const own = await readChange(port, gone)
  if (!own.isOk) return unreadableChange(gone, own.error)
  const commits = own.value.isEmpty ? succeed('') : await readGitText(port.processes, ['rev-list', tip, '--not', gone])
  if (!commits.isOk) return { kind: 'unreadable', failure: { what: `the commits of ${tip} above ${gone}`, isPlural: true, error: commits.error, check: `git rev-list ${tip} --not ${gone}` } }
  const carriers: string[] = []
  for (const sha of commits.value.split('\n').filter(Boolean)) {
    const change = await readChange(port, sha)
    if (!change.isOk) return unreadableChange(sha, change.error)
    if (change.value.key === own.value.key) carriers.push(sha)
  }
  const [only] = carriers.length === 1 ? carriers : []
  memo.followed.set(`${gone} ${tip}`, only ?? null)
  return only ? { kind: 'found', value: only } : { kind: 'absent' }
}

/**
 * Names a change that cannot be read.
 * @param sha - The commit.
 * @param error - Why.
 * @returns The unreadable read.
 */
function unreadableChange(sha: string, error: string): Read<string> {
  return { kind: 'unreadable', failure: { what: `the change of ${sha}`, error, check: `git diff-tree -r --no-commit-id -m ${sha}` } }
}
