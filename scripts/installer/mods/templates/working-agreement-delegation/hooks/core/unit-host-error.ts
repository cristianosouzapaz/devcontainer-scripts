/**
 * What a failed host call means for its caller, in no host's words: the unit's session is busy or unavailable, as while the host restores it, the host
 * refused the call as given, or the session started but did not get ready.
 */
export type HostOutcome = 'resuming' | 'refused' | 'not-ready'

/** A failed host call, carrying its host-neutral outcome when the host named one, and the checkout a failed start had already opened. */
export class UnitHostError extends Error {
  /**
   * @param message - What the host reported.
   * @param outcome - The host-neutral outcome, when the host named one.
   * @param path - The checkout a start opened before it failed, which its spawn record must name for the unit to be listed.
   */
  constructor(message: string, readonly outcome?: HostOutcome, readonly path?: string) {
    super(message)
  }
}
