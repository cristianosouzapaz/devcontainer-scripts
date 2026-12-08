/**
 * Formats the signal when present, otherwise the exact exit code.
 * @param code - The process exit code.
 * @param signal - The process termination signal.
 * @returns The short exit description.
 */
export const formatExit = (code: number | null, signal: string | null): string => signal ? `signal ${signal}` : `exit ${code}`
