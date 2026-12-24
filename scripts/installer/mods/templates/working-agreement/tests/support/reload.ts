import type { HookStream, Next, ProcessSpawnChunk, ProcessSpawnResult } from 'claude-code'

import type { EnginePort } from '../../hooks/core/engine-port'
import type { ModuleSnapshot } from '../../hooks/lib/module-state'
import { underTest } from './under-test'
import { buildStat, root } from './world'
import type { World } from './world'
import { checkOwnPrompt } from './prompt-invariant'

/**
 * The mod's modules as this test file loaded them, driven by direct dispatch: the engine kit can neither reload a plugin nor reach the
 * memory of the instance it loaded, so this instance stands for each module a reload or a new process evaluates.
 *
 * A reload here starts over every holder a module declares with `moduleState`: `sessionMemory`, every queue (`withRecordLock`'s
 * included), the pane's refresh queue and painter, the handoff arming, tool-run's in-flight runs and every id sequence. It keeps only
 * what the plugin's options set when `register` runs (the handoff threshold, the spawn limits), since a reload runs `register` again with
 * the same options and the harness never runs it, and the port, which stands for the engine and is no module's.
 *
 * One module instance stands for both loads, and the plugin test runtime offers no async context to tell their continuations apart, so a
 * continuation the replaced load started before a reload reads the new load's memory when it resumes; `asOldModule` models only work
 * the replaced load starts after it. The mod's code therefore names its load before its first await and changes load memory only while
 * that load still runs, which the engine makes true anyway.
 */
export interface ModuleHarness {
  port: EnginePort
  /** Runs the ticks the latest session start registered, then lets the work they deferred settle. */
  tick: () => Promise<void>
  /** The ticks the latest session start registered, as the engine keeps every timer a load starts; a start clears the ones before it. */
  ticks: (() => Promise<void>)[]
  /** Runs work as the module the latest reload replaced, with that module's own state, as the engine runs a hook the old module still hears. */
  asOldModule: <T>(work: () => Promise<T>) => Promise<T>
  /** The module state of the module the latest reload replaced. */
  oldState: ModuleSnapshot
  /** The world the harness drives. */
  world: World
  /** The pid the harness's process runs as, which a new process changes. */
  pid: number
  /** How many turns the harness started and the last one's id, as the engine gives each turn an id of its own. */
  turns: { count: number; last: string }
  /** Ends each process the loaded module spawned and has not left, as the engine kills a module's children when it unloads it. */
  spawns: Set<() => void>
}

/** The first pid the harness's process runs as. */
const firstPid = 300

/**
 * Builds a direct-dispatch harness whose prompts land in the world's prompt log and whose tick runs only when the test says.
 * @param world - The test world.
 * @param overrides - Engine calls the test replaces.
 * @returns The harness.
 */
export function createModuleHarness(world: World, overrides: Partial<EnginePort> = {}): ModuleHarness {
  const spawns = new Set<() => void>()
  const direct = underTest.load.createPort(world)
  const port: EnginePort = {
    ...direct,
    processes: { ...direct.processes, spawn: request => killable(direct.processes.spawn(request), spawns) },
    // why: a load keeps every timer it starts; a reload cancels them, so each start clears the list first.
    repeat: (_delayMs, work) => { harness.ticks.push(work) },
    submitPrompt: async text => {
      checkOwnPrompt(text)
      world.prompts.push(text)
    },
    runSlashCommand: async command => { world.commands.push(command) },
    ...overrides,
  }
  const harness: ModuleHarness = {
    port, world, pid: firstPid, oldState: [], turns: { count: 0, last: 't1' }, spawns, ticks: [],
    tick: async () => {
      for (const work of [...harness.ticks]) await work()
      await world.clock.settle()
    },
    asOldModule: async work => {
      if (!harness.oldState.length) throw new Error('no module was replaced: reload it first')
      const current = underTest.load.replace(harness.oldState)
      try {
        return await work()
      } finally {
        harness.oldState = underTest.load.replace(current)
      }
    },
  }
  seedOwnStat(harness)
  return harness
}

/**
 * Names the next turn the harness starts, a new id each time, as the engine names each turn.
 * @param harness - The direct-dispatch harness.
 * @returns The turn's id.
 */
export function nextTurnId(harness: ModuleHarness): string {
  harness.turns.count += 1
  harness.turns.last = `t${harness.turns.count}`
  return harness.turns.last
}

/**
 * Reloads the mod mid-session, as `/reload-plugins` or a change to a plugin file does: module memory starts over, the process, what the
 * host holds and the records on disk stay, and the new module hears `session.start`.
 * @param harness - The direct-dispatch harness.
 * @returns Once the new module's start settled.
 */
export async function reloadModule(harness: ModuleHarness): Promise<void> {
  harness.oldState = underTest.load.renew()
  await startModule(harness)
}

/**
 * Unloads the plugin and loads it again, as a change to a plugin file does: every process the old module spawned ends by SIGTERM, then
 * the module reloads as reloadModule does. The old module's continuations still resume, on the new module's memory, as reloadModule says.
 * @param harness - The direct-dispatch harness.
 * @returns Once the new module's start settled.
 */
export async function unloadModule(harness: ModuleHarness): Promise<void> {
  for (const end of harness.spawns) end()
  harness.spawns.clear()
  await reloadModule(harness)
}

/**
 * Wraps a spawned stream so an unload can end it: its next pull then answers that the process ended by SIGTERM.
 * @param stream - The spawned stream.
 * @param spawns - The harness's live spawns, which the wrapper joins.
 * @returns The stream as the module reads it.
 */
function killable(stream: HookStream<ProcessSpawnChunk, ProcessSpawnResult>, spawns: Set<() => void>): HookStream<ProcessSpawnChunk, ProcessSpawnResult> {
  const killed: { resolve: (result: IteratorResult<ProcessSpawnChunk, ProcessSpawnResult>) => void } = { resolve: () => {} }
  const kill = new Promise<IteratorResult<ProcessSpawnChunk, ProcessSpawnResult>>(resolve => { killed.resolve = resolve })
  const ended: ProcessSpawnResult = { code: null, signal: 'SIGTERM' }
  const end = (): void => {
    killed.resolve({ done: true, value: ended })
    void stream.return(ended)
  }
  spawns.add(end)
  return { ...stream, next: () => Promise.race([stream.next(), kill]), [Symbol.asyncIterator]() { return this } } as unknown as HookStream<ProcessSpawnChunk, ProcessSpawnResult>
}

/**
 * Starts the mod in a new process, as a crash, a resume or a first start does: a new pid and start time, module memory empty, and none
 * of the process state the host held. The session record the host held is kept: a new process reloads it from its disk mirror
 * (initializeSession), which this world does not keep in step with its held store, so emptying it would lose the unit's record rather
 * than model the boundary; nothing in it tells a turn.
 * @param harness - The direct-dispatch harness.
 * @returns Once the module's start settled.
 */
export async function newProcess(harness: ModuleHarness): Promise<void> {
  harness.pid += 1
  seedOwnStat(harness)
  harness.world.processState.clear()
  harness.world.delegationState.clear()
  harness.oldState = underTest.load.renew()
  await startModule(harness)
}

/**
 * Starts the loaded module as its register does, its start registering its tick.
 * @param harness - The direct-dispatch harness.
 * @returns Once the start settled.
 */
async function startModule(harness: ModuleHarness): Promise<void> {
  harness.ticks = []
  await underTest.load.start(harness.port, { cwd: root, surface: null, isInteractive: true }, answerStart as unknown as Next<'session.start'>)
}

/**
 * Makes the engine run as this process and serves its /proc/self stat line, whose pid and start time name the process.
 * @param harness - The direct-dispatch harness.
 */
function seedOwnStat(harness: ModuleHarness): void {
  harness.world.ownPid.value = harness.pid
  harness.world.files.set('/proc/self/stat', buildStat(harness.pid, String(harness.pid * 10)))
}

/**
 * Answers `session.start` as the chain beneath the mod does.
 * @param event - The start.
 * @returns The start's cwd.
 */
export async function answerStart(event: { cwd: string }): Promise<{ cwd: string }> {
  return { cwd: event.cwd }
}
