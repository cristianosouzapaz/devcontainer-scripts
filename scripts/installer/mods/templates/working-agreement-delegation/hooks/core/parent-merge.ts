import { describeReadFailure } from '../domain/read-direction'
import { judgeAncestry, readMergeConflicts, readParentBranch, readWorktreeStatus, runGit } from '../lib/git'
import { unknown } from '../domain/outcome'
import { quoteArgument } from './integration-pure'
import { fail, formatErrorLine, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { describeUnreadableDelegation, judgeDelegatedUnit, recordHead, refuseOtherCheckout, runUnsignedGit } from './delegated-commits'
import { freshParents, recordedParents } from './delegation-coverage'
import type { ParentSource } from './delegation-coverage'
import type { EnginePort } from './engine-port'
import { readGit } from './repository-pure'

/** A delegated unit's branch and the parent branch its reflog was cut from, the pair merge_child integrates. */
interface ParentPair { branch: string; parent: string }

/**
 * Reads the delegated unit of this session and the parent branch it was cut from.
 * @param port - The engine calls.
 * @param source - Where the judgement takes each issue's native parent from.
 * @returns The pair, or the refusal for a session that is no delegated unit, one whose delegation could not be read, or a unit cut from
 * the default branch.
 */
async function readParentPair(port: EnginePort, source: ParentSource): Promise<Result<ParentPair>> {
  const judged = await judgeDelegatedUnit(port, source)
  if (judged.kind === 'unreadable') return fail(describeUnreadableDelegation(judged.failure, 'nothing was merged', 'merge_parent'))
  if (judged.kind !== 'yes') return fail('only a delegated unit brings its parent\'s tip in through this tool; elsewhere merges are the user\'s.')
  const unit = judged.unit
  const read = await readGit(port)
  // read site: parent-merge.readParentPair.root
  if (read.kind === 'unreadable') return fail(`${describeReadFailure(read.failure)}; nothing was merged.`)
  if (read.kind === 'absent') return fail('the repository is unreadable.')
  const git = read.value
  // read site: parent-merge.readParentPair
  const parent = await readParentBranch(port.processes, unit.branch, git.base)
  if (!parent.isOk) return fail(`the branch ${unit.branch} was cut from cannot be read: ${parent.error}.`)
  return parent.value ? succeed({ branch: unit.branch, parent: parent.value }) : fail(`${unit.branch} has no parent branch the mod knows (a merge from ${git.base} is always the user's).`)
}

/**
 * Names, for a delegated unit, the paths its branch no longer merges cleanly on into its parent's current tip.
 * @param port - The engine calls.
 * @returns The refusal that stops a run on a branch merge_child could not integrate, or null when it merges cleanly or is no delegated child.
 */
export async function describeParentConflicts(port: EnginePort): Promise<string | null> {
  const pair = await readParentPair(port, recordedParents('read'))
  if (!pair.isOk) return null
  const { branch, parent } = pair.value
  const conflicts = await readMergeConflicts(port.processes, branch, parent)
  return conflicts?.length ? `${branch} no longer merges cleanly into ${parent}'s tip (conflicts in ${conflicts.join(', ')}), so this run would be wasted at merge_child: `
    + 'ask the coordinator, then bring the tip in with merge_parent, resolve, conclude it with the commit tool, and run again.' : null
}

/**
 * Brings the parent branch's tip into a delegated unit's own branch, checked out clean in this session's worktree, with an unsigned
 * merge commit recorded as delegated, so merge_child then merges the child into the parent cleanly. A conflict leaves the merge in progress for the
 * unit to resolve and conclude with the commit tool; nothing is rebased, so the unit's recorded commits keep their ids.
 * It runs in the hook process, so the Bash word guard that refuses a merge does not apply.
 * @param port - The engine calls.
 * @returns What was merged or where it stopped, or the refusal.
 */
export async function mergeParent(port: EnginePort): Promise<Result<string>> {
  const pair = await readParentPair(port, freshParents(true))
  if (!pair.isOk) return fail(pair.error)
  const { branch, parent } = pair.value
  const elsewhere = await refuseOtherCheckout(port, branch)
  if (elsewhere) return fail(elsewhere)
  if (await readWorktreeStatus(port.processes) !== '') {
    return fail('this worktree has uncommitted changes (or a merge in progress): commit them with the commit tool first.')
  }
  // read site: parent-merge.mergeParent
  const held = await judgeAncestry(port.processes, parent, branch)
  if (held.kind === 'unreadable') return fail(`${describeReadFailure(held.failure)}; nothing merged.`)
  if (held.kind === 'yes') return succeed(`${branch} already holds ${parent}'s tip; merge_child merges it into ${parent}.`)
  const conflicts = await readMergeConflicts(port.processes, branch, parent)
  if (conflicts === null) return fail(`git cannot tell whether ${parent} merges into ${branch}.`)
  const merge = await runUnsignedGit(port, ['merge'], ['--no-edit', '--no-ff', parent]).catch((error: unknown) => formatErrorLine(error))
  // why: a merge a signal or a timeout ended may have committed, stopped on conflicts or left nothing, so only its user can judge it, and no abort runs.
  if (typeof merge === 'string') {
    const root = quoteArgument(await port.readCwd())
    return unknown(`git merge of ${parent} into ${branch} did not finish (${merge}), so whether it merged, stopped on conflicts or changed nothing is unknown; no git merge --abort was run`,
      `git -C ${root} status and, once nothing there is anyone's own work, git -C ${root} merge --abort`)
  }
  if (merge.exitCode !== 0) {
    if (conflicts.length) return succeed(`Merging ${parent} into ${branch} stopped on conflicts in ${conflicts.join(', ')}: resolve them, stage them with git add, `
      + 'then conclude the merge with the commit tool, and run Verify on the merged tree.')
    await runGit(port.processes, ['merge', '--abort'])
    return fail(`git merge failed, so it was aborted: ${`${merge.stdout}\n${merge.stderr}`.trim()}`)
  }
  const head = await recordHead(port, branch, 'a merge commit')
  if (!head.isOk) return head
  return succeed(`Merged ${parent} into ${branch} (merge ${head.value}), unsigned and recorded as delegated; run Verify on the merged tree, then merge_child merges it into ${parent}.`)
}
