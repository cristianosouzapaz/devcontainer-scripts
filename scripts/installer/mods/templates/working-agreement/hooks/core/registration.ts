import { pluginName } from '../domain/plugin'
import { formatError, settle } from '../lib/result'
import { logFailure } from './best-effort'
import type { EnginePort } from './engine-port'
import type { FaultRegistry } from './faults'
import { registrationBoundMs } from './timing'

/** A registration of a part of the mod's surface, over one owner's faults. */
export interface Registration {
  /** Registers a part of the surface within its bound, settling its fault from how it went. */
  registerSurfaceWithin: (port: EnginePort, register: () => Promise<void>, fault: string) => Promise<void>
  /** Sets what runs once a registration that answered after its bound settled; a later call replaces it. */
  onLateRegistration: (listener: (port: EnginePort) => Promise<void>) => void
}

/** What runs once a registration that answered after its bound settled. */
type Listener = (port: EnginePort) => Promise<void>

/** The owner's holder of its late listener, in its module state, so a reload builds it again. */
export interface LateListener { read: () => Listener | null; write: (listener: Listener) => void }

/**
 * Builds the registration of one owner, the core or the delegation layer, over its own faults and late listener, kept for the load. A registration that
 * failed is held under its fault key; one that only gave no answer within its bound is held under `<key>:late`, so a reader of the keys
 * alone tells a failure from a wait for its outcome.
 * @param faults - The owner's fault registry.
 * @param late - The owner's holder of the late listener, in its module state.
 * @param describe - Words a failure of the owner's tools from its cause.
 * @returns The registration.
 */
export function createRegistration(faults: Pick<FaultRegistry, 'raiseFault' | 'clearFault'>, late: LateListener, describe: (cause: string) => string): Registration {
  /**
   * Applies a registration's outcome to the failure shown.
   * @param port - The engine calls.
   * @param error - Why it failed, or null once registered.
   * @param isLate - Whether the error is only that no answer came within the bound, which the registration's own answer still settles.
   * @param fault - The fault key its failure is held under.
   */
  function applyRegistration(port: EnginePort, error: string | null, isLate: boolean, fault: string): void {
    faults.clearFault(fault)
    faults.clearFault(`${fault}:late`)
    if (error === null) return
    const text = describe(error)
    faults.raiseFault(isLate ? `${fault}:late` : fault, { kind: isLate ? 'tools-late' : 'tools-failed', text, cause: error })
    port.logDebug(`${pluginName}: ${text}`)
    port.toast(text)
  }

  return {
    /**
     * Registers a part of the mod's surface, and settles how it went once it answers or its bound passes: a success clears its fault, a
     * failure or no answer is shown with its cause; a registration that answers after its bound still applies. A bound
     * wait the host cancelled, as a reload cancels the replaced load's waits, decides nothing: the registration's own answer does.
     * @param port - The engine calls.
     * @param register - The registration.
     * @param fault - The fault key its failure is held under, starting with `tools`.
     * @returns Once the outcome is applied; never rejects.
     */
    registerSurfaceWithin: async (port, register, fault) => {
      const bound = new AbortController()
      const registered = register().then(() => null, (error: unknown) => formatError(error))
      const wait = `no answer within ${registrationBoundMs / 1000} s`
      // why: the engine never meters a $ call, so a registration that hangs would otherwise hold the start, and hide its failure, forever.
      const expired = port.clock.sleep(registrationBoundMs, bound.signal).then(() => wait, () => registered)
      const outcome = await Promise.race([registered, expired])
      bound.abort()
      applyRegistration(port, outcome, outcome === wait, fault)
      if (outcome === wait) {
        void registered.then(async error => {
          applyRegistration(port, error, false, fault)
          const listener = late.read()
          if (listener) logFailure(port, 'late registration', await settle(listener(port)))
        })
      }
    },
    onLateRegistration: listener => { late.write(listener) },
  }
}
