import { withPendingWrite, withStates } from '../domain/step-states'
import { buildView, handoffNotes, inboxRow, scopeRows as describeScopeRows } from '../ui/view-model'
import { bestEffort, logFailure } from './best-effort'
import { recoverClaim } from './produced'
import { describeNoDelegation, describeUnreadableScope, listHeldIssues } from '../domain/delegation'
import { readOwnScopeRecord } from './delegation'
import { readLiveness } from './delegation-liveness'
import { lookUpDelegation, recordedParents } from './delegation-coverage'
import { logSteps } from './flow-log'
import type { EnginePort } from './engine-port'
import type { ViewReads } from './call-reads'
import { createReadPort } from './read-port'
import { describeViolation } from '../domain/violations'
import { readDismissals } from './violation-store'
import { clearIssuesFailure, isGithubCacheMiss, readGithubFailure, readGithubStatus, syncIssues } from './github-sync'
import { locatePosition } from './position'
import { isTurnRunning } from './turn-evidence'
import { readProcessState } from './process-state'
import { readVersionedSession } from './session-records'
import { describeRepositoryRow, readCommonDir } from './record-paths'
import { readRepositoryRoot } from './repository'
import { readRepositoryConfig } from './verify-config'
import { facts } from '../domain/facts'
import { reportHerdr } from './herdr'
import { isTreeChangedRun, readRunDisplay, readUnrecordedRunDisplay, sessionMemory } from './session-memory'
import { isCoordinatorSession } from '../domain/coordinator'
import { countInbox } from './user-inbox'
import { countDeadLetters } from './mail-retry'
import { toFlowRow } from '../domain/rows'
import type { Session } from '../domain/records'
import { createEmptySession } from '../domain/records'
import type { Position } from '../domain/step-states'
import type { FlowRow, FlowView } from '../../types'
import { moduleState } from '../lib/module-state'
import { createQueue } from '../lib/queue'
import { formatErrorLine, settle } from '../lib/result'
import type { Judgement, Read, ReadFailure } from '../lib/read'
import { describeReadFailure } from '../domain/read-direction'
import { describeFaultRows } from './fault-registry'

/** Settles every caller coalesced into one queued read once that read has run. */
interface Settler { promise: Promise<void>; resolve: () => void; reject: (error: unknown) => void }
interface RefreshRequest { port: EnginePort; full: boolean; forceGithub: boolean; generation: number; causes: string[]; isGithubCacheOnly: boolean; settler: Settler }
/** How one observation runs; every flag defaults to false. */
interface RefreshOptions {
  /** Fresh cached GitHub facts are preferred. */
  isQuiet?: boolean
  /** The caller has just synced the PRs and issues: both syncs, which take the lock that `declare` holds, are skipped. */
  isSynced?: boolean
  /** A signal bypasses the issue cache age. */
  isForced?: boolean
  /** The unit judgement bypasses cached GitHub facts. */
  forceGithub?: boolean
  /** The forced-read generation that may publish this observation. */
  generation?: number
  /** The signals this observation answers, for the transition log; the port's own cause when omitted. */
  causes?: string[]
  /** No GitHub fact is read: one the cache lacks repaints the last observation and waits for the next full read. */
  isGithubCacheOnly?: boolean
  /** What the calling tool call already read, which the observation takes instead of reading again. */
  reads?: ViewReads
}
interface RefreshQueue { running: Promise<void> | null; queued: RefreshRequest | null; forcedGeneration: number }
/** What one observation read, and how to draw it with the in-flight writes and turn as they stand when it paints. */
interface Observation {
  session: Session
  version: number
  /** Builds the position and view the pane and the sidebar both draw. */
  compose: (previous: FlowView | null) => { position: Position | null; view: FlowView | null }
  dismissed: Set<string>
  isTreeChanged: boolean
  /** Whether this chat's unit had a run in flight. */
  isRunLive: boolean
  /** The order its refresh started in, which ranks a failed refresh against the views painted. */
  started: number
  /** Whether the unit is delegated or the coordinator delegates, which an unread lookup leaves unreadable, never no. */
  delegated: Judgement
}
/** A failed refresh newer than every view painted: the Flow row that marks the view stale, and the order that refresh started in. */
interface Stale { text: string; started: number }
/**
 * The last observation painted, which a call start repaints while a read is in flight, the refreshes started, the latest start of an
 * observation painted, and the stale mark of a newer failed refresh.
 */
interface Painter { last: Observation | null; started: number; painted: number; stale: Stale | null }
const refreshQueue = moduleState((): RefreshQueue => ({ running: null, queued: null, forcedGeneration: 0 }))
const painter = moduleState((): Painter => ({ last: null, started: 0, painted: 0, stale: null }))
// why: paints run one at a time, so the pane and the herdr report come from one position and a failed paint never stops the next.
const paintQueue = moduleState(() => ({ run: createQueue() }))

/**
 * Coalesces signals into one active read and at most one queued read, upgrading local reads to full reads.
 * @param port - The engine calls.
 * @param full - Whether GitHub may also be refreshed.
 * @param forceGithub - Whether a fresh GitHub read must run after any active observation.
 * @returns Once the active and coalesced reads finish.
 */
export function reread(port: EnginePort, full: boolean, forceGithub = false): Promise<void> {
  const own = enqueue(port, full, forceGithub, false)
  own.catch(() => undefined)
  return refreshQueue.running ?? own
}

/**
 * Refreshes the view at a tool call's start without waiting on any read in flight and without reading GitHub: with a
 * read running, the last observation is repainted with the in-flight writes applied and a local read is queued behind it, unawaited.
 * @param port - The engine calls.
 * @returns Once the view shows the call's start.
 */
export async function rereadAtCallStart(port: EnginePort): Promise<void> {
  if (!refreshQueue.running) return enqueue(port, false, false, true)
  void reread(port, false).catch(() => undefined)
  await repaint(port, [port.cause])
}

/**
 * Queues a read, coalesced with the one already queued.
 * @param port - The engine calls.
 * @param full - Whether GitHub may also be refreshed.
 * @param forceGithub - Whether a fresh GitHub read must run after any active observation.
 * @param isGithubCacheOnly - Whether the read must answer from cached GitHub facts alone; coalesced, it stays so only if every signal asks it.
 * @returns Once the read this signal joined has run, without waiting on reads queued after it.
 */
function enqueue(port: EnginePort, full: boolean, forceGithub: boolean, isGithubCacheOnly: boolean): Promise<void> {
  if (forceGithub) refreshQueue.forcedGeneration += 1
  const queued = refreshQueue.queued
  refreshQueue.queued = {
    port,
    full: full || (queued?.full ?? false),
    forceGithub: forceGithub || (queued?.forceGithub ?? false),
    generation: refreshQueue.forcedGeneration,
    causes: [...new Set([...queued?.causes ?? [], port.cause])],
    isGithubCacheOnly: isGithubCacheOnly && !full && (queued?.isGithubCacheOnly ?? true),
    settler: queued?.settler ?? createSettler(),
  }
  const { promise } = refreshQueue.queued.settler
  if (!refreshQueue.running) {
    const running = drain()
    running.catch(() => undefined)
    refreshQueue.running = running
  }
  return promise
}

/**
 * Creates a settler.
 * @returns A pending promise with its resolve and reject.
 */
function createSettler(): Settler {
  const handlers: { resolve?: () => void; reject?: (error: unknown) => void } = {}
  const promise = new Promise<void>((resolve, reject) => Object.assign(handlers, { resolve, reject }))
  return { promise, resolve: () => handlers.resolve?.(), reject: error => handlers.reject?.(error) }
}

/**
 * Runs queued reads one at a time until none is left, settling each read's callers once it has run.
 * @returns Once the queue is empty.
 */
async function drain(): Promise<void> {
  const errors: unknown[] = []
  try {
    while (refreshQueue.queued) {
      const request = refreshQueue.queued
      refreshQueue.queued = null
      try {
        await refreshView(request.port, { isQuiet: !request.full, isForced: true, forceGithub: request.forceGithub, generation: request.generation, causes: request.causes, isGithubCacheOnly: request.isGithubCacheOnly })
        request.settler.resolve()
      } catch (error) {
        errors.push(error)
        request.settler.reject(error)
      }
    }
    if (errors.length) throw errors[0]
  } finally { refreshQueue.running = null }
}

/**
 * Repaints the last observation, with no read of git or GitHub.
 * @param engine - The engine calls.
 * @param causes - The signals the repaint answers.
 * @returns Once painted, or at once before any observation has painted.
 */
async function repaint(engine: EnginePort, causes: string[]): Promise<void> {
  // why: the last observation is taken once the paints before it ran, so a repaint never puts back one a newer paint replaced while it waited.
  await paint(createReadPort(engine), () => painter.last, causes)
}

/**
 * Paints an observation after any paint in progress, so the pane and the herdr report come from one position and reports never overlap.
 * @param port - The engine calls.
 * @param pick - Gives the observation to draw once the paints before it ran, or null for none.
 * @param causes - The signals it answers.
 * @returns Whether it was painted, false when skipped as there is none or the pane already shows a newer state.
 */
function paint(port: EnginePort, pick: () => Observation | null, causes: string[]): Promise<boolean> {
  return paintQueue.run(async () => {
    const observation = pick()
    if (!observation) return false
    const { session, version } = observation
    if (await isOutdated(port, session.sessionId, version)) return false
    sessionMemory.painted = { sessionId: session.sessionId, version }
    painter.last = observation
    painter.painted = Math.max(painter.painted, observation.started)
    if (painter.stale && observation.started > painter.stale.started) painter.stale = null
    const previous = await port.readView()
    const composed = observation.compose(previous)
    const { position } = composed
    const stale = painter.stale ? [toFlowRow({ kind: 'view-stale', value: painter.stale.text })] : []
    const view = composed.view && stale.length ? { ...composed.view, notes: [...stale, ...composed.view.notes] } : composed.view
    if (position && view) logSteps(port, session, view.steps, position.slice, causes)
    if (JSON.stringify(previous) !== JSON.stringify(view)) await port.writeView(view)
    await clearStaleRun(port, observation.isRunLive)
    await reportHerdr(port, session, position, observation.dismissed, observation.isTreeChanged, observation.delegated)
    // why: a delegated unit's approval comes from its coordinator's approve_unit, so a command typed in its own box is never the way, nor while the delegation is unread.
    await suggestCommand(port, observation.delegated.kind === 'no' ? position?.current?.command : undefined)
    return true
  })
}

/**
 * Offers the command the current step waits on as the prompt box's suggestion, once per state change; a failure never breaks the refresh.
 * @param port - The engine calls.
 * @param command - The command the current step waits on, if any.
 * @returns Once the suggestion is offered or skipped.
 */
async function suggestCommand(port: EnginePort, command: string | undefined): Promise<void> {
  if (!command) {
    sessionMemory.shownSuggestion = null
    return
  }
  if (command === sessionMemory.shownSuggestion) return
  const isShown = await bestEffort(port, 'prompt suggestion', () => port.suggestPrompt(command), false)
  if (isShown) sessionMemory.shownSuggestion = command
}

/**
 * Tells whether the pane already shows a newer state than this observation read: a newer version of
 * the same chat's session, or any state of the chat a `/clear` started after the read.
 * @param port - The engine calls.
 * @param sessionId - The chat whose session was read.
 * @param version - The session version the observation was built from.
 * @returns Whether painting the observation would put an older state back on screen.
 */
async function isOutdated(port: EnginePort, sessionId: string, version: number): Promise<boolean> {
  const painted = sessionMemory.painted
  return await port.readSessionId() !== sessionId || (painted?.sessionId === sessionId && painted.version > version)
}

/**
 * Drops a live run that no run of this module still paints, such as one a reload interrupted.
 * @param port - The engine calls.
 * @param isLive - Whether this chat's unit has a run in flight.
 * @returns Once the stale run is cleared or kept.
 */
async function clearStaleRun(port: EnginePort, isLive: boolean): Promise<void> {
  if (!isLive && await port.readLiveRun()) await port.writeLiveRun(null)
}

/**
 * Rebuilds the Flow pane's view from the stored session, writing it only when it changed. A cache-only observation that
 * needs a GitHub fact its cache lacks repaints the last observation and leaves the fact to the next full read.
 *
 * @param engine - The engine calls.
 * @param options - How the observation runs.
 * @returns Once the pane and herdr reflect the observation.
 */
export async function refreshView(engine: EnginePort, options: RefreshOptions = {}): Promise<void> {
  // why: a pane refresh never changes a call's outcome, so a paint that throws after the caller's effect is logged, never rethrown.
  await drawRefresh(engine, options).catch((error: unknown) => { engine.logDebug(`working-agreement: the pane paint failed: ${formatErrorLine(error)}`) })
}

/**
 * Observes and paints one refresh, rejecting when a paint or repaint throws.
 * @param engine - The engine calls.
 * @param options - How the observation runs.
 * @returns Once the pane and herdr reflect the observation.
 */
async function drawRefresh(engine: EnginePort, options: RefreshOptions): Promise<void> {
  const { isGithubCacheOnly = false, generation, causes = [engine.cause] } = options
  const port = createReadPort(engine, isGithubCacheOnly)
  painter.started += 1
  const started = painter.started
  // read site: pane-view.refreshView
  const read = await observe(port, { ...options, causes }).then((value): Read<Observation> => ({ kind: 'found', value: { ...value, started } }),
    (error: unknown): Read<Observation> => isGithubCacheMiss(error) ? { kind: 'absent' }
      : { kind: 'unreadable', failure: { what: 'the pane state', error: formatErrorLine(error), check: '/flow status' } })
  if (read.kind === 'absent') return repaint(engine, causes)
  if (generation !== undefined && generation !== refreshQueue.forcedGeneration) return
  if (read.kind === 'unreadable') return markStale(engine, started, read.failure, causes)
  const observation = read.value
  // why: a paint reads the attempts and the holds and never moves or deletes them, so a reload or a skipped paint loses nothing; a notice or a start failure counts as shown only once a render of the Flow view drew it.
  await paint(port, () => observation, causes)
}

/**
 * Keeps the last view on screen, marked stale, after a refresh that could not read: an older refresh than the newest view painted marks nothing.
 * @param engine - The engine calls.
 * @param started - The order the failed refresh started in.
 * @param failure - Why it could not read.
 * @param causes - The signals it answers.
 * @returns Once the mark is painted, or at once when it is older than the view.
 */
async function markStale(engine: EnginePort, started: number, failure: ReadFailure, causes: string[]): Promise<void> {
  engine.logDebug(`working-agreement: the pane refresh failed (${describeReadFailure(failure)}); the last good state stays, marked stale`)
  if (started < painter.painted || (painter.stale?.started ?? 0) > started) return
  painter.stale = { text: `unreadable · ${describeReadFailure(failure)}; it shows the last good state and retries at the next refresh`, started }
  await repaint(engine, causes)
  await paintStaleAlone(createReadPort(engine), started)
}

/**
 * Shows the stale mark when this load has painted no observation, on the view an earlier load left or on an empty one, so a first
 * refresh that fails is never an empty pane; a paint since then, or a newer mark, leaves it to that paint.
 * @param port - The engine calls.
 * @param started - The order the failed refresh started in.
 * @returns Once the mark is written, or at once when an observation was painted.
 */
function paintStaleAlone(port: EnginePort, started: number): Promise<void> {
  return paintQueue.run(async () => {
    if (painter.last || painter.stale?.started !== started) return
    const row = toFlowRow({ kind: 'view-stale', value: painter.stale.text })
    const previous = await port.readView()
    await port.writeView(previous ? { ...previous, notes: [row, ...previous.notes.filter(note => note.kind !== 'view-stale')] }
      : { flow: '', progress: '', issues: [], pending: null, meta: [], labels: [], steps: [], notes: [row], footer: null })
  })
}

/**
 * Reads everything the pane and the sidebar show, leaving the in-flight writes and turn to the paint.
 * @param port - The observation's read port.
 * @param options - How the observation runs.
 * @returns The observation.
 */
async function observe(port: EnginePort, options: RefreshOptions): Promise<Omit<Observation, 'started'>> {
  const { isQuiet = false, isSynced = false, isForced = false, forceGithub = false, causes = [] } = options
  // why: checked before the session read, which can need the common directory, so a failure there draws its row instead of a stale pane.
  const repository = await readCommonDir(port)
  // read site: pane-view.observe.common
  if (repository.kind === 'unreadable') return observeWithoutRecords(port, repository.failure)
  const read = await readVersionedSession(port)
  // why: a full reread settles an uncertain claim as a prompt does; a quiet one is a declaration's own, under the lock the recovery takes.
  const isRecovering = !isQuiet && !isSynced && !options.isGithubCacheOnly && !!read.session.flow && !read.session.issues.length
  const recovered = isRecovering ? await settle(recoverClaim(port)) : null
  if (recovered && !recovered.isOk) logFailure(port, 'claim recovery', recovered)
  const held = recovered?.isOk && recovered.value ? await readVersionedSession(port) : read
  const saved = held.session
  const located = await locatePosition(port, saved, isQuiet || isSynced, forceGithub, undefined, options.reads)
  const sync = !!saved.flow && !isQuiet && !isSynced && !located?.isConcluded
  if (!saved.flow || located?.isConcluded) clearIssuesFailure()
  // why: a tick alone never forces a probe within the minute, so an outage costs one probe a minute between explicit signals.
  const observed = sync ? await syncIssues(port, held, { isForced, isProbeForced: isForced && causes.some(cause => cause !== 'tick') }) : held
  const session = observed.session
  // why: read even with no position, so a fault of the process state reaches the pane's notes.
  await readProcessState(port)
  // why: a turn this load cannot rule out, as after a reload, is never taken for idle, so the pane shows the unit working rather than waiting on the user.
  /**
   * Places the unit with the writes and the turn in flight when it is called, so a paint after an edit started shows it.
   * @returns The position the pane and the sidebar both draw.
   */
  const place = (): Position | null => located ? { ...withStates(sessionMemory.pendingWrites ? withPendingWrite(located) : located, session), isWorking: isTurnRunning() } : null
  const dismissed = await readDismissals(port)
  const root = await readRepositoryRoot(port)
  const config = await readRepositoryConfig(port, root)
  const ahead = sessionMemory.modulesAhead
  const warningNotes: FlowRow[] = [...config.kind === 'invalid' ? [toFlowRow({ kind: 'config', value: facts.verifyConfigInvalid })] : [],
    ...config.kind === 'unreadable' ? [toFlowRow({ kind: 'config-unreadable', value: facts.verifyConfigUnreadable })] : [],
    ...ahead === null ? [toFlowRow({ kind: 'guards-unknown', value: facts.guardsOverridable })]
      : ahead.length ? [toFlowRow({ kind: 'guards-ahead', value: facts.guardsOverridable })] : [],
    ...describeProcessRows()]
  const violations = (session.violations ?? []).filter(record => !dismissed.has(record.factId)).map(record => {
    const kind = record.kind === 'unchecked' ? 'unchecked' as const : 'violation' as const
    return { ...toFlowRow({ kind, value: describeViolation(record) }), factId: record.factId }
  })
  // why: with no position the pane shows only notes and violations, so neither GitHub nor the run display is read.
  const github = !located ? null : !sync ? sessionMemory.githubCache?.status ?? session.gh : await readGithubStatus(port)
  const display = located ? await readRunDisplay(port, session.unit, located.unit.generation) : null
  const isTreeChanged = isTreeChangedRun(display)
  const notes = [...handoffNotes(session), ...warningNotes]
  // read site: pane-view.observe.scope
  const ownScope = isCoordinatorSession(session) ? await readOwnScopeRecord(port) : null
  const scope = ownScope?.kind === 'found' ? ownScope.value : null
  // why: an unread scope is shown as unreadable, never hidden as none.
  const scopeRows = ownScope?.kind === 'unreadable' ? [toFlowRow({ kind: 'scope-fault', value: describeUnreadableScope(ownScope.failure) })] : []
  const inbox = scope ? await bestEffort(port, 'inbox count', async () => ({ ...await countInbox(port), ...await countDeadLetters(port, listHeldIssues(scope)) }), null) : null
  // why: a failed read is shown as unreadable on the row, never as not delegated.
  // read site: pane-view.observe.delegation
  const lookup = located ? await lookUpDelegation(port, session.issues, recordedParents('read', session.info)).catch((error: unknown) => {
    // why: a parent the issue sync has not recorded is a cache miss here, read by the next full observation.
    if (isGithubCacheMiss(error)) throw error
    return { kind: 'unreadable' as const, failure: { what: 'the spawn/ and delegation/ records', error: formatErrorLine(error), check: 'the spawn/ and delegation/ records' } }
  }) : null
  const delegation = lookup?.kind === 'scope' ? lookup.scope : null
  const judged = delegation ? await readLiveness(port, delegation).then(value => ({ value, error: null }), (error: unknown) => ({ value: 'unknown' as const, error: formatErrorLine(error) })) : null
  const liveness = judged?.value ?? null
  const taken = located?.unit.delegated ?? []
  const state = liveness === 'live' ? 'on' : liveness === 'gone' ? facts.coordinatorGone : liveness ? facts.coordinatorUnknown
    : lookup && lookup.kind !== 'scope' ? describeNoDelegation(lookup) : 'stopped'
  const delegationValue = [state, ...taken.length ? [`took ${taken.join(', ')}`] : []].join(' · ')
  // why: an unread delegation is shown as unreadable, never hidden as none.
  const delegationRow = delegation || taken.length || lookup?.kind === 'unreadable' ? [toFlowRow({ kind: liveness === 'live' ? 'delegation' : 'delegation-unsure', value: delegationValue })] : []
  // why: a coordinator whose liveness cannot be judged leaves the delegation unread, never not delegated.
  const unjudged: ReadFailure | null = delegation && liveness === 'unknown'
    ? { what: `the liveness of coordinator ${delegation.sessionId}`, error: judged?.error ?? 'its process cannot be judged', check: '/flow status' } : null
  const unread = lookup?.kind === 'unreadable' ? lookup.failure : ownScope?.kind === 'unreadable' ? ownScope.failure : unjudged
  const delegated: Judgement = liveness === 'live' || scope ? { kind: 'yes' } : unread ? { kind: 'unreadable', failure: unread } : { kind: 'no' }
  /**
   * Builds the view from this observation and the position as it stands now.
   * @param previous - The view on screen, whose run selection is kept.
   * @returns The position and the view.
   */
  const compose = (previous: FlowView | null): { position: Position | null; view: FlowView | null } => {
    const position = place()
    const built = position && github ? buildView(session, position, readGithubFailure(github), isTreeChanged, delegated) : null
    const view = position && built ? { ...built, meta: [...built.meta, ...delegationRow], notes: [...built.notes, ...warningNotes], violations,
      hasRunLog: !!(position.unit.verifyRuns.length || position.unit.runs.length || display?.live || display?.last),
      ...(previous?.selectedRunId ? { selectedRunId: previous.selectedRunId } : {}),
    } : violations.length || notes.length || session.role ? { flow: isCoordinatorSession(session) ? 'Coordinator · writes denied' : 'No flow declared.', progress: '', issues: [], pending: null,
      meta: scope ? [...describeScopeRows(scope), ...inbox ? [inboxRow(inbox)] : []] : scopeRows, labels: [], steps: [], notes, footer: null, violations,
      ...isCoordinatorSession(session) ? { hasProgress: true } : {} } : null
    return { position, view }
  }
  return { session, version: observed.version, compose, dismissed, isTreeChanged, isRunLive: !!display?.live, delegated }
}

/**
 * Observes what stays known while the common directory cannot be read: the Repository row, the process and guard faults, the
 * session's violations, all shown open since their reviews are records, and this chat's own run display, with the Run log naming the
 * recorded runs it cannot read. Every fact derived from a record is left out, never drawn as none.
 * @param port - The observation's read port.
 * @param failure - The failed common-directory read.
 * @returns The observation.
 */
async function observeWithoutRecords(port: EnginePort, failure: ReadFailure): Promise<Omit<Observation, 'started'>> {
  const held = await port.readSessionState()
  const saved = held.value ?? createEmptySession(await port.readSessionId())
  const session: Session = { ...saved, flow: null, issues: saved.unit?.issues ?? [] }
  await readProcessState(port)
  const ahead = sessionMemory.modulesAhead
  const notes = [toFlowRow({ kind: 'repository', value: describeRepositoryRow(failure) }),
    ...ahead === null ? [toFlowRow({ kind: 'guards-unknown', value: facts.guardsOverridable })] : ahead.length ? [toFlowRow({ kind: 'guards-ahead', value: facts.guardsOverridable })] : [],
    ...describeProcessRows()]
  const violations = (session.violations ?? []).map(record => ({ ...toFlowRow({ kind: record.kind === 'unchecked' ? 'unchecked' : 'violation', value: describeViolation(record) }), factId: record.factId }))
  // why: this chat's own run display needs no record, so a command running now keeps its live display and its Run log.
  const display = await readUnrecordedRunDisplay(port, saved.unit)
  const view: FlowView = { flow: '', progress: '', issues: [], pending: null, meta: [], labels: [], steps: [], notes, footer: null, violations,
    ...saved.unit ? { hasRunLog: true } : {} }
  return { session, version: held.version, compose: previous => ({ position: null, view: previous?.selectedRunId ? { ...view, selectedRunId: previous.selectedRunId } : view }),
    dismissed: new Set(), isTreeChanged: isTreeChangedRun(display), isRunLive: !!display?.live, delegated: { kind: 'unreadable', failure } }
}

/**
 * Lists the rows of this load's faults, which the pane's notes and `/flow status` share.
 * @returns The rows.
 */
export function describeProcessRows(): FlowRow[] {
  return describeFaultRows(['tools', 'process-read', 'process-write', 'publish:', 'mail-addresses', 'mail-corrupt:', 'monitor-wake', 'delegated-step', 'unit-name', 'host-identity'])
}
