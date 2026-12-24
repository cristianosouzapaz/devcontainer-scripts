import type { FlowRow } from '../../types'
import { delegationMemory } from './delegation-memory'
import { createFaultRegistry } from './faults'
import type { SectionRow } from './layer-port'
import { toSectionRow } from './section-rows'
import type { LayerFault } from './section-rows'

const registry = createFaultRegistry(() => delegationMemory.faults)

/** The delegation layer's fault registry, over the faults the layer holds, apart from the core's. */
export const { clearFault, readFault, readFaultKind, listFaultKeys, describeFaultRows } = registry

/** Holds a layer fault, with the short state its section shows, under its key until it resolves. */
export const raiseFault: (key: string, fault: LayerFault) => void = registry.raiseFault

/**
 * Lists the rows of every fault the layer holds, as its prompt lines and `/flow report` show them.
 * @returns The rows, in the order the faults were raised.
 */
// why: no list of keys, so a fault added later can never go unlisted.
export const describeLayerFaults = (): FlowRow[] => describeFaultRows([''])

/**
 * Lists the section's rows of the faults the layer holds, the informative one left out.
 * @returns The rows, in the order the faults were raised.
 */
export const listFaultRows = (): SectionRow[] => [...delegationMemory.faults.values()].flatMap(fault => fault.state === undefined ? [] : [toSectionRow(fault.kind, fault.state)])
