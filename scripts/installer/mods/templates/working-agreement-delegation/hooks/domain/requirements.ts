import type { Session } from './records'
import { checkoutOf, describeUnknownEnd, isCodeJudgedByFix, isOnBase, isUnitOnBase } from './step-states'
import type { ChildUnit, DeliveryFact, Position, StepState } from './step-states'
import { facts } from './facts'

/** What completes each user step whose skill has started, as the instruction words it after the skill. */
const stepCompletions: Record<string, string> = {
  spec: 'Spec is done once the spec it publishes is declared and carries ready-for-agent',
  triage: 'Triage is done once the issue it files is declared and carries ready-for-agent or ready-for-human',
  map: 'Map is done once the map it charts is declared with wayfinder:map and its decision tickets are closed',
  tickets: 'Tickets is done once a ticket it creates under the declared issue carries ready-for-agent',
}

/** The start of ponytail that Diagnose and Code lead with, conditional so each reader judges it against its own context. */
const ponytailStart = 'if the ponytail skill is not active in your context, start it first (the Skill tool, or ask the user to type /ponytail), then '

/**
 * Words the rule that sends the agent to a branch before its first write on the default branch: a worktree cut from the branch the work
 * lands in, never a branch cut from HEAD.
 * @param defaultBranch - The default branch.
 * @returns The rule wording.
 */
export const describeLandingRule = (defaultBranch: string): string =>
  `work on a new branch in its own worktree, cut from <landing>: the nearest native ancestor's unit branch, else ${defaultBranch}; then continue in a new session started in that worktree and declare the flow there`

/**
 * Tells whether a child unit is integrated into its parent branch, a stranded one included, whose commits the parent holds.
 * @param child - The child unit.
 * @returns True when integrated or stranded.
 */
export const isIntegratedChild = (child: ChildUnit): boolean => child.state === 'integrated' || child.state === 'stranded'

/**
 * Tells whether a branch is an integration branch: at least one of its child units is integrated into it.
 * @param children - The branch's child units.
 * @returns True with an integrated or stranded child.
 */
export const isIntegrationBranch = (children: ChildUnit[]): boolean => children.some(isIntegratedChild)

/**
 * Lists the issues a unit's PR delivers: its declared issues and, for a Close out, those of every integrated,
 * unconcluded child unit, each once.
 * @param flow - The declared flow.
 * @param issues - The declared issues.
 * @param children - The child units of the unit's branch.
 * @returns The delivered issues, in ascending order.
 */
function listDeliveredIssues(flow: string | null, issues: number[], children: ChildUnit[]): number[] {
  const delivered = flow === 'close-out' ? children.filter(isIntegratedChild).flatMap(child => child.identity.issues) : []
  return [...new Set([...issues, ...delivered])].sort((a, b) => a - b)
}

/**
 * Lists the issues a unit's PR must close: the issues it delivers, then, for a Close out, the open issues of every
 * child whose slice end is unknown or whose branch was deleted unmerged, which only the user can settle, and the hierarchy's extra ones.
 * @param flow - The declared flow.
 * @param issues - The declared issues.
 * @param children - The child units of the unit's branch.
 * @param extra - The open live descendants and completed containers a PR into the default branch must close as well.
 * @returns The delivered issues in ascending order, then the other required ones in ascending order.
 */
export function listRequiredIssues(flow: string | null, issues: number[], children: ChildUnit[], extra: number[] = []): number[] {
  const delivered = listDeliveredIssues(flow, issues, children)
  const unsettled = flow === 'close-out' ? children.flatMap(child => 'openIssues' in child ? child.openIssues : []) : []
  return [...delivered, ...[...new Set([...unsettled, ...extra])].filter(issue => !delivered.includes(issue)).sort((a, b) => a - b)]
}

/**
 * Names a required issue the PR does not close; for a child whose slice end is unknown or whose branch was deleted
 * unmerged, and whose issue the unit does not deliver itself, the fact is the user's to resolve.
 * @param flow - The declared flow.
 * @param issues - The declared issues.
 * @param issue - The issue.
 * @param children - The child units of the unit's branch.
 * @returns The PR fact.
 */
export function describeMissingIssue(flow: string | null, issues: number[], issue: number, children: ChildUnit[]): DeliveryFact {
  const unsettled = flow === 'close-out' && !listDeliveredIssues(flow, issues, children).includes(issue)
    ? children.find(child => 'openIssues' in child && child.openIssues.includes(issue)) : undefined
  if (unsettled?.state === 'deleted-unmerged') {
    return {
      prFact: facts.settleChildDeleted(issue),
      prDetail: `child #${issue}: branch ${unsettled.identity.branch} deleted unmerged — restore it with ${unsettled.command} and merge it, or add Closes #${issue} to the PR or close #${issue}`,
      prFactCode: 'child-unmerged',
    }
  }
  if (unsettled?.state !== 'unknown-end') return { prFact: facts.addCloses(issue) }
  const end = unsettled.end.kind === 'ambiguous' ? 'end ambiguous'
    : unsettled.end.kind === 'unreadable' ? describeUnknownEnd(unsettled.end) : 'end never observed (branch deleted)'
  return { prFact: facts.settleChildEndUnknown(issue), prDetail: `child #${issue}: ${end} — verify it is merged, then add Closes #${issue} to the PR or close #${issue}`, prFactCode: 'child-end-unknown' }
}

/**
 * Says what the agent must do to complete a step.
 *
 * @param state - The step and its first failing fact.
 * @param session - The session, which holds the declared issues.
 * @param position - Where the unit stands: its record, the checkout, the verify state.
 * @returns The step's next action, as an imperative phrase.
 */
export function describeRequirement(state: StepState, session: Session, position: Position): string {
  const { step } = state
  const { unit: { skills }, pullRequest } = position
  const git = checkoutOf(position)
  const isPushed = !!git?.isUpToDate
  if (state.factCode === 'git-unreadable') return `check \`${(position.git.kind === 'unreadable' ? position.git.failure : position.sliceFailure?.failure)?.check ?? 'git status'}\`; if git keeps failing, stop and tell the user`
  if ((step.isUnlocking || step.observe === 'commit') && git && isUnitOnBase(session.unit, git)) return describeLandingRule(git.base)
  if (step.isHuman && step.skill && skills.includes(step.skill)) return `continue the ${step.skill} skill the user started (no need to run it again); ${stepCompletions[step.id] ?? `${step.label} is done once its skill's work is on GitHub`}`
  if (step.isHuman && step.skill) return `the user's step: stop and ask them to run /${step.skill}`
  if (step.isInWorktree) return `${ponytailStart}run the ${step.skill} skill through its Phases 1–4; reproduce the bug with a failing red command through the run tool (Bash runs never count), preferably a failing test or a small harness; do not apply the fix in Diagnose; post a diagnosis comment on the issue stating the cause, the red command, and the regression test (or why there is no correct seam), with no required headings; then stop and ask the user to run /flow approve <comment URL>; if no command reproduces the bug, stop and tell the user they may run /flow skip diagnose <reason>`
  if (step.skill && !step.observe) return `run the ${step.skill} skill`
  if (step.isUnlocking) return ponytailStart + (state.factCode === 'verify-not-run' ? 'call the verify tool on this tree (finish any change still in progress first)' : describeCode(position))
  if (step.observe === 'verify.passed') return position.verify.factCode === 'verify-config-missing'
    ? "propose the minimum .claude/working-agreement.json: rules mapping path globs to the targeted check each change needs, as argvs taken from the project's docs, scripts or CI (workspaces, manifests, CI paths: filters), never the full suite, which CI runs; a change no rule matches is left to CI; argv only, strict keys (always, rules, timeoutMinutes, waitForCiLabels, issues, $schema), sub-packages as [\"sh\",\"-c\",\"cd pkg && …\"]; write it on the unit's branch as a normal change, ship it in its PR, then stop and ask the user to approve it from their own terminal with the command the pane names" : position.verify.isWaitingApproval
    ? `end your turn and ask the user to approve the Verify config from their own terminal, never from a session: ${position.verify.approval ?? 'the command the pane names'}` : position.verify.isRunning ? "wait for this session's Verify call to end" : 'call the verify tool'
  if (step.observe === 'commit') {
    const target = pullRequest?.baseRefName && pullRequest.baseRefName !== git?.base ? pullRequest.baseRefName : 'the default branch'
    const sharedBranch = position.slice?.isShared
      ? `; this branch carries another unit's commits: bring ${target} in with a merge, never a rebase (a rebase leaves the earlier units' PR step not done)` : ''
    if (!step.skill) return `stop and give the user the git add, git commit and git push commands to run (never commit or push yourself)${sharedBranch}`
    return skills.includes(step.skill)
      ? `stop and ask the user to run the commit commands ${step.skill} produced, then push the branch (never commit or push yourself; no need to run it again)${sharedBranch}`
      : `run the ${step.skill} skill, then stop and ask the user to run the commands it produced and push the branch (never commit or push yourself)${sharedBranch}`
  }
  // why: a held unit's merge or PR is the one the hierarchy refuses, so the step names the hold and never the action it forbids.
  if ((step.observe === 'integrated' || step.observe === 'pr.created') && state.fact === facts.hierarchyHeld) {
    const hold = state.detail ?? state.fact
    return `stop and tell the user the issue hierarchy holds this unit: ${hold} (never merge or open the PR yourself)`
  }
  // why: the merge is a commit, which only the user makes, so the step only follows the ancestry git then reports.
  if (step.observe === 'integrated') {
    const { integration } = position
    if (!integration) return 'retry; if it keeps failing, stop and tell the user'
    if (integration.state === 'unknown-end') {
      return integration.end.kind === 'ambiguous'
        ? `stop and tell the user: ${describeUnknownEnd(integration.end)}, so this unit cannot be judged until ${integration.parent} reaches one of the observed ends`
        : integration.end.kind === 'unreadable'
          ? `retry; if it keeps failing, stop and tell the user: ${describeUnknownEnd(integration.end)}`
          : `stop and tell the user: ${describeUnknownEnd(integration.end)}, so this unit can no longer be judged`
    }
    if (integration.state === 'deleted-unmerged') {
      return `the user's step: stop and ask them to run ${integration.command} to restore the branch, then merge this unit into ${integration.parent} (never do either yourself)`
    }
    if (integration.state === 'integrated' || integration.state === 'delivered') return `the user's step: merge this unit into ${integration.parent}`
    // why: The gap is the parent's delivery, so the child's worktree holds nothing left to do.
    if (integration.state === 'stranded') return `the user's step: stop and ask them to run a Close out on ${integration.parent} that opens a new PR containing this unit (nothing to do in this worktree)`
    const pullRequest = integration.childPullRequest ? `merge PR #${integration.childPullRequest} and fetch, or ` : ''
    return `the user's step: stop and ask them to ${pullRequest}run ${integration.command} to merge this unit into ${integration.parent} (never merge yourself)`
  }
  if (step.observe === 'pr.created') {
    if (state.factCode === 'github-unreachable') return 'retry; if it keeps failing, stop and tell the user'
    if (state.factCode === 'read-failed') return `stop and tell the user: ${state.detail ?? state.fact ?? 'a GitHub read failed'}`
    if (state.factCode === 'pr-ambiguous') return 'stop and ask the user which PR delivers this unit and to close the others'
    if (state.factCode === 'child-end-unknown') return "the user's step: stop and ask them to check that the child's work is merged, then add its Closes line to the PR or close its issue (never do either yourself)"
    if (state.factCode === 'child-unmerged') return "the user's step: stop and ask them to restore the child's branch and merge it into this branch, or add its Closes line to the PR or close its issue (never do any of it yourself)"
    if (state.factCode === 'base-mismatch') {
      const target = `so the unit's base is taken from ${pullRequest?.baseRefName ?? "the PR's base"}`
      return position.flow.declaredBy === 'human'
        ? `stop and ask the user to run /flow ${[session.flow, ...session.issues.map(number => `#${number}`)].join(' ')} again, ${target}`
        : `call declare_flow again with the same flow and issues, ${target}`
    }
    // why: Only a Close out's PR closes the children's issues, so a unit that would deliver the round otherwise leaves them open.
    const round = session.flow !== 'close-out' && isIntegrationBranch(position.children ?? [])
      ? "; this branch is an integration branch: its round is delivered by a Close out, whose PR also closes the integrated child units' issues" : ''
    const closeOut = round + '; before the unit counts as finished, record on the issue or PR any session context no issue captured (a dead end explored, an approach ruled out)'
    if (state.factCode === 'push-required') return `stop and ask the user to push the branch${pullRequest ? ` to PR #${pullRequest.number}` : ''}${closeOut}`
    const isOpen = pullRequest?.state === 'OPEN'
    const pushFirst = isPushed ? '' : 'stop and ask the user to push the branch, then '
    const closing = step.requires === 'closes' ? listDeliveredIssues(session.flow, session.issues, position.children ?? []).map(number => `Closes #${number}`) : []
    const body = closing.length ? ` (body must carry ${closing.join(', ')})` : ''
    // why: the delivered label is applied by hand, so the mod states its rule and leaves the list of labelled issues to the agent.
    const labelled = step.requires === 'closes' ? '; the PR body also carries Closes #<n> for each open issue labelled delivered whose work was delivered elsewhere or without code' : ''
    if (!step.skill) return (isOpen ? `stop and ask the user to push the branch to PR #${pullRequest.number}` : `${pushFirst}open the PR with gh pr create`) + closeOut + labelled
    return `${pushFirst}run the ${step.skill} skill to ${isOpen ? `update PR #${pullRequest.number}` : 'open the PR'}${body}${closeOut}${labelled}`
  }
  return step.label
}

/**
 * Directs code work through the branch prerequisite and Verify tool.
 * @param position - The unit's current position.
 * @returns The next actions required for the Code step.
 */
function describeCode(position: Position): string {
  const git = checkoutOf(position)
  const steps = git && isOnBase(git) ? [`first ${describeLandingRule(git.base)}`] : []
  const diagnosis = position.flow.steps.find(step => step.isInWorktree)?.skill
  const change = isCodeJudgedByFix(position.flow, position.unit)
    ? `resume the ${diagnosis} skill at Phase 5: write the regression test if the red is not already one, apply the approved fix, rerun the red command's argv through the run tool until it passes (the green; Bash runs never count), do the Phase 6 cleanup, then call the verify tool`
    : 'make the change, then call the verify tool'
  return [...steps, change].join(', then ')
}
