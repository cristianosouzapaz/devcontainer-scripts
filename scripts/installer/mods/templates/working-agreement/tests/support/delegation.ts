import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { noFlow } from './builders'
import { callModTool } from './helpers'
import { createIssueGithub, ticket } from './issue-github'
import type { IssueGithub } from './issue-github'
import { buildScope, createWorld, scopeFile, seedDelegation } from './world'
import type { Options } from './world'

/** A scope file that delegates issue 1 to the coordinator session coord. */
export const unitScope = buildScope('coord', [1])

/** The type and priority labels every issue carries, so an edit changes triage alone. */
export const typed = ['type::feat', 'priority::medium']

/** The decision fields a delegated triage write carries. */
export const decisionFields = { alternatives: '- leave it needs-info', reason: 'The ticket is complete.', cost: 'low' }

/** A delegated spec as issue_create takes it, with every required section. */
export const spec = { title: 'feat(mod): delegated spec', kind: 'spec', triage: 'ready-for-agent', type: 'feat', priority: 'medium',
  sections: { Problem: 'It.', Solution: 'This.', 'Acceptance criteria': '- [ ] works' } }

/**
 * Builds a session in Small feature on issue 1, whose issue carries the given labels.
 * @param labels - The labels of issue 1.
 * @returns The world options.
 */
export const smallFeatureOn1 = (labels: string[]): Options => ({ session: { flow: 'small-feature', issues: [1], info: { 1: { title: 'a', labels } } } })

/**
 * Reads a coordinator's scope file as the mod wrote it.
 * @param world - The test's world.
 * @param sessionId - The coordinator session.
 * @returns The decoded scope, or undefined when there is none.
 */
export const readScope = (world: ReturnType<typeof createWorld>, sessionId = 'sid'): unknown => {
  const text = world.files.get(scopeFile(sessionId))
  return text === undefined ? undefined : JSON.parse(text)
}

/**
 * Creates the ticket through the mod's tool.
 * @param $ - The test's engine.
 * @returns The text the model reads.
 */
export const createTicket = async ($: Engine): Promise<string> => (await callModTool($, 'issue_create', { ...ticket, triage: 'needs-triage' })).text

/**
 * Builds a delegated unit for issue 3 on a GitHub that keeps its issues and comments.
 * @param on - The test's engine hooks.
 * @param issues - The issues the coordinator's scope delegates.
 * @param options - The world's options beyond gh, such as the session.
 * @returns The fake GitHub.
 */
export function createDelegatedUnit(on: On, issues = [3], options: Partial<Options> = {}): IssueGithub {
  const github = createIssueGithub({ issues: { 3: {} } })
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, isSleepInstant: true, ...options, gh: github.gh })
  seedDelegation(world, 'coord', issues, { spawned: [1, 3, 7] })
  return github
}

/**
 * Builds a Delegated review of a decision comment on issue 3, with the given outcome.
 * @param comment - The id of the decision comment reviewed.
 * @param outcome - The review's outcome.
 * @returns The review comment body.
 */
export const review = (comment: number, outcome: string): string => `## Delegated review\n\n### Decision\nhttps://github.com/o/r/issues/3#issuecomment-${comment}\n\n### Outcome\n${outcome}`
