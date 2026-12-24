import type { IssueGithub } from './issue-github'
import { underTest } from './under-test'
import { root } from './world'
import type { createWorld } from './world'

/** The labels of an issue that carries every required field: ready for an agent, a fix, high priority. */
export const complete = ['ready-for-agent', 'type::fix', 'priority::high']

/**
 * Starts a world on a feature branch with this GitHub and, when given, this approved issues config.
 * @param on - The test's hook registration.
 * @param github - The fake GitHub.
 * @param issues - The config's issues section, or undefined for none.
 */
export function createTrackerWorld(on: Parameters<typeof createWorld>[0], github: IssueGithub, issues?: object): void {
  const text = issues && JSON.stringify({ issues })
  const world = underTest.createWorld(on, { branch: 'feat' }, { gh: github.gh, ...(text ? { approvedConfig: text } : {}) })
  if (text) world.files.set(`${root}/.claude/working-agreement.json`, text)
}

/**
 * Lists the gh calls that write.
 * @param github - The fake GitHub.
 * @returns The write calls' first two words.
 */
export const writes = (github: IssueGithub): string[] => github.calls.filter(args => args[0] === 'issue' || args.includes('POST') || args.includes('PATCH')).map(args => args.slice(0, 2).join(' '))
