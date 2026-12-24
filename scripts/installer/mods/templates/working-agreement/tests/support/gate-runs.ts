import type { GateRunEnqueue, GateRunRead } from '../../types'
import type { EnginePort } from '../../hooks/core/engine-port'
import { enqueueRun, readRun, tickGateRuns } from '../../hooks/core/gate-runs'
import type { World } from './world'

/** How far each clock step moves, so a gate that waits out a queue or CI deadline still settles within the steps. */
const stepMs = 5000
/** How many clock steps a gate gets to reach its outcome before the driver gives up and returns its state as it stands. */
const gateSteps = 1000

/**
 * Enqueues a gate run as the delegation layer asks for it, then runs the core's tick over it, a clock step apart, until it is settled.
 * @param world - The world.
 * @param port - The direct port whose load runs the gate.
 * @param request - The gate.
 * @returns The run's state once settled.
 * @throws When the core did not enqueue it.
 */
export async function driveGateRun(world: World, port: EnginePort, request: GateRunEnqueue): Promise<GateRunRead> {
  const enqueued = await enqueueRun(port, request)
  if (enqueued.kind !== 'enqueued') throw new Error(`the gate was not enqueued: ${JSON.stringify(enqueued)}`)
  const step = async (left: number): Promise<GateRunRead> => {
    await tickGateRuns(port)
    const read = await readRun(port, enqueued.runId)
    if (left <= 0 || read.kind !== 'pending') return read
    await world.clock.advance(stepMs)
    return step(left - 1)
  }
  return step(gateSteps)
}
