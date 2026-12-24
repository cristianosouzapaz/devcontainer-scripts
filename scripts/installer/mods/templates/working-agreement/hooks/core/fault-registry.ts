import { createFaultRegistry } from './faults'
import { sessionMemory } from './session-memory'

/** The core's fault registry, over the faults this load holds; the delegation layer holds its own. */
export const { raiseFault, clearFault, readFault, describeFaultRows } = createFaultRegistry(() => sessionMemory.faults)
