import type { EnginePort } from './engine-port'

/** Marks the error a cache-only observation throws on a GitHub fact its cache lacks. */
export const cacheMissMark = 'GitHub fact not cached'

/**
 * Refuses a GitHub read in a cache-only observation, before any cache entry is written.
 * @param port - The observation's port.
 */
export function refuseUncached(port: EnginePort): void {
  if (port.isGithubCacheOnly) throw new Error(cacheMissMark)
}
