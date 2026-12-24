import { isRecord, isStringArray } from '../lib/guards'
import type { DelegationHostState } from '../../types'
import type { EnginePort } from './engine-port'
import { logStep } from './best-effort'
import { moduleState } from '../lib/module-state'

/** Whether this load's seed of the layer's host-held state landed, after which the tick seeds no more. */
const layerSeed = moduleState(() => ({ isLanded: false }))

/**
 * Decodes what the host holds for the layer; a value it holds none of reads as no ask made.
 * @param value - The host's value.
 * @returns The state.
 * @throws When the host holds a value this load does not know, which no write may overwrite.
 */
function decodeState(value: unknown): DelegationHostState {
  if (value === undefined) return { turnEndKeys: [] }
  if (isRecord(value) && isStringArray(value.turnEndKeys)) return { turnEndKeys: value.turnEndKeys }
  throw new Error('the delegation layer\'s host-held state holds a value this load does not know')
}

/**
 * Claims a turn end's ask for its state inside the compare-and-set, so two dispatches, or two modules after a reload, that judge one
 * state ask it once.
 * @param port - The engine calls.
 * @param key - The state the ask is for.
 * @param isOwed - Tells, from the asks already made, whether the turn still owes it; it may run more than once.
 * @param limit - How many asks the state keeps, the oldest dropped first.
 * @returns Whether this call claimed the ask.
 * @throws When the state cannot be read or written, or holds a value this load does not know.
 */
export async function claimTurnEndAsk(port: EnginePort, key: string, isOwed: (keys: readonly string[]) => boolean, limit: number): Promise<boolean> {
  const runs: boolean[] = []
  await port.updateDelegationState(current => {
    const state = decodeState(current)
    const isClaimed = isOwed(state.turnEndKeys)
    runs.push(isClaimed)
    return isClaimed ? { turnEndKeys: [...state.turnEndKeys.filter(each => each !== key), key].slice(-limit) } : state
  })
  // why: the host writes the state the last run returned, so that run's verdict is the one that took effect.
  const last = runs.at(-1)
  if (last === undefined) throw new Error('the compare-and-set ran no step')
  return last
}

/**
 * Seeds the layer's own host-held state, so a later reload in this process finds it, once per load: a failed seed is logged, and the
 * layer's tick seeds again until one lands.
 * @param port - The engine calls.
 * @returns Once the seed landed or was logged as failed.
 */
export async function seedLayerState(port: EnginePort): Promise<void> {
  if (layerSeed.isLanded) return
  await logStep(port, 'layer state seed', async () => {
    await port.updateDelegationState(decodeState)
    layerSeed.isLanded = true
  })
}

/**
 * Opens the layer's own host-held state at a load's start: tells whether the host already held it, as it does across a reload of the mod
 * and never in a new process, then seeds it.
 * @param port - The engine calls of the start.
 * @returns Whether this load replaced another: true when the state was held, or cannot be read.
 */
export async function openLayerState(port: EnginePort): Promise<boolean> {
  const isReload = await port.readDelegationState().then(state => state !== undefined, () => true)
  await seedLayerState(port)
  return isReload
}
