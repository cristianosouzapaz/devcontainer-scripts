/** The interval between background session refreshes. */
export const tickMs = 60000

/** How long a unit's workspace close may take, its command and the wait for its workspace to leave the host's listing together. */
export const exitWaitMs = 30000

/** How long a session start waits for the mod's tools to register before it shows them as not registered: far past a normal registration, well inside the mail stall. */
export const registrationBoundMs = 30000

/**
 * Bounds the age of cached GitHub reachability, issue metadata and mutable delivery facts.
 */
export const githubTtlMs = 60000

/**
 * Converts timeout minutes to milliseconds.
 */
export const minuteMs = 60000

/** How old a temporary file must be before a sweep removes it: it outlives one write or capture only when its session crashed. */
export const temporaryExpiryMs = 24 * 60 * minuteMs

/**
 * How long after each attempt's transport ack a question, blocked or cancel must get its reply, five ticks; the next attempt is due only
 * once its receiver's host also shows it idle with its turn settled for a tick, never while it works or waits on a dialog.
 */
export const replyDeadlineMs = 5 * minuteMs
