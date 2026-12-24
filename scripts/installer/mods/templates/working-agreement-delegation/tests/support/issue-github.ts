import './world'
export * from '../../.claude-plugin/types/working-agreement/tests/support/issue-github'

/**
 * Reads a body the fake stores as the mod composed it, without the hidden write marker a write made once appends on GitHub.
 * @param body - The body as stored.
 * @returns The body as composed.
 */
export const composedBody = (body: string): string => body.replace(/\n<!-- wa-write:[0-9a-f-]{36} -->$/, '')
