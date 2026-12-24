import type { ApiMessage, PromptFilled, RenderSurface, SessionContextUsage, SessionSendResult, HookStream, ProcessSpawnChunk, ProcessSpawnRequest, ProcessSpawnResult, ToolSpec } from 'claude-code'
import type { DelegationHostState, GateRunEnqueue, GateRunEnqueued, GateRunRead, GateTreeVerdict, FlowView, KnownEscalationTarget, MergeCopy, ProcessState, ProgressSnapshot, RunView, WorkingAgreementFlow, WorkingAgreementFlowArgs, WorkingAgreementIssueArgs, WorkingAgreementIssueWrite, WorkingAgreementRelease, WorkingAgreementReleaseArgs, WorkingAgreementStep, WorkingAgreementStepArgs } from '../../types'
import type { FilePort } from '../lib/files'
import type { ProcessPort } from '../lib/process'
import type { SessionRecord } from '../domain/records'
import type { Read } from '../lib/read'

/** Whether a tool only reads, or may write GitHub, git, the host or the mod's records: a copy that is not live refuses every write. */
export type ToolClass = 'read' | 'write'

/** The engine clock a timeout waits on; the signal ends the wait once the call has settled. */
interface ClockPort { sleep: (durationMs: number, signal: AbortSignal) => Promise<void> }

interface HerdrEnv { environment: string | undefined; paneId: string | undefined; socketPath: string | undefined }

interface StreamingProcesses extends ProcessPort { spawn: (request: ProcessSpawnRequest) => HookStream<ProcessSpawnChunk, ProcessSpawnResult> }
/** A versioned authoritative session value. */
interface SessionSnapshot { value: SessionRecord | undefined; version: number }
/** A prompt box write as the engine answered it: its own result, or the message of the error it threw. */
type BoxFill = PromptFilled | { thrown: string }

/** The engine calls the core and the handlers make, each a closure over `$` that the entry file builds: `$` cannot be passed across an import. */
export interface EnginePort {
  /** The engine event the port was built for, which the transition log names as a refresh's cause. */
  cause: string
  /** Set on an observation's port when it answers from cached GitHub facts alone: a fact the cache lacks is never read. */
  isGithubCacheOnly?: true
  /** Set on a long tool dispatch's port: how much of the hook's budget is left, in ms, after what the guard above it used. */
  budgetLeft?: () => number
  /** Set on a sharing port: the port beneath it, whose reads are never reused, for the write-side paths. */
  unshared?: EnginePort
  /** Set on a sharing port: one decode per decoder and path, shared deep-frozen while found until the next invalidation. */
  readDecoded?: <T>(path: string, what: string, decode: () => Promise<Read<T>>) => Promise<Read<T>>
  processes: StreamingProcesses
  files: FilePort
  clock: ClockPort
  readSessionState: () => Promise<SessionSnapshot>
  writeSessionState: (value: SessionRecord, version: number) => Promise<boolean>
  /** The host-held process state as stored, undefined when the host holds none. */
  readProcessState: () => Promise<unknown>
  /** Writes the host-held process state from the stored value, retrying the compare-and-set on a miss; resolves to the value written. */
  updateProcessState: (change: (current: unknown) => ProcessState) => Promise<ProcessState>
  /** The delegation layer's host-held state as stored, undefined when the host holds none. */
  readDelegationState: () => Promise<unknown>
  /** Writes the delegation layer's host-held state from the stored value, retrying the compare-and-set on a miss; resolves to the value written. */
  updateDelegationState: (change: (current: unknown) => DelegationHostState) => Promise<DelegationHostState>
  /** Writes only to the engine debug log. */
  logDebug: (text: string) => void
  now: () => Promise<number>
  repeat: (delayMs: number, work: () => Promise<void>) => void
  /** Runs work on a timer's dispatch, after the delay (none by default). */
  defer: (work: () => void, delayMs?: number) => void
  readHerdrEnv: () => Promise<HerdrEnv>
  readCwd: () => Promise<string>
  /** Claude Code's configuration directory, which holds every session transcript; undefined when the environment names none. */
  readClaudeDir: () => Promise<string | undefined>
  /** A loop's current context in Messages API form, the newest 4096 at most: the main loop's without an agent id, else that agent's or the engine's deny. */
  readLoopMessages: (agentId: string | undefined) => Promise<readonly ApiMessage[] | { deny: string }>
  /** The directory the environment names for temporary files, `$TMPDIR` else `/tmp`; absent on a port that reads no environment. */
  readTempDir?: () => Promise<string>
  /** The project volume's root, which holds the live-copy marker: `$PERSISTENT_DATA_PROJECT_ROOT`, else `/workspace`; absent on a port that reads no environment. */
  readProjectRoot?: () => Promise<string>
  readPluginRoot: () => Promise<string>
  readSessionId: () => Promise<string>
  /** The session's `state.status` as `$.session.info()` answers it (`idle` when no turn runs); undefined when the answer has none; absent on a port that reads no session. */
  readSessionStatus?: () => Promise<unknown>
  readContext: () => Promise<SessionContextUsage>
  /** The model the engine's `/config` Model row holds, as `--model` takes it; null while the row reads as the default or is absent. */
  readModel: () => Promise<string | null>
  /** Whether the user's human-only `/flow` commands may arrive through Remote Control, read live; null when the read fails. */
  readAllowRemoteCommands: () => Promise<boolean | null>
  /** The escalation target from one `/config` listing, read live: the Model row, `default` for the default, and the effort row when above high; rejects on a failed listing or an effort row holding no effort the mod knows. */
  readEscalationTarget: () => Promise<KnownEscalationTarget>
  /** Op 1 of the core's noun, `$.workingAgreement.flow`: the one way the delegation layer reads a unit's flow state. */
  readFlow: (args: WorkingAgreementFlowArgs) => Promise<WorkingAgreementFlow>
  /** Op 2 of the core's noun: a gate run's state. */
  readGateRun: (runId: string) => Promise<GateRunRead>
  /** Op 2, form 1: the gate-stage verdict already recorded for a commit. */
  readGateVerdict: (gate: { target: string; base: string }) => Promise<GateTreeVerdict>
  /** Op 4 of the core's noun: applies a user step, or settles an owed handoff notice or correction. */
  applyUserStep: (args: WorkingAgreementStepArgs) => Promise<WorkingAgreementStep>
  /** Op 5 of the core's noun: writes to GitHub through the issue tools' path. */
  writeIssue: (args: WorkingAgreementIssueArgs) => Promise<WorkingAgreementIssueWrite>
  /** Op 6 of the core's noun: drops a unit's core records, mirrors last. */
  releaseUnit: (args: WorkingAgreementReleaseArgs) => Promise<WorkingAgreementRelease>
  /** Op 3 of the core's noun: enqueues a gate run. */
  enqueueGateRun: (request: GateRunEnqueue) => Promise<GateRunEnqueued>
  readView: () => Promise<FlowView | null>
  /** Publishes a view; the stored envelope keeps its number, which no reader compares. */
  writeView: (view: FlowView | null) => Promise<void>
  /** Changes the view published now, inside the write that replaces it, so a change made after an await never brings back an older view. */
  patchView: (change: (view: FlowView) => FlowView) => Promise<void>
  /** The run the pane shows live, kept apart from the view so its once-a-second writes never rewrite the view. */
  readLiveRun: () => Promise<RunView | null>
  writeLiveRun: (run: RunView | null) => Promise<void>
  /** The Progress view's snapshot, kept apart from the view so a tick's observation never rewrites the Flow view. */
  readProgress: () => Promise<ProgressSnapshot | null>
  /** Changes the snapshot inside one write, so an older observation that finishes later never replaces a newer one. */
  updateProgress: (change: (current: ProgressSnapshot | null) => ProgressSnapshot | null) => Promise<void>
  openPane: (closeOnEscape?: true) => Promise<void>
  /** Puts text on the clipboard of the surface a press came from. */
  copy: (text: string, surface: RenderSurface) => Promise<MergeCopy>
  runSlashCommand: (command: string, args?: string) => Promise<void>
  /** Submits a prompt; rejects with a DroppedPromptError only when the engine answered that it dropped it, so it never entered. */
  submitPrompt: (text: string) => Promise<void>
  /** Sends a plain-text peer message to another running session; resolves once queued at its receiver, which is never read. */
  sendToSession: (sessionId: string, text: string) => Promise<SessionSendResult>
  /** Raises a native notification through the person's own channel; it never reaches the model. */
  notify: (text: string) => Promise<void>
  /** Shows a short line to the person for a few seconds; it never reaches the model. */
  toast: (text: string) => void
  /** The draft the prompt box holds now. */
  readPrompt: () => Promise<string>
  /** Appends a text to the prompt box, never replacing what it holds; resolves to the engine's answer, a throw included. */
  fillPrompt: (text: string) => Promise<BoxFill>
  /** Registers `/flow` and the mod's tools, whose specs the entry file holds. */
  registerSurface: () => Promise<void>
  /** Registers one more tool of the mod with the class it declares, as the catalog map records it. */
  registerTool: (toolClass: ToolClass, spec: ToolSpec) => Promise<void>
}

/** A call of the core's noun that never ran: the core is missing, or a hook denied the call; its message names the cause and the way out. */
export class UncalledCoreError extends Error {}

/** The engine's answer that it dropped a submitted prompt, which therefore never entered: the one submit failure that proves no entry. */
export class DroppedPromptError extends Error {
  /**
   * Names why the engine dropped the prompt.
   * @param reason - The engine's reason.
   */
  constructor(reason: string) {
    super(`the engine dropped the prompt: ${reason}`)
  }
}
