import { isSafeInteger } from '../lib/guards'

export const spawnConfig = { limit: 4, continueAtUsageLimit: false }

/**
 * Sets how many spawned units may run at once, from the plugin's configuration.
 * @param limit - The configured cap; anything but a positive integer keeps the default.
 */
export function setSpawnLimit(limit: unknown): void {
  if (isSafeInteger(limit) && limit > 0) spawnConfig.limit = limit
}

/**
 * Sets whether unit sessions wait out a usage limit and continue on their own, from the plugin's configuration.
 * @param value - The configured option; anything but true leaves it off.
 */
export function setContinueAtUsageLimit(value: unknown): void {
  spawnConfig.continueAtUsageLimit = value === true
}
