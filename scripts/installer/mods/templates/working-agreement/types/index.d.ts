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
/**
 * Marks a handoff that stopped before /clear, and says why, whether it was a retry and the API error that ended its turn, if one did, with
 * whether the mod had started that one by itself; its
 * key is absent on a record written before failures carried one.
 */
export interface HandoffFailed {
  state: 'failed'
  key?: string
  reason: string
  isRetry?: true
  isAutomatic?: true
  apiError?: HandoffApiError
}
/** Names where the session's handoff stands. */
export type HandoffState = HandoffRunning | HandoffFailed
/**
 * A handoff this session claimed and handed to /clear: its key, its document, whether the mod started it, the engine process that
 * claimed it, absent where that process's identity could not be read, and the top level of the worktree it was claimed in, absent outside
 * a repository. Only this session writes it; the record that takes the handoff over marks it carried instead.
 */
export interface HandoffClaim { key: string; document: string; isAutomatic: boolean; host?: ProcessHost; root?: string }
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
  /** The handoff this session claimed before its /clear, until this session ends it here; the pane and every handoff start ignore it. */
  claim?: HandoffClaim
  /** The key of the claimed handoff this record took over: the cleared chat's carry-over or recovery, or an ending written in another chat. */
  carried?: string
  skills?: string[]
  /** The issues this session created before it declared a unit, by write id: the declaration carries them into its unit, as it does the skills. */
  created?: CreatedIssue[]
  violations?: Violation[]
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
  /** The coordinator's own unit host handle, which only the host writes and reads; absent with no unit host. */
  hostHandle?: string
  /** The coordinator's process, which tells a unit whether the coordinator still runs; absent where the host does not expose it. */
  host?: ProcessHost
  /** The model this coordinator escalates its units to, as last published, or why its read failed; absent until the first publication. */
  target?: EscalationTarget
}
/** The escalation target a coordinator publishes: the model and effort it read, or the read's failure. */
export type EscalationTarget = KnownEscalationTarget | { unknown: string }
/**
 * A known escalation target: the model the coordinator's `/config` Model row reports, the account's default as `default`, and the effort
 * of its `working-agreement-delegation.escalationEffort` row when above high; absent, the row's default, high, which an older coordinator published too.
 */
export interface KnownEscalationTarget { model: string; effort?: 'xhigh' | 'max' }
/** Holds a session's process identity: a pid means nothing outside its pid namespace and boot, and its start time tells a reused pid. */
export interface ProcessHost { pidns: string; pid: number; pidStart: string; bootId: string }
/** Holds the declaration shared by chats with the same identity. */
export interface UnitRecord { v: 1; identity: Identity; flow: string; generation?: string }
/** One child of a queued merge gate: its branch, the tip the call bound, its unit and the merge commit that stacks it. */
export interface GateChild { branch: string; tip: string; unit: Identity; target: string; tree: string }
/** The load that owns a gate run: its module load's token and its process, null where the host does not expose it. */
export interface GateOwner { load: string; host: ProcessHost | null }
/** How a gate ended, as its outcome message words it; `orphaned` is a gate no runner finished. */
export type GateEnd = 'pass' | 'red' | 'not verified' | 'unknown' | 'orphaned'
/** A piece of a gate's outcome text: plain text, or a request to call merge_child with the branches it asks for. */
export type GateOutcomePart = string | { request: string; branches: string[] }
/**
 * Holds one parent's merge gate, which a coordinator's tick moves a step at a time through the core's gate runs: `queued` while its
 * steps run, `finished` once its outcome is settled (its message owed), and `delivered` once the message is in the mailbox; the next
 * merge_child on the parent consumes a finished or delivered record. `step` is the run under way (the top, then the prefixes bottom up),
 * `runId` its core run (null until enqueued) and `outcomes` each settled step's run, the top's first.
 */
export interface MergeGateRecord {
  v: 1; gateId: string; parent: string; parentTip: string; root: string; session: string; issue: number; startedAt: number
  children: GateChild[]; mailId: string
  step: number; runId: string | null; outcomes: GateRunSettled[]
  state: 'queued' | 'finished' | 'delivered'
  /** The outcome: its whole text as the message carries it, and the same text in parts, so an answer leaves out a request it reports as done. */
  outcome?: { end: GateEnd; text: string; to: string; parts: GateOutcomePart[] }
  /** Why whether the step's run was enqueued is unknown, kept for plan until a run id is; the file to check is in it where a record is damaged. */
  enqueueUnknown?: string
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
  /** The gate commands this pass answered from a green gate record on a tree the top builds on, instead of running them. */
  reused?: { argv: string[]; tree: string; runId: string }[]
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
  /** The reserved user steps applied on the unit, as their commands with any via note (`/to-spec`, `/flow skip pr`), each once. */
  steps?: string[]
  /** The user-step skills the agent may run itself in this unit, granted when it is declared; the others stay the user's to type. */
  authorized?: string[]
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
  /** Whether the Flow view offers the Progress view, which every view built from records does. */
  hasProgress?: boolean
  selectedRunId?: string
}


/** The delegation layer's host-held state: the turn-end asks this process made, each by its state key, newest last. */
export interface DelegationHostState { turnEndKeys: string[] }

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
  /** The handoff a load claimed and has not yet carried past /clear, null when none: a reload in between finds it here; past /clear the cleared session's pending notice holds it. */
  handoffCarry: HandoffCarry | null
  /** The sessions of this process last reported inert, so each flip of the judgement is shown once, even across a reload. */
  inertSessions: string[]
}

/** A claimed handoff's carry-over intent: its key, its document and whether the mod started it by itself. */
export interface HandoffCarry { key: string; document: string; isAutomatic: boolean }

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

/** When the core's tick last ran in this session, in epoch ms, or none before its first tick. */
export type WorkingAgreementBeat = { kind: 'beat'; at: number } | { kind: 'none' }

/**
 * One field of an op-1 answer: found, absent, or unreadable with why; an unreadable field is never read as empty. `isShared` marks a
 * failed read every unit's answer depends on (the session mirrors), so no other unit's field can be told either.
 */
export type WorkingAgreementRead<T> = { kind: 'found'; value: T } | { kind: 'absent' } | { kind: 'unreadable'; why: string; isShared?: true }

/** Why GitHub closed or reopened an issue, as its GraphQL schema names it; null while it never closed. */
export type StateReason = 'COMPLETED' | 'NOT_PLANNED' | 'DUPLICATE' | 'REOPENED'

/** An issue of the native hierarchy as one complete read answered it. */
export interface HierarchyIssue { number: number; state: 'OPEN' | 'CLOSED'; stateReason: StateReason | null; labels: string[] }

/** An issue with its live sub-issues, each with its own, down to the leaves. */
export interface HierarchyNode { issue: HierarchyIssue; children: HierarchyNode[] }

/** A unit's session record, which always names its unit: the shape the succession reads, whoever found the session. */
export type UnitSession = SessionRecord & { unit: Identity }

/** A unit workspace's checkout and the branch git reports there. */
export interface WorkspaceBranch { path: string; branch: string }

/** What a lookup established: the value, its proven absence, or why it is unknown, a failed read or facts that single out nothing, named. */
export type Lookup<T> = { kind: 'found'; value: T } | { kind: 'absent' } | { kind: 'unknown'; reason: string }

/**
 * A resolved unit branch: how the core found it, a declaration that holds it or its name, and, when the delegation layer resolved it, the
 * session its spawn record names and whether a spawn record exists, with the workspace's other branch when it compared them and they
 * disagree; `isIntegrated` marks one whose unit git shows integrated.
 */
export interface FoundBranch { branch: string; session: UnitSession | null; isSpawned: boolean; how?: 'declared' | 'named'; workspace?: WorkspaceBranch; isIntegrated?: true }

/** An issue's unit branch, absent when it has none, or unknown, ambiguous or unreadable with the reason. */
export type UnitBranch = Lookup<FoundBranch>

/** A unit whose agent runs, as a unit host lists it: the only facts the `delivered` label reads of it. */
export interface LiveUnit { issue: number; path: string }

/**
 * Whose flow state op 1 reads. The issue form takes, as `resolved`, the unit branch the caller's own resolver gave, which the core judges
 * and never resolves again; a call without it is refused. The unit form names one unit by its exact identity, with the spawned session
 * that speaks for it when the layer knows it (else the head of its succession). The branch form takes, as `unsettledOf`, a forest the
 * layer read, whose unsettled issues it judges instead of the declarations' descendants, and, as `resolved`, the unit branches the layer
 * resolved for the issues it meets, as `[issue, branch]` entries since the noun carries only plain data, any other resolved by the core.
 * The mirror form names another session by its id. The named form asks which branch the declarations or git name for an issue. The start
 * form asks where a new unit of an issue would start, from its complete ancestor chain, nearest first, its open blockers, the units the
 * caller's host runs and the unit branches it resolved; the core resolves none itself.
 */
export type WorkingAgreementForm =
  | { form: 'session' }
  | { form: 'branch-declaration'; branch: string }
  | { form: 'issue'; issue: number; resolved: UnitBranch }
  | { form: 'unit'; identity: Identity; session?: UnitSession | null }
  | { form: 'branch'; branch: string; unsettledOf?: HierarchyNode[]; resolved?: [number, UnitBranch][] }
  | { form: 'mirror'; session: string }
  | { form: 'named'; issue: number }
  | { form: 'start'; chain: HierarchyIssue[]; blockers: HierarchyIssue[]; resolved: [number, UnitBranch][]; live: { kind: 'found'; value: LiveUnit[] } | { kind: 'unknown'; reason: string } }

/** The op-1 fields a caller names in `fields`; the default answers only `boundary`, `route` and `handoff`. */
export type WorkingAgreementField = 'boundary' | 'route' | 'handoff' | 'handoffEnd' | 'carriedFrom' | 'steps' | 'faults'
  | 'session' | 'flow' | 'stateOwner' | 'clearedUnit' | 'liveCopy' | 'github' | 'modulesAhead'
  | 'unit.identity' | 'unit.declaredBase' | 'unit.position' | 'unit.diagnose' | 'unit.sessions' | 'unit.redVerifies' | 'unit.succession' | 'unit.declaration'
  | 'unsettled' | 'ahead' | 'landing' | 'released' | 'declarers'

/**
 * One form of an op-1 call: the form, the fields, for `unit.position` a pinned tip and whether the core records its observed end first,
 * for `unit.diagnose` the diagnosis an approval names with the red it cites (its exact argv, or its argv joined by spaces), and for
 * `github` whether the connection is probed again rather than answered from the core's cache.
 */
export type WorkingAgreementFlowCall = WorkingAgreementForm & { fields?: WorkingAgreementField[]; tip?: string; observe?: true; approve?: { diagnosis: string; cited: string[] | string }; isProbeForced?: true }

/** An op-1 call: one form, or a list of forms answered in one call that reads each record at most once while none of them observes. */
export type WorkingAgreementFlowArgs = WorkingAgreementFlowCall | { form: 'list'; calls: WorkingAgreementFlowCall[] }

/** The delegation-dependent branch the core's neutral flow line took, with its parameters; `none` when an earlier branch answered. */
export type WorkingAgreementRoute =
  | { kind: 'commit'; skill: string | null; isSkillRun: boolean }
  | { kind: 'integrate'; parent: string }
  | { kind: 'verify-approval'; approval: string | null }
  | { kind: 'hold'; hold: string }
  | { kind: 'ponytail' }
  | { kind: 'none' }

/** The session's handoff as the layer reads it. */
export interface WorkingAgreementHandoff {
  notice: HandoffNotice | null
  correction: HandoffCorrection | null
  state: HandoffState | null
  /** The failed handoff's API error key, null for none. */
  apiErrorKey: string | null
  mailFrozen: boolean
  handoffTurnId: string | null
  /** Whether this load's end of a /handoff turn, its carry-over included, is still settling; `handoffEnd` waits for it. */
  isEnding: boolean
}

/** A unit's identity and state as the core resolves it. */
export interface WorkingAgreementUnitIdentity {
  identity: Identity
  flow: string | null
  generation: string | null
  state: 'none' | 'working' | 'finished' | 'integrated'
}

/**
 * A unit's position: its finished verdict, whether it stands at its delivery, its current step with whether it waits on an approval and
 * the user-only command it waits on, its Verify fact and approval, the parent branch its unit was cut from, its first open user step and
 * its slice with its tree. Every field is answered: a null names a fact that is not there (no command, no approval, no parent, no tree
 * read), never one that could not be read, which makes the whole position unreadable instead.
 */
export interface WorkingAgreementPosition {
  /** `unknown` while the unit's end on its parent cannot be read. */
  finished: 'yes' | 'no' | 'unknown'
  delivery: boolean
  /** `label` names the step as the flow line does, the PR step by its PR; `factCode` is the core's code for `fact`, null for none. */
  current: { step: { id: string; label: string; isHuman: boolean; observe: string | null }; label: string; fact: string | null; factCode: string | null; detail: string | null;
    isWaitingApproval: boolean; command: string | null } | null
  /** The Verify fact, and the terminal command and config blob of an approval Verify waits on. */
  verify: { fact: string | null; isWaitingApproval: boolean; approval: string | null; approvalBlob: string | null }
  /** The branch the unit's base was recorded from, its parent for a child unit; null when the unit records none. */
  baseBranch: string | null
  openUserStep: string | null
  slice: { isRewritten: boolean; end: string | null; commits: number; tree: string | null } | null
}

/** The red an approval pins before its diagnosis, or why none pins, with the reds that collide or every red before the diagnosis. */
export type WorkingAgreementRedPin = { kind: 'pinned'; argv: string[] } | { kind: 'none' | 'ambiguous' | 'unmatched'; reds: string[][] }

/**
 * A unit's Diagnose, judged on comments read fresh from GitHub: what it still needs, the approve command it waits on, the approval a
 * fresh read lacks and the first comment read that failed; with an approval, the diagnosis when it is a fresh comment and the red it pins.
 */
export interface WorkingAgreementDiagnose {
  need: 'done' | 'red' | 'issue' | 'comments' | 'comment' | 'approval' | 'refresh' | 'reapprove'
  isWaitingApproval: boolean
  command?: string
  miss?: { approval: string; sessionId?: string }
  unread?: string
  diagnosisUrl?: string
  red?: WorkingAgreementRedPin
}

/**
 * One declaration of a branch, and, each only when named in `fields`: whether it has commits ahead of its base (null with no base or no
 * branch), the branch it landed in, and whether it is released.
 */
export interface WorkingAgreementDeclaration { identity: Identity; ahead?: boolean | null; landing?: string | null; released?: boolean }

/** The `branch` form: every declaration on the branch, and the descendants of their issues not settled in it, with why. */
export interface WorkingAgreementBranch { declarations: WorkingAgreementDeclaration[]; unsettled?: { issue: number; state: string }[] }

/** How the live-copy marker reads: live, or not live naming the marker's state, `unreadable` for a marker that cannot be read. */
export type LiveCopy = { kind: 'live' } | { kind: 'not-live'; state: string }

/** The branch the declarations or git name for an issue, or the branches named for it when nothing singles one out. */
export type NamedBranch = UnitBranch | { kind: 'ambiguous'; matches: string[] }

/**
 * Where a new unit would start: the issues whose unit branch the caller must resolve and pass before the core can judge, all in one
 * answer; held at a branchless integration issue; or the base or what it waits for, with the open blockers kept once the delivered ones
 * are dropped and each conflicting blocker's text, as `[issue, text]` entries.
 */
export type WorkingAgreementStart = { kind: 'unresolved'; issues: number[] } | { kind: 'held'; issue: number }
  | { kind: 'base'; base: { isReady: true; ref: string; parent: string } | { isReady: false; reason: string }; blockers: number[]; conflicts: [number, string][] }

/** What op 1 answers: each field named, as a Read. */
export interface WorkingAgreementFlow {
  /** Why the core's hook failed, when it did: every field named is then unreadable, whatever the records hold, and a second read may answer. */
  failed?: string
  /** The `list` form: each call's answer, at its call's position. */
  list?: WorkingAgreementFlow[]
  boundary?: WorkingAgreementRead<'inactive' | 'not-live' | 'open'>
  route?: WorkingAgreementRead<WorkingAgreementRoute>
  handoff?: WorkingAgreementRead<WorkingAgreementHandoff>
  /**
   * Answers once this load's end of a /handoff turn, its carry-over included, settled, or `running` once it waited the core's bound for it
   * and it still runs; absent when none was settling. Never read it from a hook that end waits for, such as the turn end that ended the
   * /handoff turn.
   */
  handoffEnd?: WorkingAgreementRead<'settled' | 'running'>
  /**
   * The session the unit was carried from. In the session form it is read from this chat's own unit entry alone, never the declaration
   * or the unit record, so it is unreadable only when this chat's engine state cannot be read.
   */
  carriedFrom?: WorkingAgreementRead<string>
  /** The steps the user's side took on the unit, merged over every session that holds it. */
  steps?: WorkingAgreementRead<string[]>
  faults?: WorkingAgreementRead<string[]>
  /** The `session` form: this chat's raw record, whose declaration is never read for it; `isUnseeded` marks the empty one of a chat outside every repository. */
  session?: WorkingAgreementRead<{ record: SessionRecord; isUnseeded: boolean }>
  /** The flow the unit's declaration names; absent with no unit or no declaration. */
  flow?: WorkingAgreementRead<string>
  /** The session id this chat's engine state names, which is another one's right after a session change; read as held, never seeded. */
  stateOwner?: WorkingAgreementRead<string>
  /** The issues of the unit a handoff cleared this session for. */
  clearedUnit?: WorkingAgreementRead<number[]>
  liveCopy?: WorkingAgreementRead<LiveCopy>
  github?: WorkingAgreementRead<GithubStatus>
  /** The hooks modules the engine nests outside the core, outermost first; unreadable while a plugin refresh left the order unknown. */
  modulesAhead?: WorkingAgreementRead<string[]>
  'unit.identity'?: WorkingAgreementRead<WorkingAgreementUnitIdentity>
  /** The unit's base from its declaration and session records alone, with the branch that gave it, null when none is recorded. */
  'unit.declaredBase'?: WorkingAgreementRead<{ declaredBase: string; baseBranch: string | null }>
  'unit.position'?: WorkingAgreementRead<WorkingAgreementPosition>
  'unit.diagnose'?: WorkingAgreementRead<WorkingAgreementDiagnose>
  'unit.sessions'?: WorkingAgreementRead<{ id: string; handoff: HandoffState | null }[]>
  'unit.redVerifies'?: WorkingAgreementRead<number>
  'unit.succession'?: WorkingAgreementRead<WorkingAgreementSuccession>
  /** The unit's declaration alone: no state, no position. */
  'unit.declaration'?: WorkingAgreementRead<{ identity: Identity; flow: string; generation: string | null }>
  /** The `session` form: every session whose mirror declares a unit, with the branch and the issues it declares; unreadable on a failed listing. */
  declarers?: WorkingAgreementRead<{ id: string; branch: string; issues: number[] }[]>
  /** The `issue` form: the issue's unit branch as the caller resolved it, and how; refused, with no other field, when it carries none. */
  issue?: WorkingAgreementRead<{ branch: string; how: 'declared' | 'named' }> | { kind: 'refused'; why: string }
  /** The `branch` form: every declaration on the branch, and, when `unsettled` is named, the unsettled issues under it. */
  branch?: WorkingAgreementRead<WorkingAgreementBranch>
  /** The `mirror` form: the session's mirror, absent when it has written none. */
  mirror?: WorkingAgreementRead<SessionRecord>
  /** The `named` form. */
  named?: WorkingAgreementRead<NamedBranch>
  /** The `start` form; unreadable when a read the judgement needs failed, or a branch it met could not be resolved. */
  start?: WorkingAgreementRead<WorkingAgreementStart>
}

/** What a gate run is asked to verify: the commit a parent would move to, the parent's tip, the parent's worktree and the child unit, and whether it runs every command whatever an earlier one ended with. */
export interface GateRunRequest { target: string; base: string; root: string; origin: Identity; isFailSlow: boolean }

/** Op 3's call: the layer's `<gateId>:<step>` key and the run it asks for. */
export interface GateRunEnqueue extends GateRunRequest { key: string }

/** Op 3's answer: the run; refused, with nothing enqueued; or unknown when the run may have been enqueued, which the same key asks again. */
export type GateRunEnqueued = { kind: 'enqueued'; runId: string } | { kind: 'refused'; why: string } | { kind: 'unknown'; why: string }

/** How a settled gate run ended: a run that never started is refused; one whose core load ended or reloaded did not finish. */
export type GateRunKind =
  | { kind: 'pass' }
  | { kind: 'red'; redArgv: string[] }
  | { kind: 'not-verified'; cause: 'exit-75' | 'deadline' | 'other' }
  | { kind: 'did-not-finish'; reason: string }
  | { kind: 'refused'; why: string }

/** One command of a gate run: its argv, its outcome as its run ended, whether an earlier gate record answered it, its last lines and its log. */
export interface GateRunCommand { argv: string[]; outcome: string; reused: boolean; tail: string; log: string }

/**
 * A settled gate run: its end, what it left changed, the evidence writes that failed, its text, its commands, the CI-wait line and the
 * slot-load line (null when none applies), and whether a command started.
 */
export interface GateRunSettled {
  end: GateRunKind
  effect: { kind: 'none' | 'changed' } | { kind: 'unknown'; check: string }
  evidenceUnwritten: { tree: string; error: string }[]
  text: string
  commands: GateRunCommand[]
  ci: string | null
  slot: string | null
  start: 'none' | 'unknown' | 'started'
}

/** The core's record of one gate run, `gates/<runId>.json`, owned by the load that enqueued it; `beat` is that load's last heartbeat. */
export interface GateRunRecord {
  v: 1; runId: string; key: string; request: GateRunRequest; owner: GateOwner; beat: number
  state: 'pending' | 'running' | 'settled'
  settled?: GateRunSettled
  settledAt?: number
}

/**
 * Op 2's answer for one run; a pending run whose owner's liveness the core cannot judge is `stuck`, with why and the record only the
 * user may remove once that process has ended.
 */
export type GateRunRead = { kind: 'pending'; stuck?: { why: string; path: string } } | { kind: 'absent' } | { kind: 'unreadable'; why: string } | { kind: 'settled'; run: GateRunSettled }

/** Op 2's form 1: the verdict a gate-stage pass already recorded gives a tree, the refusal its config gives, or none recorded. */
export type GateTreeVerdict = { kind: 'pass'; text: string } | { kind: 'refused'; why: string } | { kind: 'unverified' }

/**
 * Op 4's call: the automatic handoff at a turn end; the settle of an owed handoff notice or correction by its key; the authorisation of
 * delegable skills; who merges this session's unit when the user does not, null once the user does again, which the core only shows and
 * forgets unless it is renewed; the opening of this session's Flow pane; or a user step, as `/flow` runs it.
 */
export type WorkingAgreementStepArgs =
  | { form: 'automatic'; turnId: string; reason: string }
  | { form: 'settle'; notice: string } | { form: 'settle'; correction: string }
  | { form: 'authorize'; skills: string[] }
  | { form: 'merger'; by: string | null }
  | { form: 'open' }
  | { form: 'apply'; step: 'approve'; diagnosis: string; cited: string[] }
  | { form: 'apply'; step: 'handoff' | 'skip' | 'follow-up'; args: string }

/**
 * Op 4's answer: an automatic handoff started or held by a gate, with whether the session is watched (long, with a flow), whose held
 * gate alone is worth logging; a settle that landed or found its key stale; a step applied, refused having changed nothing (an approval
 * whose red is not pinned carries the pin), or unfinished, which may have run in part, or may still be running.
 */
export type WorkingAgreementStep = { kind: 'started' } | { kind: 'held'; gate: string; isWatched: boolean } | { kind: 'settled' } | { kind: 'stale' }
  | { kind: 'applied'; text: string } | { kind: 'refused'; why: string; red?: WorkingAgreementRedPin } | { kind: 'unfinished'; why: string }

/** Op 5's call: an issue tool and its fields, as the tool takes them, with the triage the issue must still have, null for none. */
export interface WorkingAgreementIssueArgs { tool: 'issue_create' | 'issue_edit' | 'issue_close' | 'issue_comment'; fields: Record<string, unknown>; expectTriage?: string | null }

/**
 * Op 5's answer: refused before any gh write; not applied when gh ran and changed nothing; applied; or unknown when part of it may have
 * landed, or may still be running; with the text the tool would answer and, for a create, the created number.
 */
export interface WorkingAgreementIssueWrite { kind: 'refused' | 'not applied' | 'applied' | 'unknown'; text: string; number?: number }

/**
 * Op 6's call: the unit's issue, its branch and the sessions whose mirrors go; with `probe`, every check, the sessions' host records
 * included, refusing one that cannot be read or names a process not proven ended, while only a live session, which its caller may still
 * end, is exempt; it removes nothing, so a caller learns of a refusal before its own irreversible steps. With `max`, it moves at most
 * that many paths, so a caller that holds a lock checks it before each call; the paths left are re-read on every call.
 */
export interface WorkingAgreementReleaseArgs { issue: number; branch: string; sessions: string[]; probe?: true; max?: number }

/**
 * Op 6's answer: the removed paths, mirrors last, with the paths `max` left, empty once none is; clear, for a probe that found nothing to
 * refuse; why it removed nothing; or the path it stopped at, with the paths removed and those left, in order. Both carry the set-aside
 * copies it could not delete; or the error its call failed with, answered so the engine never runs the op again on the noun's base.
 */
export type WorkingAgreementRelease = { kind: 'released'; removed: string[]; leftovers: string[]; left: string[] } | { kind: 'clear' }
  | { kind: 'refused'; why: string }
  | { kind: 'failed'; error: string }
  | { kind: 'stopped'; removed: string[]; leftovers: string[]; path: string; left: string[]; stop: 'failed' | 'unknown'; text: string }

/** A session of a unit's succession, with its handoff state and whether its carry-over is still under way (its notice pending). */
export interface WorkingAgreementMember { id: string; handoff: HandoffState | null; isCarrying: boolean }

/**
 * A unit's succession: valid with its head, invalid with why (its members unknown when null), or none; with the sessions whose current
 * unit names the issue outside its known members.
 */
export interface WorkingAgreementSuccession {
  kind: 'valid' | 'invalid' | 'none'; reason?: string; head?: WorkingAgreementMember; members: WorkingAgreementMember[] | null; outside: WorkingAgreementMember[]
}

/** The core's noun on `$`: the one way the delegation layer reads the core. */
export interface WorkingAgreement {
  /** Op 1: reads flow state; every field answered is a Read, and only the fields named are answered. */
  flow: (args: WorkingAgreementFlowArgs) => Promise<WorkingAgreementFlow>
  /** Op 2: reads a gate run's record, or the verdict recorded for a tree. */
  verifyRun: (args: { runId: string }) => Promise<GateRunRead>
  /** Op 2, form 1: reads the gate-stage verdict already recorded for the commit a parent would move to. */
  verifyTree: (gate: { target: string; base: string }) => Promise<GateTreeVerdict>
  /** Op 3: enqueues a gate run, which the core's own tick in this load starts; the same key answers the same run. */
  enqueueRun: (request: GateRunEnqueue) => Promise<GateRunEnqueued>
  /** Op 4: applies a user step through the core's own checks, or settles an owed handoff notice or correction. */
  step: (args: WorkingAgreementStepArgs) => Promise<WorkingAgreementStep>
  /** Op 5: writes to GitHub through the issue tools' guards and write, refused first when the issue's triage is not the one expected. */
  writeIssue: (args: WorkingAgreementIssueArgs) => Promise<WorkingAgreementIssueWrite>
  /** Op 6: drops a unit's core records, its mirrors last; refused while a session of it runs or another unit is declared on its branch. */
  release: (args: WorkingAgreementReleaseArgs) => Promise<WorkingAgreementRelease>
  /** Op 7: answers the core's beat, so a reader can tell a core whose tick stopped. */
  beat: () => Promise<WorkingAgreementBeat>
  /** Op 8: answers whether the user's human-only `/flow` commands may arrive through Remote Control. */
  allowRemoteCommands: () => Promise<WorkingAgreementRemoteCommands>
}

/** Op 8's answer: the setting allows or denies remote human-only commands, or is unknown when its read fails, which a caller treats as denied. */
export type WorkingAgreementRemoteCommands = { kind: 'allowed' } | { kind: 'denied' } | { kind: 'unknown' }

declare module 'claude-code' {
  interface EngineInterface {
    workingAgreement: WorkingAgreement
  }
  interface PluginState {
    // why: the validator reads this shape in place, so it stays inline.
    'working-agreement': { view: FlowView | null; liveRun: RunView | null; paneView: 'flow' | 'run-log' | 'progress'; progress: ProgressSnapshot | null; session: SessionRecord; process: ProcessState }
  }
}
