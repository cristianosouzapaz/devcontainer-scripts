import { reportStalledUnits } from '../../hooks/core/liveness'
import { tickMs } from '../../hooks/core/timing'
import type { Identity, UnitEntry } from '../../hooks/domain/records'
import { renewModuleState } from '../../hooks/lib/module-state'
import { coordinator, verifyFile } from './builders'
import { inside } from './helpers'
import { createHerdr } from './herdr'
import type { HerdrAgent, HerdrHost } from './herdr'
import { mailBox, unitAt } from './mail'
import { delegationCheckout, seedUnit } from './parallel-worktrees'
import { buildScope, buildStat, coordinatorHost, createTestPort, createWorld, markSpawned, records, scopeFile, seedHostRecord } from './world'
import type { Checkout, Options, World } from './world'

/** One delegated unit an idle test seeds: its issue, branch, checkout, flow, unit entry and the GitHub facts its session caches. */
export interface IdleUnit {
  issue: number; branch: string; path: string; flow?: string; entry?: Partial<UnitEntry>; info?: Record<string, unknown>
}

/** A coordinator world watching idle units, and each unit's agent as herdr shows it, by issue. */
export interface IdleWorld { world: World; agents: Map<number, HerdrAgent>; herdr: HerdrHost }

/** A task or a cron a Stop record lists. */
type Listed = Readonly<Record<string, unknown>>

const minuteMs = 60000
/** The short idle bound: two ticks. */
export const shortBoundMs = 2 * tickMs
/** The long idle bound under the world's default 30-minute Verify timeout: 30 + 5 minutes. */
export const longBoundMs = 35 * minuteMs
/** The coordinator's own mailbox, where every report goes. */
export const coordinatorBox = mailBox('coordinator-sid')

/** The top-level unit of issue 1 on `par`, at Code: Grill and Spec skipped. */
export const codeUnit: IdleUnit = { issue: 1, branch: 'par', path: '/par', entry: { skips: [{ step: 'grill', reason: 'covered' }, { step: 'spec', reason: 'covered' }] } }

/**
 * Names a unit's session.
 * @param issue - The unit's issue.
 * @returns The session id.
 */
export const unitSessionOf = (issue: number): string => `unit-${issue}`

/**
 * Names a unit's Stop record.
 * @param issue - The unit's issue.
 * @returns The record's path.
 */
export const stopFile = (issue: number): string => `${records}/dstop/${unitSessionOf(issue)}.json`

/**
 * Names a unit's idle episode record.
 * @param issue - The unit's issue.
 * @returns The record's path.
 */
export const idleFile = (issue: number): string => `${records}/stalls/${issue}.idle.json`

/**
 * Names a unit's main transcript, under the project its checkout names.
 * @param unit - The unit.
 * @returns The transcript's path.
 */
const transcriptOf = (unit: Pick<IdleUnit, 'issue' | 'path'>): string => `/claude/projects/${unit.path.replace(/[^a-zA-Z0-9]/g, '-')}/${unitSessionOf(unit.issue)}.jsonl`

/**
 * Builds a coordinator world, session sid, whose scope delegates the given units, each spawned as `unit-<n>` in its herdr workspace, idle,
 * with its start assignment read and open, a fresh transcript, and a Stop record written now listing nothing, under an approved Verify
 * config so a unit past Spec stays at Code until it runs Verify; the coordinator's mailbox exists. The mod's memory starts empty, as a
 * new process's does, since these checks run without a session start.
 * @param on - The test's hook registration.
 * @param units - The units.
 * @param options - Options added to the world's.
 * @param checkout - The checkout.
 * @returns The world, still in the coordinator's session, and each unit's agent.
 */
export async function arrangeIdle(on: Parameters<typeof createWorld>[0], units: IdleUnit[] = [codeUnit], options: Options = {}, checkout: Checkout = delegationCheckout()): Promise<IdleWorld> {
  renewModuleState()
  const agents = new Map(units.map(unit => [unit.issue, { status: 'idle', name: `issue-${unit.issue}` } as HerdrAgent]))
  const herdr: HerdrHost = { workspaces: units.map((unit, index) => ({ id: `w${index + 1}`, label: `wa-spawn:${unit.issue}`, path: unit.path, agent: agents.get(unit.issue) })), screen: '' }
  const world = createWorld(on, checkout, { session: coordinator, herdrEnv: { ...inside, CLAUDE_CONFIG_DIR: '/claude' }, herdrReply: createHerdr(herdr),
    verifyFile, approvedConfig: verifyFile, ...options })
  world.files.set(scopeFile('sid'), buildScope('sid', units.map(unit => unit.issue)))
  for (const box of ['tmp', 'new', 'cur']) world.directories.add(`${coordinatorBox}/${box}`)
  for (const unit of units) {
    const session = unitSessionOf(unit.issue)
    const identity: Identity = { branch: unit.branch, issues: [unit.issue] }
    await seedUnit(world, session, identity, unit.entry, unit.flow)
    if (unit.info) {
      const path = `${records}/s/${session}.json`
      world.files.set(path, JSON.stringify({ ...JSON.parse(world.files.get(path) ?? '{}') as object, info: { [unit.issue]: unit.info } }))
    }
    markSpawned(world, [unit.issue], session, () => unit.path)
    const pid = 300 + unit.issue
    seedHostRecord(world, session, JSON.stringify({ ...coordinatorHost, pid, pidStart: String(8000 + unit.issue) }))
    world.files.set(`/proc/${pid}/stat`, buildStat(pid, String(8000 + unit.issue)))
    world.files.set(transcriptOf(unit), '{}\n')
    seedMail(world, unit.issue, 'cur', { id: `s${unit.issue}`, kind: 'assign', from: 'coordinator-sid', to: unitAt(unit.issue) })
    seedStop(world, unit.issue)
  }
  return { world, agents, herdr }
}

/**
 * Writes a message into a mailbox directory, as its sender's send and its receiver's take leave it.
 * @param world - The world.
 * @param issue - The unit whose conversation it belongs to.
 * @param box - The directory.
 * @param fields - The envelope's id, kind, sender and receiver, and any other field.
 * @param fields.id - The message's id.
 * @param fields.kind - Its kind.
 * @param fields.from - Its sender's address.
 * @param fields.to - Its receiver's address, whose mailbox holds it.
 * @returns The file's path.
 */
export function seedMail(world: World, issue: number, box: 'new' | 'cur' | 'bad', fields: { id: string; kind: string; from: string; to: string } & Record<string, unknown>): string {
  const file = `${records}/mail/${fields.to}/${box}/${fields.id}.1.json`
  world.directories.add(`${records}/mail/${fields.to}/${box}`)
  const seq = Number(/\d+$/.exec(fields.id)?.[0] ?? 1) || 1
  world.files.set(file, JSON.stringify({ v: 2, issue, in_reply_to: '', seq, created_at: new Date(world.clock.now()).toISOString(), expects: '', attempt: 1,
    body: 'text', refs: [], author: 'agent', options: [], ...fields }))
  return file
}

/**
 * Writes a unit's Stop record as its mod leaves it at a Stop: stopped now, with the lists the Stop listed.
 * @param world - The world.
 * @param issue - The unit's issue.
 * @param lists - The background tasks and crons, null for a list the Stop omitted; none by default.
 * @param lists.tasks - The background tasks.
 * @param lists.crons - The session crons.
 */
export function seedStop(world: World, issue: number, lists: { tasks?: readonly Listed[] | null; crons?: readonly Listed[] | null } = {}): void {
  world.files.set(stopFile(issue), JSON.stringify({ v: 1, state: 'stopped', at: world.clock.now(), tasks: lists.tasks === undefined ? [] : lists.tasks,
    crons: lists.crons === undefined ? [] : lists.crons }))
}

/**
 * Moves the clock on and runs one coordinator stall check, as its tick does.
 * @param world - The world.
 * @param ms - How far the clock moves first.
 * @returns Once the check ran.
 */
export async function tickAfter(world: World, ms: number): Promise<void> {
  await world.clock.advance(ms)
  await reportStalledUnits(createTestPort(world))
}

/**
 * Reads the bodies of the mod's messages in the coordinator's own mailbox, delivered or already read.
 * @param world - The world.
 * @returns The bodies.
 */
export const reportsOf = (world: World): string[] =>
  [...world.files.entries()].filter(([path]) => path.startsWith(`${coordinatorBox}/new/`) || path.startsWith(`${coordinatorBox}/cur/`))
    .flatMap(([, text]) => { try { return [JSON.parse(text) as { body: string; author: string }] } catch { return [] } })
    .filter(message => message.author === 'mod').map(message => message.body)

/**
 * Reads the idle reports among the mod's messages to the coordinator.
 * @param world - The world.
 * @returns Their bodies.
 */
export const idleReportsOf = (world: World): string[] => reportsOf(world).filter(body => / is held: it is idle for \d+ min /.test(body))

/**
 * Writes engine lines to a unit's main transcript after its Stop, as the engine does while the unit is idle, moving its time to now.
 * @param world - The world.
 * @param unit - The unit.
 * @param line - The line's type, such as `away_summary`.
 */
export function appendTranscript(world: World, unit: Pick<IdleUnit, 'issue' | 'path'>, line: string): void {
  const path = transcriptOf(unit)
  world.files.set(path, `${world.files.get(path) ?? ''}${JSON.stringify({ type: line })}\n`)
  world.modified.set(path, world.clock.now())
}
