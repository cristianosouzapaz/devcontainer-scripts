import type { Engine } from 'claude-code/testing'

import type { EnginePort } from '../../hooks/core/engine-port'
import { gatePath } from '../../hooks/core/gate-record'
import { tickMergeGates } from '../../hooks/core/gate-runner'
import { tickMs } from '../../hooks/core/timing'
import type { MergeGateRecord } from '../../types'
import { callModTool, startSession } from './helpers'
import type { ToolOutcome } from './helpers'
import { common } from './world'
import type { World } from './world'

/** How far each clock step moves, so a gate that waits out a queue or CI deadline still settles within the steps. */
const stepMs = 5000
/** How many clock steps a gate gets to reach its outcome before the driver gives up and returns the record as it stands. */
const gateSteps = 1000
/** The worlds whose kit session this driver started, so each registers its tick once. */
const startedWorlds = new WeakSet<World>()
/** The text the outcome names the children to merge by, `call merge_child with <branch>@<tip>, … to merge`. */
const recallPattern = /call merge_child with (\S+@[0-9a-f]{40}(?:, \S+@[0-9a-f]{40})*) to merge/

/**
 * Reads a parent's gate record as the world's disk holds it.
 * @param world - The world.
 * @param parent - The parent branch.
 * @returns The record, or undefined when there is none.
 */
export function readGateFile(world: World, parent = 'par'): MergeGateRecord | undefined {
  const text = world.files.get(gatePath(common, parent))
  return text === undefined ? undefined : JSON.parse(text) as MergeGateRecord
}

/**
 * Waits, moving the world's clock a step at a time, until a parent's gate record is settled or gone.
 * @param world - The world.
 * @param parent - The parent branch.
 * @param left - How many more steps to take.
 * @returns The record as it stands then.
 */
async function awaitSettled(world: World, parent: string, left = gateSteps): Promise<MergeGateRecord | undefined> {
  const record = readGateFile(world, parent)
  if (!record || record.state === 'finished' || record.state === 'delivered' || !left) return record
  await world.clock.advance(stepMs)
  return awaitSettled(world, parent, left - 1)
}

/**
 * Drives the engine kit's coordinator tick once, which starts a queued gate, and waits for the gate's outcome; the kit's session is
 * started first when this driver has not started it, since its start registers the tick.
 * @param $ - The test engine.
 * @param world - The world.
 * @param parent - The parent branch.
 * @returns The gate record once settled.
 */
export async function driveKitGate($: Engine, world: World, parent = 'par'): Promise<MergeGateRecord | undefined> {
  if (!startedWorlds.has(world)) {
    startedWorlds.add(world)
    await startSession($)
  }
  await world.clock.advance(tickMs)
  return awaitSettled(world, parent)
}

/**
 * Runs a coordinator tick's gate work through a direct port, as the tick of the load that queued the gate does, and waits for the outcome.
 * @param world - The world.
 * @param port - The direct port whose load queued the gate.
 * @param parent - The parent branch.
 * @returns The gate record once settled.
 */
export async function driveDirectGate(world: World, port: EnginePort, parent = 'par'): Promise<MergeGateRecord | undefined> {
  await tickMergeGates(port)
  return awaitSettled(world, parent)
}

/**
 * Names the children an outcome tells the coordinator to call merge_child with.
 * @param text - The outcome.
 * @returns The children with their tips, or none when the outcome names nothing to merge.
 */
export function readRecall(text: string): { branch: string; tip: string }[] {
  const named = recallPattern.exec(text)?.[1]
  return named ? named.split(', ').map(entry => ({ branch: entry.slice(0, entry.lastIndexOf('@')), tip: entry.slice(entry.lastIndexOf('@') + 1) })) : []
}

/**
 * Merges through the merge_child tool as a coordinator does: the call queues the gate, the kit's tick runs it, and the call is made again
 * with the children the outcome names, which answers the outcome and moves the parent; a call that queues nothing is answered as it is.
 * @param $ - The test engine.
 * @param world - The world.
 * @param args - The first call's arguments, as the tool takes them.
 * @returns The first call's answer when it queued nothing, else the recall's answer, which leads with the outcome, or a second call on the
 * same children when the outcome names nothing to merge.
 */
export async function mergeThroughGate($: Engine, world: World, args: object): Promise<ToolOutcome> {
  const first = await callModTool($, 'merge_child', args)
  const parent = /gate queued for (\S+):/.exec(first.text)?.[1]
  if (!parent) return first
  const settled = await driveKitGate($, world, parent)
  const recall = settled?.outcome?.end === 'unknown' ? [] : readRecall(settled?.outcome?.text ?? '')
  const again = recall.length === 1 ? { child: recall[0]!.branch, tip: recall[0]!.tip } : recall.length ? { children: recall } : args
  return callModTool($, 'merge_child', again)
}
