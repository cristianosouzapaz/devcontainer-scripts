import type { EnginePort } from '../../hooks/core/engine-port'
import { reportStalledUnits } from '../../hooks/core/liveness'
import { delegationMemory } from '../../hooks/core/delegation-memory'
import { coordinator } from './builders'
import { inside } from './helpers'
import { createHerdr } from './herdr'
import type { HerdrAgent, HerdrHost } from './herdr'
import { mailBox, unitAt, unitSession } from './mail'
import { buildScope, buildStat, coordinatorHost, createTestPort, createWorld, markSpawned, records, scopeFile, seedHostRecord } from './world'
import type { Options, World } from './world'

/** A unit's process as its host record names it. */
export const unitProcess = { pid: 300, pidStart: '8000' }
/** The stall record of issue 12. */
export const stallFile = `${records}/stalls/12.json`
/** Issue 12's spawn record. */
export const spawnFile = `${records}/spawn/12.json`
/** The spawn lock's lifecycle token. */
export const tokenFile = `${records}/locks/spawn.token`
/** The spawn lock file. */
export const spawnLock = `${records}/locks/spawn`
/** The report a dead issue 12 gets. */
export const deadReport = '#12 is dead: its session\'s process ended; `spawn 12` resumes it, unless a host restore is under way, which resumes it itself.'

/**
 * Builds a coordinator world, session sid, that delegates issue 12 to the unit session spawn started for it, working in a herdr workspace
 * with a fresh transcript.
 * @param on - The test's hook registration.
 * @param options - Options added to the world's, such as a probe before each process call.
 * @returns The world, still in the coordinator's session, the unit's agent and herdr's state.
 */
export function arrange(on: Parameters<typeof createWorld>[0], options: Options = {}): { world: World; agent: HerdrAgent; herdr: HerdrHost } {
  const agent: HerdrAgent = { status: 'working', name: 'issue-12' }
  const herdr: HerdrHost = { workspaces: [{ id: 'w1', label: 'wa-spawn:12', path: '/wt/12', agent }], screen: '' }
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, herdrEnv: { ...inside, CLAUDE_CONFIG_DIR: '/claude' }, herdrReply: createHerdr(herdr), ...options })
  world.files.set(scopeFile('sid'), buildScope('sid', [12]))
  markSpawned(world, [12], unitSession, () => '/wt/12')
  seedHostRecord(world, unitSession, JSON.stringify({ ...coordinatorHost, ...unitProcess }))
  world.files.set(`/proc/${unitProcess.pid}/stat`, buildStat(unitProcess.pid, unitProcess.pidStart))
  world.files.set(`/claude/projects/-wt-12/${unitSession}.jsonl`, '{}\n')
  world.modified.set(`/claude/projects/-wt-12/${unitSession}.jsonl`, world.clock.now())
  delegationMemory.stallReports.clear()
  return { world, agent, herdr }
}

/**
 * Reads the bodies of the mod's messages in a coordinator's own mailbox.
 * @param world - The world.
 * @param box - The coordinator's mailbox.
 * @returns The bodies.
 */
export const reports = (world: World, box = mailBox('coordinator-sid')): string[] =>
  [...world.files.entries()].filter(([path]) => path.startsWith(`${box}/new/`) || path.startsWith(`${box}/cur/`))
    .map(([, text]) => JSON.parse(text) as { body: string; author: string }).filter(message => message.author === 'mod').map(message => message.body)

/**
 * Runs sweeps of the coordinator one after another.
 * @param world - The world.
 * @param ticks - How many sweeps run.
 * @param port - The port the sweeps run on; the world's own when omitted.
 * @returns Once they ran.
 */
export async function sweep(world: World, ticks: number, port?: EnginePort): Promise<void> {
  if (ticks === 0) return
  await reportStalledUnits(port ?? createTestPort(world))
  await sweep(world, ticks - 1, port)
}

/**
 * Puts a dispatched close in issue 12's spawn record, as a close whose end herdr has not confirmed leaves it.
 * @param world - The world.
 * @param origin - The call that dispatched it.
 * @param since - When it was dispatched.
 */
export function standClose(world: World, origin: string, since: string): void {
  world.files.set(spawnFile, JSON.stringify({ ...JSON.parse(world.files.get(spawnFile) ?? '{}') as object, closeDispatched: { since, handle: 'workspace:w1', origin } }))
}

/**
 * Puts a message unread in issue 12's mailbox, its file aged as given.
 * @param world - The world.
 * @param ageMs - How long it has waited.
 * @param issue - The unit's issue.
 */
export function seedUnread(world: World, ageMs: number, issue = 12): void {
  const file = `${mailBox(issue)}/new/m1.1.json`
  world.files.set(file, JSON.stringify({ v: 2, id: 'm1', kind: 'assign', from: 'coordinator-sid', to: unitAt(issue), issue, in_reply_to: '', seq: 1,
    created_at: new Date(world.clock.now() - ageMs).toISOString(), expects: '', attempt: 1, body: 'work on it', refs: [], author: 'agent', options: [] }))
  world.modified.set(file, world.clock.now() - ageMs)
}

/**
 * Builds a port whose file reads run hooks, as the engine answers them: before a read is made, or once it returned and before its caller
 * resumes, so work a hook awaits lands between two of the sweep's steps.
 * @param world - The world.
 * @param hooks - Run with each read's path; awaited.
 * @param hooks.before - Runs before the read.
 * @param hooks.after - Runs once the read returned.
 * @returns The port.
 */
export function hookReads(world: World, hooks: { before?: (path: string) => Promise<void>; after?: (path: string) => Promise<void> }): EnginePort {
  const port = createTestPort(world)
  const read = async (path: string): Promise<string> => {
    await hooks.before?.(path)
    const text = await port.files.read(path)
    await hooks.after?.(path)
    return text
  }
  return { ...port, files: { ...port.files, read } }
}
