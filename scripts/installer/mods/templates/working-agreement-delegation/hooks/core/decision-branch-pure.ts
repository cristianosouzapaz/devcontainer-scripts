import { isDecisionProse } from '../domain/decision-prose'
import { readGitOutput } from '../lib/git'
import { fail, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'

/** A branch's range from its recorded base to its tip, and the branch its work lands in. */
export interface ProseRange { branch: string; base: string; tip: string; landing: string }

/**
 * Judges whether a branch's change since its base is only decision prose: no merge commit in the range, and every changed entry a deletion
 * or a regular file on a decision-prose path; a symlink, gitlink or executable entry is not prose.
 * @param port - The engine calls.
 * @param range - The branch, its base, its tip and its landing branch.
 * @returns Null when the change is only decision prose, else why it is not; a failed git read fails.
 */
export async function judgeProseChange(port: EnginePort, range: ProseRange): Promise<Result<string | null>> {
  const { branch, base, tip, landing } = range
  const merges = await readGitOutput(port.processes, ['rev-list', '--merges', `${base}..${tip}`])
  if (merges === null) return fail(`the merge commits of ${base}..${tip} cannot be read (check git rev-list --merges ${base}..${tip})`)
  if (merges) {
    return succeed(`${branch} has a merge commit in ${base}..${tip}, so it is no decision-prose branch: cut a new branch from ${landing}, re-apply the prose, then delete ${branch}`)
  }
  const diff = await readGitOutput(port.processes, ['diff', '--raw', '-z', '--no-renames', '--no-ext-diff', base, tip, '--'])
  if (diff === null) return fail(`the change of ${base}..${tip} cannot be read (check git diff --raw ${base} ${tip})`)
  const fields = diff.split('\0')
  const other = fields.flatMap((meta, index) => {
    const path = fields[index + 1]
    if (!meta.startsWith(':') || path === undefined) return []
    const [, mode, , , status] = meta.slice(1).split(' ')
    return (status === 'D' || mode === '100644') && isDecisionProse(path) ? [] : [path]
  })
  return succeed(other.length ? `${branch} changes ${other.join(', ')} since ${base}, which ${other.length > 1 ? 'are' : 'is'} not decision prose (a regular GLOSSARY.md, GLOSSARY-MAP.md or docs/adr/*.md)` : null)
}

/**
 * Judges whether a declared unit is a decision-prose unit: every user step at or before its current step done or skipped, and its change
 * since its base only decision prose.
 * @param port - The engine calls.
 * @param open - The label of its first user step at or before its current step that is neither done nor skipped, null for none.
 * @param range - Its branch, base, tip and landing branch.
 * @returns Null when it is one, else why not; a failed git read fails.
 */
export async function judgeProseUnit(port: EnginePort, open: string | null, range: ProseRange): Promise<Result<string | null>> {
  return open ? succeed(`its ${open} step is neither done nor skipped`) : judgeProseChange(port, range)
}

/**
 * Words the remedy for a branch whose state no read can ever settle.
 * @param branch - The branch.
 * @returns The remedy.
 */
export const deleteRemedy = (branch: string): string => `delete ${branch} once its work is safe (\`git branch -D ${branch}\`)`
