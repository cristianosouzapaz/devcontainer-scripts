import { moduleState } from '../lib/module-state'
import type { ProcessHost } from '../../types'
import type { EnginePort } from './engine-port'
import { clearFault, raiseFault, readFault } from './fault-registry'
import { readHostIdentity } from './host-judge'

/** The fault this load holds while its own process identity cannot be read. */
const faultKey = 'host-identity'

/** This load's own identity by session, once a read found it whole: it never changes within a load, so a later failed read keeps it. */
const known = moduleState((): Record<string, ProcessHost> => ({}))

/**
 * Reads this process's full identity, the one a record names so another session can judge whether it still runs, kept for the load.
 * @param port - The engine calls.
 * @param session - The session the identity is kept for, when the caller already read it.
 * @returns The identity, or null where the host does not expose all of it.
 */
export async function stampHost(port: EnginePort, session?: string): Promise<ProcessHost | null> {
  const id = session ?? await port.readSessionId()
  const memo = known[id]
  if (memo) return memo
  const { host, cause } = await readHostIdentity(port)
  noteIdentity(port, cause)
  if (host) known[id] = host
  return host
}

/**
 * Keeps why this process's identity cannot be read where the pane and `/flow status` show it, logging a new cause once, since other
 * sessions then cannot judge this one live; it clears with the next full read.
 * @param port - The engine calls.
 * @param cause - Why, or null once the identity was read.
 */
function noteIdentity(port: EnginePort, cause: string | null): void {
  if (cause === null) { clearFault(faultKey); return }
  const text = `this session's process identity is incomplete: ${cause}, so other sessions cannot judge it live`
  if (cause !== readFault(faultKey)) port.logDebug(`working-agreement: ${text}`)
  raiseFault(faultKey, { kind: 'host-fault', cause, text })
}
