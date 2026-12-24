import type { On } from 'claude-code'
import { underTest } from '../../.claude-plugin/types/working-agreement/tests/support/under-test'
import { createTestPort as createCorePort, createWorld as createCoreWorld, listStrayRecords as listCoreStrayRecords, records, seedDelegation, testEpoch } from '../../.claude-plugin/types/working-agreement/tests/support/world'
import type { Checkout, Options, World } from '../../.claude-plugin/types/working-agreement/tests/support/world'
import { layerBuckets } from '../../hooks/core/delegation-records'
import type { WorkingAgreement } from '../../types'
import type { EnginePort } from '../../hooks/core/engine-port'
import type { LayerPort } from '../../hooks/core/layer-port'
import { renewModuleState } from '../../hooks/lib/module-state'
import { runSpawned } from '../../hooks/lib/process'
import { buildCorePort, createCoreNoun } from './core-noun'
import { installCoreTools } from './core-tools'
import { buildLayerLoad } from './load'
import type { LayerProcesses } from './load'

export * from '../../.claude-plugin/types/working-agreement/tests/support/world'

/** The world's options, and how much of the core stands beneath the layer: its noun, tools and `/flow` by default, its noun alone for a row that answers the core's tools itself, or none of it. */
export interface LayerOptions extends Options {
  core?: 'whole' | 'noun' | 'absent'
  /** Wraps the core's noun, for a row whose op fails after its effect: a plugin hook that throws is skipped, so only the noun itself can. */
  wrapNoun?: (noun: WorkingAgreement) => WorkingAgreement
}

// why: the shared support builds its worlds and drives its modules through this registry, so every file of it serves the layer once this one is loaded.
Object.assign(underTest, { createWorld, load: buildLayerLoad(createTestPort), coverUnit: (world: World) => seedDelegation(world, 'coord', [1]) } satisfies typeof underTest)

/**
 * Mocks the engine beneath the layer as the core's support does, and puts the core's noun, tools and `/flow` between them, since the kit
 * loads the layer alone.
 * @param on - The test's hook registrar.
 * @param checkout - The checkout, read on every git call so a test can change it mid-way.
 * @param options - Session records and external responses that replace the defaults.
 * @returns The world.
 */
export function createWorld(on: On, checkout: Checkout, options: LayerOptions = {}): World {
  // why: the layer's own modules start over with each world, as the core's do.
  renewModuleState()
  const { core = 'whole', wrapNoun = noun => noun } = options
  // why: the layer logs a gh retry at once, and the log's git calls run before the retry's sleep; set on the options object itself, which a row may change later.
  options.isGhFailureKept = true
  // why: these precede the world, whose own hooks on the same events end the chain.
  if (core === 'whole') installCoreTools(on, () => buildCorePort(world))
  const world = createCoreWorld(on, checkout, options)
  if (core !== 'absent') {
    on('engine.create', async (_$, e, next) => {
      const beneath = await next(e)
      return { ...beneath, workingAgreement: wrapNoun(createCoreNoun(world)) }
    })
  }
  return world
}

/**
 * Adapts a world for direct dispatch of the layer's code.
 * @param world - The test boundaries and observed state.
 * @returns A port whose commands fail with the layer's own error classes, by which the layer tells a signal from a timeout, and whose
 * section slot the world holds per chat, emptied in a new process as the layer's other host-held state is.
 */
export function createTestPort(world: World): LayerPort {
  const port = createCorePort(world)
  const processes: EnginePort['processes'] & LayerProcesses = { ...port.processes, runBeneath: port.processes.run,
    run: (argv, options) => runSpawned({ spawn: request => world.spawnDirect(request), after: world.afterDirect }, argv, options) }
  const slot = (): string => `${world.chat.id}/section`
  return { ...port, processes, readSection: async () => world.delegationState.get(slot()) as Awaited<ReturnType<LayerPort['readSection']>>,
    writeSection: async rows => { world.delegationState.set(slot(), structuredClone(rows)) } }
}

/**
 * Makes the boxes of an issue's unit under the test epoch, as spawn makes them once it records the epoch.
 * @param world - The world.
 * @param issue - The issue.
 */
export function makeUnitBoxes(world: Pick<World, 'directories'>, issue: number): void {
  for (const box of ['tmp', 'new', 'cur', 'bad']) world.directories.add(`${records}/mail/${issue}_${testEpoch(issue)}/${box}`)
}

/**
 * Seeds a session's host record in the delegation layer's `dhost/` alone, as a session whose core never stamped `host/` leaves it.
 * @param world - The world.
 * @param session - The session.
 * @param text - The record's text.
 */
export function seedLayerHostRecord(world: Pick<World, 'files'>, session: string, text: string): void {
  world.files.set(`${records}/dhost/${session}.json`, text)
}

/**
 * Lists the record files written outside both plugins' record buckets.
 * @param world - The world.
 * @returns The paths.
 */
export const listStrayRecords = (world: World): string[] => listCoreStrayRecords(world, layerBuckets)
