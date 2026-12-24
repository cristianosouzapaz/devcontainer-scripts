import type { ApiMessage, Args, CommandSpec, SessionMessage, On, PaneOpenArgs, PromptBox, PromptFilled, PromptFillMode, HookStream, ProcessRunResult, ProcessSpawnChunk, ProcessSpawnRequest, ProcessSpawnResult, SessionContextUsage, SessionSendResult, ToolSpec, UiLogSink } from 'claude-code'
import { mock } from 'claude-code/testing'
import type { FlowView, ProgressSnapshot, ReadFailure, RunView } from '../../types'
import { renewModuleState } from '../../hooks/lib/module-state'
import { outputCapUnits, runSpawned } from '../../hooks/lib/process'
import type { ProcessPort } from '../../hooks/lib/process'
import type { EnginePort } from '../../hooks/core/engine-port'
import type { CorePort, PaneView } from '../../hooks/core/core-port'
import { readFlow as answerFlow } from '../../hooks/core/noun-flow'
import { releaseUnit } from '../../hooks/core/unit-release'
import { applyUserStep } from '../../hooks/core/noun-step'
import { writeThroughIssueTool } from '../../hooks/core/noun-issue'
import { enqueueRun, readRun, readTreeVerdict } from '../../hooks/core/gate-runs'
import { recordBuckets } from '../../hooks/core/record-paths'
import { createEmptySession } from '../../hooks/domain/records'
import type { Identity, SessionRecord } from '../../hooks/domain/records'
import type { Engine, MockClock } from 'claude-code/testing'
import { githubSamples } from './github-samples'
import { answerHierarchy } from './hierarchy'
import type { TreeIssue } from './hierarchy'
import { createHostLocks, isHostLockArgv } from './host-locks'
import type { HostLocks } from './host-locks'
import { checkOwnPrompt } from './prompt-invariant'
import { checkRows } from './row-invariant'

type CheckRun = (typeof githubSamples)['check-runs'][number]['body'][number]
type Status = (typeof githubSamples)['statuses'][number]['body'][number]
type WorkflowRun = (typeof githubSamples)['workflow-runs'][number]['body'][number]
type IssueComment = (typeof githubSamples)['issue-comments'][number]['body'][number]
type SubIssue = Omit<(typeof githubSamples)['sub-issues'][number]['body'][number], 'number'> & { number?: number }

/** The live checkout, with working-file and index overlays and an optional tree alias for seeded records. */
export interface Checkout extends Worktree {
  ahead?: number; changed?: string[]; graph?: Graph
  worktrees?: Record<string, Worktree>
  /** The main checkout, which `git worktree list` names first; the session's own checkout when unset. */
  main?: string
}

/** A commit's parents, file hashes by repo-relative path, and optional committer date in epoch seconds. */
interface Commit { parents: string[]; files: Record<string, string>; committerDate?: number; isSigned?: boolean; subject?: string }

/**
 * Seeded commit ids are immutable and ordered by creation time; the real-git harness assigns dates in that order.
 * Later commits default to the world's clock unless their committer date is specified; a commit is unsigned unless `isSigned`.
 * Two commits with the same files have the same tree. Optional trees and blobs give object ids readable fixture aliases.
 * `created` names the start point each listed branch's reflog records as `branch: Created from <start>`; every other
 * branch's reflog holds one entry with no message, as `git update-ref` writes it. `moved` lists the branches whose reflog
 * also holds a later entry, as a commit or merge on the branch writes it.
 */
export interface Graph {
  commits: Record<string, Commit>; refs: Record<string, string>
  trees?: Record<string, Record<string, string>>; blobs?: Record<string, string>; upstreams?: Record<string, string>
  /** The symbolic refs, by full name, each naming the full ref it points to, which may not exist (a dangling one). */
  symrefs?: Record<string, string>
  /** Whether each merge commit built gets a SHA of its own, so a merge rebuilt from the same parents has another SHA. */
  isMergeFresh?: boolean
  created?: Record<string, string>
  /** When each listed branch's oldest reflog entry was written, in epoch seconds; 2000-01-01 for every other branch, as the real-git harness dates it. */
  createdAt?: Record<string, number>
  /** Each worktree's HEAD reflog, newest first, by worktree path; a worktree not listed has none. */
  headMoves?: Record<string, HeadMove[]>
  moved?: string[]
  /** The commit a moved branch's oldest reflog entry records, by branch; a branch that never moved records its tip. */
  cuts?: Record<string, string>
  /** The git aliases `git config` lists, by name; none when unset. */
  aliases?: Record<string, string>
}

/** A HEAD reflog entry: when it was written, in epoch seconds, the commit HEAD then pointed to, and its subject. */
export interface HeadMove { at: number; to: string; subject: string }

interface Worktree {
  branch: string; head?: string; dirty?: Record<string, string>; staged?: Record<string, string>; tree?: string; isDirty?: boolean
  /** The commit a merge stopped on conflicts is merging, as `MERGE_HEAD` names it, so the next commit concludes that merge. */
  merging?: string
  /** The reason `git worktree lock --reason` gave, so the list prints it on a `locked` line. */
  lockReason?: string
}
interface HerdrResult { exitCode: number; stderr: string }
interface ProtectionError { status?: number; message: string }
interface Repository { common: string; branch: string }
interface GhResponse { body: unknown; exitCode?: number }
/** A GitHub Actions job: its status and the runner labels it asks for. */
interface ActionsJob { status: string; labels: string[] }
interface CliAnswer { stdout?: string; exitCode?: number; stderr?: string }
interface HerdrActivity { calls: number; active: number; maximum: number }
/** What a seeded delegation records beyond its scope's issues. */
interface DelegationSeed {
  /** The issues spawn started a unit for in the world's session; the scope's issues by default. */
  spawned?: number[]
  /** The coordinator's process; the world's running coordinator by default, none when null. */
  host?: unknown
  /** The escalation target the scope publishes; the account's default by default, none when null. */
  target?: unknown
}

/**
 * A host answer to a process call: an exit code, or the signal that ended it, and what it printed first; a stream that fails after
 * the child printed; a command that could not start; or no answer at all, which the mod's own deadline ends. A stdout or stderr past
 * the output cap is cut by the production collector.
 */
type FailedRun = { exitCode: number; stdout?: string; stderr?: string } | { signal: string; stdout?: string; stderr?: string }
  | { streamError: string; stdout?: string } | { isHung: true } | { isUnstartable: true }

/** A process call as the world answers it: the command, and where and with what input it runs. */
interface RunCall { argv: readonly string[]; init?: { cwd?: string; stdin?: string } }

/** How the world answered a process call: its output, and the signal when one ended it. */
interface RunAnswer { value: ProcessRunResult; signal?: string; streamError?: string }

/** A prompt box write as the world received it, beneath every plugin's hook. */
interface Fill { text: string; mode: PromptFillMode }

/** How the world answers a prompt box write instead of taking it as given. */
type FillAnswer =
  /** The engine's own refusal, or with no cause a plugin hook's. */
  | { kind: 'refuse'; refusal?: 'no_composer' | 'dialog' | 'unanswered' }
  /** The engine's call throws this message. */
  | { kind: 'throw'; message: string }
  /** A plugin hook rewrites the write on its way down. */
  | { kind: 'rewrite'; text?: string; mode?: PromptFillMode }
  /** The person types this into the box after the writer read it and before the write lands. */
  | { kind: 'type'; text: string }

/** Who holds the session: the commands dispatched and not yet answered, and whether a main-loop model turn runs. */
interface Busy { commands: number; isTurn: boolean }

/** The records and external responses that replace a world's defaults. */
export interface Options {
  herdrEnv?: Record<string, string>
  /** Makes reading this environment variable throw, asked at each read, as an engine whose environment read fails does. */
  envFails?: (name: string) => boolean
  beforeHerdr?: () => void
  /** Runs before every process call is answered, such as another session reacting to what the mod just wrote; the call waits for a returned promise. */
  beforeRun?: (argv: string[]) => void | Promise<void>
  /** Answers a process call in place of the world, as a host whose command failed would; the world answers it when this returns undefined. */
  failRun?: (argv: string[]) => FailedRun | undefined
  herdrGate?: Promise<void>
  ghResponse?: GhResponse
  /** Answers a gh call ahead of every modelled one; undefined leaves it to them. */
  gh?: (args: string[]) => CliAnswer | undefined
  /** The value the engine's `/config` Model row holds, as the menu shows it, or a function asked at each listing; the row reads as the default when unset. */
  configModel?: string | (() => string | undefined)
  /** Makes the engine's `/config` listing throw while it returns true, as a config read that fails does; asked at each listing. */
  configFails?: () => boolean
  /** The mod's `allowRemoteCommands` row in `/config`; the row is absent when unset, and the read throws on 'unreadable'. */
  allowRemoteCommands?: boolean | 'unreadable'
  /** The mod's `escalationEffort` row in `/config`; the row is absent when unset. */
  escalationEffort?: 'high' | 'xhigh' | 'max'
  /** How long, in clock milliseconds, a gh call with these arguments takes before it is answered; none when unset. */
  ghDelayMs?: (args: string[]) => number
  /** Answers a claude CLI call, such as spawn's model check; a valid one-turn reply when unset. */
  claude?: (args: string[]) => CliAnswer
  herdrResult?: HerdrResult
  /** How long, in clock milliseconds, a herdr call with these arguments takes before it is answered; none when unset. */
  herdrDelayMs?: (args: string[]) => number
  /** The standard output herdr prints for these arguments, or its whole result; empty when unset. */
  herdrReply?: (args: string[]) => string | Partial<HerdrResult> & { stdout?: string }
  approvedConfig?: string
  verifyFile?: string
  platform?: string
  /** A spawned command's exit code, or a function deciding it at each spawn, such as from the tree a worktree holds. */
  spawnCode?: number | null | (() => number | null)
  spawnSignal?: string | null
  spawnGate?: Promise<void>
  /** Holds a spawned command's first chunk, its start token, until the promise settles or the stream is left, so a stop can land between the spawn and the token. */
  holdStart?: Promise<void>
  /** The first stdout text a spawned command's wrapper prints, its start token when unset, or `fork-fails` for a spawn that fails before it. */
  spawnStart?: string
  spawnOutput?: string
  /** What `tee` echoes in place of its stdin, which it still appends: an echo past the output cap is cut. */
  teeOutput?: string
  afterSpawn?: () => void
  beforeSessionId?: () => void
  /** Runs before a submitted prompt is answered; a returned promise holds the submit until it settles, as an engine waiting for idle does. */
  beforePromptSubmit?: (text: string) => void | Promise<void>
  /** Runs before the engine registers a mod tool: a throw fails that registration, and a returned promise holds it until it settles. */
  beforeToolRegister?: (name: string) => void | Promise<void>
  /** A slash command whose run the engine rejects. */
  failedCommand?: string
  /** How the engine answers a plugin's `$.session.send` to this receiver and text; queued when unset. */
  sendAnswer?: (to: string, text: string) => SessionSendResult
  /** How the engine answers a submitted prompt instead of entering it: held without ever settling, or dropped with a reason; entered when unset. */
  promptAnswer?: (text: string) => 'held' | { drop: string } | undefined
  /** The draft the prompt box holds when the world starts; empty when unset. */
  draft?: string
  /** Answers a prompt box write instead of taking it; it lands as written when this returns undefined. */
  fillAnswer?: (fill: Fill) => FillAnswer | undefined
  contextUsage?: (args: Args<'session.usage'>) => SessionContextUsage
  session?: Record<string, unknown>
  unit?: Record<string, unknown>
  issues?: Record<number, string>
  /** Each issue's native parent as GitHub answers it, read at each call so a test may change it; an issue it leaves out has none. */
  parents?: Record<number, number>
  /** Holder units another spawned session runs, issue → unit branch, so an issue's native parent resolves to that branch. */
  holders?: Record<number, string>
  /** Holder units as `holders` seeds them, each also with its declaration, as a spawned unit has once it declares its flow. */
  declaredHolders?: Record<number, string>
  /** Each issue's native blockers as GitHub answers them, read at each call; an issue it leaves out has none. */
  blockers?: Record<number, number[]>
  missing?: number[]
  prs?: Record<string, unknown>[]
  prsHasNextPage?: boolean
  prFields?: Record<string, unknown>
  prReadError?: boolean
  /**
   * Answers a host `sleep` at once, without moving the clock, for a test the wait's length does not matter to; false makes
   * even a retry's wait after a failed gh call wait for the test's clock. Left out, that wait moves the clock itself.
   */
  isSleepInstant?: boolean
  /**
   * Keeps the count of failed gh calls when another command runs before the retry's `sleep`, as a retry logged at once through git runs,
   * and ends a call's failures once that same call succeeds, since another read beside it may succeed while its retry waits.
   */
  isGhFailureKept?: boolean
  afterTool?: () => void
  statusGate?: Promise<void>
  failing?: string
  removeExitCode?: number
  appendExitCode?: number
  listFailurePrefix?: string
  /** Makes listing this directory fail, asked at each listing, as an I/O error that starts mid-test does. */
  listFails?: (directory: string) => boolean
  /** Runs before each listing of a directory, the listing waiting for a returned promise, as another process acting while the engine lists does. */
  beforeList?: (directory: string) => void | Promise<void>
  /** Runs right after a directory is listed, as another process acting between two listings does. */
  afterList?: (directory: string) => void
  /** The pid namespace `readlink /proc/self/ns/pid` prints, `hostNamespace` when unset; empty, the host exposes none. */
  pidNamespace?: string
  /** Makes reading a present file under this prefix reject, as an I/O error does. */
  readFailurePrefix?: string
  /** Makes reading a present file reject while it returns true for its path, for a fault that comes and goes. */
  failRead?: (path: string) => boolean
  /** Makes the direct port's read of this chat's engine state reject while it returns true, as a store that cannot be read does; a hook that throws is skipped, so the engine path cannot fail it. */
  failStateRead?: () => boolean
  /** Refuses a file read under the engine's own process folder, /proc/self/ or /proc/<ownPid>/, with UNHELD, as Claude Code 2.1.334 does. */
  isOwnProcRefused?: boolean
  /** Runs before every file read; the read waits for a returned promise, as one a slow disk holds does. */
  beforeRead?: (path: string) => void | Promise<void>
  /** Fails a stat of this path, as an unreadable ancestor directory does. */
  statFails?: (path: string) => boolean
  /** Fails a file write with the reason returned, asked at each write before it lands, as a write into a directory moved away does; undefined lets it land. */
  writeFails?: (path: string, text: string) => string | undefined
  /** Runs after a file write lands, a lock holder's link included, as another process acting right after it would. */
  afterWrite?: (path: string) => void
  /** Answers an exists of this path: `reject` as an I/O error does, `absent` as a host that cannot see a present file does; undefined leaves it to the files. */
  existsFault?: (path: string) => 'reject' | 'absent' | undefined
  /** Whether listing a directory no file lives under fails, as the engine's listing of a missing directory does. */
  isMissingListFailed?: boolean
  isLoggedOut?: boolean
  isOutsideRepo?: boolean
  /** Where the discovery walk stops outside a repository, read at each walk: at / (`root`, the default) or at a filesystem boundary (`mount`). */
  walkStop?: 'root' | 'mount'
  renameFailures?: number
  /** Fails a rename onto this target, asked at each rename, as a full disk does once it fills. */
  renameFails?: (target: string) => boolean
  /** Fails a lock holder's link onto this target with the reason returned, asked at each link; undefined lets it link. */
  linkFails?: (target: string) => string | undefined
  casMisses?: number
  /** Makes every session write of this value miss its compare-and-set while it returns true, as a writer that never settles does. */
  missSessionWrite?: (value: SessionRecord) => boolean
  /** Runs before every session write reaches the store; the write waits for a returned promise, as one held at the record lock's boundary does. */
  beforeSessionWrite?: (value: SessionRecord) => void | Promise<void>
  /** Runs once a write of the session record landed: one that lost its compare-and-set never reaches it. */
  afterSessionWrite?: (value: SessionRecord) => void
  watchPaths?: string[]
  isStateAbsent?: boolean
  /** Keeps a seeded `role: 'coordinator'` on the session record and writes no role record, as a record written before the layer kept the role. */
  isRoleLegacy?: boolean
  /** Holds the first GitHub issue read until it opens. */
  issueGate?: Promise<void>
  issueLabels?: Record<number, string[]>
  checkRuns?: Record<string, CheckRun[]>
  statuses?: Record<string, Status[]>
  workflowRuns?: Record<string, WorkflowRun[]>
  /** The repository's Actions jobs, each in a run of its own status, read live so a test can end them; a string fails the read with it. */
  actionsJobs?: ActionsJob[] | string
  rules?:Record<string, unknown>[]
  rulesError?: number
  rulesMessage?: string
  rulesGate?: Promise<void>
  rulesets?: Record<string, unknown>[]
  isProtected?: boolean
  protectionError?: ProtectionError
  closingPrs?: Record<number, Record<string, unknown>[]>
  closingHasNextPage?: boolean
  /** PRs whose body mentions the issue, as the issue's cross-reference timeline lists them. */
  crossReferences?: Record<number, Record<string, unknown>[]>
  timelineHasNextPage?: boolean
  unpublished?: string[]
  comments?: Record<number, IssueComment[] | ReadFailure>
  subIssues?: Record<number, SubIssue[]>
  cwd?: string
  symlinks?: Record<string, string | null>
  repositories?: Record<string, Repository>
  ignored?: string[]
}

/** The mutable chat id lets a test move to another chat; only the first one has the engine's session store. */
interface Chat { id: string }

/** A session store value the world holds, at the version the engine would give it. */
interface HeldSession { value: SessionRecord | undefined; version: number }

interface WorldBoundaries extends Pick<EnginePort, 'files' | 'readCwd' | 'readSessionId' | 'readHerdrEnv' | 'readClaudeDir' | 'readAllowRemoteCommands' | 'readEscalationTarget'> { processes: ProcessPort }
interface LogEntry { text: string; to: UiLogSink }
interface HerdrCall { argv: string[] }

/** A plugin's peer send as the engine faked it: the receiver, the text, the deny of the sender's `tool.call` and the verdict of its `tool.check` for the SendMessage it raises. */
interface Sent { to: string; text: string; deny: string | undefined; decision: string | undefined }

/** A promise a fake waits on until its test opens the gate. */
export interface Gate { promise: Promise<void>; open: () => void }

/** The mocked engine's observable state: command, prompt, run and herdr logs, files, sessions, views and clock. */
export interface World {
  ready: Promise<void>
  answeredEntries: Set<string>
  herdrActivity: HerdrActivity
  boundaries: WorldBoundaries
  /** The session store of a direct-dispatch port, which runs mod code beside the engine and so reaches no engine store. */
  directSessionState: Pick<EnginePort, 'readSessionState' | 'writeSessionState'>
  /** The direct-dispatch session store's value now, read with no call, as a dispatch moment takes it. */
  peekSessionState: () => Awaited<ReturnType<EnginePort['readSessionState']>>
  /**
   * The process state a direct-dispatch port holds as the host holds it, per session: kept across a reload, undefined in a new process
   * and in the session a /clear starts (probed on engine 2.1.341). `value` is the current chat's; `clear` empties every chat's.
   */
  processState: { value: unknown; clear: () => void }
  /** The delegation layer's host-held state, per chat as the process state is. */
  delegationState: Map<string, unknown>
  /**
   * Each loop's context in Messages API form, keyed `<chat id>/<agent id>` (`<chat id>/` for the main loop), placed as the probe recorded it
   * (https://github.com/cristianosouzapaz/devcontainer-git-starter/issues/923#issuecomment-7614445563): an agent with no entry reads as the engine's deny.
   */
  transcripts: Map<string, ApiMessage[]>
  /** The pid of the process the engine runs the mod in now, which /proc/self names: the coordinator's until a test starts another one. */
  ownPid: { value: number }
  /** The Progress view's snapshot a direct-dispatch port holds. */
  progress: { value: ProgressSnapshot | null }
  herdrCalls: HerdrCall[]
  registeredCommands: CommandSpec[]
  registeredTools: Pick<ToolSpec, 'name' | 'isDeferred'>[]
  /** Each registered tool's description, by name, as the engine received it. */
  toolDescriptions: Map<string, string>
  logs: LogEntry[]
  commands: string[]
  /** The arguments of each plugin-run command, in order, empty when it took none. */
  commandArgs: string[]
  /** The context the SessionStart hooks answered after each plugin-run `/clear`, one list per `/clear`, in order, as a harness that runs them records it. */
  clearStarts: string[][]
  prompts: string[]
  /** Every plugin `$.session.send`, in order: its receiver as the engine spells it, its text, and what the sender's own SendMessage guards answered. */
  sends: Sent[]
  /** The test's own engine, which raises the sender's SendMessage guards for each plugin send once a test sets it; a hook's own engine may not. */
  guards: { engine: Engine | undefined }
  /** Every native notification raised, in order. */
  notifications: string[]
  /** Every toast shown, in order. */
  toasts: string[]
  /** Every suggestion proposed, shown or not. */
  suggestions: string[]
  /** The suggestions the engine showed: proposed while the session was idle and the box empty. */
  shownSuggestions: string[]
  /** The prompt box as the person sees it; a test types into it by changing it. */
  box: PromptBox
  /** Every prompt box write as the world received it, before its fill answer applied. */
  fills: Fill[]
  /** Answers a prompt box write as the engine would, its fill answer applied; throws what a `throw` answer names. */
  fillBox: (fill: Fill) => PromptFilled
  busy: Busy
  clock: MockClock
  files: Map<string, string>
  /** The directories the world made, as a mkdir does, which hold no file yet. */
  directories: Set<string>
  /** Native parents a seeding helper states for the units it seeds, issue → parent; the options' parents override them. */
  nativeParents: Record<number, number>
  /** A file's modification time in epoch ms, where it differs from now. */
  modified: Map<string, number>
  runs: string[]
  chat: Chat
  /** Each chat's session record as its last landed write, or its seed, left it; only the mod writes it. */
  sessions: ReadonlyMap<string, SessionRecord>
  /**
   * Gives a chat other than the first the record its session start would have loaded.
   * @param id - The chat id.
   * @param record - The record.
   */
  /** Seeds another chat's session; a record with `role: 'coordinator'` makes that chat a coordinator, as `/flow coordinate` does. */
  seedChat: (id: string, record: SessionRecord & { role?: 'coordinator' }) => void
  views: (FlowView | null)[]
  /** Every live-run display written, in order. */
  liveRuns: (RunView | null)[]
  paneViews: PaneView[]
  opened: PaneOpenArgs[]
  approveConfig: (text: string) => void
  /** The host locks `host-lock.pl` would hold, by lock file. */
  hostLocks: HostLocks
  /**
   * Spawns a command as the engine's spawn does in this world, for a port that runs mod code beside the engine.
   * @param request - The spawn's request.
   * @returns The stream; leaving it aborts a held host lock or a gated command at once.
   */
  spawnDirect: (request: ProcessSpawnRequest) => HookStream<ProcessSpawnChunk, ProcessSpawnResult>
  /**
   * Runs work once the world's clock moved on by a delay, for a plugin's own process runner beside the engine.
   * @param delayMs - The delay.
   * @param fire - The work.
   * @returns The timer.
   */
  afterDirect: (delayMs: number, fire: () => void) => { cancel: () => void }
  /** The load numbers the session's loads took, as the host's counter holds them, and the number of the load whose view stands. */
}

interface GraphCache { highest: number; linear?: Graph; indexed?: Graph }
interface GitAnswer { exitCode: number; stdout: string; stderr?: string }
interface MergedFiles { files: Record<string, string>; conflicts: string[] }
interface GitContext {
  graph: Graph; checkout: Checkout; main?: string; worktrees: Record<string, Worktree>; stdin: string
  commitDates: Map<string, number>
  owner: [string, Repository]; localRoot: string; working: Record<string, string>
  /** The process directory below the repository root, which git prepends to a pathspec without `top` magic. */
  prefix: string
  resolve: (revision: string) => string | undefined
  filesAt: (revision: string) => Record<string, string> | undefined
  treeName: (files: Record<string, string>, alias?: string) => string
  blobText: (blob: string) => string
  /** Adds a branch to the world's graph, as `git update-ref` writes it, its reflog naming the start point a message gave. */
  createBranch: (name: string, id: string, from?: string) => void
  /** Moves the selected worktree's branch onto a commit, adding it to the seeded graph when given. */
  moveBranch: (sha: string, commit?: Commit) => void
  /** Points an existing branch at a commit, whichever worktree holds it. */
  setRef: (name: string, id: string) => void
  /** Deletes a ref the graph holds, seeded or created. */
  deleteRef: (name: string) => void
  /** Drops a linked worktree from the list git keeps. */
  removeWorktree: (path: string) => void
  /** Adds a commit to the seeded graph without moving any ref. */
  addCommit: (sha: string, commit: Commit) => void
  /** Adds a linked worktree with HEAD detached at a commit. */
  addDetachedWorktree: (path: string, sha: string) => void
  /** Replaces the worktrees git keeps, as a move or a detached HEAD changes them. */
  setWorktrees: (worktrees: Record<string, Worktree>) => void
}
interface GitEntry { name: string; pattern: RegExp; answer: (context: GitContext, match: readonly string[]) => GitAnswer | Promise<GitAnswer> }

const ancestorCache = new WeakMap<Commit, string[]>()
// why: a test's `$` dispatches outside every hook the world registers, and tests run one at a time, so the latest world is the one dispatching.
const current: { busy: Busy } = { busy: { commands: 0, isTurn: false } }
const fatal: GitAnswer = { exitCode: 128, stdout: '' }
/** What git answers in a directory no repository owns. */
const notRepository: GitAnswer = { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git' }
const gitAnswers: GitEntry[] = [
  { name: 'hash', pattern: /^hash-object --stdin$/, answer: c => ok(configBlob(c.stdin)) },
  { name: 'common', pattern: /^rev-parse --path-format=absolute --git-common-dir$/, answer: c => ok(c.owner[1].common) },
  { name: 'repository', pattern: /^rev-parse --path-format=absolute --git-common-dir --show-toplevel$/,
    answer: c => ok(`${c.owner[1].common}\n${c.owner[0]}`) },
  { name: 'own', pattern: /^rev-parse --path-format=absolute --git-dir --git-common-dir$/, answer: c => ok(`${c.localRoot === (c.main ?? root)
    ? c.owner[1].common : `${c.owner[1].common}/worktrees/${c.localRoot.split('/').at(-1)}`}\n${c.owner[1].common}`) },
  { name: 'root', pattern: /^rev-parse --show-toplevel$/, answer: c => ok(c.owner[0]) },
  { name: 'shallow', pattern: /^rev-parse --is-shallow-repository$/, answer: () => ok('false') },
  { name: 'symbolic', pattern: /^symbolic-ref (--short -q|-q) HEAD$/, answer: (c, m) => c.checkout.branch === 'HEAD'
    ? { exitCode: 1, stdout: '' } : ok(m[1] === '--short -q' ? c.checkout.branch : `refs/heads/${c.checkout.branch}`) },
  { name: 'verify', pattern: /^rev-parse --verify --quiet (\S+)$/, answer: (c, m) => {
    const id = c.resolve(m[1] ?? '')
    return id ? ok(id) : { exitCode: 1, stdout: '' }
  } },
  { name: 'verify-commit', pattern: /^rev-parse -q --verify --end-of-options (.+)\^\{commit\}$/, answer: (c, m) =>
    c.resolve((m[1] ?? '').replace(/([~^]\d*)+$/, '')) ? ok(c.resolve((m[1] ?? '').replace(/([~^]\d*)+$/, '')) ?? '') : { exitCode: 1, stdout: '' } },
  { name: 'head', pattern: /^rev-parse HEAD$/, answer: c => c.resolve('HEAD') ? ok(c.resolve('HEAD') ?? '') : fatal },
  { name: 'refs', pattern: /^for-each-ref --format=%\(refname\) %\(objectname\)$/, answer: c => ok(listRefs(c.graph)
    .map(([name, sha]) => `${name} ${sha}`).join('\n')) },
  // why: a pattern lists the ref itself and every ref below it up to a slash, as git's literal match does.
  { name: 'exact-ref', pattern: /^for-each-ref --format=%\(refname\) %\(objectname\) %\(symref\) (\S+)$/, answer: (c, m) => ok(listRefs(c.graph)
    .filter(([name]) => name === m[1] || name.startsWith(`${m[1]}/`)).map(([name, sha, symref]) => `${name} ${sha} ${symref}\n`).join('')) },
  { name: 'upstream', pattern: /^for-each-ref --format=%\(refname\) %\(upstream\) refs\/heads\/(\S+)$/, answer: (c, m) => {
    const upstream = c.graph.upstreams?.[m[1] ?? '']
    return ok(isLocalBranch(c.graph, m[1] ?? '') ? `refs/heads/${m[1]} ${upstream === undefined ? '' : toFullRef(upstream)}\n` : '')
  } },
  { name: 'symbolic-remote', pattern: /^symbolic-ref -q (refs\/remotes\/\S+)$/, answer: (c, m) => {
    const target = c.graph.symrefs?.[m[1] ?? '']
    return target ? ok(`${target}\n`) : { exitCode: 1, stdout: '' }
  } },
  { name: 'full-name', pattern: /^rev-parse --symbolic-full-name HEAD$/, answer: c => ok(c.checkout.branch === 'HEAD' ? 'HEAD\n' : `refs/heads/${c.checkout.branch}\n`) },
  { name: 'verify-head', pattern: /^rev-parse --verify -q HEAD$/, answer: c => c.resolve('HEAD') ? ok(`${c.resolve('HEAD')}\n`) : { exitCode: 1, stdout: '' } },
  { name: 'first-parent', pattern: /^rev-list --first-parent --parents (\S+) --not (\S+)$/, answer: (c, m) => {
    const [from, stop] = [c.resolve(m[1] ?? ''), c.resolve(m[2] ?? '')]
    return from && stop ? ok(walkFirstParents(c.graph, from, new Set(listAncestors(c.graph, stop))).join('\n')) : fatal
  } },
  { name: 'reflog', pattern: /^log --walk-reflogs --format=%gs refs\/heads\/(\S+) --$/, answer: (c, m) =>
    isLocalBranch(c.graph, m[1] ?? '') ? ok([...c.graph.moved?.includes(m[1] ?? '') ? ['commit: work'] : [],
      c.graph.created?.[m[1] ?? ''] ? `branch: Created from ${c.graph.created[m[1] ?? '']}` : ''].join('\n')) : fatal },
  { name: 'head-reflog-dates', pattern: /^log --walk-reflogs --date=unix --format=%gd%x09%H%x09%gs HEAD --$/, answer: c =>
    ok((c.graph.headMoves?.[c.localRoot] ?? []).map(move => `HEAD@{${move.at}}\t${move.to}\t${move.subject}`).join('\n')) },
  { name: 'reflog-dates', pattern: /^log --walk-reflogs --date=unix --format=%gd%x09%H%x09%gs refs\/heads\/(\S+) --$/, answer: (c, m) => {
    const branch = m[1] ?? ''
    const [tip, at, created] = [c.resolve(branch) ?? '', c.graph.createdAt?.[branch] ?? 946684800, c.graph.created?.[branch]]
    const isMoved = c.graph.moved?.includes(branch)
    return isLocalBranch(c.graph, branch) ? ok([...isMoved ? [`${branch}@{${at + 1}}\t${tip}\tcommit: work`] : [],
      `${branch}@{${at}}\t${isMoved ? c.graph.cuts?.[branch] ?? '' : tip}\t${created ? `branch: Created from ${created}` : ''}`].join('\n')) : fatal
  } },
  { name: 'reflog-ids', pattern: /^log --walk-reflogs --format=%H%x09%gs refs\/heads\/(\S+) --$/, answer: (c, m) => {
    const branch = m[1] ?? ''
    const tip = c.resolve(branch) ?? ''
    const isMoved = c.graph.moved?.includes(branch)
    const created = c.graph.created?.[branch]
    return isLocalBranch(c.graph, branch) ? ok([...isMoved ? [`${tip}\tcommit: work`] : [],
      `${isMoved ? c.graph.cuts?.[branch] ?? '' : tip}\t${created ? `branch: Created from ${created}` : ''}`].join('\n')) : fatal
  } },
  { name: 'contains', pattern: /^for-each-ref --contains (\S+) --format=%\(refname\) refs\/heads refs\/retired$/, answer: (c, m) => c.graph.commits[m[1] ?? ''] ? ok(listRefs(c.graph)
    .filter(([name, sha]) => /^refs\/(?:heads|retired)\//.test(name) && listAncestors(c.graph, sha).includes(m[1] ?? '')).map(([name]) => `${name}\n`).join(''))
    : { exitCode: 129, stdout: '', stderr: `error: malformed object name ${m[1] ?? ''}` } },
  { name: 'show-ref', pattern: /^show-ref --verify --quiet refs\/heads\/(\S+)$/, answer: (c, m) =>
    isLocalBranch(c.graph, m[1] ?? '') ? ok('') : { exitCode: 1, stdout: '' } },
  // why: --ignore-missing skips the revisions after it that git lacks; the ones before it must still resolve.
  { name: 'list-ignoring', pattern: /^rev-list --count (\S+) --not (\S+) --ignore-missing(?: (.+))?$/, answer: (c, m) =>
    revisionDifference(c, m[1] ?? '', [m[2] ?? '', ...(m[3] ?? '').split(' ').filter(id => id && c.resolve(id))].join(' '), true) },
  { name: 'list', pattern: /^rev-list (--count )?(?:--min-age=(-?\d+) )?(.+) --not (.+)$/, answer: (c, m) =>
    revisionDifference(c, m[3] ?? '', m[4] ?? '', m[1] !== undefined, m[2] === undefined ? undefined : Number(m[2])) },
  // why: commits come newest first, as the graph adds a commit after its parents, which is a topological order.
  { name: 'topo-trees', pattern: /^log --topo-order --format=%T (\S+)(?: --not (\S+))?$/, answer: (c, m) => {
    const listed = revisionDifference(c, m[1] ?? '', m[2] ?? '', false)
    return listed.exitCode ? listed : ok(listed.stdout.split('\n').filter(Boolean).map(id => c.treeName(c.filesAt(id) ?? {})).join('\n'))
  } },
  { name: 'count', pattern: /^rev-list --count (\S+)\.\.(\S+)$/, answer: (c, m) => revisionDifference(c, m[2] ?? '', m[1] ?? '', true) },
  { name: 'count-all', pattern: /^rev-list --count (\S+)$/, answer: (c, m) => {
    const id = c.resolve(m[1] ?? '')
    return id ? ok(String(listAncestors(c.graph, id).length)) : fatal
  } },
  { name: 'merge', pattern: /^merge-base (?!-)(\S+) (\S+)$/, answer: (c, m) => {
    const [from, to] = [c.resolve(m[1] ?? ''), c.resolve(m[2] ?? '')]
    const base = from && to ? findMergeBase(c.graph, from, to) : undefined
    return base ? ok(base) : { exitCode: from && to ? 1 : 128, stdout: '' }
  } },
  // why: a conflicting merge moves no ref: it leaves the merge in progress, with the conflicted paths left to the staged overlay.
  { name: 'merge-run', pattern: /^merge --no-gpg-sign --no-edit --no-ff (\S+)$/, answer: (c, m) => {
    const [head, theirs] = [c.resolve('HEAD'), c.resolve(m[1] ?? '')]
    if (!head || !theirs) return fatal
    if (listAncestors(c.graph, head).includes(theirs)) return ok('Already up to date.')
    const { files, conflicts } = mergeFiles(c, head, theirs)
    if (conflicts.length) {
      c.checkout.merging = theirs
      return { exitCode: 1, stdout: '' }
    }
    c.moveBranch(`merge-${theirs}`, { parents: [head, theirs], files })
    return ok('')
  } },
  { name: 'merge-tree', pattern: /^merge-tree --write-tree --name-only --no-messages (\S+) (\S+)$/, answer: (c, m) => {
    const [ours, theirs] = [c.resolve(m[1] ?? ''), c.resolve(m[2] ?? '')]
    if (!ours || !theirs) return fatal
    const { files, conflicts } = mergeFiles(c, ours, theirs)
    return { exitCode: conflicts.length ? 1 : 0, stdout: [c.treeName(files), ...conflicts].join('\n') }
  } },
  // why: only the staged overlay is committed; with nothing staged git refuses, as it does with nothing to commit. A merge in progress concludes.
  { name: 'commit', pattern: /^commit --no-gpg-sign -F -$/, answer: c => {
    const head = c.resolve('HEAD')
    const theirs = c.checkout.merging
    const files = { ...theirs && head ? mergeFiles(c, head, theirs).files : c.filesAt('HEAD'), ...c.checkout.staged }
    if (!head || (!theirs && !diffFiles(c.filesAt('HEAD') ?? {}, files).length)) return { exitCode: 1, stdout: '' }
    delete c.checkout.merging
    c.moveBranch(`commit-${head}`, { parents: theirs ? [head, theirs] : [head], files })
    return ok('')
  } },
  { name: 'merge-abort', pattern: /^merge --abort$/, answer: c => {
    if (!c.checkout.merging) return fatal
    delete c.checkout.merging
    return ok('')
  } },
  { name: 'parents', pattern: /^log -1 --format=%P (\S+)$/, answer: (c, m) => {
    const id = c.resolve(m[1] ?? '')
    return id ? ok(c.graph.commits[id]?.parents.join(' ') ?? '') : fatal
  } },
  { name: 'ancestor', pattern: /^merge-base --is-ancestor (\S+) (\S+)$/, answer: (c, m) => {
    const [from, to] = [c.resolve(m[1] ?? ''), c.resolve(m[2] ?? '')]
    return from && to ? { exitCode: listAncestors(c.graph, to).includes(from) ? 0 : 1, stdout: '' } : fatal
  } },
  { name: 'tree', pattern: /^rev-parse (\S+)\^\{tree\}$/, answer: (c, m) => {
    const files = c.filesAt(m[1] ?? '')
    return files ? ok(c.treeName(files)) : fatal
  } },
  { name: 'blob', pattern: /^(rev-parse|cat-file blob) (\S+):(.+)$/, answer: (c, m) => {
    const blob = c.filesAt(m[2] ?? '')?.[m[3] ?? '']
    return blob ? ok(m[1] === 'rev-parse' ? blob : c.blobText(blob)) : fatal
  } },
  { name: 'ls-tree-path', pattern: /^ls-tree --name-only (\S+) -- (.+)$/, answer: (c, m) => {
    const files = c.filesAt(m[1] ?? '')
    return files ? ok(files[m[2] ?? ''] ? `${m[2]}` : '') : fatal
  } },
  // why: a blob is found by its id as git hashes it; the model names an unknown blob after itself, so that answer is no object.
  { name: 'blob-id', pattern: /^cat-file blob ([^\s:]+)$/, answer: (c, m) => {
    const id = m[1] ?? ''
    const known = c.blobText(id)
    const text = known === `${id}\n` ? Object.values(c.graph.blobs ?? {}).find(content => configBlob(content) === id) : known
    return text === undefined ? fatal : ok(text)
  } },
  // why: git answers each id on stdin with its type and size, or `<id> missing` for an object the repository does not hold.
  { name: 'batch-check', pattern: /^cat-file --batch-check$/, answer: c => ok(c.stdin.split('\n').filter(Boolean).map(id => {
    const commit = c.graph.commits[id] ? id : /^[0-9a-f]{40}$/.test(id) ? Object.keys(c.graph.commits).find(alias => commitOid(alias) === id) : undefined
    if (commit) return `${id} commit ${sizeCommit(commit, c.graph.commits[commit]?.parents.length ?? 0)}`
    const known = c.blobText(id)
    const text = known === `${id}\n` ? Object.values(c.graph.blobs ?? {}).find(content => configBlob(content) === id) : known
    return text === undefined ? `${id} missing` : `${id} blob ${text.length}`
  }).map(line => `${line}\n`).join('')) },
  { name: 'diff', pattern: /^diff --name-only -z --no-renames --no-ext-diff (\S+) (\S+) --(?: (.*))?$/, answer: (c, m) => {
    const [from, to] = [c.filesAt(m[1] ?? ''), c.filesAt(m[2] ?? '')]
    const patterns = m[3]?.split(' ').map(pattern => pattern.startsWith(':(top,glob)') ? pattern.slice(11) : `${c.prefix}${pattern.replace(/^:\(glob\)/, '')}`) ?? []
    return from && to ? ok(diffFiles(from, to).filter(path => !patterns.length || patterns.some(pattern => matchesGlob(path, pattern)))
      .map(path => `${path}\0`).join('')) : fatal
  } },
  // why: the graph stores no modes, so a blob whose text starts `symlink:` or `exec:` is a symlink or an executable entry.
  { name: 'diff-raw', pattern: /^diff --raw -z --no-renames --no-ext-diff (\S+) (\S+) --$/, answer: (c, m) => {
    const [from, to] = [c.filesAt(m[1] ?? ''), c.filesAt(m[2] ?? '')]
    if (!from || !to) return fatal
    const zero = '0'.repeat(40)
    const mode = (text: string | undefined) => text === undefined ? '000000' : text.startsWith('symlink:') ? '120000' : text.startsWith('exec:') ? '100755' : '100644'
    return ok(diffFiles(from, to).sort().map(path => `:${mode(from[path])} ${mode(to[path])} ${from[path] ?? zero} ${to[path] ?? zero} `
      + `${!from[path] ? 'A' : !to[path] ? 'D' : 'M'}\0${path}\0`).join(''))
  } },
  { name: 'merges', pattern: /^rev-list --merges (\S+)\.\.(\S+)$/, answer: (c, m) => {
    const [from, to] = [c.resolve(m[1] ?? ''), c.resolve(m[2] ?? '')]
    if (!from || !to) return fatal
    const reached = new Set(listAncestors(c.graph, from))
    return ok(listAncestors(c.graph, to).filter(id => !reached.has(id) && (c.graph.commits[id]?.parents.length ?? 0) > 1).map(id => `${id}\n`).join(''))
  } },
  { name: 'index', pattern: /^rev-parse --path-format=absolute --git-path index --show-object-format$/, answer: c => ok(`${c.localRoot === root
    ? `${c.owner[1].common}/index` : `${c.owner[1].common}/worktrees/${c.localRoot.split('/').at(-1)}/index`}\nsha1`) },
  { name: 'status', pattern: /^status --porcelain=v2 -z --untracked-files=all$/, answer: c => {
    const before = c.filesAt('HEAD') ?? {}
    const staged = c.checkout.staged ?? (c.checkout.isDirty && !diffFiles(before, c.working).length ? { 'src/a.ts': 'staged' } : {})
    const index = { ...before, ...staged }
    const changed = [...new Set([...diffFiles(before, index), ...diffFiles(index, c.working)])].sort()
    return ok(changed.filter(path => !isIgnored(c, path)).map(path => before[path]
      ? `1 ${before[path] === index[path] ? '.' : 'M'}${index[path] === c.working[path] ? '.' : c.working[path] ? 'M' : 'D'}`
        + ` N... 100644 100644 ${c.working[path] ? '100644' : '000000'} ${before[path]} ${index[path]} ${path}\0`
      // why: a file only the index adds is an ordinary entry added in the index, as git reports it, not an untracked one.
      : index[path] ? `1 A${index[path] === c.working[path] ? '.' : c.working[path] ? 'M' : 'D'} N... 000000 100644 ${c.working[path] ? '100644' : '000000'}`
        + ` ${'0'.repeat(40)} ${index[path]} ${path}\0`
      : `? ${path}\0`).join(''))
  } },
  { name: 'ignore', pattern: /^check-ignore -- (.+)$/, answer: (c, m) => isIgnored(c, (m[1] ?? '').replace(`${c.owner[0]}/`, ''))
    ? ok(m[1] ?? '') : { exitCode: 1, stdout: '' } },
  { name: 'signatures', pattern: /^log --no-walk --format=%H:%G\? (.+)$/, answer: (c, m) => {
    const ids = (m[1] ?? '').split(' ').map(revision => c.resolve(revision))
    return ids.every(id => id) ? ok(ids.map(id => `${id}:${c.graph.commits[id ?? '']?.isSigned ? 'G' : 'N'}`).join('\n')) : fatal
  } },
  // why: with -m a merge is diffed against each parent in turn; a root commit has no parent to diff against, so git prints nothing for it.
  { name: 'diff-tree', pattern: /^diff-tree -r --no-commit-id -m (\S+)$/, answer: (c, m) => {
    const id = c.resolve(m[1] ?? '')
    const parents = c.graph.commits[id ?? '']?.parents
    if (!id || !parents) return fatal
    const after = c.filesAt(id) ?? {}
    const zero = '0'.repeat(40)
    return ok(parents.flatMap(parent => {
      const before = c.filesAt(parent) ?? {}
      return diffFiles(before, after).sort().map(path => `:${before[path] ? '100644' : '000000'} ${after[path] ? '100644' : '000000'} `
        + `${before[path] ?? zero} ${after[path] ?? zero} ${!before[path] ? 'A' : !after[path] ? 'D' : 'M'}\t${path}`)
    }).join('\n'))
  } },
  { name: 'aliases', pattern: /^config --get-regexp \^alias\\\.$/, answer: c => c.graph.aliases
    ? ok(Object.entries(c.graph.aliases).map(([name, value]) => `alias.${name} ${value}`).join('\n')) : { exitCode: 1, stdout: '' } },
  // why: the index, not the worktree, decides: a file only staged is tracked, and a path outside the repository is fatal.
  { name: 'tracked', pattern: /^ls-files --error-unmatch -- (.+)$/, answer: (c, m) => {
    const path = m[1] ?? ''
    if (!path.startsWith(`${c.owner[0]}/`)) return { exitCode: 128, stdout: '' }
    const relative = path.slice(c.owner[0].length + 1)
    return { ...c.filesAt('HEAD'), ...c.checkout.staged }[relative] ? ok(relative) : { exitCode: 1, stdout: '' }
  } },
  { name: 'add', pattern: /^add -A$/, answer: () => ok('') },
  // why: staging a named path copies its working content into the index overlay; a deleted file stages as removed.
  { name: 'add-paths', pattern: /^--literal-pathspecs add -- (.+)$/, answer: (c, m) => {
    c.checkout.staged = { ...c.checkout.staged, ...Object.fromEntries((m[1] ?? '').split(' ').map(path => [path, c.working[path] ?? ''])) }
    return ok('')
  } },
  // why: a safe delete leaves the graph alone: tests read the deletion from the recorded runs.
  { name: 'branch-delete', pattern: /^branch -d (\S+)$/, answer: (c, m) => {
    const tip = isLocalBranch(c.graph, m[1] ?? '') ? c.resolve(m[1] ?? '') : undefined
    const head = c.resolve('HEAD')
    return tip && head && listAncestors(c.graph, head).includes(tip) ? ok(`Deleted branch ${m[1]} (was ${tip}).`) : { exitCode: 1, stdout: '' }
  } },
  { name: 'write', pattern: /^write-tree$/, answer: c =>
    ok(c.treeName(Object.fromEntries(Object.entries(c.working).filter(([path]) => !isIgnored(c, path))), c.checkout.tree)) },
  { name: 'remotes', pattern: /^remote$/, answer: c => ok([...new Set(Object.keys(c.graph.refs)
    .flatMap(ref => ref.startsWith('origin/') ? ['origin'] : ref.startsWith('refs/remotes/') ? [ref.split('/')[2] ?? ''] : []))].sort().join('\n')) },
  // why: an empty old value makes the update create-only: an existing branch is left alone.
  { name: 'update-ref', pattern: /^update-ref (?:-m branch: Created from (\S+) )?refs\/heads\/(\S+) (\S+) $/, answer: (c, m) => {
    const id = c.resolve(m[3] ?? '')
    if (!id || c.resolve(m[2] ?? '')) return fatal
    c.createBranch(m[2] ?? '', id, m[1])
    return ok('')
  } },
  // why: an old value makes the update a compare-and-set: a branch that is no longer at it is left alone.
  { name: 'update-ref-cas', pattern: /^update-ref refs\/heads\/(\S+) (\S+) (\S+)$/, answer: (c, m) => {
    const [tip, id, old] = [isLocalBranch(c.graph, m[1] ?? '') ? c.resolve(m[1] ?? '') : undefined, c.resolve(m[2] ?? ''), c.resolve(m[3] ?? '')]
    if (!id || !old) return fatal
    if (tip !== old) return { exitCode: 128, stdout: '', stderr: `fatal: update_ref failed for ref 'refs/heads/${m[1]}': cannot lock ref` }
    c.setRef(m[1] ?? '', id)
    return ok('')
  } },
  // why: the model's working files follow the branch a worktree holds, so a two-tree read with both trees known only answers.
  { name: 'read-tree', pattern: /^read-tree -u -m (\S+) (\S+)$/, answer: (c, m) => c.resolve(m[1] ?? '') && c.resolve(m[2] ?? '') ? ok('') : fatal },
  // why: a retirement archives a branch tip as a ref outside refs/heads, written create-only.
  { name: 'archive-ref', pattern: /^update-ref (refs\/(?!heads\/)\S+) (\S+) $/, answer: (c, m) => {
    const id = c.resolve(m[2] ?? '')
    if (!id || c.graph.refs[m[1] ?? '']) return fatal
    c.createBranch(m[1] ?? '', id)
    return ok('')
  } },
  { name: 'branch-force-delete', pattern: /^branch -D (\S+)$/, answer: (c, m) => {
    const tip = isLocalBranch(c.graph, m[1] ?? '') ? c.resolve(m[1] ?? '') : undefined
    if (!tip) return { exitCode: 1, stdout: '' }
    c.deleteRef(m[1] ?? '')
    return ok(`Deleted branch ${m[1]} (was ${tip}).`)
  } },
  { name: 'worktree-remove', pattern: /^worktree remove --force (.+)$/, answer: (c, m) => {
    if (!c.worktrees[m[1] ?? ''] || m[1] === root) return fatal
    c.removeWorktree(m[1] ?? '')
    return ok('')
  } },
  { name: 'worktree-move', pattern: /^worktree move (\S+) (\S+)$/, answer: (c, m) => {
    const [from = '', to = ''] = [m[1], m[2]]
    if (!c.worktrees[from] || from === root || c.worktrees[to]) return fatal
    c.setWorktrees(Object.fromEntries(Object.entries(c.worktrees).map(([path, wt]) => [path === from ? to : path, wt])))
    return ok('')
  } },
  { name: 'detach-head', pattern: /^update-ref --no-deref HEAD (\S+)$/, answer: (c, m) => {
    const [id, own] = [c.resolve(m[1] ?? ''), c.worktrees[c.localRoot]]
    if (!id || !own) return fatal
    c.setWorktrees({ ...c.worktrees, [c.localRoot]: { ...own, branch: 'HEAD', head: id } })
    return ok('')
  } },
  // why: an old value makes the delete conditional, so a branch that has moved since is kept.
  { name: 'branch-delete-unmoved', pattern: /^update-ref -d refs\/heads\/(\S+) (\S+)$/, answer: (c, m) => {
    const tip = isLocalBranch(c.graph, m[1] ?? '') ? c.resolve(m[1] ?? '') : undefined
    if (!tip || tip !== c.resolve(m[2] ?? '')) return { exitCode: 1, stdout: '' }
    c.deleteRef(m[1] ?? '')
    return ok('')
  } },
  // why: Claude Code's worktree creation cuts a new branch from HEAD into a new checkout.
  { name: 'worktree-add-branch', pattern: /^worktree add -b (\S+) (\S+) HEAD$/, answer: (c, m) => {
    const [branch = '', path = ''] = [m[1], m[2]]
    const id = c.resolve('HEAD')
    if (!id) return fatal
    // why: git creates the branch in a child process, which exits 255 on a taken name, and checks the path only after, keeping the branch.
    if (isLocalBranch(c.graph, branch)) return { exitCode: 255, stdout: '' }
    c.createBranch(branch, id)
    if (c.worktrees[path] || path === root) return fatal
    c.setWorktrees({ ...c.worktrees, [path]: { branch } })
    return ok('')
  } },
  { name: 'worktree-lock', pattern: /^worktree lock --reason (\S+) (\S+)$/, answer: (c, m) => {
    const [reason = '', path = ''] = [m[1], m[2]]
    const wt = c.worktrees[path]
    if (!wt || path === root || wt.lockReason !== undefined) return fatal
    c.setWorktrees({ ...c.worktrees, [path]: { ...wt, lockReason: reason } })
    return ok('')
  } },
  { name: 'worktree-unlock', pattern: /^worktree unlock (\S+)$/, answer: (c, m) => {
    const wt = c.worktrees[m[1] ?? '']
    if (!wt || wt.lockReason === undefined) return fatal
    const unlocked = { ...wt }
    delete unlocked.lockReason
    c.setWorktrees({ ...c.worktrees, [m[1] ?? '']: unlocked })
    return ok('')
  } },
  { name: 'worktree-add', pattern: /^worktree add --detach (.+) (\S+)$/, answer: (c, m) => {
    const id = c.resolve(m[2] ?? '')
    if (!id || c.worktrees[m[1] ?? ''] || m[1] === root) return fatal
    c.addDetachedWorktree(m[1] ?? '', id)
    return ok('')
  } },
  // why: a merge commit is named after its second parent, as the modelled merge names one; no ref moves.
  { name: 'commit-tree', pattern: /^commit-tree --no-gpg-sign (\S+) -p (\S+) -p (\S+) -F -$/, answer: (c, m) => {
    const [files, ours, theirs] = [c.filesAt(m[1] ?? ''), c.resolve(m[2] ?? ''), c.resolve(m[3] ?? '')]
    if (!files || !ours || !theirs) return fatal
    // why: a graph that mints fresh merges names each build apart, as git does when the commit time moves on.
    const name = c.graph.isMergeFresh ? `merge-${theirs}-r${Object.keys(c.graph.commits).filter(id => id.startsWith(`merge-${theirs}`)).length + 1}` : `merge-${theirs}`
    c.addCommit(name, { parents: [ours, theirs], files, subject: c.stdin.split('\n')[0] ?? '' })
    return ok(name)
  } },
  { name: 'first-parent-log', pattern: /^log --first-parent --format=%H%x09%P%x09%s (\S+)(?: --not (.+))? --$/, answer: (c, m) => {
    const from = c.resolve(m[1] ?? '')
    const stops = (m[2] ?? '').split(' ').filter(Boolean).map(ref => c.resolve(ref))
    if (!from || stops.some(stop => !stop)) return fatal
    const reached = new Set(stops.flatMap(stop => listAncestors(c.graph, stop ?? '')))
    return ok(walkFirstParents(c.graph, from, reached).map(line => {
      const [id = '', ...parents] = line.split(' ')
      // why: the real-git harness commits each fixture commit with its id as its message.
      return `${id}\t${parents.join(' ')}\t${c.graph.commits[id]?.subject ?? id}`
    }).join('\n'))
  } },
  // why: the model stages nothing, so the index is the working files `add -A` would stage; each changed path prints as one file header.
  { name: 'diff-cached', pattern: /^diff --cached --binary HEAD$/, answer: c => ok(diffFiles(c.filesAt('HEAD') ?? {}, c.working).filter(path => !isIgnored(c, path))
    .map(path => `diff --git a/${path} b/${path}\n`).join('')) },
  { name: 'worktrees', pattern: /^worktree list --porcelain$/, answer: c => ok(Object.entries(c.worktrees)
    .sort(([a], [b]) => { const first = c.main ?? root; return a === first ? -1 : b === first ? 1 : a.localeCompare(b) })
    .map(([path, wt]) => `worktree ${path}\nHEAD ${wt.head ?? c.graph.refs[wt.branch]}\n`
      + `${wt.branch === 'HEAD' ? 'detached' : `branch refs/heads/${wt.branch}`}\n`
      // why: the line real git prints for a locked worktree, after its branch line, as git 2.39.5 prints it.
      + (wt.lockReason === undefined ? '' : `locked ${wt.lockReason}\n`)).join('\n')) },
]

/** Names every answer that fixture rows must exercise. */
export const gitAnswerNames = gitAnswers.map(entry => entry.name)

/** The Claude Code configuration directory a world's environment names when a test names none. */
const claudeDir = '/claude'

/** The ponytail skill a world installs in the user's skills, its opening as the installed SKILL.md opens today. */
export const ponytailSkillFile = { path: `${claudeDir}/skills/ponytail/SKILL.md`,
  text: '---\nname: ponytail\ndescription: Forces the laziest solution that actually works.\n---\n\n# Ponytail\n\nYou are a lazy senior developer. Lazy means efficient, not careless. You have\nseen every over-engineered codebase and been paged at 3am for one. The best\ncode is the code never written.\n\n## Persistence\n\nACTIVE EVERY RESPONSE.\n' }

/** The repository root every world runs in. */
export const root = '/repo'

/** The git common directory shared by test chats. */
export const common = '/repo.git'

/** The mod's record directory under the git common directory. */
export const records = `${common}/working-agreement`

/** The pid namespace the world's processes share, unless a test sets `pidNamespace`. */
const hostNamespace = 'pid:[1]'

/** The running coordinator process a scope names by default, whose stat line the world's /proc holds. */
export const coordinatorHost = { pidns: hostNamespace, pid: 200, pidStart: '7000', bootId: 'boot' }

/** The pid of a cat the mod spawns, which its own /proc/self names. */
const catPid = 900

/**
 * Names a unit's declaration file.
 * @param identity - The unit identity.
 * @returns The declaration's path.
 */
export const declarationFile = async (identity: Identity): Promise<string> => `${records}/u/${await hashIdentity(identity.branch, identity.issues)}.json`

/**
 * Builds a closed gate, which a fake waits on until its test opens it.
 * @returns The gate.
 */
export function createGate(): Gate {
  const opener = { open: (): void => {} }
  const promise = new Promise<void>(resolve => { opener.open = resolve })
  return { promise, open: () => { opener.open() } }
}

/**
 * Names a coordinator's delegation scope file.
 * @param sessionId - The coordinator session.
 * @returns The scope's path.
 */
export const scopeFile = (sessionId: string): string => `${records}/delegation/${sessionId}.json`

/**
 * Names the delegation layer's role record of a coordinator session.
 * @param sessionId - The coordinator session.
 * @returns The path.
 */
export const coordinatorFile = (sessionId: string): string => `${records}/delegation/${sessionId}.coordinator.json`

/**
 * Turns a seeded session's `role: 'coordinator'`, the fixtures' spelling of a session the user ran `/flow coordinate` in, into the
 * layer's role record, and drops the key from the session record.
 * @param files - The world's files.
 * @param sessionId - The seeded chat.
 * @param seeded - The seeded session record.
 * @param isLegacy - Whether the record keeps the key and gets no role record, as a record written before the layer kept the role.
 * @returns The session record to seed.
 */
function seedRole(files: Pick<Map<string, string>, 'set'>, sessionId: string, seeded: SessionRecord & { role?: 'coordinator' }, isLegacy = false): SessionRecord {
  if (seeded.role !== 'coordinator' || isLegacy) return seeded
  files.set(coordinatorFile(sessionId), JSON.stringify({ v: 1, sessionId }))
  const { role, ...record } = seeded
  return record
}

/**
 * Records the world's session as the unit spawn started for issues, as spawn's record leaves it.
 * @param world - The world.
 * @param issues - The issues.
 * @param sessionId - The session spawn started.
 * @param pathOf - The checkout spawn recorded for each issue, which the host lists the unit by; none records no checkout.
 */
export function markSpawned(world: Pick<World, 'files' | 'directories'>, issues: number[], sessionId = 'sid', pathOf?: (issue: number) => string): void {
  for (const issue of issues) {
    world.files.set(`${records}/spawn/${issue}.json`, JSON.stringify({ isStarted: true, isPrompted: true, mode: 'default', model: 'default', sessionId, mailEpoch: testEpoch(issue),
      ...pathOf ? { path: pathOf(issue) } : {} }))
    makeUnitBoxes(world, issue)
  }
}

/**
 * Makes the boxes of an issue's unit under the test epoch, as spawn makes them once it records the epoch.
 * @param world - The world.
 * @param issue - The issue.
 */
function makeUnitBoxes(world: Pick<World, 'directories'>, issue: number): void {
  for (const box of ['tmp', 'new', 'cur', 'bad']) world.directories.add(`${records}/mail/${issue}_${testEpoch(issue)}/${box}`)
}

/**
 * Names the mail epoch a test records for an issue's unit, fixed so a test can name its mailbox; spawn draws a random one for a unit it records.
 * @param issue - The issue.
 * @returns The epoch: the issue in hex, padded to 16 characters.
 */
export function testEpoch(issue: number): string {
  return issue.toString(16).padStart(16, '0')
}

/**
 * Writes a coordinator's delegation scope as `/flow delegate` leaves it.
 * @param sessionId - The coordinator session.
 * @param issues - The delegated issues.
 * @param host - The coordinator's process; the world's running coordinator by default, none when null.
 * @param target - The escalation target it publishes; the account's default by default, none when null.
 * @returns The scope's JSON.
 */
export const buildScope = (sessionId: string, issues: number[], host: unknown = coordinatorHost, target: unknown = { model: 'default' }): string =>
  JSON.stringify({ v: 1, sessionId, issues, coversCreated: false, ...host === null ? {} : { host }, ...target === null ? {} : { target } })

/**
 * Delegates issues to a coordinator and records the world's session as the unit spawn started for them.
 * @param world - The world.
 * @param coordinator - The coordinator session whose scope delegates the issues.
 * @param issues - The delegated issues.
 * @param seed - The spawned issues and the coordinator's process, when they differ from the defaults.
 */
export function seedDelegation(world: Pick<World, 'files' | 'directories'>, coordinator: string, issues: number[], seed: DelegationSeed = {}): void {
  world.files.set(scopeFile(coordinator), buildScope(coordinator, issues, seed.host, seed.target))
  markSpawned(world, seed.spawned ?? issues)
}

/**
 * Builds a /proc stat line, whose twenty-second field is the process's start time.
 * @param pid - The process.
 * @param start - Its start time in clock ticks.
 * @returns The stat line.
 */
export const buildStat = (pid: number, start: string): string => `${pid} (claude code) S ${Array.from({ length: 18 }, (_, index) => index + 1).join(' ')} ${start} 0`

/**
 * Names a delegated-commit record.
 * @param key - The record's key.
 * @returns The record's path.
 */
export const delegatedFile = (key: string): string => `${records}/delegated/${key}.json`

/**
 * Seeds a session's host record in both buckets a session of the mod stamps: the core's `host/` and the delegation layer's `dhost/`.
 * @param world - The world.
 * @param session - The session.
 * @param text - The record's text.
 */
export function seedHostRecord(world: Pick<World, 'files'>, session: string, text: string): void {
  for (const bucket of ['host', 'dhost']) world.files.set(`${records}/${bucket}/${session}.json`, text)
}

/**
 * Removes a session's host record from both buckets.
 * @param world - The world.
 * @param session - The session.
 */
export function deleteHostRecord(world: Pick<World, 'files'>, session: string): void {
  for (const bucket of ['host', 'dhost']) world.files.delete(`${records}/${bucket}/${session}.json`)
}


/**
 * Words the start of the session's /handoff turn as the engine does: the command envelope, whose arguments name the document the
 * running handoff expects, so the mod binds that turn by its path.
 * @param world - The world whose current chat runs a handoff.
 * @returns The turn's text, or a bare /handoff envelope when no handoff runs.
 */
export function handoffTurnText(world: World): string {
  const running = world.sessions.get(world.chat.id)?.handoff
  return handoffEnvelope(running?.state === 'running' ? `Write the handoff document with the Write tool at ${running.document}.` : '')
}

/**
 * Words a /handoff turn's start text as the engine does: the command envelope, its arguments verbatim.
 * @param args - The /handoff arguments.
 * @returns The envelope.
 */
export function handoffEnvelope(args: string): string {
  return `<command-message>handoff</command-message>\n<command-name>/handoff</command-name>\n<command-args>${args}</command-args>`
}
/**
 * Lists the record files written outside the record buckets in use, so a test proves on disk that no retired bucket is written.
 * @param world - The world.
 * @param others - The buckets another plugin writes beside the core's.
 * @returns The paths of the files in a bucket the mod does not name.
 */
export const listStrayRecords = (world: World, others: readonly string[] = []): string[] => [...world.files.keys()].filter(path => {
  const parts = path.startsWith(`${records}/`) ? path.slice(records.length + 1).split('/') : []
  // why: the record type names these buckets too, but pruning does not sweep them, so they are not in the swept list.
  const unswept = ['log', 'end', 'verify']
  return parts.length > 1 && ![...recordBuckets, ...unswept, ...others].includes(parts[0]!)
})

/**
 * Finds the best common ancestor of two commits: a common ancestor that is no ancestor of another one.
 * @param graph - The history.
 * @param from - One commit.
 * @param to - The other commit.
 * @returns The merge base, or undefined for unrelated histories.
 */
function findMergeBase(graph: Graph, from: string, to: string): string | undefined {
  const ancestors = new Set(listAncestors(graph, to))
  const common = listAncestors(graph, from).filter(id => ancestors.has(id))
  return common.find(id => !common.some(other => other !== id && listAncestors(graph, other).includes(id)))
}

/**
 * Resolves a path as `realpath -m` reads it in the modelled filesystem: dot segments folded, then the longest configured symlink followed.
 * @param path - The absolute path.
 * @param symlinks - Each link and its target; a dangling link resolves to itself.
 * @returns The canonical path.
 */
function canonicalPath(path: string, symlinks: Record<string, string | null>): string {
  const folded = `/${path.split('/').reduce<string[]>((parts, part) => part === '..' ? parts.slice(0, -1) : part && part !== '.' ? [...parts, part] : parts, []).join('/')}`
  const link = Object.entries(symlinks).filter(([name, target]) => target !== null && (folded === name || folded.startsWith(`${name}/`)))
    .sort(([a], [b]) => b.length - a.length)[0]
  return link ? `${link[1]}${folded.slice(link[0].length)}` : folded
}

/**
 * Merges two commits' files three ways, a path both sides changed differently keeping ours and counting as conflicted.
 * @param c - The git context.
 * @param head - Our commit.
 * @param theirs - Their commit.
 * @returns The merged files and the sorted conflicted paths.
 */
function mergeFiles(c: GitContext, head: string, theirs: string): MergedFiles {
  const [base, ours, other] = [c.filesAt(findMergeBase(c.graph, head, theirs) ?? '') ?? {}, c.filesAt(head) ?? {}, c.filesAt(theirs) ?? {}]
  const paths = [...new Set([...Object.keys(ours), ...Object.keys(other)])].sort()
  const conflicts = paths.filter(path => ours[path] !== base[path] && other[path] !== base[path] && ours[path] !== other[path])
  const files = Object.fromEntries(paths.map(path => [path, ours[path] === base[path] ? other[path] : ours[path]] as const).filter(([, hash]) => hash))
  return { files: files as Record<string, string>, conflicts }
}

/**
 * Builds a successful process answer.
 * @param stdout - Git's output.
 * @returns A zero exit and output.
 */
function ok(stdout: string): GitAnswer { return { exitCode: 0, stdout } }

/**
 * Answers revision walks with the graph's cached reachability sets.
 * @param context - Repository graph.
 * @param included - Space-separated positive revisions.
 * @param excluded - Space-separated negative revisions.
 * @param count - Whether only the count is requested.
 * @param minAge - The latest included committer date in epoch seconds, when limited.
 * @returns The walk or a failed revision lookup.
 */
function revisionDifference(context: GitContext, included: string, excluded: string, count: boolean, minAge = Infinity): GitAnswer {
  // why: an empty exclusion is a log with no --not bound, which lists every ancestor, so a planner that drops the bound sees commits below the base.
  const excludedRefs = excluded ? excluded.split(' ') : []
  const revisions = [...included.split(' '), ...excludedRefs]
  if (revisions.some(ref => !context.resolve(ref))) return fatal
  const ancestors = (refs: string[]) => refs.flatMap(ref => listAncestors(context.graph, context.resolve(ref) ?? ''))
  const omitted = new Set(ancestors(excludedRefs))
  const ids = [...new Set(ancestors(included.split(' ')))].filter(id => !omitted.has(id) && (context.commitDates.get(id) ?? 0) <= minAge)
  const order = Object.keys(context.graph.commits)
  return ok(count ? String(ids.length) : ids.sort((a, b) => order.indexOf(b) - order.indexOf(a)).join('\n'))
}

/**
 * Evaluates repository ignore patterns against an untracked path.
 * @param context - Checkout contents.
 * @param path - Repository-relative file.
 * @returns Whether git excludes the path.
 */
function isIgnored(context: GitContext, path: string): boolean {
  if (context.filesAt('HEAD')?.[path]) return false
  const blob = context.working['.gitignore']
  const patterns = blob ? context.blobText(blob).split('\n').filter(Boolean) : []
  return patterns.some(pattern => pattern.endsWith('/') ? path.startsWith(pattern) : matchesGlob(path, pattern))
}

/**
 * Hashes the exact UTF-8 bytes using git's blob header, synchronously, so a fixture names a blob as `git hash-object` does.
 * @param text - The blob's content, without an implicit newline.
 * @returns Git's SHA-1 blob id.
 */
export function configBlob(text: string): string {
  const body = new TextEncoder().encode(text)
  const header = new TextEncoder().encode(`blob ${body.length}\0`)
  const length = header.length + body.length
  const bytes = new Uint8Array(Math.ceil((length + 9) / 64) * 64)
  bytes.set(header)
  bytes.set(body, header.length)
  bytes[length] = 0x80
  const view = new DataView(bytes.buffer)
  view.setUint32(bytes.length - 4, length * 8)
  const rotate = (value: number, by: number): number => (value << by) | (value >>> (32 - by))
  const range = (from: number, to: number): number[] => Array.from({ length: to - from }, (_, index) => from + index)
  const round = (i: number, b: number, c: number, d: number): number => i < 20 ? ((b & c) | (~b & d)) + 0x5a827999
    : i < 40 ? (b ^ c ^ d) + 0x6ed9eba1 : i < 60 ? ((b & c) | (b & d) | (c & d)) + 0x8f1bbcdc : (b ^ c ^ d) + 0xca62c1d6
  const compress = (hash: number[], block: number): number[] => {
    const words = range(0, 16).map(i => view.getUint32(block + i * 4))
    for (const i of range(16, 80)) words.push(rotate(words[i - 3]! ^ words[i - 8]! ^ words[i - 14]! ^ words[i - 16]!, 1))
    const final = range(0, 80).reduce(([a, b, c, d, e], i) => [(rotate(a!, 5) + round(i, b!, c!, d!) + e! + words[i]!) | 0, a!, rotate(b!, 30), c!, d!], hash)
    return hash.map((word, index) => (word + final[index]!) | 0)
  }
  const state = range(0, bytes.length / 64).map(n => n * 64).reduce(compress, [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0])
  return state.map(word => (word >>> 0).toString(16).padStart(8, '0')).join('')
}

/**
 * Matches the glob pathspecs used by verification rules.
 * @param path - Repository-relative path.
 * @param pattern - Git glob pathspec without its magic prefix.
 * @returns Whether the path matches.
 */
function matchesGlob(path: string, pattern: string): boolean {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0001').replace(/\*/g, '[^/]*').replace(/\u0001/g, '.*')
  return new RegExp(`^${escaped}$`).test(path)
}

/**
 * Names a unit's record files the way the mod does, so a test can seed or find its declaration and transition log.
 * @param branch - The unit's branch.
 * @param issues - The unit's sorted issues.
 * @returns The hash shared by the unit's declaration and log.
 */
export const hashIdentity = async (branch: string, issues: number[]): Promise<string> => configBlob(JSON.stringify({ branch, issues }))

/**
 * Resolves a revision of a graph to a commit id: a branch, `refs/heads/<branch>`, a symbolic ref through its target, `HEAD` or a commit id.
 *
 * @param graph - The graph.
 * @param head - HEAD's commit.
 * @param revision - The revision.
 * @returns The commit id, or undefined when the graph does not know it.
 */
function resolveRevision(graph: Graph, head: string | undefined, revision: string): string | undefined {
  const name = revision.replace(/^refs\/heads\//, '').replace(/^refs\/remotes\//, '')
  if (name === 'HEAD') return head
  if (/^[0-9a-f]{40}$/.test(name) && !graph.commits[name]) return Object.keys(graph.commits).find(alias => commitOid(alias) === name)
  const target = graph.symrefs?.[toFullRef(name)]
  if (target) return target === toFullRef(name) ? undefined : resolveRevision(graph, head, target)
  return graph.refs[name] ?? (graph.commits[name] ? name : undefined)
}

/**
 * Lists the commits reachable from a commit of a graph, itself included.
 *
 * @param graph - The graph.
 * @param id - The commit id.
 * @returns The ids, in breadth-first order from the commit.
 */
function listAncestors(graph: Graph, id: string): string[] {
  const commit = graph.commits[id]
  if (!commit) return []
  const cached = ancestorCache.get(commit)
  if (cached) return cached
  const seen = new Set<string>()
  const queue = [id]
  while (queue.length) {
    const next = queue.shift() ?? ''
    if (seen.has(next) || !graph.commits[next]) continue
    seen.add(next)
    queue.push(...(graph.commits[next]?.parents ?? []))
  }
  const result = [...seen]
  ancestorCache.set(commit, result)
  return result
}

/**
 * Sizes a graph commit's object as git does for the Bats harness's commit: a tree line, a line per parent, its fixed author and
 * committer lines with a nine-digit date, an empty line and its alias as the message.
 * @param alias - The commit's name in the graph.
 * @param parents - How many parents it has.
 * @returns The object's size in bytes.
 */
const sizeCommit = (alias: string, parents: number): number => 113 + 48 * parents + alias.length

/**
 * Gives a graph commit the 40-hex id GitHub would name it by, which the world resolves to that commit, as a PR's head is.
 * @param alias - The commit's name in the graph.
 * @returns Its stand-in object id.
 */
export const commitOid = (alias: string): string => configBlob(`commit ${alias}`)

/**
 * Names a graph's ref key as git's full ref: `origin/<b>` is a remote-tracking ref, a bare name a branch.
 * @param key - The graph's key, or a full ref.
 * @returns The full ref.
 */
/**
 * Tells the mod's command-run wrapper, which the world answers with its start token and the test's exit, from an ordinary command.
 * @param argv - The spawn's argv.
 * @returns Whether it is the wrapper.
 */
const isCommandWrapper = (argv: readonly string[]): boolean => argv[0] === 'sh' && argv[1] === '-c' && argv[3] === 'verify'

/**
 * Tells the host-lock script's holder, which the world's host locks answer as a stream, from its one-shot forms such as `list`.
 * @param argv - The spawn's argv.
 * @returns Whether it holds a lock.
 */
const isLockHolder = (argv: readonly string[]): boolean => isHostLockArgv(argv) && argv[2] === 'wait'

const toFullRef = (key: string): string => key.startsWith('refs/') ? key : key.startsWith('origin/') ? `refs/remotes/${key}` : `refs/heads/${key}`

/**
 * Lists a graph's refs as git does, sorted by full name, each with its commit and, for a symbolic ref, its target; a dangling symbolic
 * ref is not listed.
 * @param graph - The graph.
 * @returns The full name, commit and symbolic target (empty for a plain ref) of each ref.
 */
function listRefs(graph: Graph): [string, string, string][] {
  const symbolic = graph.symrefs ?? {}
  const plain = Object.entries(graph.refs).filter(([key]) => key !== 'HEAD' && symbolic[toFullRef(key)] === undefined)
    .map(([key, sha]): [string, string, string] => [toFullRef(key), sha, ''])
  const pointed = Object.entries(symbolic).flatMap(([name, target]): [string, string, string][] => {
    const sha = resolveRevision(graph, undefined, target)
    return sha ? [[name, sha, target]] : []
  })
  return [...plain, ...pointed].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
}

/**
 * Tells whether a graph holds a local branch by that exact name; `origin/` refs are remote-tracking ones.
 * @param graph - The graph.
 * @param name - The branch name.
 * @returns Whether `refs/heads/<name>` exists.
 */
const isLocalBranch = (graph: Graph, name: string): boolean => !name.startsWith('origin/') && name !== 'HEAD' && graph.refs[name] !== undefined

/**
 * Lists a first-parent chain until it meets a reached commit, each commit with all its parents, as `git rev-list --first-parent --parents` prints it.
 * @param graph - The graph.
 * @param id - The chain's newest commit.
 * @param reached - The commits the walk stops at.
 * @returns The lines, newest first.
 */
function walkFirstParents(graph: Graph, id: string | undefined, reached: Set<string>): string[] {
  const commit = id === undefined ? undefined : graph.commits[id]
  return !id || !commit || reached.has(id) ? [] : [[id, ...commit.parents].join(' '), ...walkFirstParents(graph, commit.parents[0], reached)]
}

/**
 * Names the tree a set of files makes: the same files give the same tree.
 *
 * @param files - The content hash of every file, by path.
 * @returns The tree id.
 */
const nameTree = (files: Record<string, string>): string =>
  `tree:${Object.entries(files).filter(([, hash]) => hash).sort(([a], [b]) => a.localeCompare(b)).map(([path, hash]) => `${path}=${hash}`).join(',')}`

/**
 * Lists the paths whose content differs between two sets of files.
 *
 * @param from - The files compared against.
 * @param to - The files compared.
 * @returns The paths, sorted.
 */
const diffFiles = (from: Record<string, string>, to: Record<string, string>): string[] =>
  [...new Set([...Object.keys(from), ...Object.keys(to)])].filter(path => (from[path] ?? '') !== (to[path] ?? '')).sort()

/**
 * Builds a linear history with stable commit and tree aliases.
 * @param tips - Current tip number of each observed branch.
 * @param config - Config contents, when present.
 * @param highest - Highest previously observed tip, retaining commits after a reset.
 * @returns The graph consumed by the shared git answers.
 */
export function linearGraph(tips: Record<string, number>, config?: string, highest = 0): Graph {
  const maximum = Math.max(highest, 0, ...Object.values(tips))
  const base: Record<string, string> = config === undefined ? {} : { '.claude/working-agreement.json': configBlob(config) }
  const trees = { 'base-tree': base, tree: { ...base, 'src/a.ts': 'tree' } }
  return {
    commits: Object.fromEntries(Array.from({ length: maximum + 1 }, (_, index) => [`c${index}`, {
      parents: index ? [`c${index - 1}`] : [], files: index ? trees.tree : trees['base-tree'],
    }])),
    refs: { ...Object.fromEntries(Object.entries(tips).flatMap(([branch, tip]) => [
      [branch, `c${tip}`], [`origin/${branch}`, `c${tip}`],
    ])), main: 'c0', 'origin/main': 'c0' },
    symrefs: { 'refs/remotes/origin/HEAD': 'refs/remotes/origin/main' },
    trees, blobs: config === undefined ? {} : { [configBlob(config)]: config },
    upstreams: Object.fromEntries(Object.keys(tips).filter(branch => branch !== 'HEAD').map(branch => [branch, `origin/${branch}`])),
  }
}

/**
 * Builds the native hierarchy the world's GitHub answers from: its parents, sub-issues, issue states and labels, each given explicitly, never
 * inferred from where a unit was cut, so a fixture never manufactures the relation a guard checks.
 * @param options - The world's options.
 * @param seeded - The native parents the world's seeding helpers stated, which the options' parents override.
 * @returns The issues by number.
 */
function buildTree(options: Options, seeded: Record<number, number>): Record<number, TreeIssue> {
  const tree: Record<number, TreeIssue> = {}
  const state = (value: string | undefined): 'OPEN' | 'CLOSED' => value?.toUpperCase() === 'CLOSED' ? 'CLOSED' : 'OPEN'
  for (const [number, parent] of Object.entries({ ...seeded, ...options.parents })) tree[Number(number)] = { parent }
  for (const [parent, children] of Object.entries(options.subIssues ?? {})) {
    children.forEach((child, index) => { tree[child.number ?? 1000 + index] = { parent: Number(parent), state: state(child.state), labels: child.labels } })
  }
  for (const [number, value] of Object.entries(options.issues ?? {})) tree[Number(number)] = { ...tree[Number(number)], state: state(value) }
  for (const [number, blockedBy] of Object.entries(options.blockers ?? {})) tree[Number(number)] = { ...tree[Number(number)], blockedBy }
  for (const [number, labels] of Object.entries(options.issueLabels ?? {})) tree[Number(number)] = { ...tree[Number(number)], labels }
  return tree
}

/** The world's files, which tell the fake host locks of each write or removal, as a watch on the host sees one. */
class WatchedFiles extends Map<string, string> {
  /** Told the path each write or removal changes. */
  onChange: (path: string) => void = () => {}
  override set(path: string, text: string): this {
    super.set(path, text)
    this.onChange(path)
    return this
  }
  override delete(path: string): boolean {
    const isRemoved = super.delete(path)
    if (isRemoved) this.onChange(path)
    return isRemoved
  }
}
/**
 * Mocks the engine beneath the mod: a Small feature session at Code on issue 1 (ready-for-agent) by default,
 * checked out on `git.branch`, with GitHub connected and every gh issue open unless `issues` says otherwise.
 *
 * @param on - The test's hook registrar.
 * @param checkout - The checkout, read on every git call so a test can change it mid-way.
 * @param options - Session records and external responses that replace the defaults.
 * @returns The world: its logs, files, sessions, views and clock.
 */
export function createWorld(on: On, checkout: Checkout, options: Options = {}): World {
  const { envFails } = options
  // why: each world is a fresh load, so no memo keyed by the fake SHAs another test's graph reused answers this one; it renews only the modules the test file imports, since the hooks the engine runs hold their own module instance, which no test state reaches.
  renewModuleState()
  // why: a test registers each event once, so a failing environment read answers in place of the mock rather than beside it.
  if (envFails) {
    on('env.get', (_$, e) => {
      if (envFails(e.name)) throw new Error(`environment read failed: ${e.name}`)
      return { value: { ...defaultEnv(options), ...options.herdrEnv }[e.name] }
    })
  } else mock.env(on, { ...defaultEnv(options), ...options.herdrEnv })
  // why: a getter, so a test moves the session by setting options.cwd.
  const session = { get cwd() { return options.cwd ?? root } }
  const chat = { id: 'sid' }
  const heldProcess = new Map<string, unknown>()
  // why: the host holds the process state per session, so the chat a /clear moves to reads it empty.
  const processState: World['processState'] = {
    get value() { return heldProcess.get(chat.id) },
    set value(value: unknown) { heldProcess.set(chat.id, value) },
    clear: () => { heldProcess.clear() },
  }
  const delegationState = new Map<string, unknown>()
  const commands: string[] = []
  const commandArgs: string[] = []
  const clearStarts: string[][] = []
  const runs: string[] = []
  const herdrCalls: World['herdrCalls'] = []
  const registeredCommands: World['registeredCommands'] = []
  const registeredTools: World['registeredTools'] = []
  const toolDescriptions: World['toolDescriptions'] = new Map()
  const statusGates = new Set<Promise<void>>()
  const issueGates = new Set<Promise<void>>()
  const prompts: string[] = []
  const sends: Sent[] = []
  const guards: { engine: Engine | undefined } = { engine: undefined }
  const notifications: string[] = []
  const toasts: string[] = []
  const suggestions: string[] = []
  const shownSuggestions: string[] = []
  const box: PromptBox = { text: options.draft ?? '', cursor: options.draft?.length ?? 0 }
  const fills: Fill[] = []
  const busy: Busy = { commands: 0, isTurn: false }
  current.busy = busy
  const fillBox = (fill: Fill): PromptFilled => {
    fills.push(fill)
    const answer = options.fillAnswer?.(fill)
    if (answer?.kind === 'throw') throw new Error(answer.message)
    if (answer?.kind === 'refuse') return answer.refusal ? { isFilled: false, refusal: answer.refusal, ...box } : { isFilled: false, ...box }
    if (answer?.kind === 'type') Object.assign(box, { text: `${box.text}${answer.text}`, cursor: box.text.length + answer.text.length })
    const { text, mode } = answer?.kind === 'rewrite' ? { text: answer.text ?? fill.text, mode: answer.mode ?? fill.mode } : fill
    const [before, after] = mode === 'replace' ? ['', ''] : mode === 'append' ? [box.text, ''] : [box.text.slice(0, box.cursor), box.text.slice(box.cursor)]
    Object.assign(box, { text: `${before}${text}${after}`, cursor: before.length + text.length })
    return { isFilled: true, ...box }
  }
  const files = new WatchedFiles()
  const modified = new Map<string, number>()
  // why: only directories a bare mkdir made are kept; every other directory exists only while a file lives under it.
  const created = new Set<string>()
  /**
   * Seeds approval without exposing the approval record to scenarios.
   * @param text - The approved config content.
   */
  const approveConfig = (text: string): void => { files.set(`${records}/ok/${configBlob(text)}.json`, '{"v":1}') }
  if (options.approvedConfig !== undefined) approveConfig(options.approvedConfig)
  files.set('/plugin/.claude-plugin/plugin.json', JSON.stringify({ version: '1.2.3' }))
  files.set(`/proc/${coordinatorHost.pid}/stat`, buildStat(coordinatorHost.pid, coordinatorHost.pidStart))
  // why: a Linux host always serves a process its own stat line, so a world shows no Host fault unless a test takes it away.
  files.set('/proc/self/stat', buildStat(coordinatorHost.pid, coordinatorHost.pidStart))
  files.set('/proc/sys/kernel/random/boot_id', `${coordinatorHost.bootId}\n`)
  // why: the global sync installs ponytail in every user's skills, so a world has it unless a test takes it away.
  if (!options.herdrEnv?.CLAUDE_CONFIG_DIR && !options.herdrEnv?.HOME) files.set(ponytailSkillFile.path, ponytailSkillFile.text)
  const transcripts = new Map<string, ApiMessage[]>()
  const engineChat = chat.id
  const sessions = new Map<string, SessionRecord>()
  const held = new Map<string, HeldSession>()
  const engineStore = { isWritten: false }
  const failures = { renames: options.renameFailures ?? 0, compares: options.casMisses ?? 0 }
  const identity = { branch: checkout.branch, issues: (options.session?.flow === null && options.unit ? [1] : options.session?.issues ?? [1]) as number[] }
  // why: custom issue state does not inherit the default at-Code skill evidence.
  const seeded = { ...createEmptySession(chat.id), unit: identity, units: options.session?.flow === null && !options.unit ? [] : [{ identity, skills: options.session?.info === undefined ? ['to-spec'] : [], verifyRuns: [], runs: [], ...options.unit }],
    info: { 1: { title: 'feat', labels: ['ready-for-agent'] } }, gh: 'connected', ...options.session }
  const { flow: seededFlow, issues, ...record } = seeded
  const initial: SessionRecord = { ...record, unit: options.session?.flow === null ? null : identity } as SessionRecord
  const seed = options.isStateAbsent ? undefined : seedRole(files, chat.id, initial, options.isRoleLegacy)
  if (seed) sessions.set(chat.id, seed)
  // why: an undeclared holder's unit branch resolves for the core only by its name, and for the layer through its spawn record and the session it names.
  const holders = [...Object.entries(options.holders ?? {}).map(([number, branch]) => ({ number, branch, isDeclared: false })),
    ...Object.entries(options.declaredHolders ?? {}).map(([number, branch]) => ({ number, branch, isDeclared: true }))]
  for (const { number, branch } of holders) {
    const holder = { branch, issues: [Number(number)] }
    files.set(`${records}/s/holder-${number}.json`, JSON.stringify({ ...initial, role: undefined, sessionId: `holder-${number}`,
      info: { [number]: { title: branch, labels: [] } }, unit: holder, units: [{ identity: holder, skills: [], verifyRuns: [], runs: [] }] }))
    markSpawned({ files, directories: created }, [Number(number)], `holder-${number}`)
  }
  const flow = options.session?.flow ?? (options.session?.flow === null ? null : 'small-feature')
  const declared = holders.filter(each => each.isDeclared).map(({ number, branch }) => ({ branch, issues: [Number(number)] }))
  const ready = Promise.all([...flow ? [{ identity, flow }] : [], ...declared.map(holder => ({ identity: holder, flow: 'small-feature' }))]
    .map(async each => { files.set(await declarationFile(each.identity), JSON.stringify({ v: 1, ...each })) })).then(() => undefined)
  const views: (FlowView | null)[] = []
  const liveRuns: (RunView | null)[] = []
  const paneViews: PaneView[] = []
  const opened: PaneOpenArgs[] = []
  const logs: LogEntry[] = []
  const tips = new Map<string, number>()
  const answeredEntries = new Set<string>()
  const herdrActivity = { calls: 0, active: 0, maximum: 0 }
  const nativeParents: Record<number, number> = {}
  const initialConfig = options.verifyFile
  const graphCache: GraphCache = { highest: 0 }
  // why: branches the mod created are laid over whichever graph the checkout holds without changing a shared fixture.
  const createdRefs: { refs: Record<string, string>; created: Record<string, string>; base?: Graph; graph?: Graph } = { refs: {}, created: {} }
  const commitDates = new Map<string, number>()
  const treeFiles = new Map<string, Record<string, string>>()
  const treeNames = new Map<string, string>()
  // why: the first alias wins, so the canonical key indexes subsequent lookups.
  const treeName = (contents: Record<string, string>, alias?: string): string => {
    const key = nameTree(contents)
    const name = treeNames.get(key) ?? (alias && !treeFiles.has(alias) ? alias : key)
    treeNames.set(key, name)
    treeFiles.set(name, contents)
    return name
  }
  on('state.set', { plugin: 'working-agreement', key: 'view' }, (_$, e, next) => { checkRows(e.value ?? null); views.push(e.value ?? null); return next(e) })
  on('state.set', { plugin: 'working-agreement', key: 'liveRun' }, (_$, e, next) => { liveRuns.push(e.value); return next(e) })
  // why: the kit hosts one engine session, so only the first chat has the engine's store; another chat is another session, and a direct-dispatch port runs beside the engine, so the world holds those stores to answer live reads rather than one moment per dispatch; a held store and the engine's never share a record.
  const readHeld = (id: string): HeldSession => held.get(id) ?? { value: sessions.get(id), version: 0 }
  const writeHeld = (id: string, value: SessionRecord, expected: number): boolean => {
    const { version } = readHeld(id)
    if (failures.compares > 0) { failures.compares -= 1; return false }
    if (options.missSessionWrite?.(value)) return false
    if (expected !== version) return false
    held.set(id, { value, version: version + 1 })
    sessions.set(id, value)
    options.afterSessionWrite?.(value)
    return true
  }
  const refuseMixed = (): void => {
    if (chat.id === engineChat && held.has(engineChat)) throw new Error('a direct-dispatch port wrote this chat\'s record, which the engine store does not hold')
  }
  const directSessionState: World['directSessionState'] = {
    readSessionState: async () => {
      if (options.failStateRead?.()) throw new Error('EIO: i/o error, session state read')
      return readHeld(chat.id)
    },
    writeSessionState: async (value, expected) => {
      if (chat.id === engineChat && engineStore.isWritten) throw new Error('the engine store holds this chat\'s record, which a direct-dispatch port cannot write')
      return writeHeld(chat.id, value, expected)
    },
  }
  const seedChat: World['seedChat'] = (id, seededRecord) => {
    if (id === engineChat) throw new Error('the first chat starts from the world options')
    const record = seedRole(files, id, seededRecord)
    held.set(id, { value: record, version: 1 })
    sessions.set(id, record)
  }
  on('state.get', { plugin: 'working-agreement', key: 'session' }, async (_$, e, next) => {
    if (chat.id !== engineChat) return { value: readHeld(chat.id) }
    refuseMixed()
    const read = await next(e)
    // why: The chat starts as one whose session already started: until the mod writes, the store holds what its start loaded.
    return seed && read.value && read.value.value === undefined && read.value.version === 0 ? { value: { value: seed, version: 0 } } : read
  })
  on('state.set', { plugin: 'working-agreement', key: 'session' }, async (_$, e, next) => {
    await options.beforeSessionWrite?.(e.value)
    if (chat.id !== engineChat) return { value: { isSet: writeHeld(chat.id, e.value, e.ifVersion ?? readHeld(chat.id).version), version: readHeld(chat.id).version } }
    refuseMixed()
    if (failures.compares > 0) { failures.compares -= 1; return { value: { isSet: false, version: e.ifVersion ?? 0 } } }
    if (options.missSessionWrite?.(e.value)) return { value: { isSet: false, version: e.ifVersion ?? 0 } }
    const written = await next(e)
    if (written.value?.isSet) { engineStore.isWritten = true; sessions.set(engineChat, e.value); options.afterSessionWrite?.(e.value) }
    return written
  })
  const clock = mock.clock(on)
  // why: a holder's rename meets the same faults a record rename does, as the script's own rename would.
  const renameFile = (source: string, target: string, isStamped = false): string | null => {
    if (failures.renames > 0) { failures.renames -= 1; return 'rename failed' }
    if (options.renameFails?.(target)) return 'rename failed'
    const text = files.get(source)
    // why: the holder's rename(2) moves a directory as well, every file under it with it, which is how a removal sets one aside.
    const nested = [...files.keys()].filter(path => path.startsWith(`${source}/`))
    const dirs = [...created].filter(path => path === source || path.startsWith(`${source}/`))
    if (text === undefined && !nested.length && !dirs.length) return 'missing temporary record'
    if (text !== undefined) files.set(target, text)
    // why: a copy a removal sets aside keeps an mtime from its rename, which the expiry sweep reads; every other file never stamped reads as fresh.
    if (isStamped && target.slice(target.lastIndexOf('/') + 1).startsWith('.tmp-')) modified.set(target, modified.get(source) ?? clock.now())
    files.delete(source)
    for (const path of nested) { files.set(`${target}${path.slice(source.length)}`, files.get(path) ?? ''); files.delete(path) }
    for (const path of dirs) { created.delete(path); created.add(`${target}${path.slice(source.length)}`) }
    return null
  }
  // why: link(2) fails on an existing target, unlike a rename, as the holder's link does.
  const linkFile = (source: string, target: string): string | null => {
    const failure = options.linkFails?.(target)
    if (failure !== undefined) return failure
    const text = files.get(source)
    if (text === undefined) return 'No such file or directory'
    if (files.has(target)) return 'File exists'
    files.set(target, text)
    options.afterWrite?.(target)
    return null
  }
  const takeFile = (path: string): string | undefined => {
    const text = files.get(path)
    files.delete(path)
    return text
  }
  const hostLocks = createHostLocks(clock, dir => [...files.keys()].filter(path => path.startsWith(`${dir}/`)).sort().join('\0'), { take: takeFile, rename: (source, target) => renameFile(source, target, true), link: linkFile })
  files.onChange = hostLocks.touch
  on('session.id', async () => ({ value: await boundaries.readSessionId() }))
  on('session.cwd', () => ({ value: session.cwd }))
  on('config.list', () => {
    if (options.allowRemoteCommands === 'unreadable' || options.configFails?.()) throw new Error('config unreadable')
    const remote = options.allowRemoteCommands === undefined ? []
      : [{ key: 'working-agreement.allowRemoteCommands', label: 'Allow remote commands', kind: 'boolean' as const, value: options.allowRemoteCommands, provider: { plugin: 'working-agreement', tier: 'user' as const }, isLocked: false }]
    const effort = options.escalationEffort === undefined ? []
      : [{ key: 'working-agreement-delegation.escalationEffort', label: 'Escalation effort', kind: 'choice' as const, value: options.escalationEffort, options: ['high', 'xhigh', 'max'], provider: { plugin: 'working-agreement-delegation', tier: 'user' as const }, isLocked: false }]
    return { value: [{ key: 'model', label: 'Model', kind: 'choice', value: (typeof options.configModel === 'function' ? options.configModel() : options.configModel) ?? 'Default (recommended)', provider: { plugin: 'engine', tier: 'core' }, isLocked: false }, ...remote, ...effort] }
  })
  on('session.usage', (_$, e) => ({ value: { startedAt: 0, context: options.contextUsage?.(e) ?? { tokens: 0, window: 200000 }, rateLimits: [] } }))
  on('command.register', (_$, e) => {
    registeredCommands.push(e)
    return { value: { command: e.name } }
  })
  on('tool.register', async (_$, e, next) => {
    await options.beforeToolRegister?.(e.name)
    registeredTools.push({ name: e.name, isDeferred: e.isDeferred })
    toolDescriptions.set(e.name, e.description)
    return { value: { tool: `mcp__${next.origin.plugin}__${e.name}` } }
  })
  // why: a host `sleep` after failed gh calls, with only gh calls between, is a retry's or a read-back's wait: it moves the clock by its length itself, so even a loop mistaken for one ends; any other `sleep` waits for the test's clock, as a poll does.
  const ghFailures: string[] = []
  const run = async (e: RunCall): Promise<RunAnswer> => {
    const call = e.argv.join('\0')
    if (e.argv[0] === 'sleep' && ghFailures.length > 0 && options.isSleepInstant === undefined) {
      ghFailures.shift()
      await clock.advance(Number(e.argv[1]) * 1000)
      return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    if (e.argv[0] !== 'gh' && e.argv[0] !== 'sleep' && !options.isGhFailureKept) ghFailures.length = 0
    try {
      const answered = await answerRun(e)
      // why: an answer past the output cap fails at the mod's boundary even when gh exits 0, so its retry or readback wait follows too.
      const isCut = answered.value.stdout.length > outputCapUnits || answered.value.stderr.length > outputCapUnits
      if (e.argv[0] === 'gh' && (answered.signal !== undefined || answered.value.exitCode !== 0 || isCut)) ghFailures.push(call)
      else if (e.argv[0] === 'gh' && options.isGhFailureKept) ghFailures.splice(0, ghFailures.length, ...ghFailures.filter(failed => failed !== call))
      return answered
    } catch (error) {
      if (e.argv[0] === 'gh') ghFailures.push(call)
      throw error
    }
  }
  const answerRun = async (e: RunCall): Promise<RunAnswer> => {
    await ready
    if (e.argv[0] === 'herdr') herdrCalls.push({ argv: [...e.argv] })
    await options.beforeRun?.([...e.argv])
    const raw = e.argv.filter(arg => arg !== '--no-optional-locks')
    const withoutEnv = raw[0] === 'env' ? raw.slice(raw.indexOf('git')) : raw
    const normalized = withoutEnv.filter((arg, index, args) => arg !== '-c' && args[index - 1] !== '-c')
    const command = normalized.join(' ')
    runs.push(command)
    if (options.failing !== undefined && command.startsWith(options.failing)) throw new Error(`${command} failed`)
    const buildResult = (stdout: string, exitCode = 0, stderr = '') => ({ value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false } })
    const answered = options.failRun?.([...e.argv])
    if (answered && 'isHung' in answered) return new Promise<never>(() => {})
    if (answered && 'isUnstartable' in answered) throw new Error(`${e.argv[0] ?? ''}: cannot start`)
    if (answered && 'signal' in answered) return { ...buildResult(answered.stdout ?? '', 1, answered.stderr ?? ''), signal: answered.signal }
    if (answered && 'streamError' in answered) return { ...buildResult(answered.stdout ?? '', 1), streamError: answered.streamError }
    if (answered) return buildResult(answered.stdout ?? '', answered.exitCode, answered.stderr ?? '')
    if (e.argv[0] === 'herdr') {
      herdrActivity.calls += 1
      herdrActivity.active += 1
      herdrActivity.maximum = Math.max(herdrActivity.maximum, herdrActivity.active)
      try { options.beforeHerdr?.(); if (herdrActivity.calls === 1) await options.herdrGate
        const herdrDelayMs = options.herdrDelayMs?.(e.argv.slice(1)) ?? 0
        if (herdrDelayMs > 0) await clock.sleep(herdrDelayMs)
        // why: a live herdr always answers its workspace list, so a world that models no herdr lists none rather than a malformed answer.
        const reply = options.herdrReply?.(e.argv.slice(1)) ?? (e.argv[1] === 'workspace' && e.argv[2] === 'list' ? JSON.stringify({ result: { workspaces: [] } })
          // why: a unit session's own pane is already named for its unit, so a world that models no rename sees the name repair find nothing to do.
          : e.argv[1] === 'agent' && e.argv[2] === 'get' ? JSON.stringify({ result: { type: 'agent_info', agent: { pane_id: e.argv[3],
            name: `issue-${sessions.get(chat.id)?.unit?.issues[0] ?? 0}`, agent_session: { value: chat.id } } } }) : '')
        const answer = typeof reply === 'string' ? { stdout: reply } : reply
        return buildResult(answer.stdout ?? '', answer.exitCode ?? options.herdrResult?.exitCode ?? 0, answer.stderr ?? options.herdrResult?.stderr ?? '')
      } finally { herdrActivity.active -= 1 }
    }
    if (command === 'uname -s') return buildResult(options.platform ?? 'Linux')
    if (e.argv[0] === 'kill') {
      const killed = hostLocks.signal(e.argv)
      return buildResult('', killed.exitCode, killed.stderr)
    }
    if (isHostLockArgv(e.argv)) return buildResult(e.argv[2] === 'list' ? hostLocks.list(e.argv) : '', e.argv[2] === 'list' ? 0 : 2)
    // why: the walk runs in the session's directory, the checkout's root, which holds a .git unless the world is outside a repository.
    if (e.argv[0] === 'perl' && e.argv[1]?.endsWith('/scripts/git-discovery.pl')) return buildResult(options.isOutsideRepo ? `absent ${options.walkStop ?? 'root'}\n` : `unreadable ${root}/.git\n`)
    if (e.argv[0] === 'tail') return buildResult((options.spawnOutput ?? '').replace(/\n$/, '').split('\n').slice(-4).join('\n'))
    if (e.argv[0] === 'sh') return buildResult(options.spawnOutput ?? '')
    if (e.argv[0] === 'claude') {
      const answer = options.claude?.(e.argv.slice(1)) ?? { stdout: JSON.stringify({ is_error: false, result: 'OK' }) }
      return buildResult(answer.stdout ?? '', answer.exitCode ?? 0, answer.stderr ?? '')
    }
    if (e.argv[0] === 'sleep') { if (!options.isSleepInstant) await clock.sleep(Number(e.argv[1]) * 1000); return buildResult('') }
    if (e.argv[0] === 'cp') return buildResult('')
    if (e.argv[0] === 'cat' && e.argv.length === 2) {
      // why: cat runs as a child process of its own, so its /proc/self names cat, never the engine.
      const path = (e.argv[1] ?? '').replace(/^\/proc\/self\//, `/proc/${catPid}/`)
      // why: the engine's own stat line is the one /proc/self/stat holds, read by the engine's pid.
      const text = path.startsWith(`/proc/${catPid}/`) ? buildStat(catPid, String(catPid * 10))
        : files.get(path) ?? (path === `/proc/${ownPid.value}/stat` ? files.get('/proc/self/stat') : undefined)
      return text === undefined ? buildResult('', 1, `cat: ${e.argv[1] ?? ''}: No such file or directory`) : buildResult(text)
    }
    if (e.argv[0] === 'mkdir' && e.argv[1] === '-p') {
      // why: a unit's boxes are proven gone only by a listing, so the directories a send judges must stay listed once made.
      for (const directory of e.argv.slice(2).filter(arg => arg !== '--')) created.add(directory)
      return buildResult('')
    }
    const isPresent = (path: string) => created.has(path) || files.has(path) || [...files.keys()].some(file => file.startsWith(`${path}/`))
    if (e.argv[0] === 'mkdir') {
      const directory = e.argv[2] ?? ''
      if (isPresent(directory)) return buildResult('', 1, `mkdir: cannot create directory '${directory}': File exists`)
      created.add(directory)
      modified.set(directory, clock.now())
      return buildResult('')
    }
    if (e.argv[0] === 'touch') {
      for (const path of e.argv.slice(2)) if (isPresent(path)) modified.set(path, clock.now())
      return buildResult('')
    }
    // why: the modelled filesystem holds only the configured symlinks, so a path is canonical once they are followed and its dot segments folded.
    if (e.argv[0] === 'realpath') return buildResult(`${canonicalPath(e.argv.at(-1) ?? '', options.symlinks ?? {})}\n`)
    if (e.argv[0] === 'readlink') return (options.pidNamespace ?? hostNamespace) ? buildResult(`${options.pidNamespace ?? hostNamespace}\n`) : buildResult('', 1)
    // why: a hard link fails on an existing target, unlike a rename.
    if (e.argv[0] === 'ln' && e.argv[1] === '--') {
      const [source, target] = [e.argv[2] ?? '', e.argv[3] ?? '']
      const text = files.get(source)
      if (text === undefined) return buildResult('', 1, `ln: failed to access '${source}': No such file or directory`)
      if (files.has(target)) return buildResult('', 1, `ln: failed to create hard link '${target}': File exists`)
      files.set(target, text)
      modified.set(target, modified.get(source) ?? clock.now())
      return buildResult('')
    }
    if (e.argv[0] === 'mv' && e.argv[1] === '--') {
      const [source, target] = [e.argv[2] ?? '', e.argv[3] ?? '']
      if (files.has(source) || !isPresent(source)) return buildResult('', 1, `mv: cannot stat '${source}': No such file or directory`)
      if (isPresent(target)) return buildResult('', 1, `mv: cannot overwrite '${target}'`)
      for (const [path, text] of [...files]) if (path.startsWith(`${source}/`)) { files.delete(path); files.set(`${target}${path.slice(source.length)}`, text) }
      for (const path of [...created]) if (path === source || path.startsWith(`${source}/`)) { created.delete(path); created.add(`${target}${path.slice(source.length)}`) }
      modified.set(target, modified.get(source) ?? clock.now())
      return buildResult('')
    }
    if (e.argv[0] === 'tee') {
      if (options.appendExitCode) return buildResult('', options.appendExitCode, 'append failed')
      const target = e.argv[3] ?? ''
      files.set(target, (files.get(target) ?? '') + (e.init?.stdin ?? ''))
      return buildResult(options.teeOutput ?? e.init?.stdin ?? '')
    }
    if (e.argv[0] === 'rm') {
      if (options.removeExitCode) return buildResult('', options.removeExitCode, 'delete failed')
      for (const path of e.argv.slice(3)) {
        files.delete(path)
        if (e.argv[1] !== '-rf') continue
        for (const file of [...files.keys()]) if (file.startsWith(`${path}/`)) files.delete(file)
        for (const directory of [...created]) if (directory === path || directory.startsWith(`${path}/`)) created.delete(directory)
      }
      return buildResult('')
    }
    if (e.argv[0] === 'rmdir') {
      const directory = e.argv[2] ?? ''
      if ([...files.keys(), ...created].some(path => path.startsWith(`${directory}/`))) return buildResult('', 1, 'Directory not empty')
      created.delete(directory)
      return buildResult('')
    }
    if (e.argv[0] === 'mv') {
      const failure = renameFile(e.argv[3] ?? '', e.argv[4] ?? '')
      return failure === null ? buildResult('') : buildResult('', 1, failure)
    }
    const worktrees: Record<string, Worktree> = checkout.worktrees ?? { [root]: checkout }
    if (!checkout.graph && (tips.get(checkout.branch) !== (checkout.ahead ?? 0)
      || Object.values(worktrees).some(wt => !tips.has(wt.branch)))) {
      tips.set(checkout.branch, checkout.ahead ?? 0)
      for (const wt of Object.values(worktrees)) if (!tips.has(wt.branch)) tips.set(wt.branch, 0)
      graphCache.highest = Math.max(graphCache.highest, ...tips.values())
      graphCache.linear = linearGraph(Object.fromEntries(tips), initialConfig, graphCache.highest)
    }
    const base = checkout.graph ?? graphCache.linear ?? linearGraph(Object.fromEntries(tips), initialConfig)
    if (createdRefs.base !== base) Object.assign(createdRefs, { base, graph: undefined })
    const graph = !Object.keys(createdRefs.refs).length ? base : createdRefs.graph ?? (createdRefs.graph = { ...base, refs: { ...base.refs, ...createdRefs.refs }, created: { ...base.created, ...createdRefs.created } })
    const isInitialGraph = commitDates.size === 0
    for (const [ordinal, [id, commit]] of Object.entries(graph.commits).entries()) {
      // why: seeded history matches the real conformance repo; later commits default to the live clock.
      commitDates.set(id, commit.committerDate ?? commitDates.get(id)
        ?? (isInitialGraph ? Date.UTC(2000, 0, 1, 0, 0, ordinal) / 1000 : Math.floor(clock.now() / 1000)))
    }
    if (graphCache.indexed !== graph) {
      for (const [alias, contents] of Object.entries(graph.trees ?? {})) treeName(contents, alias)
      graphCache.indexed = graph
    }
    if (normalized[0] === 'git') {
      const localRoot = normalized[1] === '-C' ? normalized[2] ?? root : root
      const local = normalized.slice(normalized[1] === '-C' ? 3 : 1).join(' ')
      const repositories = { ...(options.isOutsideRepo ? {} : { [root]: { common, branch: checkout.branch } }),
        ...Object.fromEntries(Object.entries(checkout.worktrees ?? {}).map(([path, wt]) => [path, { common, branch: wt.branch }])),
        ...options.repositories }
      const owner = Object.entries(repositories).sort(([a], [b]) => b.length - a.length)
        .find(([path, repo]) => (localRoot === path || localRoot.startsWith(`${path}/`))
          && localRoot !== repo.common && !localRoot.startsWith(`${repo.common}/`) && !localRoot.includes('/.git'))
      const selected = worktrees[localRoot] ?? checkout
      const git: Checkout = owner && owner[1].branch !== selected.branch ? { ...selected, branch: owner[1].branch } : selected
      const head = worktrees[localRoot]?.head ?? graph.refs[git.branch]
      const config = options.verifyFile
      const blob = config === undefined ? '' : configBlob(config)
      const paths = git.changed ?? (git.isDirty ? ['src/a.ts'] : [])
      const working = Object.fromEntries(Object.entries({ ...graph.commits[head ?? '']?.files,
        ...Object.fromEntries(paths.map(path => [path, git.tree ?? 'tree'])), ...git.dirty,
        ...(config === undefined ? {} : { '.claude/working-agreement.json': blob }),
        ...(options.ignored?.length ? { '.gitignore': options.ignored.map(path => path.replace(`${owner?.[0] ?? root}/`, '')).join('\n') } : {}),
      }).filter(([, hash]) => hash))
      const resolve = (revision: string) => resolveRevision(graph, head, revision)
      const filesAt = (revision: string): Record<string, string> | undefined =>
        graph.commits[resolve(revision) ?? '']?.files ?? treeFiles.get(revision)
      const entry = gitAnswers.find(candidate => candidate.pattern.test(local))
      if (!entry) throw new Error(`Unmodelled git command: ${local}`)
      // why: Without -C git runs in the session's directory, as the engine runs a process with no cwd.
      const directory = normalized[1] === '-C' ? localRoot : e.init?.cwd ?? session.cwd
      const prefix = owner && directory.startsWith(`${owner[0]}/`) ? `${directory.slice(owner[0].length + 1)}/` : ''
      const answer = owner ? await entry.answer({ graph, commitDates, checkout: git, main: checkout.main, working, worktrees, localRoot, owner, prefix, resolve, filesAt,
        treeName, createBranch: (name, id, from) => { createdRefs.refs[name] = id; if (from) createdRefs.created[name] = from; createdRefs.graph = undefined }, moveBranch: (sha, commit) => {
          if (!checkout.graph) throw new Error('A merge needs a seeded graph')
          checkout.graph = { ...checkout.graph, commits: commit ? { ...checkout.graph.commits, [sha]: commit } : checkout.graph.commits,
            refs: { ...checkout.graph.refs, [git.branch]: sha } }
        },
        setRef: (name, id) => {
          if (!checkout.graph) throw new Error('A ref move needs a seeded graph')
          checkout.graph = { ...checkout.graph, refs: { ...checkout.graph.refs, [name]: id } }
        },
        deleteRef: name => {
          delete createdRefs.refs[name]
          createdRefs.graph = undefined
          if (checkout.graph?.refs[name]) checkout.graph = { ...checkout.graph, refs: Object.fromEntries(Object.entries(checkout.graph.refs).filter(([ref]) => ref !== name)) }
        },
        removeWorktree: path => { checkout.worktrees = Object.fromEntries(Object.entries(checkout.worktrees ?? {}).filter(([other]) => other !== path)) },
        addCommit: (sha, commit) => {
          if (!checkout.graph) throw new Error('A commit needs a seeded graph')
          checkout.graph = { ...checkout.graph, commits: { ...checkout.graph.commits, [sha]: commit } }
        },
        addDetachedWorktree: (path, sha) => { checkout.worktrees = { ...checkout.worktrees ?? { [root]: checkout }, [path]: { branch: 'HEAD', head: sha } } },
        setWorktrees: next => { checkout.worktrees = next },
        blobText: id => id === blob ? config ?? '' : graph.blobs?.[id] ?? `${id}\n`, stdin: e.init?.stdin ?? '',
      }, local.match(entry.pattern) ?? []) : notRepository
      answeredEntries.add(entry.name)
      const gate = local.startsWith('status ') ? options.statusGate : undefined
      if (gate && !statusGates.has(gate)) { statusGates.add(gate); await gate }
      return buildResult(answer.stdout, answer.exitCode, answer.stderr)
    }
    const ghDelayMs = e.argv[0] === 'gh' ? options.ghDelayMs?.(e.argv.slice(1)) ?? 0 : 0
    if (ghDelayMs > 0) await clock.sleep(ghDelayMs)
    const ghAnswer = e.argv[0] === 'gh' ? options.gh?.(e.argv.slice(1)) : undefined
    if (ghAnswer) return buildResult(ghAnswer.stdout ?? '', ghAnswer.exitCode ?? 0, ghAnswer.stderr ?? '')
    if (options.isLoggedOut && command.startsWith('gh ')) return buildResult('', 4, 'To get started with GitHub CLI, please run:  gh auth login')
    if (command.startsWith('gh ') && options.ghResponse) return buildResult(JSON.stringify(options.ghResponse.body), options.ghResponse.exitCode ?? 0)
    if (command.startsWith('gh api user')) return buildResult('me')
    const hierarchyReads = answerHierarchy(buildTree(options, nativeParents))(e.argv.slice(1))
    if (hierarchyReads) return buildResult(hierarchyReads.stdout ?? '', hierarchyReads.exitCode ?? 0, hierarchyReads.stderr ?? '')
    const comments = command.match(/^gh api repos\/\{owner\}\/\{repo\}\/issues\/(\d+)\/comments --paginate --jq /)
    if (comments) {
      const response = options.comments?.[Number(comments[1])] ?? []
      return Array.isArray(response) ? buildResult(response.map(comment => JSON.stringify(comment)).join('\n')) : buildResult('', 1, response.error)
    }
    // why: gh api --include prints the response head before the body, and on an error the body is GitHub's JSON message.
    const rest = (status: number, body: unknown) => buildResult(`HTTP/2.0 ${status}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(body)}`,
      status < 300 ? 0 : 1, status < 300 ? '' : `gh: HTTP ${status}`)
    const compare = command.match(/^gh api --include repos\/\{owner\}\/\{repo\}\/compare\/(\S+)\.\.\.(\S+)$/)
    if (compare) {
      if (options.failing !== undefined && command.replace('gh api --include ', 'gh api ').startsWith(options.failing)) throw new Error(`${command} failed`)
      // why: GitHub names a commit by its object id, which the world gives a graph commit through commitOid.
      const toAlias = (sha: string) => graph.commits[sha] ? sha : Object.keys(graph.commits).find(alias => commitOid(alias) === sha) ?? sha
      const from = toAlias(compare[1] ?? '')
      const to = toAlias(compare[2] ?? '')
      const known = (sha: string) => !!graph.commits[sha]
      if (!known(from) || !known(to) || options.unpublished?.includes(from) || options.unpublished?.includes(to)) {
        return rest(githubSamples.compare[1].status, githubSamples.compare[1].body)
      }
      const ancestors = (sha: string) => listAncestors(graph, sha)
      const fromAncestors = ancestors(from)
      const toAncestors = ancestors(to)
      const ahead = toAncestors.filter(sha => !fromAncestors.includes(sha)).length
      const behind = fromAncestors.filter(sha => !toAncestors.includes(sha)).length
      return rest(githubSamples.compare[0].status, { ...githubSamples.compare[0].body,
        status: from === to ? 'identical' : !behind ? 'ahead' : !ahead ? 'behind' : 'diverged', ahead_by: ahead, behind_by: behind, total_commits: ahead })
    }
    // why: each per-commit CI listing's --jq prints its rows for the commit as one JSON object per line.
    for (const [pattern, rows] of [[/^gh api --paginate repos\/\{owner\}\/\{repo\}\/commits\/(\S+)\/check-runs --jq /, options.checkRuns],
      [/^gh api --paginate repos\/\{owner\}\/\{repo\}\/commits\/(\S+)\/status --jq /, options.statuses],
      [/^gh api --paginate repos\/\{owner\}\/\{repo\}\/actions\/runs\?head_sha=(\S+) --jq /, options.workflowRuns]] as const) {
      const sha = command.match(pattern)?.[1]
      if (sha !== undefined) return buildResult((rows?.[sha] ?? []).map(row => JSON.stringify(row)).join('\n'))
    }
    const activeRuns = command.match(/^gh api --paginate repos\/\{owner\}\/\{repo\}\/actions\/runs\?status=(\w+) --jq /)
    const runJobs = command.match(/^gh api --paginate repos\/\{owner\}\/\{repo\}\/actions\/runs\/(\d+)\/jobs --jq /)
    if ((activeRuns || runJobs) && typeof options.actionsJobs === 'string') return buildResult('', 1, options.actionsJobs)
    const jobs = Array.isArray(options.actionsJobs) ? options.actionsJobs : []
    if (activeRuns) return buildResult(jobs.flatMap((job, index) => job.status === activeRuns[1] ? [JSON.stringify({ id: index + 1 })] : []).join('\n'))
    if (runJobs) return buildResult(jobs.slice(Number(runJobs[1]) - 1, Number(runJobs[1])).map(job => JSON.stringify(job)).join('\n'))
    if (command.startsWith('gh api --include repos/{owner}/{repo}/rules/branches/')) {
      const answer = () => options.rulesError
        ? rest(options.rulesError, { message: options.rulesMessage ?? githubSamples['branch-rules'][1].body.message })
        : rest(githubSamples['branch-rules'][0].status, options.rules ?? [])
      return options.rulesGate ? options.rulesGate.then(answer) : answer()
    }
    const ruleset = command.match(/^gh api --include repos\/\{owner\}\/\{repo\}\/rulesets\/(\d+)$/)
    if (ruleset) {
      const found = options.rulesets?.find(row => row['id'] === Number(ruleset[1]))
      return found ? rest(githubSamples.ruleset[0].status, { ...githubSamples.ruleset[0].body, ...found }) : rest(404, { message: 'Not Found' })
    }
    // why: GitHub marks a branch protected for a ruleset too; only protection.enabled is classic protection.
    if (command.startsWith('gh api --include repos/{owner}/{repo}/branches/')) {
      const error = options.protectionError
      const isClassic = options.isProtected ?? githubSamples.branch[0].body.protection.enabled
      if (!error) return rest(githubSamples.branch[0].status, { ...githubSamples.branch[0].body,
        protected: isClassic || (options.rules ?? []).length > 0, protection: { ...githubSamples.branch[0].body.protection, enabled: isClassic } })
      return error.status ? rest(error.status, { message: error.message }) : buildResult('', 1, error.message)
    }
    if (command.startsWith('gh api graphql -F owner={owner} -F name={repo} -f query=') && command.includes('pullRequest(number:')) {
      return options.prReadError ? buildResult('', 1, 'unreachable') : buildResult(JSON.stringify({ data: { repository: {
        pullRequest: options.prFields ?? githubSamples['pr-fields'][0].body.data.repository.pullRequest,
      } } }))
    }
    if (command.startsWith('gh api graphql -F owner={owner} -F name={repo} ') && command.includes('pullRequests(headRefName:')) {
      const head = normalized.find(arg => arg.startsWith('head='))?.slice(5)
      const base = normalized.find(arg => arg.startsWith('base='))?.slice(5)
      const { pullRequests: sample, ...repository } = githubSamples['pull-requests'][0].body.data.repository
      const closingPageInfo = sample.nodes[0]!.closingIssuesReferences.pageInfo
      const nodes = (options.prs ?? []).filter(pr => (!pr.headRefName || pr.headRefName === head) && (!base || !pr.baseRefName || pr.baseRefName === base))
        .map(pr => ({ ...pr, url: pr.url ?? `https://github.test/pull/${pr.number}`, baseRefName: pr.baseRefName ?? 'main', body: pr.body ?? '', closingIssuesReferences: Array.isArray(pr.closingIssuesReferences)
          ? { nodes: pr.closingIssuesReferences, pageInfo: closingPageInfo } : pr.closingIssuesReferences }))
      return buildResult(JSON.stringify({ data: { repository: { ...repository, pullRequests: { ...sample, nodes,
        pageInfo: { ...sample.pageInfo, hasNextPage: options.prsHasNextPage ?? sample.pageInfo.hasNextPage } } } } }))
    }
    const titles = command.startsWith('gh api graphql -F owner={owner} -F name={repo} -f query=') ? [...command.matchAll(/(i\d+):issue\(number:(\d+)\)\{title\}/g)] : []
    if (titles.length) {
      if (titles.some(([, , number]) => options.missing?.includes(Number(number)))) return buildResult('', 1)
      return buildResult(JSON.stringify({ data: { repository: Object.fromEntries(titles.map(([, alias = '', number = '']) => {
        const held = initial.info[number]
        return [alias, { title: held && !('error' in held) ? held.title : githubSamples.issue[0].body.data.repository.issue.title }]
      })) } }))
    }
    const issue = command.startsWith('gh api graphql -F owner={owner} -F name={repo} -f query=') ? command.match(/issue\(number:(\d+)\)/) : null
    if (issue && command.includes('closedByPullRequestsReferences')) {
      const number = Number(issue[1])
      const sample = githubSamples['closing-pull-requests'][0].body.data.repository
      const references = sample.issue.closedByPullRequestsReferences
      const timeline = sample.issue.timelineItems
      return buildResult(JSON.stringify({ data: { repository: { ...sample, issue: { closedByPullRequestsReferences: { ...references,
        nodes: options.closingPrs?.[number] ?? [],
        pageInfo: { ...references.pageInfo, hasNextPage: options.closingHasNextPage ?? references.pageInfo.hasNextPage },
      }, timelineItems: { nodes: (options.crossReferences?.[number] ?? []).map(source => ({ source: { __typename: 'PullRequest', ...source } })),
        pageInfo: { ...timeline.pageInfo, hasNextPage: options.timelineHasNextPage ?? timeline.pageInfo.hasNextPage } } } } } }))
    }
    if (issue && options.missing?.includes(Number(issue[1]))) return buildResult('', 1)
    if (issue) {
      const number = Number(issue[1])
      const gate = options.issueGate
      if (gate && !issueGates.has(gate)) { issueGates.add(gate); await gate }
      const held = initial.info[String(number)]
      const info = held && !('error' in held) ? held : undefined
      const sample = (githubSamples.issue.find(each => each.body.data.repository.issue.state === options.issues?.[number]) ?? githubSamples.issue[0]).body.data.repository.issue
      const labels = (options.issueLabels?.[number] ?? info?.labels ?? []).map(name => ({ name }))
      return buildResult(JSON.stringify({ data: { repository: { issue: { ...sample,
        state: options.issues?.[number] ?? sample.state, title: info?.title ?? sample.title, url: `https://github.com/o/r/issues/${number}`, labels: { ...sample.labels, pageInfo: { hasNextPage: false }, nodes: labels },
        ...options.parents ? { parent: options.parents[number] ? { number: options.parents[number] } : null } : {},
      } } } }))
    }
    return buildResult('')
  }
  /**
   * Answers an ordinary command as the engine's spawn streams it: what it printed, then its exit code or the signal that ended it; a
   * command the world fails rejects the first pull, as a child that cannot start does.
   * @param request - The spawn's request.
   * @yields Its output, stdout before stderr.
   * @returns How it ended.
   */
  const spawnOrdinary = async function* (request: ProcessSpawnRequest): AsyncGenerator<ProcessSpawnChunk, ProcessSpawnResult> {
    const answered = await run({ argv: request.argv, init: { cwd: request.cwd, stdin: request.input } })
    // why: a stream failure comes after the child started, so it follows a first chunk, as the engine's spawn delivers one.
    if (answered.streamError !== undefined) {
      yield { stream: 'stdout', text: answered.value.stdout || ' ' }
      throw new Error(answered.streamError)
    }
    if (answered.value.stdout) yield { stream: 'stdout', text: answered.value.stdout }
    if (answered.value.stderr) yield { stream: 'stderr', text: answered.value.stderr }
    return answered.signal === undefined ? { code: answered.value.exitCode, signal: null } : { code: null, signal: answered.signal }
  }
  // why: the wrapper prints its start token once its pgid file is written, before the command's own output goes to the log.
  const startChunk = (): ProcessSpawnChunk => {
    if (options.spawnStart === 'fork-fails') throw new Error('fork failed: resource temporarily unavailable')
    return { stream: 'stdout', text: options.spawnStart ?? 'wa-started 4242\n' }
  }
  /**
   * Waits for a gate, or for the stream to be left.
   * @param gate - The gate.
   * @param signal - The stream's signal.
   */
  const holdUntil = async (gate: Promise<void>, signal: AbortSignal): Promise<void> => {
    await Promise.race([gate, new Promise<void>(resolve => { if (signal.aborted) resolve(); else signal.addEventListener('abort', () => { resolve() }, { once: true }) })])
  }
  const spawnCommand = async (argv: readonly string[], signal: AbortSignal): Promise<ProcessSpawnResult> => {
    runs.push(JSON.stringify(argv.slice(7)))
    if (options.spawnGate) {
      const stopped: { resolve?: () => void } = {}
      const abort = () => stopped.resolve?.()
      const cancelled = new Promise<void>(resolve => { stopped.resolve = resolve })
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
      try { await Promise.race([options.spawnGate, cancelled]) }
      finally { signal.removeEventListener('abort', abort) }
    }
    options.afterSpawn?.()
    return { code: typeof options.spawnCode === 'function' ? options.spawnCode() : options.spawnCode === undefined ? 0 : options.spawnCode, signal: options.spawnSignal ?? null }
  }
  on('process.spawn', async function* (_$, e, next) {
    if (isLockHolder(e.argv)) return { value: yield* hostLocks.hold(e.argv, next.signal) }
    if (!isCommandWrapper(e.argv)) return { value: yield* spawnOrdinary(e) }
    if (options.holdStart) await holdUntil(options.holdStart, next.signal)
    yield startChunk()
    return { value: await spawnCommand(e.argv, next.signal) }
  })
  const afterOnClock = (delayMs: number, fire: () => void): { cancel: () => void } => {
    const timer = { isCancelled: false }
    void clock.sleep(delayMs).then(() => { if (!timer.isCancelled) fire() })
    return { cancel: () => { timer.isCancelled = true } }
  }
  const spawnDirect = (request: ProcessSpawnRequest): HookStream<ProcessSpawnChunk, ProcessSpawnResult> => {
    // why: leaving the stream aborts the holder at once, as the engine's signal does, rather than once its next wait ends.
    const control = new AbortController()
    const holder = isLockHolder(request.argv) ? hostLocks.hold(request.argv, control.signal) : !isCommandWrapper(request.argv) ? spawnOrdinary(request)
      : (async function* (): AsyncGenerator<ProcessSpawnChunk, ProcessSpawnResult> {
        if (options.holdStart) await holdUntil(options.holdStart, control.signal)
        yield startChunk()
        return await spawnCommand(request.argv, control.signal)
      })()
    const stream = {
      next: () => holder.next(), throw: (error: unknown) => holder.throw(error), result: new Promise<never>(() => {}),
      return: async (value: ProcessSpawnResult | PromiseLike<ProcessSpawnResult>) => {
        control.abort()
        return isLockHolder(request.argv) ? hostLocks.close(holder, await value) : holder.return(value)
      },
      [Symbol.asyncIterator]() { return this },
    }
    return stream as unknown as HookStream<ProcessSpawnChunk, ProcessSpawnResult>
  }
  const ownPid = { value: coordinatorHost.pid }
  /**
   * Tells whether a path lies under the engine's own process folder, which an engine that refuses those reads rejects.
   * @param path - The path.
   * @returns Whether the engine refuses to read it.
   */
  const isOwnProc = (path: string): boolean => !!options.isOwnProcRefused && (path.startsWith('/proc/self/') || path.startsWith(`/proc/${ownPid.value}/`))
  /**
   * Lists the directories the world holds whether or not a file lives under them.
   * @returns The paths.
   */
  // why: a container always holds its project root, where the live-copy marker is read, as the image creates it.
  const listKnownDirectories = (): string[] => ['/', '/tmp', '/workspace', root, common, session.cwd, ...Object.keys(checkout.worktrees ?? {}),
    ...Object.keys(options.repositories ?? {}), ...Object.values(options.repositories ?? {}).map(repo => repo.common)]
  /**
   * Tells whether a path lies under a file, which the host answers with ENOTDIR rather than as missing.
   * @param path - The path.
   * @returns Whether an ancestor is a file.
   */
  const isUnderFile = (path: string): boolean => path.split('/').slice(1, -1).some((_, index, parts) => files.has(`/${parts.slice(0, index + 1).join('/')}`))
  /**
   * Words the error of a path the world does not hold, as the host words it.
   * @param path - The path.
   * @returns The error.
   */
  const missing = (path: string): Error => new Error(isUnderFile(path) ? `ENOTDIR: not a directory, '${path}'` : `no such file: ${path}`)
  const boundaries = {
    // why: a direct port runs commands through the production collector over the world's spawn, as the entry file's port does.
    processes: { run: (argv, init) => runSpawned({ spawn: request => spawnDirect(request), after: afterOnClock }, argv, init) },
    files: {
      stat: async path => {
        if (options.statFails?.(path)) throw new Error(`EACCES: permission denied, stat '${path}'`)
        // why: /proc/self is a link to the engine's own process folder; a world that serves /proc/self/stat as a plain file models an engine that reads it directly.
        if (path === '/proc/self' && options.isOwnProcRefused) return { kind: 'dir' as const, realPath: `/proc/${ownPid.value}`, size: 0, mtimeMs: clock.now(), isLink: true }
        const link = Object.entries(options.symlinks ?? {}).find(([name]) => path === name || path.startsWith(`${name}/`))
        if (link && link[1] === null) return { kind: 'other' as const, size: 0, mtimeMs: 0, isLink: true }
        const realPath = link ? `${link[1]}${path.slice(link[0].length)}` : path
        const isDirectory = listKnownDirectories().includes(realPath) || created.has(realPath) || [...files.keys()].some(file => file.startsWith(`${realPath}/`))
        if (!isDirectory && !files.has(realPath)) throw missing(path)
        return { kind: isDirectory ? 'dir' as const : 'file' as const, realPath, size: 0, mtimeMs: modified.get(realPath) ?? clock.now(), isLink: !!link }
      },
      exists: async path => {
        const fault = options.existsFault?.(path)
        if (fault === 'reject') throw new Error(`EIO: i/o error, access '${path}'`)
        return fault === 'absent' ? false : files.has(path)
      },
      read: async path => {
        await options.beforeRead?.(path)
        const text = files.get(path)
        if (text === undefined) throw missing(path)
        if ((options.readFailurePrefix && path.startsWith(options.readFailurePrefix)) || options.failRead?.(path)) throw new Error(`EIO: i/o error, read '${path}'`)
        if (isOwnProc(path)) throw new Error(`UNHELD: ${path}`)
        return text
      },
      write: async (path, text) => {
        const refused = options.writeFails?.(path, text)
        if (refused !== undefined) throw new Error(refused)
        files.set(path, text)
        options.afterWrite?.(path)
        if (path.endsWith('.mv') || path.endsWith('.ln')) hostLocks.wake()
      },
      list: async directory => {
        await options.beforeList?.(directory)
        if ((options.listFailurePrefix && directory.startsWith(options.listFailurePrefix)) || options.listFails?.(directory)) throw new Error('listing failed')
        // why: a path that is a file lists as no directory, as the host's listing fails with ENOTDIR.
        if (files.has(directory)) throw new Error(`ENOTDIR: not a directory, scandir '${directory}'`)
        const links = Object.keys(options.symlinks ?? {})
        // why: a directory the world knows exists, or that holds a file, a link or a made directory, lists as the engine's listing of an existing directory does.
        if (options.isMissingListFailed && !listKnownDirectories().includes(directory) && !created.has(directory)
          && ![...files.keys(), ...created, ...links].some(path => path.startsWith(`${directory}/`))) throw new Error(`no such directory: ${directory}`)
        // why: the root's own path already ends in the slash that parts every other directory from its entries.
        const prefix = directory === '/' ? directory : `${directory}/`
        const names = [...new Set([...files.keys(), ...created, ...links].filter(path => path.startsWith(prefix)).map(path => path.slice(prefix.length).split('/')[0]!))]
        const entries = names.map(name => links.includes(`${prefix}${name}`)
          // why: the engine lists a symbolic link as other with isLink, whatever it leads to.
          ? { name, kind: 'other' as const, isLink: true, size: 0, mtimeMs: 0 }
          : files.has(`${prefix}${name}`)
            ? { name, kind: 'file' as const, isLink: false, size: files.get(`${prefix}${name}`)?.length ?? 0,
              mtimeMs: modified.get(`${prefix}${name}`) ?? clock.now() }
            // why: the engine's listing gives no time for a directory; only a stat does.
            : { name, kind: 'dir' as const, isLink: false, size: 0, mtimeMs: 0 })
        options.afterList?.(directory)
        return entries
      },
    },
    readHerdrEnv: async () => ({ environment: options.herdrEnv?.HERDR_ENV, paneId: options.herdrEnv?.HERDR_PANE_ID, socketPath: options.herdrEnv?.HERDR_SOCKET_PATH }),
    readCwd: async () => session.cwd,
    // why: the setting as the world's /config row serves it, read as the real port reads it: unset or off is false, a failed read null.
    readAllowRemoteCommands: async () => options.allowRemoteCommands === 'unreadable' || options.configFails?.() ? null : options.allowRemoteCommands === true,
    // why: the rows as the world's /config serves them, read as the real port reads them: a failed listing or an unknown effort rejects.
    readEscalationTarget: async () => {
      if (options.configFails?.()) throw new Error('no implementation for config.list')
      const effort: unknown = options.escalationEffort
      if (effort !== undefined && effort !== 'high' && effort !== 'xhigh' && effort !== 'max') throw new Error(`the escalation effort row holds ${JSON.stringify(effort)}`)
      const model = typeof options.configModel === 'function' ? options.configModel() : options.configModel
      return { model: model ?? 'default', ...effort === 'xhigh' || effort === 'max' ? { effort } : {} }
    },
    readClaudeDir: async () => options.herdrEnv?.CLAUDE_CONFIG_DIR || (options.herdrEnv?.HOME ? `${options.herdrEnv.HOME}/.claude` : defaultEnv(options).CLAUDE_CONFIG_DIR),
    readSessionId: async () => { options.beforeSessionId?.(); return chat.id },
  } satisfies World['boundaries']
  on('fs.stat', async (_$, e) => ({ value: await boundaries.files.stat(e.path) }))
  on('fs.read', async (_$, e) => ({ value: await boundaries.files.read(e.path.endsWith('/.claude-plugin/plugin.json') ? '/plugin/.claude-plugin/plugin.json' : e.path) }))
  on('fs.exists', async (_$, e) => ({ value: await boundaries.files.exists(e.path) }))
  on('fs.write', async (_$, e) => ({ value: await boundaries.files.write(e.path, e.text) }))
  on('fs.list', async (_$, e) => ({ value: await boundaries.files.list(e.path) }))
  on('classic.SessionStart', () => ({ watchPaths: options.watchPaths }))
  on('classic.FileChanged', () => ({}))
  on('classic.WorktreeCreate', () => ({}))
  on('classic.WorktreeRemove', () => ({}))
  on('classic.Stop', () => ({}))
  on('classic.StopFailure', () => ({}))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.messages', (_$, e) => ({ value: readTranscript(transcripts, chat.id, e.agentId, e.as === 'api') }))
  // why: a manual /compact leaves only its summary, with no skill text re-attached (A1, issuecomment-7615336442).
  on('session.compact', (_$, e) => {
    const text = 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.'
    transcripts.set(`${chat.id}/${e.agentId ?? ''}`, [{ role: 'user', content: [{ type: 'text', text }] }])
    return { messages: [{ role: 'user', text, toolUses: [] }] }
  })
  on('command.run', async (_$, e) => {
    if (e.command === options.failedCommand) throw new Error(`${e.command} failed`)
    commands.push(e.command)
    commandArgs.push(e.args ?? '')
    // why: a typed skill command puts the skill's text in the main context as user text (probe 2026-12-11, issuecomment-7614445563); a hook's $ raises no skill.prompt, so a test that needs it starts the skill too.
    const body = await readSkillBody(boundaries.files, await boundaries.readClaudeDir(), e.command)
    if (body !== undefined) appendMessage(transcripts, `${chat.id}/`, { role: 'user', content: [{ type: 'text', text: `Base directory for this skill: ${body.directory}\n\n${body.text}` }] })
    return {}
  })
  on('ui.log', (_$, e, next) => { logs.push({ text: e.text, to: e.to }); return next(e) })
  on('ui.notify', (_$, e) => { notifications.push(e.text); return { value: { isSent: true, channel: 'terminal_bell' } } })
  on('ui.toast', (_$, e) => { toasts.push(e.text); return { value: undefined } })
  on('ui.open', (_$, e) => { opened.push({ id: e.id, title: e.title, closeOnEscape: e.closeOnEscape }); return { value: { isPlaced: true } } })
  on('tool.call', async (_$, e) => {
    // why: the mod judges a handoff document on disk, so a write tool leaves its file as the real one does.
    const call = e as unknown as { tool: string; file_path?: unknown; content?: unknown; skill?: unknown; subagent_type?: unknown; prompt?: unknown }
    // why: a fork's api read opens on the parent's Agent tool_use with no inherited prefix (probe 2026-12-11, issuecomment-7614445563, and A1, issuecomment-7615336442).
    if (call.tool === 'Agent' && call.subagent_type === 'fork') {
      const agentId = `fork-${e.tool_use_id}`
      transcripts.set(`${chat.id}/${agentId}`, [
        { role: 'assistant', content: [{ type: 'tool_use', id: e.tool_use_id, name: 'Agent', input: { subagent_type: 'fork', prompt: call.prompt } }] },
        { role: 'user', content: [{ type: 'text', text: `<fork-boilerplate>You are a worker fork.</fork-boilerplate>\n\n${String(call.prompt)}` }] },
      ])
      appendResult(transcripts, `${chat.id}/`, { type: 'tool_result', tool_use_id: e.tool_use_id, content: 'forked' })
      return { result: { status: 'started', agentId } }
    }
    if (['Write', 'Edit', 'MultiEdit'].includes(call.tool) && typeof call.file_path === 'string') {
      files.set(call.file_path, typeof call.content === 'string' ? call.content : files.get(call.file_path) ?? '')
      modified.set(call.file_path, clock.now())
    }
    options.afterTool?.()
    const loop = `${chat.id}/${e.agentId ?? ''}`
    const name = call.tool === 'Skill' ? String(call.skill).split(':').pop() ?? '' : ''
    const body = name ? await readSkillBody(boundaries.files, await boundaries.readClaudeDir(), name) : undefined
    if (!body) {
      appendResult(transcripts, loop, { type: 'tool_result', tool_use_id: e.tool_use_id, content: 'written' })
      return { result: 'written' }
    }
    // why: a Skill call's text follows the call's result as user text in the same message, never inside the result (probe 2026-12-11, issuecomment-7614445563); callModel raises its skill.prompt, which a hook's $ cannot.
    appendResult(transcripts, loop, { type: 'tool_result', tool_use_id: e.tool_use_id, content: `Launching skill: ${name}` })
    appendResult(transcripts, loop, { type: 'text', text: `Base directory for this skill: ${body.directory}\n\n${body.text}` })
    return { result: 'written' }
  })
  on('skill.prompt', (_$, e) => ({ text: e.text }))
  on('prompt.submit', async (_$, e, next) => {
    // why: the engine skips the calling hook for a prompt the mod submits while its hook runs, so a test enters such a prompt through classic.UserPromptSubmit; a command the mod queued runs prompt.submit when it is dequeued (probe 2, 2026-12-07), so that one passes.
    if (next.origin.plugin === 'engine' && e.origin?.kind === 'plugin' && e.origin.name === 'working-agreement' && !e.command) {
      throw new Error('the engine never raises prompt.submit for the mod\'s own prompt: enter it through classic.UserPromptSubmit')
    }
    // why: a command the mod queued is not a prompt it submitted, so it is neither checked nor kept among the mod's prompts.
    if (e.command) return { text: e.text, context: e.context }
    // why: checked before any option answers, so no test's answer lets a prompt of the mod pass unchecked.
    if (e.origin?.kind === 'plugin' && e.origin.name === 'working-agreement') checkOwnPrompt(e.text)
    await options.beforePromptSubmit?.(e.text)
    const answer = options.promptAnswer?.(e.text)
    if (answer === 'held') return new Promise<never>(() => {})
    if (answer) return answer
    prompts.push(e.text)
    return { text: e.text, context: e.context }
  })
  // why: the engine shows no suggestion while a command or a turn holds the session, or the box holds text.
  on('prompt.suggest', (_$, e) => {
    suggestions.push(e.text)
    const isShown = !busy.commands && !busy.isTurn && !box.text && Boolean(e.text.trim())
    if (isShown) shownSuggestions.push(e.text)
    return { isShown }
  })
  on('prompt.read', () => ({ value: { ...box } }))
  // why: the kit strips a cause any test hook gives a refusal, as the engine strips a hook's, so the engine's own causes reach only a direct-dispatch port.
  on('prompt.fill', (_$, e) => {
    const { isFilled, refusal } = fillBox({ text: e.text, mode: e.mode })
    return refusal ? { isFilled, refusal } : { isFilled }
  })
  // why: the engine runs a plugin's send through the sender's SendMessage tool path, so the sender's own guards judge it before it leaves.
  on('session.send', async (_$, e) => {
    const input = { to: e.to, message: e.text }
    const call = guards.engine ? await guards.engine.tool.call({ tool: 'SendMessage', ...input }) : { deny: undefined }
    // why: a check every plugin passes reaches nothing beneath them in the kit, which throws; the engine would ask the user's permission rules there.
    const check = guards.engine ? await guards.engine.tool.check({ tool: 'SendMessage', input }).catch(() => ({ decision: 'passed', reason: undefined })) : { decision: undefined, reason: undefined }
    sends.push({ to: e.to, text: e.text, deny: call.deny, decision: check.decision })
    return call.deny === undefined && check.decision !== 'deny' ? options.sendAnswer?.(e.to, e.text) ?? { isDelivered: true } : { isDelivered: false, reason: call.deny ?? check.reason ?? 'denied' }
  })
  on('turn.complete', (_$, e) => {
    if (e.agentId === undefined) busy.isTurn = false
    return { text: '' }
  })
  on('turn.start', (_$, e) => {
    if (e.agentId === undefined) busy.isTurn = true
    return { turnId: e.turnId }
  })
  on('classic.UserPromptSubmit', () => ({}))
  return { ready, answeredEntries, herdrActivity, nativeParents, approveConfig, boundaries, directSessionState, processState, delegationState, ownPid, progress: { value: null }, herdrCalls, registeredCommands, registeredTools, toolDescriptions,
    transcripts, commands, commandArgs, clearStarts, prompts, sends, guards, suggestions, shownSuggestions, box, fills, fillBox, busy, clock, files, directories: created, modified, runs, chat, sessions, seedChat, views, liveRuns, paneViews, opened, logs, notifications, toasts, hostLocks, spawnDirect, afterDirect: afterOnClock, peekSessionState: () => readHeld(chat.id) }
}

/**
 * Dispatches a command as the engine does: the session counts as busy from the dispatch until the command answers or throws, so a
 * command dispatched inside another leaves it busy until the outer one ends.
 * @param run - The dispatch.
 * @returns What the command answered.
 */
export async function dispatchCommand<T>(run: () => Promise<T>): Promise<T> {
  const { busy } = current
  busy.commands += 1
  try {
    return await run()
  } finally {
    busy.commands -= 1
  }
}

/**
 * Adapts a world for direct dispatch when engine dispatch cannot preserve the scenario.
 * @param world - The test boundaries and observed state.
 * @returns A port whose spawns the world answers.
 */
export function createTestPort(world: World): CorePort {
  const stale: { value: unknown } = { value: undefined }
  return {
    ...world.boundaries, ...world.directSessionState, cause: 'test',
    readProcessState: async () => world.processState.value,
    // why: the host keeps JSON data, so a write that kept a reference into the caller's object would hide a mutation the engine never sees; each change first runs on the value before the last write, as a missed compare-and-set runs its step on a stale value before the retry, so a step whose run on a stale value leaves an effect fails here; a throw there rejects the update, as `update` throws from its first run.
    updateProcessState: async change => {
      if (stale.value !== undefined) change(JSON.parse(JSON.stringify(stale.value)) as never)
      stale.value = world.processState.value
      world.processState.value = JSON.parse(JSON.stringify(change(world.processState.value))) as unknown
      return world.processState.value as ReturnType<typeof change>
    },
    readDelegationState: async () => world.delegationState.get(world.chat.id),
    updateDelegationState: async change => {
      const next = JSON.parse(JSON.stringify(change(world.delegationState.get(world.chat.id)))) as unknown
      world.delegationState.set(world.chat.id, next)
      return next as ReturnType<typeof change>
    },
    logDebug: text => { world.logs.push({ text, to: 'debug' }) },
    // why: a direct port waits for a host lock and runs a command as the engine's would, through the world's answers.
    processes: { ...world.boundaries.processes, spawn: request => world.spawnDirect(request) },
    // why: the engine's sleep rejects once its signal aborts, and a run view waits for its painter to end that way.
    clock: { sleep: (delayMs, signal) => new Promise((resolve, reject) => {
      const abort = (): void => { reject(new Error('the sleep was aborted')) }
      if (signal.aborted) abort()
      signal.addEventListener('abort', abort, { once: true })
      void world.clock.sleep(delayMs).then(resolve, reject)
    }) },
    now: async () => world.clock.now(), repeat: () => {}, defer: (work, delayMs = 0) => { if (delayMs > 0) void world.clock.sleep(delayMs).then(work); else work() },
    readPluginRoot: async () => '/plugin', readContext: async () => ({ window: 200000 }),
    readLoopMessages: async agentId => readTranscript(world.transcripts, world.chat.id, agentId, true) as ApiMessage[] | { deny: string },
    readModel: async () => null,
    // why: the world has no engine, so op 1 runs the core's own answer on a port of the same world, as the core's hook does.
    readFlow: args => answerFlow(createTestPort(world), args),
    readGateRun: runId => readRun(createTestPort(world), runId), readGateVerdict: gate => readTreeVerdict(createTestPort(world), gate),
    enqueueGateRun: request => enqueueRun(createTestPort(world), request), releaseUnit: args => releaseUnit(createTestPort(world), args), applyUserStep: args => applyUserStep(createTestPort(world), args), writeIssue: args => writeThroughIssueTool(createTestPort(world), args), readView: async () => world.views.at(-1) ?? null,
    writeView: async view => {
      checkRows(view)
      world.views.push(view)
    },
    patchView: async change => {
      const current = world.views.at(-1)
      if (!current) return
      const view = change(current)
      checkRows(view)
      world.views.push(view)
    },
    readLiveRun: async () => world.liveRuns.at(-1) ?? null,
    writeLiveRun: async run => { world.liveRuns.push(run) }, readPaneView: async () => world.paneViews.at(-1) ?? 'flow',
    writePaneView: async view => { world.paneViews.push(view) },
    readProgress: async () => world.progress.value, updateProgress: async change => { world.progress.value = change(world.progress.value) }, openPane: async closeOnEscape => { world.opened.push({ id: 'working-agreement', title: 'Flow', closeOnEscape }) }, copy: async () => ({ isCopied: true }),
    runSlashCommand: async () => {}, submitPrompt: async text => { checkOwnPrompt(text) },
    readPrompt: async () => world.box.text,
    fillPrompt: async text => { try { return world.fillBox({ text, mode: 'append' }) } catch (error) { return { thrown: error instanceof Error ? error.message : String(error) } } },
    registerSurface: async () => {}, registerTool: async () => {},
    notify: async text => { world.notifications.push(text) }, toast: text => { world.toasts.push(text) },
    // why: a direct port runs beside the engine, which raises no guard for it.
    sendToSession: async (sessionId, text) => { world.sends.push({ to: sessionId, text, deny: undefined, decision: undefined }); return { isDelivered: true } },
  }
}

/**
 * Names the environment a world's engine reads when a test names no configuration directory: the one the world installs the skills in.
 * @param options - The world's options: its session and the test's environment.
 * @returns The default variables, none when the test names a directory or a home, or the session is a coordinator.
 */
function defaultEnv(options: Options): Record<string, string> {
  // why: a coordinator writes no code, so it needs no ponytail; a directory there would turn its unit transcript reads from unknown to absent.
  return options.herdrEnv?.CLAUDE_CONFIG_DIR || options.herdrEnv?.HOME || options.session?.role === 'coordinator' ? {} : { CLAUDE_CONFIG_DIR: claudeDir }
}

/**
 * Reads an installed skill as the engine renders it: its body without the frontmatter, and its directory.
 * @param files - The world's files.
 * @param directory - The configuration directory.
 * @param skill - The skill's name.
 * @returns The body and the directory, or undefined when the user's skills hold no such skill.
 */
async function readSkillBody(files: WorldBoundaries['files'], directory: string | undefined, skill: string): Promise<{ text: string; directory: string } | undefined> {
  const folder = `${directory}/skills/${skill}`
  const text = await files.read(`${folder}/SKILL.md`).catch(() => undefined)
  return text === undefined ? undefined : { text: text.replace(/^---\n[\s\S]*?\n---\n/, '').trimStart(), directory: folder }
}

/**
 * Appends a message to a loop's context, opening the loop when it has none.
 * @param transcripts - The world's contexts.
 * @param loop - The loop's key.
 * @param message - The message.
 */
export function appendMessage(transcripts: Map<string, ApiMessage[]>, loop: string, message: ApiMessage): void {
  transcripts.set(loop, [...transcripts.get(loop) ?? [], message])
}

/**
 * Appends a block to the user message that answers the loop's newest assistant message, as the engine pairs results with their calls.
 * @param transcripts - The world's contexts.
 * @param loop - The loop's key.
 * @param block - The tool result or text.
 */
function appendResult(transcripts: Map<string, ApiMessage[]>, loop: string, block: ApiMessage['content'][number]): void {
  const messages = transcripts.get(loop) ?? []
  const last = messages.at(-1)
  if (last?.role === 'user' && messages.at(-2)?.role === 'assistant') transcripts.set(loop, [...messages.slice(0, -1), { ...last, content: [...last.content, block] }])
  else appendMessage(transcripts, loop, { role: 'user', content: [block] })
}

/**
 * Answers a session.messages read from a world's contexts: the newest 4096 messages, in Messages API form or as rows; the engine's deny for
 * an agent the world holds no context for.
 * @param transcripts - The world's contexts.
 * @param chatId - The session whose loops are read.
 * @param agentId - The agent, absent for the main loop.
 * @param isApi - Whether the Messages API form is read.
 * @returns The messages, the rows, or the deny.
 */
function readTranscript(transcripts: Map<string, ApiMessage[]>, chatId: string, agentId: string | undefined, isApi: boolean): ApiMessage[] | SessionMessage[] | { deny: string } {
  const messages = transcripts.get(`${chatId}/${agentId ?? ''}`) ?? (agentId === undefined ? [] : undefined)
  if (!messages) return { deny: `agent ${agentId} has no conversation this session can read` }
  const newest = structuredClone(messages.slice(-4096))
  return isApi ? newest : newest.map(message => ({
    role: message.role,
    text: message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n'),
    toolUses: message.content.flatMap(block => block.type === 'tool_use' ? [{ tool_use_id: block.id, tool: block.name, input: block.input as Record<string, unknown> }] : []),
    toolResults: message.content.flatMap(block => block.type === 'tool_result'
      ? [{ tool_use_id: block.tool_use_id, text: typeof block.content === 'string' ? block.content : '', isError: block.is_error === true }] : []),
  })) as SessionMessage[]
}
