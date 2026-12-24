import type { ProcessHost } from '../../types'
import type { SessionRole } from '../domain/doubt'
import type { GithubStatus } from '../domain/records'
import { createQueue } from '../lib/queue'
import { moduleState } from '../lib/module-state'
import type { ErrorWindow } from './record-io'
import { createGuardMeasure } from './guard-measure'
import type { GuardStat } from './guard-measure'
import type { HeldLock } from './host-lock'
import type { LayerFault, UnitVerdict } from './section-rows'

/** The last parents refresh: when it ran, each refreshed issue's ancestor chain, nearest first, and why it failed, which leaves no chain to use. */
interface ParentsCache { at: number; chains: ReadonlyMap<number, number[]>; error: string | null }

/** A close sweep notice a tick kept for the coordinator: its id, derived from its unit and text, its unit's issue, null for the sweep itself, and its text. */
export interface KeptNotice { id: string; issue: number | null; text: string }

/** The last GitHub reachability probe the layer ran and when. */
interface ProbeCache { at: number; status: GithubStatus }

/** The main loop's turn as the layer's own hooks saw it: its id, null for one it did not see start, and whether it saw it start. */
export interface LayerTurn { id: string | null; isVouched: boolean }

/**
 * What the delegation layer's hooks share between events for the life of one module load, which a reload of the mod starts over. Every
 * field is a cache, safe to lose on a reload; a fact a reload must keep lives on a record.
 */
interface DelegationMemory {
  /** Cache: the stall this coordinator last reported per unit; the stall records on disk outlive a reload. */
  stallReports: Map<number, string>
  /**
   * The escalation failure notice this coordinator last kept per unit issue: whether it is on the unit's record, sent, and whether the
   * user was told its record write failed, so a failed write is retried and still sent, and a failed clear never sends it again.
   */
  escalationNotices: Map<number, { notice: string; isRecorded: boolean; isSent: boolean; isWarned: boolean }>
  /** Cache: the notice of a sweep outcome that changed nothing, told to this coordinator per unit issue, once per load. */
  escalationTold: Map<number, string>
  /** Cache: the close sweep notices a tick kept for this coordinator, one per unit issue and one for the sweep itself (null). */
  keptSweepNotices: Map<number | null, KeptNotice>
  /** Cache: the ids of the close sweep notices shown, with their unit's issue, so a tick never keeps one again. */
  shownSweepNotices: Map<string, number | null>
  /** The lost signal of the spawn lock this process holds now, null while it holds none. */
  spawnLockLost: AbortSignal | null
  /** The spawn lock this process holds now, null while it holds none. */
  spawnLockHeld: HeldLock | null
  /** Cache: the session's role as the last tool call read it; unknown until read, which counts every call as dangerous. */
  role: SessionRole
  /** Cache: whether the records gate last saw this session as a spawned unit, read when the core does not answer; null until it judged one. */
  gated: { sessionId: string; isSpawned: boolean } | null
  /** Cache: the decisions whose step outcome this module returned to the agent with a pending mark, by URL with the step's id. */
  shownMarks: Map<string, string>
  /** Cache: whether this module read every decision record once for pending marks it did not write. */
  isPendingScanned: boolean
  /** Cache: the state each note about pending marks was last shown in, by what it is about. */
  pendingNotes: Map<string, string>
  /** Cache: the kind of terms each step's entry last showed, by step id. */
  shownTerms: Map<string, string>
  /** Cache: the marked decisions whose Choice this module has not shown yet, by URL with the step's id. */
  unshownMarks: Map<string, string>
  /** Cache: the pane and resume command the unit host last accepted from this session; a reload reports again at its first tick. */
  resumeReported: string | null
  /** Cache: the tick attempts in a row whose resume report failed, for the session they ran in. */
  resumeFailures: { sessionId: string; failures: number } | null
  /** Cache: the last report the unit host refused as an invalid argv, with its cause, so the same one is not sent again. */
  resumeRefused: { report: string; cause: string } | null
  /** Cache: the faults the layer holds, by key, each cleared once the operation it is about succeeds again. */
  faults: Map<string, LayerFault>
  /** Cache: what the last stall sweep made of each unit it could not call sound, by issue; null after one that could not read its scope. */
  verdicts: ReadonlyMap<number, UnitVerdict> | null
  /** Cache: a layer record write failure; seen again after a reload, it opens a new window. */
  recordError: ErrorWindow | null
  /** Cache: each layer guard's check measurements, a diagnostic count. */
  guards: Map<string, GuardStat>
  /** Cache: the calls the layer's guards passed on, by event and by guard and tool use id, which their `.catch` reads. */
  passed: { events: WeakSet<object>; ids: Set<string> }
  /** Cache: the permission mode the engine last reported to the layer's hooks; null before any report. */
  permissionMode: string | null
  /** The main loop's turn as the layer's turn start and turn end saw it; null between turns. */
  turn: LayerTurn | null
  /** Cache: the issue parents read from GitHub at the layer's session start and tick; null before the first refresh. */
  parents: ParentsCache | null
  /** Cache: the layer's last GitHub reachability probe. */
  probe: ProbeCache | null
  /** Cache: this load's process identity, once the layer stamped it on its host record; a reload stamps it again at its first hook. */
  host: ProcessHost | null
  /** Cache: whether this load has stamped its host record once, so only the first layer hook of a load stamps it. */
  isHostStamped: boolean
  /** Cache: the carry-over this load saw rebound, as `<session>:<carried from>`; a reload checks it once more. */
  rebound: string | null
  /**
   * Cache: the carry-over this load saw left only to third sessions' spawn records, as `<session>:<carried from>`, with its wording and
   * who said it already, the log and the intake each once; a reload says it once more.
   */
  foreign: { key: string; text: string; said: ('log' | 'intake')[] } | null
}

/** The layer's shared in-memory state; a reload evaluates the module again, so it starts over. */
export const delegationMemory: DelegationMemory = moduleState(createDelegationMemory)

/** The layer's own guard measure, over its own measurements and passed calls, apart from the core's. */
export const { measureGuard, guardCatch, describeGuardChecks } = createGuardMeasure(() => ({ guards: delegationMemory.guards, passed: delegationMemory.passed }))

/** The queue the layer's record read-modify-writes take turns in; each module load has its own. */
const recordLock = moduleState(() => ({ run: createQueue() }))

/**
 * Runs the layer's record read-modify-writes one at a time: its records are written whole, so parallel tool calls take turns here.
 * @param work - The read-modify-write to run.
 * @returns What `work` resolves to; its failure reaches the caller.
 */
export function withLayerLock<T>(work: () => Promise<T>): Promise<T> {
  return recordLock.run(work)
}

/**
 * Builds the memory a fresh evaluation of the module starts with.
 * @returns The memory.
 */
function createDelegationMemory(): DelegationMemory {
  return {
    stallReports: new Map(),
    escalationNotices: new Map(),
    escalationTold: new Map(),
    keptSweepNotices: new Map(),
    shownSweepNotices: new Map(),
    spawnLockLost: null,
    spawnLockHeld: null,
    role: 'unknown',
    gated: null,
    shownMarks: new Map(),
    isPendingScanned: false,
    pendingNotes: new Map(),
    shownTerms: new Map(),
    unshownMarks: new Map(),
    resumeReported: null,
    resumeFailures: null,
    resumeRefused: null,
    faults: new Map(),
    verdicts: new Map(),
    recordError: null,
    guards: new Map(),
    passed: { events: new WeakSet(), ids: new Set() },
    permissionMode: null,
    turn: null,
    parents: null,
    probe: null,
    host: null,
    isHostStamped: false,
    rebound: null,
    foreign: null,
  }
}
