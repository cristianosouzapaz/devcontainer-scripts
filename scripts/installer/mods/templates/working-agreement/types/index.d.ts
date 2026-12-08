/** A progress node's drawn state: one row of the precedence table, a container's own rule, or `?` with its reason. */
export type ProgressState = 'merged' | 'closed' | 'delivered' | 'working' | 'ready' | 'in' | 'held' | 'blocked' | 'todo' | 'unknown' | 'container-done' | 'container-open'

/** One drawn row of the progress model, in drawn order. */
export interface ProgressNode {
  number: number
  section: 'trunk' | 'branch'
  /** 0 on the trunk; a branch row's nesting below the trunk, from 1. */
  depth: number
  state: ProgressState
  /** The state's leading word: `merged`, `blocked by`, `3 of 5 done`, `?`. */
  word: string
  /** The blockers the state names, each as `#n`, `#n (in #C)`, `#n (outside milestone)` or `#C: #a, #b`. */
  blockers: string[]
  /** What follows ` · `: `merge it`, a container's count, or the unfinished descendants it names. */
  suffix: string | null
  /** Why a `?` state cannot be proven. */
  reason: string | null
  /** The node's trunk position: the index of its merge on the trunk's first-parent chain, oldest first. */
  position: number | null
}

/** Which open integration issue a progress model is of. */
export type ProgressRoadmap = { kind: 'one'; number: number } | { kind: 'none' } | { kind: 'several'; candidates: number[] }

/** The progress model of one observation. */
export interface ProgressModel {
  roadmap: ProgressRoadmap
  /** The root's milestone title, null when it has none. */
  milestone: string | null
  root: number | null
  trunk: string | null
  observed_at: number
  /** When the observation completed, in epoch ms: its age is judged from this, while `observed_at` is the time it shows. */
  completed_at: number
  done: number
  total: number
  /** Whether an open decision ticket sits directly under the root. */
  decisionsOpen: boolean
  nodes: ProgressNode[]
}

/** Holds the number, state and labels of a sub-issue that a flow follows. */
export interface SubIssueInfo {
  number: number
  state: string
  labels: string[]
  /** The write id its body carries, null for none; absent when recorded before the body was read. */
  writeId?: string | null
}
/** Holds a diagnosis comment's identity and creation time from GitHub, and its body when a fresh read for an approval carries it. */
export interface IssueComment { url: string; createdAt: string; body?: string }
/** Holds an issue's title, labels and required facts as last read from GitHub. */
export interface IssueRead {
  state?: string
  title: string
  url?: string
  labels: string[]
  subIssues?: SubIssueInfo[] | ReadFailure
  comments?: IssueComment[] | ReadFailure
  /** The issue's native parent as the issue sync last read it, null for none; absent while no sync recorded it. */
  parent?: number | null
  /** The issue's ancestor chain, nearest first, as the issue sync last read it complete; absent while no sync recorded it. */
  ancestors?: number[]
  /** Why the latest read of the ancestor chain failed, while the chain kept is the last one read complete; absent when that read succeeded. */
  ancestorsFailure?: ReadFailure
}
/** Holds the error when GitHub could not read an issue. */
export interface ReadFailure { error: string }
/** Holds why the latest GitHub read failed, and when the issue facts still shown were read, null when unknown. */
export interface GithubFailure { reason: string; readAt: number | null }
/** Holds either the facts GitHub read for an issue or its read error. */
export type IssueInfo = IssueRead | ReadFailure
/** Counts the writes the session's checks refused, by kind. */
export interface Blocked {
  edits: number
}
/**
 * Marks a handoff still under way, as every module load reads it back: its key, whether the mod started it by itself, when it started,
 * the document it expects (the path its /handoff arguments name), the last Markdown file under the temporary directory a Write, Edit or
 * MultiEdit of its turn was heard on, its /handoff turn once bound,
 * whether a load claimed it, whether it retries a failed one, the id of its /handoff prompt once recorded, and the kind of the API error a StopFailure of that
 * prompt named while its turn ran.
 */
export interface HandoffRunning {
  state: 'running'
  key: string
  isAutomatic: boolean
  startedAt: number
  document: string
  heard?: string
  /** The events the run heard since it started, oldest first and bounded, which every failure of it words. */
  trail?: string[]
  turnId?: string
  /** Set once a load claimed it at its turn end and before that load moved its carry-over to the process state and cleared it here. */
  isClaimed?: true
  isRetry?: true
  promptId?: string
  failure?: string
}
/** Names the API error that ended a /handoff turn: the handoff's key, its /handoff prompt's id when recorded, and the error's kind once known. */
export interface HandoffApiError { key: string; promptId?: string; kind?: string }
/** Marks a handoff that stopped before /clear, and says why, whether it was a retry and the API error that ended its turn, if one did. */
export interface HandoffFailed {
  state: 'failed'
  reason: string
  isRetry?: true
  apiError?: HandoffApiError
}
/** Names where the session's handoff stands. */
export type HandoffState = HandoffRunning | HandoffFailed
/**
 * Marks a cleared session whose carry-over has not finished yet, by the handoff's key and document: the token the carrying load checks
 * after /clear, and `isSubmitted` once its continuation was submitted, which a load taking over settles instead of failing.
 */
export interface HandoffNoticePending { kind: 'pending'; key: string; document: string; isAutomatic: boolean; isSubmitted?: true }
/** Owes the coordinator the news that an automatic handoff continued in this session from its document; `mailId` is the id it is sent under, kept before the send so a retry never sends it twice. */
export interface HandoffNoticeContinued { kind: 'continued'; key: string; document: string; mailId?: string }
/** Owes the coordinator the news that a handoff failed, and why; a reason that words the outcome itself says whether it is retried. */
export interface HandoffNoticeFailed { kind: 'failed'; key: string; reason: string; isOutcomeWorded?: true; mailId?: string }
/** Owes the coordinator the late news that the API error which failed a handoff, keyed by that handoff, was of a transient kind. */
export interface HandoffCorrection { key: string; kind: string; mailId?: string }
/** The handoff notice a session owes its coordinator, each keyed by its handoff, so it is sent once; absent once sent or never owed. */
export type HandoffNotice = HandoffNoticePending | HandoffNoticeContinued | HandoffNoticeFailed
/** Names whether the gh CLI can reach GitHub as a signed-in user. */
export type GithubStatus = 'connected' | 'unreachable' | 'unauth' | 'unknown'
/** Identifies a unit within a repository independently of its chat and flow. */
export interface Identity { branch: string; issues: number[] }
/**
 * Holds a chat's contribution to a repository unit, and the session this chat continues the unit's lifetime from, by a handoff or a
 * re-declaration; the link is the entry's own, never merged across sessions.
 */
export interface UnitEntry extends Unit { identity: Identity; carriedFrom?: string }
/** Holds the default-branch checkout whose tree a call changed. */
export interface DefaultTreeFact { root: string; before: string; after: string }
/** Names why a turn's end could not be checked: the default branch's trees read failed at its start or its end, with git's words. */
export type UncheckedReason = `trees read failed ${'before' | 'after'}: ${string}`
/** Identifies a turn whose effects the turn-end check could not observe, with every reason it met. */
export interface UncheckedFact { toolUseId: string; reasons: UncheckedReason[] }
/** Reports a default-branch checkout that moved during a turn. */
export interface DefaultTreeViolation { kind: 'default-tree'; fact: DefaultTreeFact }
/** Reports a turn the turn-end check could not check. */
export interface UncheckedViolation { kind: 'unchecked'; fact: UncheckedFact }
/** Identifies an observed guarantee fact independently of its call and session. */
export type ViolationFact = DefaultTreeViolation | UncheckedViolation
/** Attributes one fact to every turn of this session whose end observed it, each id carrying the turn prefix. */
export interface ViolationAttribution {
  factId: string
  toolUseIds: string[]
  start: number
  end: number
  sessionId: string
}
/** Counts the unchecked turns with the same reasons since the previous dismissal, at least one. */
export interface UncheckedCount { count: number }
/** An observed guarantee fact together with its attribution to the session's observing turns; an unchecked one also carries its count. */
export type Violation = (DefaultTreeViolation & ViolationAttribution) | (UncheckedViolation & ViolationAttribution & UncheckedCount)
/** A violation's pane row and the fact identity its recorded review names. */
export interface ViolationNote extends FlowRow { factId: string }
/** Holds the versioned, authoritative chat record and its disk mirror. */
export interface SessionRecord {
  v: 1
  sessionId: string
  unit: Identity | null
  units: UnitEntry[]
  info: Record<string, IssueInfo>
  blocked: Blocked
  gh: GithubStatus
  isLong: boolean
  handoff?: HandoffState
  handoffNotice?: HandoffNotice
  handoffCorrection?: HandoffCorrection
  skills?: string[]
  /** The issues this session created before it declared a unit, by write id: the declaration carries them into its unit, as it does the skills. */
  created?: CreatedIssue[]
  violations?: Violation[]
  /** Set only by the user's `/flow coordinate`: the session never writes in the repository. */
  role?: 'coordinator'
  /** The cancels whose tool gate the user's `/flow lift` lifted in this unit, by message id; each is still owed its `done`. */
  liftedCancels?: string[]
}
/**
 * Holds one coordinator's delegation scope, shared with every worktree's sessions: only the coordinator that owns it writes it,
 * and only a `/flow delegate stop` removes it: the coordinator's own, or one from any session once the coordinator is gone.
 */
export interface DelegationScope {
  v: 1
  /** The coordinator session that holds the scope; the file is named after it. */
  sessionId: string
  /** The delegated issues, ascending: the ones the user named and, while `coversCreated`, the ones the coordinator created. */
  issues: number[]
  /** Set by a `/flow delegate` without numbers: each issue the coordinator creates joins `issues`. */
  coversCreated: boolean
  /** The issues spawn admitted through an ancestor in `issues`, ascending, which judgements that never read GitHub count as covered; absent while none is. */
  admitted?: number[]
  /** Set when `/flow delegate` found no GitHub ruleset requiring signed commits, so an unsigned push would not be refused. */
  isPushUnguarded?: true
  /** Set instead when `/flow delegate` could not read whether a ruleset requires signed commits: the failed read, worded for display. */
  pushRulesetFailure?: string
  /** The issues whose triage `/flow delegate triage` handed over, ascending; absent while none is. */
  triage?: number[]
  /** The free text each `/flow delegate` carried after its numbers, verbatim, in the order given; absent while none did. */
  instructions?: string[]
  /** The herdr pane the coordinator ran `/flow delegate` in; absent outside herdr. */
  paneId?: string
  /** The coordinator's process, which tells a unit whether the coordinator still runs; absent where the host does not expose it. */
  host?: ProcessHost
  /** The model this coordinator escalates its units to, as last published, or why its read failed; absent until the first publication. */
  target?: EscalationTarget
}
/** The escalation target a coordinator publishes: the model it read, the account's default as `default`, or the read's failure. */
export type EscalationTarget = { model: string } | { unknown: string }
/** Holds a session's process identity: a pid means nothing outside its pid namespace and boot, and its start time tells a reused pid. */
export interface ProcessHost { pidns: string; pid: number; pidStart: string; bootId: string }
/** Holds the declaration shared by chats with the same identity. */
export interface UnitRecord { v: 1; identity: Identity; flow: string; generation?: string }
/** One child of a queued merge gate: its branch, the tip the call bound, its unit and the merge commit that stacks it. */
export interface GateChild { branch: string; tip: string; unit: Identity; target: string; tree: string }
/** The load that owns a gate record: its module load's token and its process, null where the host does not expose it. */
export interface GateOwner { load: string; host: ProcessHost | null }
/** How a gate ended, as its outcome message words it; `orphaned` is a gate no runner finished. */
export type GateEnd = 'pass' | 'red' | 'not verified' | 'unknown' | 'orphaned'
/**
 * Holds one parent's merge gate, which the coordinator's tick runs in the background: `queued` until its owner's tick starts it,
 * `running`, `finished` once its outcome is settled (its message owed), and `delivered` once the message is in the mailbox; the next
 * merge_child on the parent consumes a finished or delivered record. `beat` is the owner load's last heartbeat.
 */
export interface MergeGateRecord {
  v: 1; gateId: string; parent: string; parentTip: string; root: string; session: string; issue: number; startedAt: number
  children: GateChild[]; owner: GateOwner; beat: number; mailId: string
  state: 'queued' | 'running' | 'finished' | 'delivered'
  outcome?: { end: GateEnd; text: string; to: string }
  /** Why the outcome's message is still owed, kept for plan. */
  sendError?: string
}
/** Holds the slice end of one lifetime of a child unit that one session last observed while its branch was readable. */
export interface ObservedEndRecord { v: 1; identity: Identity; generation: string; end: string }
/** Holds the pull request of a unit's branch as GitHub reports it. */
export interface PullRequest {
  number: number
  state: string
  /** The branch the PR merges into, when read from GitHub. */
  baseRefName?: string
}
/**
 * An issue this unit created through issue_create, by the write id its body's marker carries; the number is absent for a claim the user
 * released while its create's outcome was unknown, whose issue may still turn up carrying that id. `isProduced` marks the issue the unit's
 * flow produced, which no second producing create may follow.
 */
export interface CreatedIssue { writeId: string; number?: number; isProduced?: true }
/**
 * The persisted intent of a producing create: the flow and step it produces for, the issue kind, the write id its body's marker carries,
 * the call that owns it, when it was taken, the issues page a reader checks once its outcome is unknown, and the issue's number once the
 * create returned one. A claim with no number whose call is no longer in flight is uncertain: its create may have landed.
 */
export interface ProducingClaim { flow: string; step: string; kind: string; writeId: string; call: string; at: number; page?: string; number?: number }
/** Records an irrevocable user skip of a whole step. */
export interface StepSkip { step: string; reason: string }
/** A tool run is bound to immutable content and the commands selected for its base. */
export interface VerifyRecord {
  tree: string
  base: string | null
  configBlob: string
  commands: string[][]
  outcome: VerifyOutcome
  runId: string
  at: number
  /** Where the run verified: a unit's own Verify, or the merge_child gate's. */
  stage: VerifyStage
}
/** Names where a Verify runs: a unit's own Verify, or the merge_child gate's on the merged tree. */
export type VerifyStage = 'unit' | 'gate'
/** Holds the latest Verify run on one content key (tree, config blob, commands, stage), repository-wide, and the unit it ran in. */
export interface VerifyEvidence { v: 1; run: VerifyRecord; origin: Identity }
/** Names how a recorded command run ended. */
export type VerifyOutcome = VerifyPass | VerifyFailure | VerifyTimeout
/** Marks a run whose every command exited zero. */
export interface VerifyPass { kind: 'pass' }
/** Holds the exit code or signal of the command that failed a run. */
export interface VerifyFailure { kind: 'fail'; code: number | null; signal: string | null }
/** Holds the time limit a run exceeded. */
export interface VerifyTimeout { kind: 'timeout'; minutes: number }
/** Records a Diagnose command against the branch worktree's content. */
export interface RunRecord {
  argv: string[]
  tree: string
  outcome: VerifyRecord['outcome']
  runId: string
  at: number
}
/** Identifies the failing run an approval refers to. */
export type ApprovedRed = Pick<RunRecord, 'argv' | 'tree' | 'at' | 'runId'>
/** Holds evidence contributed by a chat to a unit. */
export interface Unit {
  base?: string
  /** The branch whose merge-base gave `base`; absent when the base is a declaration tip or no base branch is recorded. */
  baseBranch?: string
  skips?: StepSkip[]
  skills: string[]
  /** The user's steps taken while the unit was delegated, as their commands (`/to-spec`, `/flow skip pr`); the user's own steps are never listed. */
  delegated?: string[]
  verifyRuns: VerifyRecord[]
  /** The unit's own Verify calls that failed or timed out since its last pass; absent before the first one. */
  redVerifies?: number
  runs: RunRecord[]
  approval?: string
  /** The red the approval was granted on, judged instead of the retained runs; absent when the approval pinned no red. */
  approvedRed?: ApprovedRed
  /** The slice whose Verify waited on the config when the user approved it: Code stays ended on it, as after a verify run. */
  verifyApproved?: Pick<VerifyRecord, 'tree' | 'base'>
  /** Separates a new lifetime from earlier chats sharing the same identity. */
  generation?: string
  /** The issues this unit created through issue_create, with their write ids; carried through the attach and the hop as the skills are. */
  created?: CreatedIssue[]
  /** The producing create this unit claimed and has not bound yet. */
  claim?: ProducingClaim
}

/**
 * What a pane row means, declared once per row kind in the row catalog (`rowKinds`):
 * - `error`: a failure or broken guarantee that stays until a person acts; the row always names the act.
 * - `warn`: off the normal path but resolving: the mod retries, a read repeats, or an idle unit waits on someone's routine step.
 * - `info`: normal state, or an event with nothing left to do.
 */
export type Severity = 'info' | 'warn' | 'error'
/** Where a flow step stands for the current unit of work. */
export type FlowStepState = 'done' | 'current' | 'pending' | 'skipped'
/**
 * A labelled line of the Flow pane, such as the branch or a blocked-write count, as `toFlowRow` publishes it: its kind names its entry of
 * the row catalog, its severity colours the key, its value and suffix stay plain, `action` names the act an error row asks for, and
 * `review` names what a review recorded with `d` removes.
 */
export interface FlowRow { kind: string; key: string; value: string; severity: Severity; action?: string; suffix?: string; review?: string }
/**
 * One step of the declared flow with its inline status and symbol styling; `detail` is the pane's fact, at most `maxFactLength` characters; `fullDetail` is its full wording for `/flow status`, when that is longer.
 */
export interface FlowStep { id: string; symbol: string; label: string; state: FlowStepState; detail?: string; fullDetail?: string; isError: boolean; isMerged: boolean; isRewritten: boolean }
/** An issue the session's unit of work resolves; `url` is empty until GitHub has answered with it. */
export interface FlowIssue { number: number; title: string; url: string }
/** Names whether the footer starts a fresh session or continues in a new one. */
export type FooterAction = 'start' | 'continue'
/** What pressing the `Merge` note's copy button answered, shown on its row until the next refresh. */
export type MergeCopy = { isCopied: true } | { isCopied: false; reason: string }
/** Why opening an issue in the browser failed, shown under its row with its web address until the next refresh. */
export interface OpenFailure { issue: number; reason: string; url: string }
/** The pane's closing action, starting fresh or continuing in a new session. */
export interface FlowFooter { action: FooterAction; isRunning: boolean }
/** Names where one command of a run stands. */
export type RunCommandStatus ='waiting' | 'running' | 'passed' | 'failed' | 'timeout' | 'cancelled'
/** Display data only: command status never supplies step evidence. */
export interface RunCommandView {
  argv: string[]
  status: RunCommandStatus
  duration: number
  outcome: string
  output: string
}
/** Names the tool and evidence role a run was started for. */
export type RunKind = 'Verify' | 'Run' | 'red' | 'green'
/** Names the terminal statuses backed by a recorded outcome. */
export type RecordedRunStatus = 'passed' | 'failed' | 'timed out'
/** Names where a whole run stands, live or settled. */
export type RunStatus = 'running' | 'cancelled' | 'tree changed' | 'ended' | RecordedRunStatus
/** Holds the fields every run display shares, whatever its status. */
export interface RunViewFields {
  runId: string
  kind: RunKind
  selection: string
  /** Holds the result only on a Run-log summary rebuilt from a record; live producers omit it. */
  result?: string
  tree: string
  cwd: string
  log: string
  commands: RunCommandView[]
  duration: number
  at: number
}
/** A run stopped because the worktree changed under it, with the files that changed when known. */
export interface ChangedRunView extends RunViewFields { status: 'tree changed'; changed?: string[] }
/** A run that ended with no record known to be written for a reason other than a cancel or a changed tree, labelled with that reason. */
export interface EndedRunView extends RunViewFields { status: 'ended'; label: string }
/** A run in any status other than a changed tree or an ended run's own label. */
export interface SettledRunView extends RunViewFields { status: Exclude<RunStatus, 'tree changed' | 'ended'> }
/** A live run, a terminal display, or a completed record summary. */
export type RunView = SettledRunView | ChangedRunView | EndedRunView
/** Everything the Flow pane draws; the session's state holds it, or null with no flow declared. */
export interface FlowView {
  flow: string
  progress: string
  issues: FlowIssue[]
  pending: string | null
  meta: FlowRow[]
  labels: string[]
  steps: FlowStep[]
  notes: FlowRow[]
  footer: FlowFooter | null
  violations?: ViolationNote[]
  mergeCopy?: MergeCopy
  openFailure?: OpenFailure
  hasRunLog?: boolean
  /** Whether the Flow view offers the Progress view, which only a coordinator's does. */
  hasProgress?: boolean
  selectedRunId?: string
}


/**
 * What this process keeps of its session across a reload of the mod, held by the host for the session (`$.state`: "Named values held by
 * the host for the session", in the pinned engine typings): empty in a new process, and in the session /clear starts, from a moment the
 * host does not name; `shape` names this version, and a value of another shape reads as none.
 */
export interface ProcessState {
  shape: 'v2'
  /** Names this process, so a session mirror written by a module of another process is never judged older than one of this. */
  generation: string
  /** The config blob this session's Verify call was last refused for, unapproved: the unit then waits for its approval. */
  verifyAskedBlob: string | null
  /** The latest states a delegated unit's turn end asked a message for, so each asks once even across a reload. */
  turnEndKeys: string[]
  /** The handoff a load claimed and has not yet carried past /clear, null when none: a reload in between finds it here; past /clear the cleared session's pending notice holds it. */
  handoffCarry: HandoffCarry | null
}

/**
 * A claimed handoff's carry-over intent: its key, its document, whether the mod started it by itself, whether its continuation was
 * submitted, and whether a load heard that continuation enter.
 */
export interface HandoffCarry { key: string; document: string; isAutomatic: boolean; isSubmitted?: true; isEntered?: true }

/** A failed Progress read, labelled by the source that failed: GitHub, git, or the mod's records. */
export interface ProgressReadError { source: 'gh' | 'git' | 'records'; reason: string }

/** The observation running now: when it started, and how many of its node steps are done of the total. */
export interface ProgressUpdating { startedAt: number; done: number; total: number }

/**
 * What the Progress view draws: the model of the last complete observation and the attempt that took it, with the failures since
 * then: the read that failed, and the write of the persisted model that failed.
 */
export interface ProgressSnapshot {
  model: ProgressModel | null
  attempt: number
  readError: ProgressReadError | null
  publishError: string | null
  /** The observation running now, null when none runs. */
  updating: ProgressUpdating | null
  /** When the slot was last written, in epoch ms: the time the model's age is told against. */
  checkedAt: number
}

declare module 'claude-code' {
  interface PluginState {
    // why: the validator reads this shape in place, so it stays inline.
    'working-agreement': { view: FlowView | null; liveRun: RunView | null; paneView: 'flow' | 'run-log' | 'progress'; progress: ProgressSnapshot | null; session: SessionRecord; process: ProcessState }
  }
}
