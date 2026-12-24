import type { ClosingFacts } from './hierarchy-hold'
import { createQueue } from '../lib/queue'
import type { CommitCheck, Comparison, PullRequestCandidate, RequiredChecks } from '../lib/github'
import type { Result } from '../lib/result'
import type { PullRequest } from '../domain/records'
import type { GithubStatus } from '../domain/records'
import type { Identity, RunView } from '../../types'
import { sameIdentity } from '../domain/records'
import type { EnginePort } from './engine-port'
import { moduleState } from '../lib/module-state'
import type { FaultEntry } from './faults'
import type { GuardStat } from './guard-measure'
import type { ErrorWindow } from './record-io'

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

/** The session version the Flow pane's view was built from, for the chat it belongs to. */
interface PaintedVersion { sessionId: string; version: number }

/**
 * What the hooks share between events for the life of one module load, which a reload of the mod starts over. Every field is a cache,
 * safe to lose on a reload, and says why; a fact a reload must keep is process state and lives in the host-held atom (process-state.ts).
 */
interface SessionMemory {
  /** Cache: a sidebar report failure seen again after a reload opens a new window. */
  herdrError: ErrorWindow | null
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
  /** Cache: the hooks modules the engine nests outside this one, outermost first; every load refreshes it. Null after a refresh that did not list
   * this mod, which leaves the order unknown. */
  modulesAhead: readonly string[] | null
  /** This load's Verify call per session, from its join to the queue until it ends, which shows Verify current while it waits or runs; a call across a reload is claimed by no load, and the records decide. */
  verifyCalls: Map<string, VerifyCall>
  /** The config blob this load saw a Verify call refused for, unapproved, so the wait it began shows even when its process state write failed; null before any. */
  verifyAskedBlob: string | null
  /** Cache: the faults this load holds, by key, each cleared once the operation it is about succeeds again; fault-registry.ts owns them, and a new module learns them again. */
  faults: Map<string, FaultEntry>
  /** Cache: the Edit, Write and NotebookEdit calls running now, which the view reads as already changed; a reload never lands inside a tool call, so it is 0 there. */
  pendingWrites: number
  /** Cache: each guard's check measurements, a diagnostic count. */
  guards: Map<string, GuardStat>
  /** The ids of the producing issue creates this load runs now, each naming the claim it owns; a reload never lands inside a tool call, so a claim no call here owns is no longer in flight. */
  claimCalls: Set<string>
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
    modulesAhead: [],
    verifyCalls: new Map(),
    verifyAskedBlob: null,
    faults: new Map(),
    pendingWrites: 0,
    guards: new Map(),
    claimCalls: new Set(),
  }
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
