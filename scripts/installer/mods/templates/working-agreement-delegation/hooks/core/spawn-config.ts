import { isSafeInteger } from '../lib/guards'

export const spawnConfig = { limit: 4, continueAtUsageLimit: false, isAutoHandoff: true }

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

/**
 * Sets whether a delegated unit hands itself off, when the user's configuration gives a boolean.
 * @param value - The configured option.
 */
export function setAutoHandoff(value: unknown): void {
  if (typeof value === 'boolean') spawnConfig.isAutoHandoff = value
}
