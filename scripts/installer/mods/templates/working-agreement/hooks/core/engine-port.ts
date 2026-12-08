import type { PromptFilled, RenderSurface, SessionContextUsage, SessionSendResult, HookStream, PluginState, ProcessSpawnChunk, ProcessSpawnRequest, ProcessSpawnResult } from 'claude-code'
import type { FlowView, MergeCopy, ProcessState, ProgressSnapshot, RunView } from '../../types'
import type { FilePort } from '../lib/files'
import type { ProcessPort } from '../lib/process'
import type { SessionRecord } from '../domain/records'
import type { Read } from '../lib/read'

/** The engine clock a timeout waits on; the signal ends the wait once the call has settled. */
interface ClockPort { sleep: (durationMs: number, signal: AbortSignal) => Promise<void> }

interface HerdrEnv { environment: string | undefined; paneId: string | undefined; socketPath: string | undefined }

interface StreamingProcesses extends ProcessPort { spawn: (request: ProcessSpawnRequest) => HookStream<ProcessSpawnChunk, ProcessSpawnResult> }
/** A versioned authoritative session value. */
interface SessionSnapshot { value: SessionRecord | undefined; version: number }
/** The content currently drawn inside the persistent Flow pane. */
export type PaneView = PluginState['working-agreement']['paneView']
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
  /** The directory the environment names for temporary files, `$TMPDIR` else `/tmp`; absent on a port that reads no environment. */
  readTempDir?: () => Promise<string>
  readPluginRoot: () => Promise<string>
  readSessionId: () => Promise<string>
  readContext: () => Promise<SessionContextUsage>
  /** When the session began, in clock milliseconds: its first launch, kept across a reload and a resume, restarted by `/clear`. */
  readSessionStart: () => Promise<number>
  /** The model the engine's `/config` Model row holds, as `--model` takes it; null while the row reads as the default or is absent. */
  readModel: () => Promise<string | null>
  /** Whether the user's human-only `/flow` commands may arrive through Remote Control, read live; null when the read fails. */
  readAllowRemoteCommands: () => Promise<boolean | null>
  readView: () => Promise<FlowView | null>
  /** Publishes a view; the stored envelope keeps its number, which no reader compares. */
  writeView: (view: FlowView | null) => Promise<void>
  /** Changes the view published now, inside the write that replaces it, so a change made after an await never brings back an older view. */
  patchView: (change: (view: FlowView) => FlowView) => Promise<void>
  /** The run the pane shows live, kept apart from the view so its once-a-second writes never rewrite the view. */
  readLiveRun: () => Promise<RunView | null>
  writeLiveRun: (run: RunView | null) => Promise<void>
  readPaneView: () => Promise<PaneView>
  writePaneView: (view: PaneView) => Promise<void>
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
  /** Proposes a prompt box suggestion; resolves whether the engine showed it. */
  suggestPrompt: (text: string) => Promise<boolean>
  /** The draft the prompt box holds now. */
  readPrompt: () => Promise<string>
  /** Appends a text to the prompt box, never replacing what it holds; resolves to the engine's answer, a throw included. */
  fillPrompt: (text: string) => Promise<BoxFill>
  /** Registers `/flow` and the mod's tools, whose specs the entry file holds. */
  registerSurface: () => Promise<void>
}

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
