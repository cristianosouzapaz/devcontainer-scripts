import { logFailure, logStep } from '../core/best-effort'
import { readOwnRecord } from '../core/core-read'
import { judgeOwnCoordinator, readOwnScopeRecord } from '../core/delegation'
import { lookUpDelegation, recordedParents } from '../core/delegation-coverage'
import { listFaultRows } from '../core/delegation-faults'
import { readLiveness } from '../core/delegation-liveness'
import { delegationMemory } from '../core/delegation-memory'
import type { EnginePort } from '../core/engine-port'
import { isLayerPort } from '../core/layer-port'
import type { SectionRow } from '../core/layer-port'
import { describeUnitRow, toSectionRow } from '../core/section-rows'
import { tickMs } from '../core/timing'
import { listUnits, noUnitHost, readUnitHost } from '../core/unit-host'
import type { UnitSight } from '../core/unit-host'
import { holdsIssue } from '../domain/delegation'
import type { DelegationScope } from '../domain/delegation'
import type { DisplayWord } from '../domain/section-states'
import { moduleState } from '../lib/module-state'
import { createQueue } from '../lib/queue'
import { matchRead } from '../lib/read'
import { settle } from '../lib/result'
import type { BoundaryRead } from './delegation-flow'

/** What this session is to delegation, for both surfaces: the word on its row in the unit host, empty with no part in it, and its section. */
interface Display { word: DisplayWord | ''; rows: SectionRow[] }

/** What a role holds: its rows, and whether one of them counts as a fault. */
interface OwnState { rows: SectionRow[]; isFault: boolean }

/** How long the word stands after its last report: two and a half ticks, so one late tick never drops it. */
const holdMs = 2.5 * tickMs

// why: a start, a prompt, a command and a tick may overlap, and each surface keeps what reached it last, so compositions run one at a time in the order asked.
const display = moduleState(() => ({ run: createQueue(), isShown: false }))

/**
 * Shows what this session is to delegation, composed once for both surfaces: its section of the Flow pane, then its word in the unit host. A
 * session that has nothing to show clears what it showed, or at an interactive start what an ended session left on its row, and is then left
 * alone. At an interactive start, a coordinator's pane is opened as well.
 * @param port - The engine calls.
 * @param readBoundary - Reads the boundary, called once this composition's turn comes, so one that waited never shows what held before.
 * @param isStart - Whether the start of an interactive session asks.
 * @returns Once both surfaces took it.
 * @throws When the unit host refuses the word; the section is written by then, and the next moment tries again.
 */
export function showOwnState(port: EnginePort, readBoundary: () => Promise<BoundaryRead>, isStart = false): Promise<void> {
  return display.run(async () => {
    if (!isLayerPort(port)) return
    const boundary = await readBoundary()
    const held = await port.readSection()
    const { word, rows } = await composeDisplay(port, boundary)
    // why: a slot never written in this chat marks a new process: a reload never reopens a pane the user closed, and only a new process may find an ended session's word on its row.
    const isNewProcess = isStart && held === undefined
    const isLeftover = isNewProcess && boundary === 'open'
    // why: the slot outlives a reload, so rows a replaced load left, even after this load cleared them, are cleared too; the flag clears what a state read older than an overlapping write does not show.
    if (!word && !isLeftover && !display.isShown && !held) return
    display.isShown = true
    await port.writeSection(word ? rows : null)
    // why: never awaited, since a call the core never answers would hold back this start and every later composition.
    if (isNewProcess && word.startsWith('Coordinator')) void logStep(port, 'flow pane', () => openFlowPane(port))
    const host = await readUnitHost(port)
    const own = await host?.ownHandle(port)
    if (host && own) await host.label(port, own, word, holdMs)
    display.isShown = word !== ''
  })
}

/**
 * Opens this session's Flow pane through the core.
 * @param port - The engine calls.
 * @throws When the core did not open it, naming why.
 */
async function openFlowPane(port: EnginePort): Promise<void> {
  const opened = await port.applyUserStep({ form: 'open' })
  if ('why' in opened) throw new Error(opened.why)
}

/**
 * Composes what this session shows of delegation, from reads made now and the last sweep's verdicts.
 * @param port - The engine calls.
 * @param boundary - The boundary the caller read.
 * @returns The word and the rows, both empty for a session with no part in delegation, not live or outside every repository.
 */
async function composeDisplay(port: EnginePort, boundary: BoundaryRead): Promise<Display> {
  if (boundary === 'inactive' || boundary === 'not-live') return { word: '', rows: [] }
  const role = await judgeOwnCoordinator(port)
  if (role.kind === 'unreadable') return { word: 'Role unknown', rows: [toSectionRow('role-unknown', 'role unknown')] }
  const isCoordinator = role.kind === 'yes'
  const own = isCoordinator ? await composeScope(port) : await composeUnit(port)
  if (!own) return { word: '', rows: [] }
  const faults = [...typeof boundary === 'object' ? [toSectionRow('view-stale', 'unreadable')] : [], ...listFaultRows()]
  const rows = [...own.rows, ...faults]
  const isFault = own.isFault || faults.length > 0
  return { word: isCoordinator ? isFault ? 'Coordinator · fault' : 'Coordinator' : isFault ? 'fault' : 'delegated',
    rows: rows.filter((row, index) => rows.findIndex(each => each.key === row.key && each.state === row.state) === index) }
}

/**
 * Composes a coordinator's rows: what it delegates, then its active units.
 * @param port - The engine calls.
 * @returns The rows.
 */
async function composeScope(port: EnginePort): Promise<OwnState> {
  // read site: own-display.composeScope
  return matchRead<DelegationScope, Promise<OwnState>>(await readOwnScopeRecord(port), {
    found: async scope => {
      const units = await composeUnits(port, scope)
      return { rows: [toSectionRow('delegating', scope.coversCreated ? 'issues it creates' : scope.issues.length ? '' : 'none', scope.issues), ...units.rows], isFault: units.isFault }
    },
    absent: async () => ({ rows: [toSectionRow('delegating', 'none')], isFault: false }),
    unreadable: async () => ({ rows: [toSectionRow('scope-fault', 'unreadable')], isFault: true }) })
}

/**
 * Composes a row per active unit of a scope, in issue order; units that cannot be listed, as outside every unit host, are one fault row.
 * @param port - The engine calls.
 * @param scope - The scope.
 * @returns The rows.
 */
async function composeUnits(port: EnginePort, scope: DelegationScope): Promise<OwnState> {
  if (!scope.issues.length && !scope.admitted?.length) return { rows: [], isFault: false }
  const unread: number[] = []
  const read = await settle((async () => {
    const host = await readUnitHost(port)
    if (!host) throw new Error(noUnitHost)
    const units = await listUnits(port, host, issue => { unread.push(issue) })
    return { units, sights: units.length ? await host.steps(port) : new Map<string, UnitSight>() }
  })())
  logFailure(port, 'unit rows', read)
  if (!read.isOk) return { rows: [toSectionRow('resume-fault', 'unreadable')], isFault: true }
  const { units, sights } = read.value
  const { verdicts } = delegationMemory
  const found = [...units.map(({ issue, handle }) => ({ issue, row: describeUnitRow(issue, sights.get(handle), verdicts ? verdicts.get(issue) : 'unknown') })),
    ...unread.map(issue => ({ issue, row: describeUnitRow(issue, undefined, 'unknown') }))]
  return { isFault: false, rows: found.filter(({ issue }) => holdsIssue(scope, issue)).sort((a, b) => a.issue - b.issue).flatMap(({ row }) => row ? [row] : []) }
}

/**
 * Composes a delegated unit's row: how its coordinator stands, or that this cannot be read.
 * @param port - The engine calls.
 * @returns The row, or null for a session no coordinator delegates.
 */
async function composeUnit(port: EnginePort): Promise<OwnState | null> {
  const read = await settle((async () => {
    const lookup = await lookUpDelegation(port, (await readOwnRecord(port)).issues, recordedParents('read'))
    return lookup.kind === 'scope' ? readLiveness(port, lookup.scope) : lookup.kind
  })())
  logFailure(port, 'own delegation', read)
  // read site: own-display.composeUnit
  const state = read.isOk ? read.value : 'unreadable'
  if (state === 'live') return { rows: [toSectionRow('delegation', 'on')], isFault: false }
  if (state === 'gone') return { rows: [toSectionRow('delegation-unsure', 'coordinator session gone')], isFault: true }
  return state === 'unknown' || state === 'unreadable' ? { rows: [toSectionRow('delegation-unsure', 'unreadable')], isFault: true } : null
}
