import { describeLandingRule } from '../domain/requirements'
import { listWorktrees } from '../lib/git'
import { settle } from '../lib/result'
import type { EnginePort } from './engine-port'
import { readAllowedBases } from './hierarchy-pure'
import { quoteArgument } from './integration-pure'
import { readSession } from './session-records'
import { resolveUnitBranch } from './unit-state'
import { nameUnitBranch } from './unit-state-pure'

/**
 * Words what a write refused on the default branch does next: the branch the declared work lands in and the command that cuts a worktree
 * from it, read only on this refusal; when the first issue already has a unit branch, the worktree that has it checked out, else the command
 * that checks it out. With no issue, a failed read or issues that disagree it gives the rule wording, naming the read.
 * @param port - The engine calls.
 * @param root - The top level of the refused file's checkout.
 * @param defaultBranch - The default branch.
 * @returns The advice.
 */
export async function describeLandingAdvice(port: EnginePort, root: string, defaultBranch: string): Promise<string> {
  const rule = describeLandingRule(defaultBranch)
  const session = await readSession(port)
  const [first] = session.issues
  if (first === undefined) return rule
  const settled = await settle(readAllowedBases(port, { issues: session.issues, branch: defaultBranch, defaultBranch, resolve: issue => resolveUnitBranch(port, issue) }))
  const read = settled.isOk ? settled.value : settled
  if (!read.isOk) return `${rule} (where #${first} lands could not be read: ${read.error})`
  const allowed = read.value
  if (allowed.kind === 'held') return `#${first} waits for the integration branch of #${allowed.issue}: create it`
  const lands = `this work lands on ${allowed.bases.join(' or ')}`
  const existing = await resolveUnitBranch(port, first)
  if (existing.kind === 'unknown') return `${rule} (whether #${first} already has a unit branch could not be read: ${existing.reason})`
  if (existing.kind === 'found') {
    const { branch } = existing.value
    const worktrees = await listWorktrees(port.processes)
    if (!worktrees.isOk) return `${lands}, and #${first}'s unit branch is already ${branch} (the worktree list could not be read: ${worktrees.error}; check git worktree list --porcelain)`
    // why: git refuses to check a branch out in a second worktree, so a branch already checked out is continued where it is.
    const checkedOut = worktrees.value.find(worktree => worktree.branch === `refs/heads/${branch}` && !worktree.isPrunable)?.root
    if (checkedOut) return `${lands}, and #${first}'s unit branch is already ${branch}, checked out in ${checkedOut}: continue in a new session started there`
    return `${lands}, and #${first}'s unit branch is already ${branch}: \`git -C ${quoteArgument(root)} worktree add <path> ${quoteArgument(branch)}\`, then continue in a new session started in <path> and declare the flow there`
  }
  const info = session.info[first]
  const title = info && 'title' in info ? info.title : undefined
  if (session.issues.length === 1 && !title) return `${rule} (the title of #${first} could not be read)`
  const branch = session.issues.length === 1 && title ? nameUnitBranch(first, title) : '<name>'
  const [landing] = allowed.bases
  return `${lands}: \`git -C ${quoteArgument(root)} worktree add -b ${branch} <path> ${landing}\`, then continue in a new session started in <path> and declare the flow there`
}
