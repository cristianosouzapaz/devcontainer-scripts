import type { ApprovedRed, FlowStepState, IssueComment, IssueRead, RunRecord, SubIssueInfo } from '../../types'
import type { GitState } from '../lib/git'
import type { CiState } from './ci-blocker'
import { hasDiagnoseStep, isDeliveryStep } from './flow-definitions'
import type { FlowDefinition, Step } from './flow-definitions'
import { findEarliestRed } from './records'
import type { Identity, IssueInfo, PullRequest, Session, Unit } from './records'
import { facts } from './facts'
import { formatIssueReferences } from './messages'
import { describeReadFailure } from './read-direction'
import type { Read, ReadFailure } from '../lib/read'
import { unreachable } from '../lib/gh-call'

/** Selects an action independently of the displayed fact's wording. */
type FactCode = 'verify-config-missing' | 'verify-not-run' | 'github-unreachable' | 'read-failed' | 'git-unreadable' | 'push-required' | 'pr-ambiguous' | 'base-mismatch'
  | 'child-end-unknown' | 'child-unmerged'

/** Holds a step of the declared flow and where it stands. */
interface StepStateFields {
  step: Step
  /** The pane's wording, at most `maxFactLength` characters. */
  fact?: string
  /** The full wording, for `/flow status` and the agent, when the fact names its subject briefly. */
  detail?: string
  factCode?: FactCode
  need?: DiagnoseNeed
  /** The approved comment Diagnose's comments lack, and the session whose cache lacks it, for the need's sentence. */
  miss?: DiagnoseMiss
  /** The user-only `/flow` command the current step waits on, which the idle report names as the approval it waits for. */
  command?: string
  isError: boolean
  isWaitingApproval: boolean
}

interface SkippedStepState extends StepStateFields { state: 'skipped'; reason: string | undefined }
interface ActiveStepState extends StepStateFields { state: Exclude<FlowStepState, 'skipped'> }
/** Holds a step and the facts permitted by its resolved state. */
export type StepState = SkippedStepState | ActiveStepState

/**
 * A session's place in the Verify queue, worded once for the pane's `Queue` row and once for the sidebar's step suffix: a wait, or a failed
 * read of the queue list or its CI marker, which an ordinary wait never stands for.
 */
export type QueueLine = { kind: 'waiting'; pane: string; sidebar: string } | { kind: 'unreadable'; pane: string; sidebar: string }

/** Holds the Verify fact and whether selected commands passed on the current slice. */
interface VerifyState {
  fact?: string
  detail?: string
  factCode?: FactCode
  command?: string
  isError?: boolean
  isWaitingApproval?: boolean
  isVerified: boolean
  /** Whether the change has reached Verify, which ends Code: a run of any outcome exists on the current tree and base, this session's Verify call holds or waits for its queue turn on them, or the config keeps Verify from running. */
  isReached: boolean
  /** The terminal command that approves the config, while it is unapproved; the user runs it in their own terminal. */
  approval?: string
  /** The unapproved config's blob id, alongside its approval command. */
  approvalBlob?: string
  /** Whether this session's Verify call holds or waits for its queue turn on the slice's tree and base, which no older record then decides. */
  isRunning?: boolean
  /** This session's place in the repository's Verify queue while it waits there or holds it for CI, worded for the pane and the sidebar. */
  queued?: QueueLine
  /** The run that decides Verify, as `<run id> in <unit>`, named by /flow status. */
  run?: string
}

/** Holds whether a GitHub-judged step is done and the first fact that prevents it. */
type IssueJudgement = IssueDone | IssuePending
interface IssueJudgementFlags { isError?: boolean; isWaitingApproval?: boolean }
interface IssueDone extends IssueJudgementFlags { done: true; fact?: never; detail?: never }
interface IssuePending extends IssueJudgementFlags { done: false; fact?: string; detail?: string }

interface DiagnosePending extends IssuePending {
  need: DiagnoseNeed
  command?: string
  miss?: DiagnoseMiss
}

/**
 * Names the first unmet Diagnose requirement independently of its wording: `refresh` when a session's cached comments lack the approved
 * comment, which proves no absence, and `reapprove` when a fresh read lacks it and holds no replacement after the red.
 */
export type DiagnoseNeed = 'red' | 'issue' | 'comments' | 'comment' | 'approval' | 'refresh' | 'reapprove'

/** Whose comments Diagnose is judged on: a session's cached list, or a fresh read, whose bodies tell a delegated record from a diagnosis. */
export type DiagnoseSource = { kind: 'cache'; sessionId: string } | { kind: 'fresh' }

/** The approved comment Diagnose's comments lack, with the session whose cache lacks it; a fresh read names none. */
export interface DiagnoseMiss { approval: string; sessionId?: string }

/** Holds a done Diagnose with the creation time of its approved comment; a concluded unit has none. */
interface DiagnoseDone extends IssueDone { approvedAt?: number }

/** Keeps agent requirements separate from the pane's short facts. */
export type DiagnoseJudgement = DiagnoseDone | DiagnosePending

/** Names the steps whose state comes from declared issue facts and the unit's provenance. */
export type IssueStepId = 'grill' | 'spec' | 'triage' | 'map' | 'tickets'

/** A declared issue's number with its facts as last read from GitHub, absent when none were read. */
type DeclaredIssue = [number, IssueInfo | undefined]

/** What an issue step is judged on beyond the labels: the skills the unit started, the numbers of the issues it created, and the write ids of its creates whose number it never learnt. */
interface Provenance { skills: string[]; created: Set<number>; unknown: Set<string> }
interface IssueStepIdentity { id: IssueStepId }
type IssueStep = Step & IssueStepIdentity

/** Holds why an issue step is not complete, with a fact only off the normal path. */
type IssueProblem = Omit<IssuePending, 'done' | 'isWaitingApproval'>

/** The branch slice and content used to judge Code and Commit. */
export interface UnitSlice {
  base: string | null
  end: string
  tree: string | null
  baseTree: string | null
  commits: number
  isClean: boolean
  isFrozen: boolean
  isRewritten: boolean
  isShared: boolean
}

interface CodeSlice extends UnitSlice { tree: string }

/** The git reads a unit's slice is built from, each named when it fails. */
export type SliceReadName = 'tip' | 'worktrees' | 'merge-base' | 'fork-point' | 'count' | 'status' | 'tree' | 'baseTree' | 'ancestry' | 'follow'

/** A slice that was read: null on the default branch or for a branch that does not exist. */
interface SliceFound { isOk: true; value: UnitSlice | null }

/** A slice read that failed: the read, its failure worded in full as `error`, and for an ancestry the base and tip it compared. */
export interface SliceFailure { isOk: false; read: SliceReadName; error: string; failure: ReadFailure; base?: string; tip?: string }

/** What a slice read established: the slice or its proven absence, or the read that failed, which never passes for either. */
export type SliceRead = SliceFound | SliceFailure

/** The fact a step shows for a slice read that failed. */
interface SliceFact { fact: string; detail: string; factCode: FactCode }

/** Holds whether Integrate is done and the fact it shows off the normal path. */
interface IntegrateJudgement { done: boolean; fact?: string; detail?: string }

/** Holds the parent branch every Integrate fact is judged against: the unit's cached base branch. */
interface IntegrationParent { parent: string }

/** Holds an integrated child: its slice has a commit and its end is reachable from the parent's local tip or fetched origin copy. */
interface Integrated extends IntegrationParent {
  state: 'integrated'
  /** An open PR from the parent into the default branch whose head contains the slice end. */
  parentPullRequest?: number
}

/** Holds a child not integrated yet, as its judgement finds it. */
interface Pending extends IntegrationParent {
  state: 'pending'
  /** An open PR from the child into the parent, which only enriches the merge guidance. */
  childPullRequest?: number
}

/** Holds a child not integrated yet, with the merge that integrates it. */
interface NotIntegrated extends Pending {
  /** The user's merge of the child into its parent, resolved from where the parent is checked out. */
  command: string
}

/** Holds a child whose local branch is gone with no single observed slice end, so it is never integrated, stranded or concluded. */
interface EndUnknown extends IntegrationParent { state: 'unknown-end'; branch: string; end: UnknownEndCause }

/** Holds a child whose local branch is gone at an observed slice end the parent does not reach: no merge can name the branch until it is restored. */
interface DeletedUnmerged extends IntegrationParent {
  state: 'deleted-unmerged'
  branch: string
  end: string
  /** The user's `git branch` command that restores the branch at its observed end. */
  command: string
}

/** Holds an integrated child whose parent was delivered to the default branch without its slice end, while no open parent PR carries it. */
interface Stranded extends IntegrationParent {
  state: 'stranded'
  /** The latest merged parent PR, cut after the child, whose head lacks the slice end. */
  pullRequest: number
}

/** Holds an integrated child that a merged parent PR into the default branch carries, while its own conclusion could not be read. */
interface Delivered extends IntegrationParent {
  state: 'delivered'
  /** The merged parent PR whose head contains the slice end. */
  pullRequest: number
}

/** Holds the facts that judge a child unit's Integrate step, read afresh at each judgement. */
export type Integration = Integrated | NotIntegrated | EndUnknown | DeletedUnmerged | Stranded | Delivered

/** Holds a child unit's integration as judged, before any merge guidance is written for it. */
export type ChildIntegration = Integrated | Pending | EndUnknown | DeletedUnmerged | Stranded | Delivered

/** Holds where a child unit stands with its parent branch: its Integrate state, or concluded. */
type ChildState = Exclude<ChildIntegration['state'], 'delivered'> | 'concluded'

/** Holds why a child's slice end is unknown: no session observed it, the observations diverge, or an ancestry read failed. */
export type UnknownEndCause = { kind: 'never-observed' } | { kind: 'ambiguous' } | { kind: 'unreadable'; failure: ReadFailure }

/** Holds a child unit of the unit's branch whose slice end is known, and where it stands. */
interface KnownEndChild { identity: Identity; state: Exclude<ChildState, 'unknown-end' | 'deleted-unmerged'> }

/** Holds a child unit of the unit's branch whose slice end is unknown, with its issues still open. */
interface UnknownEndChild { identity: Identity; state: 'unknown-end'; end: UnknownEndCause; openIssues: number[] }

/** Holds a child unit of the unit's branch deleted at an observed end the branch does not reach, with its issues still open. */
interface DeletedUnmergedChild { identity: Identity; state: 'deleted-unmerged'; command: string; openIssues: number[] }

/** Holds a child unit of the unit's branch and where it stands. */
export type ChildUnit = KnownEndChild | UnknownEndChild | DeletedUnmergedChild

/** Holds what the step states are judged on, beyond the unit's record: observed evidence, read afresh at each judgement. */
export interface Evidence {
  /** The checkout read: found, absent outside a repository, or unreadable with the failure the Code, Commit and PR steps name. */
  git: Read<GitState>
  /** The declared unit's slice, independent of the checkout. */
  slice: UnitSlice | null
  /** The read that failed when the slice could not be read, which the Code, Commit, Verify and PR steps name. */
  sliceFailure?: SliceFailure
  /** The Verify fact and result recomputed for the current slice. */
  verify: VerifyState
  /** The CI state read on the slice end SHA. */
  checks: CiState
  pullRequest?: PullRequest
  prFact?: string
  /** The PR fact's full wording, when the fact names its subject briefly. */
  prDetail?: string
  prFactCode?: FactCode
  /** The Integrate facts, present only for a child unit. */
  integration?: Integration
  /**
   * The child units of the unit's branch, absent when they could not be read or the unit is a child itself; a unit
   * other than a Close out reads them only up to the first integrated one.
   */
  children?: ChildUnit[]
  /** What holds the unit's Close out by the issue hierarchy: a base it no longer allows, or a descendant not settled in the unit's branch. */
  hierarchyHold?: string
  isConcluded: boolean
}

/** Holds where the session's unit stands in its flow, with the checkout, the Verify state and the CI state of its PR it was judged on. */
export interface Position extends Evidence {
  flow: FlowDefinition
  unit: Unit
  states: StepState[]
  current: StepState | null
  /** Whether the unit's turn ran when the position was observed; a surface that omits it reads the unit as idle. */
  isWorking?: boolean
  /** Whether the create of the unit's open claim still runs in this load, which only that create's own call may settle. */
  isClaimInFlight?: boolean
}

/** Holds a PR step fact and the code that selects its action. */
export type DeliveryFact = Pick<Evidence, 'prFact' | 'prDetail' | 'prFactCode'>

/** The legend entry a step is drawn with. */
export type StepMarkKind = FlowStepState | 'failed' | 'rewritten' | 'waitingApproval'

/** How a step reads on every surface: its legend entry, and the marks that decide its color and fact. */
interface StepMark {
  mark: StepMarkKind
  isMerged: boolean
  isFailed: boolean
  isRunUnrecorded: boolean
  isRewritten: boolean
}

/** A comment's record kind, read from its first line. */
export type RecordKind = 'decision' | 'review' | 'closed' | undefined

/** The first line that marks an issue comment as a delegated decision. */
export const decisionMarker = '## Delegated decision'

/** The first line that marks an issue comment as the review of one delegated decision. */
export const reviewMarker = '## Delegated review'

/** The first line that marks an issue comment as the mod's closing of a decision no review is needed for. */
export const closedMarker = '## Delegated decision closed'

/** The fact a user step shows once its skill started and before it is done. */
const startedFacts: Record<string, string> = { spec: facts.specStarted, tickets: facts.ticketsStarted, triage: facts.triageStarted, map: facts.mapStarted }

/**
 * Names the record a comment's first line marks it as.
 * @param body - The comment's markdown.
 * @returns decision, review, closed, or undefined for any other comment.
 */
export function readRecordKind(body: string): RecordKind {
  const first = body.trim().split('\n')[0]?.trim()
  return first === decisionMarker ? 'decision' : first === reviewMarker ? 'review' : first === closedMarker ? 'closed' : undefined
}

/**
 * Words a failed GitHub read on the PR step: GitHub unreachable, for a retry, only when its error says so; any other failure keeps
 * the read's own fact, for the agent to stop and quote.
 * @param what - The read, named as the detail starts.
 * @param error - The read's error.
 * @param fact - The fact naming what could not be read.
 * @returns The fact, the detail naming the read with its error, and the code that selects the advice.
 */
export const describeFailedRead = (what: string, error: string, fact: string): DeliveryFact => error.startsWith(unreachable)
  ? { prFact: facts.githubUnreachable, prDetail: `${what}: ${error}`, prFactCode: 'github-unreachable' }
  : { prFact: fact, prDetail: `${what}: ${error}`, prFactCode: 'read-failed' }

/**
 * Tells whether the checkout is on its default branch.
 *
 * @param git - The checkout, or null outside a repository.
 * @returns True on the default branch.
 */
export const isOnBase = (git: GitState | null): boolean => !!git && git.branch === git.base

/**
 * Gives the checkout the evidence read, when git found one.
 * @param evidence - The evidence, with its git read.
 * @returns The checkout, or null outside a repository or with git unreadable.
 */
export const checkoutOf = (evidence: Pick<Evidence, 'git'>): GitState | null => evidence.git.kind === 'found' ? evidence.git.value : null

/**
 * Words a slice read that failed as the fact a step shows: an ancestry git could not answer leaves the history unknown, any other read the slice.
 * @param failure - The failed slice read.
 * @returns The fact, the detail naming the read and its check, and the code that selects the retry.
 */
export const describeSliceFailure = (failure: SliceFailure): SliceFact =>
  ({ fact: failure.read === 'ancestry' ? facts.historyUnreadable : facts.sliceUnreadable, detail: failure.error, factCode: 'git-unreadable' })

/**
 * Tells whether the declared unit belongs to the default branch, regardless of the checkout.
 * @param identity - The declared unit, if any.
 * @param git - The checkout's repository and default branch.
 * @returns True when the unit's branch is the default branch.
 */
export const isUnitOnBase = (identity: Identity | null | undefined, git: GitState | null): boolean => !!git && identity?.branch === git.base

/**
 * Tells whether a unit is a child unit: its cached base branch is a parent branch other than the default branch, and it
 * is no Close out, whose own PR delivers its branch whatever that PR's base.
 * @param unit - The unit's record.
 * @param defaultBranch - The default branch, unknown outside a repository.
 * @param isCloseOut - Whether the unit is declared as a Close out.
 * @returns True for a child unit.
 */
export const isChildUnit = (unit: Pick<Unit, 'baseBranch'>, defaultBranch: string | undefined, isCloseOut: boolean): boolean =>
  !isCloseOut && !!defaultBranch && !!unit.baseBranch && unit.baseBranch !== defaultBranch

/**
 * Names why a child's own Integrate cannot be judged: no retry changes a never-observed end, while an ambiguous one is
 * decided once the parent branch reaches one of the observed ends, and an unreadable one once git answers the ancestry it could not.
 * @param end - Why the slice end is unknown.
 * @returns The fact.
 */
export const describeUnknownEnd = (end: UnknownEndCause): string =>
  end.kind === 'ambiguous' ? facts.endAmbiguous : end.kind === 'unreadable' ? `${facts.endUnreadable}: ${describeReadFailure(end.failure)}` : facts.endNeverObserved

/**
 * Judges a child unit's Integrate step: done once the unit is integrated into its parent branch, by SHA ancestry, and not stranded.
 * @param integration - The Integrate facts, absent when they could not be read.
 * @returns Completion and the step's fact: where the integrated slice is delivered from, or why it is not integrated.
 */
function judgeIntegrate(integration: Integration | undefined): IntegrateJudgement {
  if (!integration) return { done: false, fact: facts.integrationUnreadable }
  const { parent } = integration
  if (integration.state === 'integrated') {
    return integration.parentPullRequest ? { done: true, fact: facts.inParentPr(integration.parentPullRequest) } : { done: true, fact: facts.awaitingParentPr, detail: `awaiting ${parent}'s PR` }
  }
  if (integration.state === 'delivered') return { done: true, fact: facts.mergedPr(integration.pullRequest) }
  if (integration.state === 'unknown-end') {
    return integration.end.kind === 'unreadable' ? { done: false, fact: facts.endUnreadable, detail: describeUnknownEnd(integration.end) }
      : { done: false, fact: describeUnknownEnd(integration.end) }
  }
  if (integration.state === 'deleted-unmerged') {
    return { done: false, fact: facts.restoreBranch, detail: `branch ${integration.branch} deleted unmerged at ${integration.end} — restore it with ${integration.command}` }
  }
  if (integration.state === 'stranded') {
    return { done: false, fact: facts.strandedPr(integration.pullRequest), detail: `parent PR #${integration.pullRequest} merged without this unit's commits — deliver it with another PR` }
  }
  // why: not yet in the parent is Integrate's normal state, so it carries no fact: the Merge note already names the command.
  return { done: false }
}

/**
 * Recomputes a position after its session facts change.
 * @param position - The unit and evidence to judge.
 * @param session - The current session facts.
 * @returns The position with freshly resolved states and current step.
 */
export function withStates(position: Omit<Position, 'states' | 'current'>, session: Session): Position {
  const states = resolveStepStates(position.flow, session, position.unit, position)
  return { ...position, states, current: states.find(state => state.state === 'current') ?? null }
}

/**
 * Names a step as the pane and the instruction show it: the PR step names its open or merged PR.
 *
 * @param step - The step.
 * @param pullRequest - The unit's PR read from GitHub, if any.
 * @returns The step's label.
 */
export function formatStepLabel(step: Step, pullRequest: PullRequest | undefined): string {
  return step.observe !== 'pr.created' || !pullRequest || pullRequest.state === 'CLOSED' ? step.label : `PR #${pullRequest.number}`
}

/**
 * Tells whether the unit's current step is its PR step, held back only by a PR whose CI has not passed; a CI read that failed for
 * good is no wait, since no retry ends it.
 *
 * @param position - The unit's position.
 * @returns True while the PR step waits on CI.
 */
export const isCiWait = (position: Position): boolean =>
  position.current?.step.observe === 'pr.created' && position.checks !== 'off' && position.checks !== 'passing' && position.prFactCode !== 'read-failed'

/**
 * Tells whether the unit concluded, or has no current step and either an open PR or, for a child unit, an integrated slice that is not stranded.
 *
 * @param position - The unit's position, or null with no flow declared.
 * @returns True once the unit is finished.
 */
export const isUnitFinished = (position: Position | null): boolean =>
  !!position && (position.isConcluded || (!position.current && (position.pullRequest?.state === 'OPEN' || isIntegrateDone(position.integration))))

/**
 * Tells whether a unit stands at its delivery: its current step is the PR step or Integrate and its slice not rewritten, so the work it
 * delivers is finished and waits on its PR, its CI or its merge; the rule that calls a unit finished, the
 * coordinator's idle exemption, and a ready child's merge share it.
 * @param position - The unit's position, or null with no flow declared.
 * @returns Whether it does.
 */
export const isDeliveryPosition = (position: Position | null): boolean =>
  !!position?.current && isDeliveryStep(position.current.step) && !position.slice?.isRewritten

/**
 * Tells whether a step's error is a failure: only a Verify run or a delivery fails, while any other step's error is
 * an unreadable fact it still waits on.
 * @param entry - The step's resolved state.
 * @returns Whether the current step failed.
 */
const isStepFailed = (entry: StepState): boolean =>
  entry.isError && entry.state === 'current' && (entry.step.observe === 'verify.passed' || isDeliveryStep(entry.step))

/**
 * Marks a step for every surface that draws one. Rewritten history wins over everything, then a merged delivery,
 * then a failure, then a wait on the user's approval, then the step's state; a Verify run that changed the tree
 * is no failure of the current tree, so it leaves the step in progress.
 * @param entry - The step's displayed state.
 * @param position - The unit's position.
 * @param isTreeChanged - Whether the last Verify run changed the tree and so left no record.
 * @returns The step's legend entry and marks.
 */
export function markStep(entry: StepState, position: Position, isTreeChanged: boolean): StepMark {
  const isRewritten = !!position.slice?.isRewritten
  const isCurrent = entry.state === 'current'
  // why: the unrecorded run explains Code only while Code waits on a Verify run; any other Code blocker, an approval included, must stay shown.
  const isRunUnrecorded = isTreeChanged && !isRewritten && isCurrent && !entry.isWaitingApproval && (entry.step.id === 'verify' || entry.factCode === 'verify-not-run')
  const isMerged = !isRewritten && position.isConcluded && isDeliveryStep(entry.step) && !!position.pullRequest
  const isFailed = !isRewritten && !isRunUnrecorded && isStepFailed(entry)
  return {
    // why: a unit whose turn runs still acts, so its step reads in progress rather than waiting on someone else.
    mark: isRewritten ? 'rewritten' : isMerged ? 'done' : isFailed ? 'failed' : isCurrent && entry.isWaitingApproval && !position.isWorking ? 'waitingApproval' : entry.state,
    isMerged, isFailed, isRunUnrecorded, isRewritten,
  }
}

/**
 * Judges the evidence as it will stand once a file write in flight lands: the tree no longer matches any Verify run,
 * so a passed Verify is out of date before the write reaches the disk.
 * @param evidence - What the checkout and the Verify runs show now.
 * @returns The evidence with the slice's tree marked as being written and Verify neither reached nor passed.
 */
export function withPendingWrite<T extends Evidence>(evidence: T): T {
  const { slice, verify } = evidence
  if (!slice || slice.isRewritten || !slice.tree) return evidence
  const { approval, approvalBlob, queued } = verify
  return { ...evidence, slice: { ...slice, tree: `${slice.tree}+write` },
    verify: { isVerified: false, isReached: false, ...(approval ? { approval, approvalBlob } : {}), ...(queued ? { queued } : {}) } }
}

/**
 * Tells whether a child's Integrate facts show it integrated: awaiting or in its parent's PR, or carried by a merged one.
 * @param integration - The Integrate facts, absent for a unit that is no child or when they could not be read.
 * @returns True for an integrated child that is not stranded.
 */
const isIntegrateDone = (integration: Integration | undefined): boolean => integration?.state === 'integrated' || integration?.state === 'delivered'

/**
 * Projects the states for display: a done step after the current step shows as pending, because no later step has been reached
 * and its fact may describe an earlier slice. Guidance and judgements read the real states, never this projection.
 *
 * @param states - The unit's resolved step states.
 * @returns The states to render, with skipped steps and every step up to the current one unchanged.
 */
export function projectDisplayStates(states: StepState[]): StepState[] {
  const currentIndex = states.findIndex(entry => entry.state === 'current')
  return states.map((entry, index): StepState => {
    if (currentIndex < 0 || index <= currentIndex || entry.state !== 'done') return entry
    const { fact, factCode, ...rest } = entry
    return { ...rest, state: 'pending' }
  })
}

/**
 * Lists the labels of the session's first declared issue, the one the pane shows, as last read from GitHub.
 *
 * @param session - The session.
 * @returns The first issue's labels, or none.
 */
export const listDeclaredLabels = (session: Session): string[] => {
  const info = session.issues[0] === undefined ? undefined : session.info[session.issues[0]]
  return info && 'labels' in info ? info.labels : []
}

/**
 * Judges every declared issue, stopping at its first unmet condition.
 * @param declared - The declared issues, each with its number, as last read from GitHub.
 * @param judge - The condition each readable issue must satisfy, given its number.
 * @returns Completion or the first missing fact or unmet condition.
 */
const judgeIssues = (declared: DeclaredIssue[], judge: (info: IssueRead, number: number) => IssueProblem | undefined): IssueJudgement => {
  if (!declared.length) return { done: false }
  for (const [number, info] of declared) {
    if (!info) return { done: false, fact: facts.issueFactsUnavailable, isError: true }
    if ('error' in info) return { done: false, fact: facts.issueUnreadable, detail: info.error, isError: true }
    const problem = judge(info, number)
    if (problem) return { done: false, ...problem }
  }
  return { done: true }
}

/**
 * Reads what a unit's issue steps are judged on beyond the labels: the skills it started and the issues it created.
 * @param unit - The unit's record.
 * @returns Its provenance.
 */
const readProvenance = (unit: Pick<Unit, 'skills' | 'created'>): Provenance =>
  ({ skills: unit.skills, created: new Set((unit.created ?? []).flatMap(entry => entry.number === undefined ? [] : [entry.number])),
    unknown: new Set((unit.created ?? []).flatMap(entry => entry.number === undefined ? [entry.writeId] : [])) })

/**
 * Tells whether an issue fact proves a step's skill ran: an issue this unit did not create was specified elsewhere, while one it created
 * needs the step's own skill recorded, whoever labelled it.
 * @param provenance - The unit's skills and created issues.
 * @param skill - The step's skill.
 * @param number - The issue.
 * @returns Whether the issue counts.
 */
const isCredited = (provenance: Provenance, skill: string, number: number): boolean => provenance.skills.includes(skill) || !provenance.created.has(number)

/**
 * Tells whether a child proves a step's skill ran, as {@link isCredited} does, while the unit waits on creates whose number it never
 * learnt: a child is then made elsewhere only once its body was read and carries none of their write ids.
 * @param provenance - The unit's skills, created issues and unnumbered write ids.
 * @param skill - The step's skill.
 * @param child - The child, with the write id its body carries.
 * @returns Whether the child counts.
 */
const isChildCredited = (provenance: Provenance, skill: string, child: SubIssueInfo): boolean => isCredited(provenance, skill, child.number)
  && (provenance.skills.includes(skill) || !provenance.unknown.size || (child.writeId !== undefined && (child.writeId === null || !provenance.unknown.has(child.writeId))))

/**
 * Tells whether a step's id is judged from declared issue facts.
 * @param step - The flow step to classify.
 * @returns Whether the step depends on declared issue facts.
 */
const isIssueStep = (step: Step): step is IssueStep => ['grill', 'spec', 'triage', 'map', 'tickets'].includes(step.id)

/**
 * Judges an issue-driven step from the facts already read from GitHub and the unit's provenance.
 * @param id - The issue-driven step to judge.
 * @param declared - The declared issues, with their numbers, as last read from GitHub.
 * @param provenance - The skills the unit started and the issues it created.
 * @returns Completion or the first fact preventing the step from completing.
 */
const judgeIssueStep = (id: IssueStepId, declared: DeclaredIssue[], provenance: Provenance): IssueJudgement => {
  const spec = (): IssueJudgement => judgeIssues(declared, (info, number) => info.labels.includes('ready-for-agent') && isCredited(provenance, 'to-spec', number) ? undefined : {})
  if (id === 'grill') return provenance.skills.includes('grilling') ? { done: true } : spec()
  if (id === 'spec') return spec()
  if (id === 'triage') return judgeIssues(declared, (info, number) => {
    if ((info.labels.includes('ready-for-agent') || info.labels.includes('ready-for-human')) && isCredited(provenance, 'triage', number)) return undefined
    return info.labels.includes('needs-info') ? { fact: facts.needsInfo } : info.labels.includes('wontfix') ? { fact: facts.wontfix } : {}
  })
  if (id === 'map') return judgeIssues(declared, (info, number) => {
    if (!info.labels.includes('wayfinder:map') || !isCredited(provenance, 'wayfinder', number)) return {}
    if (info.subIssues && !Array.isArray(info.subIssues)) return { fact: facts.subIssuesUnreadable, detail: info.subIssues.error, isError: true }
    const mapped = (info.subIssues ?? []).filter(subIssue => subIssue.labels.some(label => label.startsWith('wayfinder:')))
    return mapped.length && mapped.every(subIssue => subIssue.state === 'closed') ? undefined : {}
  })
  return judgeIssues(declared, info => {
    if (info.subIssues && !Array.isArray(info.subIssues)) return { fact: facts.subIssuesUnreadable, detail: info.subIssues.error, isError: true }
    return info.subIssues?.some(subIssue => subIssue.labels.includes('ready-for-agent') && isChildCredited(provenance, 'to-tickets', subIssue)) ? undefined : {}
  })
}

/**
 * Judges whether an issue-driven step is done for a unit from its session's issue facts alone, as a write guard needs it before the write.
 * @param id - The step.
 * @param session - The session, which holds the declared issues as last read from GitHub.
 * @param unit - The unit's skills and created issues.
 * @returns Whether the step is done.
 */
export function isIssueStepDone(id: IssueStepId, session: Pick<Session, 'issues' | 'info'>, unit: Pick<Unit, 'skills' | 'created'>): boolean {
  return judgeIssueStep(id, session.issues.map((number): DeclaredIssue => [number, session.info[number]]), readProvenance(unit)).done
}

/**
 * Decides where each step stands from its stored evidence, issue labels and the live checkout.
 * Done wins over explicit skips; an optional step not done is skipped until its skill starts.
 *
 * @param flow - The declared flow.
 * @param session - The session, which holds the declared issues as last read from GitHub.
 * @param unit - The unit.
 * @param evidence - What the checkout, the verify runs and CI show now.
 * @returns The flow's steps with their states; Verify is always present.
 */
export function resolveStepStates(flow: FlowDefinition, session: Session, unit: Unit, evidence: Evidence): StepState[] {
  const { slice, verify, checks } = evidence
  const git = checkoutOf(evidence)
  // why: with git unreadable no slice was read, so a re-declare would not help: the steps that read the checkout name the git failure instead.
  const gitFact = evidence.git.kind === 'unreadable'
    ? { fact: facts.gitUnreadable, detail: describeReadFailure(evidence.git.failure), factCode: 'git-unreadable' as const }
    : evidence.sliceFailure ? describeSliceFailure(evidence.sliceFailure) : undefined
  const steps = flow.steps
  const hasSlice = !!slice && !slice.isRewritten
  const isOnDefault = isUnitOnBase(session.unit, git)
  const isCodeChanged = hasCodeChange(slice)
  const isCommitDone = hasSlice && slice.commits > 0 && slice.isClean
  const isCiGreen = checks === 'passing'
  const diagnose: DiagnoseJudgement = evidence.isConcluded ? { done: true } : judgeDiagnose(unit, session.issues, session.info, { kind: 'cache', sessionId: session.sessionId })
  const isFixJudged = isCodeJudgedByFix(flow, unit)
  const hasFixGreen = diagnose.done && diagnose.approvedAt !== undefined && !!findFixGreen(unit.runs, diagnose.approvedAt, unit.approvedRed)
  const isCodeWritten = isCodeChanged && (!isFixJudged || hasFixGreen)
  const declared = session.issues.map((number): DeclaredIssue => [number, session.info[number]])
  const provenance = readProvenance(unit)
  const issueJudgements: Map<Step, IssueJudgement> = new Map(steps.filter(isIssueStep).map(step => [step, judgeIssueStep(step.id, declared, provenance)]))
  // why: an optional step is set aside until its skill starts, which makes it current until it is done or the user skips it.
  const isStarted = (step: Step): boolean => !!step.skill && unit.skills.includes(step.skill)
  const integrate = judgeIntegrate(evidence.integration)
  // why: Integrate facts with no slice come from a deleted child branch: an observed end stands for the work before Integrate, while an unknown end proves none of it, so those steps are set aside rather than done.
  const isBranchGone = !slice && !!evidence.integration
  const isEndUnknown = isBranchGone && evidence.integration?.state === 'unknown-end'

  const isDone = (step: Step): boolean => {
    if (evidence.isConcluded) return true
    if (isBranchGone && !isEndUnknown && step.observe !== 'integrated') return true
    if (step.isInWorktree) return diagnose.done
    if (isIssueStep(step)) return issueJudgements.get(step)?.done ?? false
    if (step.isUnlocking) return isCodeWritten && verify.isReached
    if (step.observe === 'verify.passed') return isCodeChanged && verify.isVerified
    if (step.observe === 'commit') return isCommitDone
    if (step.observe === 'pr.created') {
      return !evidence.hierarchyHold && evidence.pullRequest?.state === 'OPEN' && isCiGreen
    }
    if (step.observe === 'integrated') return !evidence.hierarchyHold && integrate.done
    return false
  }
  const settled = steps.map((step): FlowStepState | null => {
    if (isDone(step)) return 'done'
    if (unit.skips?.some(skip => skip.step === step.id) || (step.isOptional && !isStarted(step)) || (isEndUnknown && step.observe !== 'integrated')) return 'skipped'
    return null
  })
  const currentIndex = settled.indexOf(null)
  const mergedFact = evidence.pullRequest ? facts.mergedPr(evidence.pullRequest.number) : facts.merged
  return steps.map((step, index): StepState => {
    const state = settled[index] ?? (index === currentIndex ? 'current' : 'pending')
    const judgement = isIssueStep(step) ? issueJudgements.get(step) : undefined
    const shared = {
      step,
      isError: !!(isIssueStep(step) ? judgement?.isError : step.isInWorktree ? diagnose.isError
        : step.observe === 'verify.passed' ? verify.isError : step.observe === 'pr.created' ? checks === 'failing' : step.observe === 'integrated' && evidence.integration?.state === 'stranded'),
      isWaitingApproval: step.observe === 'verify.passed' ? verify.isWaitingApproval === true : !!step.isInWorktree && diagnose.isWaitingApproval === true,
      ...(state === 'current' && isIssueStep(step) ? { fact: judgement?.fact ?? (step.isHuman && isStarted(step) ? startedFacts[step.id] : undefined), detail: judgement?.detail } : {}),
      ...((step.isUnlocking || step.observe === 'commit') && !isBranchGone ? gitFact ?? { fact: isOnDefault ? facts.redeclareOnBranch
        : !slice ? facts.redeclareSliceUnavailable
        : step.isUnlocking ? (isCodeWritten ? describeMissingVerify(unit, slice) : undefined)
        : slice.commits === 0 ? undefined : facts.uncommitted } : {}),
      // why: while the unit still works, an unapproved config is a note on Code, never a wait: the unit has more to do before it.
      ...(step.isUnlocking && !isBranchGone && !isOnDefault && slice && !verify.isReached && verify.approval ? { fact: facts.verifyConfigUnapproved } : {}),
      ...(step.isUnlocking && !isOnDefault && isCodeWritten && !verify.isReached ? { factCode: 'verify-not-run' as const } : {}),
      ...(step.observe === 'verify.passed' ? { fact: verify.fact, detail: verify.detail, factCode: verify.factCode } : {}),
      ...(state === 'current' && step.observe === 'verify.passed' && verify.command ? { command: verify.command } : {}),
      ...(step.observe === 'pr.created' ? evidence.isConcluded ? { fact: mergedFact, factCode: evidence.prFactCode }
        : gitFact ?? (evidence.hierarchyHold ? { fact: facts.hierarchyHeld, detail: evidence.hierarchyHold }
          : { fact: evidence.prFact, detail: evidence.prDetail, factCode: evidence.prFactCode }) : {}),
      ...(step.observe === 'integrated' ? evidence.isConcluded ? { fact: mergedFact }
        : evidence.hierarchyHold ? { fact: facts.hierarchyHeld, detail: evidence.hierarchyHold } : { fact: integrate.fact, detail: integrate.detail } : {}),
      ...(step.isInWorktree ? { fact: diagnose.fact, detail: diagnose.detail, ...(!diagnose.done ? { need: diagnose.need, ...diagnose.miss ? { miss: diagnose.miss } : {} } : {}) } : {}),
      ...(state === 'current' && step.isInWorktree && !diagnose.done && diagnose.command ? { command: diagnose.command } : {}),
    }
    if (state === 'skipped') {
      const unread = step.isOptional && judgement?.isError ? judgement : undefined
      const chosen = unit.skips?.find(skip => skip.step === step.id)?.reason ?? (isEndUnknown && step.observe !== 'integrated' ? facts.branchDeleted
        : undefined)
      // why: a skipped step's detail must word its skip reason, never the step's own fact, so the shared detail is dropped.
      const { detail, ...rest } = shared
      return { ...rest, state, reason: chosen ?? unread?.fact, ...(!chosen && unread?.detail ? { detail: unread.detail } : {}) }
    }
    return { ...shared, state }
  })
}

/**
 * Tells whether Code waits for the approved fix to pass: the flow has a Diagnose step and the unit has not skipped it.
 * @param flow - The declared flow.
 * @param unit - The unit and its skips.
 * @returns True when Code needs a fix green besides a change.
 */
export const isCodeJudgedByFix = (flow: FlowDefinition, unit: Pick<Unit, 'skips'>): boolean =>
  hasDiagnoseStep(flow) && !unit.skips?.some(skip => skip.step === 'diagnose')

/**
 * Finds the latest pass after a time of a red's argv on different content: the approval's pinned red when given, otherwise
 * any earlier failing run, for an approval with no pinned red.
 * @param runs - The unit's command history.
 * @param after - The time the pass must come strictly after.
 * @param pinned - The red the approval was granted on, if recorded.
 * @returns The matching pass, if any.
 */
export function findFixGreen(runs: RunRecord[], after: number, pinned?: ApprovedRed): RunRecord | undefined {
  const reds = pinned ? [pinned] : runs.filter(run => run.outcome.kind !== 'pass')
  return [...runs].sort((a, b) => b.at - a.at).find(green => green.outcome.kind === 'pass' && green.at > after && reds.some(red =>
    red.at < green.at && red.tree !== green.tree && JSON.stringify(red.argv) === JSON.stringify(green.argv)))
}

/**
 * Judges Diagnose from the approval's pinned red, or else the command history, against issue comments and the user's approval.
 * @param unit - The unit's runs, approval and pinned red.
 * @param issues - The declared issues.
 * @param info - Their GitHub facts, as the source read them.
 * @param source - Whose comments these are: a session's cache, whose lack of the approved comment proves no absence, or a fresh read.
 * @returns Completion, with the approved comment's creation time, or the first unmet condition; a wait for approval carries the command that
 * approves the newest comment, and a fresh read that lacks the approved comment waits for the approval of a replacement after the red.
 */
export function judgeDiagnose(unit: Pick<Unit, 'runs' | 'approval' | 'approvedRed'>, issues: number[], info: Record<string, IssueInfo>, source: DiagnoseSource): DiagnoseJudgement {
  const red = (unit.approval && unit.approvedRed) || findEarliestRed(unit.runs)
  if (!red) return { done: false, need: 'red' }
  if (!issues.length) return { done: false, need: 'issue' }
  const comments: IssueComment[] = []
  for (const number of issues) {
    const issue = info[number]
    if (!issue || 'error' in issue) return { done: false, need: 'comments', fact: issue ? facts.issueUnreadable : facts.issueFactsUnavailable, ...(issue ? { detail: issue.error } : {}) }
    if (!issue.comments || !Array.isArray(issue.comments)) return { done: false, need: 'comments', fact: facts.issueCommentsUnavailable, ...(issue.comments ? { detail: issue.comments.error } : {}) }
    comments.push(...issue.comments)
  }
  const after = comments.filter(comment => Date.parse(comment.createdAt) > red.at)
  if (unit.approval && !comments.some(comment => comment.url === unit.approval)) {
    if (source.kind === 'cache') {
      return { done: false, need: 'refresh', fact: facts.approvalNotCached, miss: { approval: unit.approval, sessionId: source.sessionId },
        detail: `${facts.approvalNotCached}: the approved comment ${unit.approval} is not among the comments session ${source.sessionId} caches for ${formatIssueReferences(issues, ' or ')}; /flow status refreshes them` }
    }
    // why: a delegated record the coordinator or the mod posted after the red is no diagnosis, so it never stands in for the lost one.
    const replacements = after.filter(comment => readRecordKind(comment.body ?? '') === undefined)
    const miss = { approval: unit.approval }
    if (!replacements.length) return { done: false, need: 'reapprove', miss }
    return { done: false, need: 'approval', fact: facts.waitingForReplacement, isWaitingApproval: true, command: `/flow approve ${findNewest(replacements).url}`, miss }
  }
  if (!after.length) return { done: false, need: 'comment' }
  const approved = after.find(comment => comment.url === unit.approval)
  if (!approved) return { done: false, need: 'approval', fact: facts.waitingForApproval, isWaitingApproval: true, command: `/flow approve ${findNewest(after).url}` }
  return { done: true, approvedAt: Date.parse(approved.createdAt) }
}

/**
 * Finds the newest of some comments, the later one on a tie.
 * @param comments - The comments, at least one.
 * @returns The newest.
 */
function findNewest(comments: IssueComment[]): IssueComment {
  return comments.reduce((latest, comment) => Date.parse(comment.createdAt) >= Date.parse(latest.createdAt) ? comment : latest)
}

/**
 * Identifies an available, unrevised slice with content different from its base.
 * @param slice - The current unit slice, or null when unavailable.
 * @returns Whether the slice has a code change and a usable tree.
 */
export const hasCodeChange = (slice: UnitSlice | null): slice is CodeSlice => !!slice && !slice.isRewritten && !!slice.tree && (slice.base === null || (!!slice.baseTree && slice.tree !== slice.baseTree))

/**
 * Names why a written change still lacks a Verify run on its tree and base, from the unit's newest Verify record.
 * @param unit - The unit, whose Verify records are newest first.
 * @param slice - The current unit slice.
 * @returns The Code fact naming what the change went back from, none before its first Verify run; shown only while no record matches the slice's tree and base.
 */
function describeMissingVerify(unit: Pick<Unit, 'verifyRuns'>, slice: UnitSlice): string | undefined {
  const latest = unit.verifyRuns[0]
  if (!latest) return undefined
  return latest.tree === slice.tree ? facts.verifyBaseMoved : latest.outcome.kind === 'pass' ? facts.verifyChangedAfterPass : facts.verifyTreeChanged
}
