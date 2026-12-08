import type { ClosingFacts } from './hierarchy-hold'
import { createQueue } from '../lib/queue'
import type { CommitCheck, Comparison, PullRequestCandidate, RequiredChecks } from '../lib/github'
import type { Result } from '../lib/result'
import type { PullRequest } from '../domain/records'
import type { GithubStatus } from '../domain/records'
import type { Identity, RunView } from '../../types'
import { sameIdentity } from '../domain/records'
import type { EnginePort } from './engine-port'
import type { HeldLock } from './host-lock'
import { moduleState } from '../lib/module-state'
import type { SessionRole } from '../domain/doubt'
import type { FaultEntry } from './fault-registry'

/**
 * Describes repeated failures from the first observation through the latest attempt.
 */
export interface ErrorWindow { error: string; firstSeen: number; lastSeen: number; failures: number }

/** One guard's checks this session: how many ran, the most of the hook budget one used, and how many timed out or were recovered by the retry. */
export interface GuardStat { runs: number; maxUsedMs: number; timeouts: number; recovered: number }

/** The last GitHub reachability probe and when it ran. */
interface GithubCache { at: number; status: GithubStatus }

/** A reachability probe, in flight or settled, and when it started: a forced read within a second reuses it. */
interface GithubProbeRun { at: number; status: Promise<GithubStatus> }

/** A refreshable GitHub response, including read failures. */
interface Cached<T> { at: number; result: Result<T> }

/** Holds this chat's display for one declared unit generation. */
interface RunDisplay {
  identity: Identity
  generation: string | undefined
  live: RunView | null
  published: RunView
  last: RunView | null
  /** The slice base a Verify run started on, which only judges whether the run still holds the slice; null for any other run. */
  base: string | null
}

/** This load's Verify call of a unit from its join to the queue until it ends: the exact ticket id the queue lists it by, and what it verifies. */
interface VerifyCall { id: string; identity: Identity; generation: string | undefined; tree: string; base: string | null }

/** A merged PR that concluded a unit's lifetime, with the child slice end it was found on, null for any other unit. */
interface Conclusion { pullRequest: PullRequest; end: string | null }

/** A close sweep notice a tick kept for the coordinator: its id, derived from its unit and text, its unit's issue, null for the sweep itself, and its text. */
export interface KeptNotice { id: string; issue: number | null; text: string }

/** The session version the Flow pane's view was built from, for the chat it belongs to. */
interface PaintedVersion { sessionId: string; version: number }

/**
 * What the hooks share between events for the life of one module load, which a reload of the mod starts over. Every field is a cache,
 * safe to lose on a reload, and says why; a fact a reload must keep is process state and lives in the host-held atom (process-state.ts).
 */
interface SessionMemory {
  /** Cache: a herdr failure seen again after a reload opens a new window. */
  herdrError: ErrorWindow | null
  /** Cache: a failed herdr worktree creation, after which Claude Code made a git worktree outside the volume; the next creation reports it again. */
  worktreeError: ErrorWindow | null
  /** Cache: a record write failure seen again after a reload opens a new window. */
  recordError: ErrorWindow | null
  /** Cache: a transition log failure seen again after a reload opens a new window. */
  logError: ErrorWindow | null
  /** Cache: the next status read probes GitHub again. */
  githubCache: GithubCache | null
  /** Cache: a probe in flight belongs to the module that started it. */
  githubProbe: GithubProbeRun | null
  /** Cache: the next successful GitHub read sets it again. */
  githubLastOk: number | null
  /** Cache: the next failing GitHub read sets it again. */
  githubError: string | null
  /** Cache: how many failed GitHub calls this module repeated, a diagnostic count. */
  githubRetries: number
  /** Cache: when the issues were last read, which throttles unforced syncs; a reload syncs once more. */
  issuesCheckedAt: number
  /** Cache: numbers each issue read as it starts, so an older attempt never overwrites a newer one; attempts belong to the module that made them. */
  issuesAttempt: number
  /** Cache: the attempt whose outcome the session record and the failure below hold. */
  issuesAppliedAttempt: number
  /** Cache: when every declared issue was last read in full, null before any such read since the module loaded. */
  issuesReadAt: number | null
  /** Cache: why the latest issue sync failed; the next sync sets it again. */
  issuesError: string | null
  /** Cache: GitHub answers, read again on a miss. */
  candidates: Map<string, Cached<PullRequestCandidate[]>>
  /** Cache: GitHub answers, read again on a miss. */
  checks: Map<string, Cached<CommitCheck[]>>
  /** Cache: GitHub answers, read again on a miss. */
  rules: Map<string, Cached<RequiredChecks>>
  /** Cache: the state of each issue of a child whose slice end is unknown, read again on a miss. */
  issueStates: Map<number, Cached<string>>
  /** Cache: git comparisons, computed again on a miss. */
  comparisons: Map<string, Comparison>
  /** Cache: concluded lifetimes, found again on a miss. */
  concluded: Map<string, Conclusion>
  /** Cache: the hierarchy hold last read for each unit branch, empty for none, which a cache-only observation shows instead of reading GitHub. */
  hierarchyHolds: Map<string, string>
  /** Cache: the closing facts last read for each unit branch's PR into the default branch, which a cache-only observation reuses. */
  closingFacts: Map<string, Result<ClosingFacts>>
  /** Cache: the run display, rebuilt from the run records; a run in flight at a reload is the old module's, since a reload never lands inside a tool call. */
  runViews: Map<string, RunDisplay>
  /** Cache: an observation of an older session never repaints over a view built from a newer one; the next paint sets it again. */
  painted: PaintedVersion | null
  /** Cache: the command the engine last showed as the prompt suggestion; at worst it is suggested once more. */
  shownSuggestion: string | null
  /** Cache: the hooks modules the engine nests outside this one, outermost first; every load refreshes it. Null after a refresh that did not list
   * this mod, which leaves the order unknown. */
  modulesAhead: readonly string[] | null
  /** Cache: the permission mode the engine last reported, which it reports again with its next event; null before any report. */
  permissionMode: string | null
  /** This load's Verify call per session, from its join to the queue until it ends, which shows Verify current while it waits or runs; a call across a reload is claimed by no load, and the records decide. */
  verifyCalls: Map<string, VerifyCall>
  /** The config blob this load saw a Verify call refused for, unapproved, so the wait it began shows even when its process state write failed; null before any. */
  verifyAskedBlob: string | null
  /** Cache: the faults this load holds, by key, each cleared once the operation it is about succeeds again; fault-registry.ts owns them, and a new module learns them again. */
  faults: Map<string, FaultEntry>
  /** Cache: the Edit, Write and NotebookEdit calls running now, which the view reads as already changed; a reload never lands inside a tool call, so it is 0 there. */
  pendingWrites: number
  /** Cache: the stall this coordinator last reported per unit; the stall records on disk outlive a reload. */
  stallReports: Map<number, string>
  /**
   * The escalation failure notice this coordinator last kept per unit issue: whether it is on the unit's record, sent, and whether the
   * user was told its record write failed, so a failed write is retried and still sent, and a failed clear never sends it again.
   */
  escalationNotices: Map<number, { notice: string; isRecorded: boolean; isSent: boolean; isWarned: boolean }>
  /**
   * Cache: the notice of a sweep outcome that changed nothing, told to this coordinator per unit issue; held in memory only, never on a
   * record, so each one is told once per load, and dropped once a sweep tells that unit nothing, so a recurrence is told again.
   */
  escalationTold: Map<number, string>
  /**
   * Cache: the close sweep notices a tick kept for this coordinator, one per unit issue and one for the sweep itself (null), until a prompt
   * or a mail injection shows them or a later sweep proves them gone; a reload loses them, and the sweep repeats them while their cause holds.
   */
  keptSweepNotices: Map<number | null, KeptNotice>
  /** Cache: the ids of the close sweep notices shown, with their unit's issue, so a tick never keeps one again until a later sweep reports that unit without it; a reload forgets them. */
  shownSweepNotices: Map<string, number | null>
  /** The lost signal of the spawn lock this process holds now, null while it holds none, so a starting check knows a hold its process lost. */
  spawnLockLost: AbortSignal | null
  /** The spawn lock this process holds now, null while it holds none, whose rename lands each spawn record write only while it is held. */
  spawnLockHeld: HeldLock | null
  /** Cache: the unit issues herdr showed blocked at this coordinator's last tick; a reload waits one tick more before counting one. */
  blockedUnits: Set<number>
  /** Cache: each guard's check measurements, a diagnostic count. */
  guards: Map<string, GuardStat>
  /** Cache: the session's role as the last tool call read it, which a check that cannot answer classifies the call by; unknown until read, which counts every call as dangerous. */
  role: SessionRole
  /** Cache: the decisions whose step outcome this module returned to the agent with a pending mark, by URL with the step's id, until a later injection point clears the mark; a reload leaves the mark on disk, so the new module shows that outcome again. */
  shownMarks: Map<string, string>
  /** Cache: whether this module read every decision record once for pending marks it did not write, so a later injection point reads none again; a reload scans once more. */
  isPendingScanned: boolean
  /** Cache: the state each note about pending marks was last shown in, by what it is about, so a failure that persists is named once; a reload names it once more. */
  pendingNotes: Map<string, string>
  /** Cache: the kind of terms each step's entry last showed, by step id, so a Choice or a note on it is shown once per state, at prompts too; a reload shows it once more. */
  shownTerms: Map<string, string>
  /** Cache: the marked decisions whose Choice this module has not shown yet, by URL with the step's id: read again at each injection point until it is; a reload finds them again in its scan. */
  unshownMarks: Map<string, string>
  /** The ids of the producing issue creates this load runs now, each naming the claim it owns; a reload never lands inside a tool call, so a claim no call here owns is no longer in flight. */
  claimCalls: Set<string>
  /** The sessions whose unit name repair runs now, so the handoff's call and a tick never run it at once; a reload never lands inside one. */
  unitNameRepairs: Set<string>
  /** Cache: the tick attempts in a row whose unit name repair failed, for the session they ran in; a reload counts from zero again. */
  unitNameFailures: { sessionId: string; failures: number } | null
}

/** The hooks' shared in-memory state; a reload evaluates the module again, so it starts over. */
export const sessionMemory: SessionMemory = moduleState(createSessionMemory)

/** The queue record read-modify-writes take turns in; each module load has its own. */
const recordLock = moduleState(() => ({ run: createQueue() }))

/**
 * Runs record read-modify-writes one at a time: session and unit records are written whole, so parallel tool calls take turns here.
 *
 * @param work - The read-modify-write to run.
 * @returns What `work` resolves to; its failure reaches the caller.
 */
export function withRecordLock<T>(work: () => Promise<T>): Promise<T> {
  return recordLock.run(work)
}

/**
 * Builds the memory a fresh evaluation of the module starts with.
 * @returns The memory.
 */
function createSessionMemory(): SessionMemory {
  return {
    herdrError: null,
    worktreeError: null,
    recordError: null,
    logError: null,
    githubCache: null,
    githubProbe: null,
    githubLastOk: null,
    githubError: null,
    githubRetries: 0,
    issuesCheckedAt: 0,
    issuesAttempt: 0,
    issuesAppliedAttempt: 0,
    issuesReadAt: null,
    issuesError: null,
    candidates: new Map(),
    checks: new Map(),
    rules: new Map(),
    issueStates: new Map(),
    comparisons: new Map(),
    concluded: new Map(),
    hierarchyHolds: new Map(),
    closingFacts: new Map(),
    runViews: new Map(),
    painted: null,
    shownSuggestion: null,
    modulesAhead: [],
    permissionMode: null,
    verifyCalls: new Map(),
    verifyAskedBlob: null,
    faults: new Map(),
    pendingWrites: 0,
    stallReports: new Map(),
    escalationNotices: new Map(),
    escalationTold: new Map(),
    keptSweepNotices: new Map(),
    shownSweepNotices: new Map(),
    spawnLockLost: null,
    spawnLockHeld: null,
    blockedUnits: new Set(),
    guards: new Map(),
    role: 'unknown',
    shownMarks: new Map(),
    isPendingScanned: false,
    pendingNotes: new Map(),
    shownTerms: new Map(),
    unshownMarks: new Map(),
    claimCalls: new Set(),
    unitNameRepairs: new Set(),
    unitNameFailures: null,
  }
}

/**
 * Retains the first failure time while recording the latest failure and attempt count.
 * @param previous - The current error window, if any.
 * @param error - The latest failure message.
 * @param now - The failure time.
 * @returns The replacement error window.
 */
export function holdError(previous: ErrorWindow | null, error: string, now: number): ErrorWindow {
  return { error, firstSeen: previous?.firstSeen ?? now, lastSeen: now, failures: (previous?.failures ?? 0) + 1 }
}

/**
 * Reads this chat's run display only for the declared unit and generation.
 * @param port - The engine calls.
 * @param identity - The declared unit, if any.
 * @param generation - The unit's declared lifetime.
 * @returns The matching display, or null when it belongs to another unit or lifetime.
 */
export async function readRunDisplay(port: EnginePort, identity: Identity | null | undefined, generation: string | undefined): Promise<RunDisplay | null> {
  const memory = sessionMemory.runViews.get(await port.readSessionId())
  return memory && identity && sameIdentity(memory.identity, identity) && memory.generation === generation ? memory : null
}

/**
 * Reads this chat's run display for the declared unit while its generation cannot be read, as when the common directory holding the
 * declaration is unreadable.
 * @param port - The engine calls.
 * @param identity - The declared unit, if any.
 * @returns The display this chat holds for the unit, or null when it belongs to another unit.
 */
export async function readUnrecordedRunDisplay(port: EnginePort, identity: Identity | null | undefined): Promise<RunDisplay | null> {
  const memory = sessionMemory.runViews.get(await port.readSessionId())
  // why: the generation lives in an unread record, and hiding a running command would clear its live display, so the unit alone places it.
  return memory && identity && sameIdentity(memory.identity, identity) ? memory : null
}

/**
 * Tells whether a run display's last run is a Verify run that changed the tree and so left no record.
 * @param display - The chat's run display for the unit, if any.
 * @returns Whether the last Verify run changed the tree.
 */
export const isTreeChangedRun = (display: RunDisplay | null): boolean => display?.last?.kind === 'Verify' && display.last.status === 'tree changed'

/**
 * Tells whether this chat's last Verify run of the unit changed the tree and so left no record.
 * @param port - The engine calls.
 * @param identity - The declared unit, if any.
 * @param generation - The unit's declared lifetime.
 * @returns Whether the last Verify run changed the tree.
 */
export async function readIsTreeChanged(port: EnginePort, identity: Identity | null | undefined, generation: string | undefined): Promise<boolean> {
  return isTreeChangedRun(await readRunDisplay(port, identity, generation))
}
