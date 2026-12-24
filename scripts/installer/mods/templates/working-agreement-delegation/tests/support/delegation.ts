import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { noFlow } from './builders'
export { smallFeatureOn1 } from './builders'
import { callModTool } from './helpers'
import { createIssueGithub, ticket } from './issue-github'
import type { IssueGithub } from './issue-github'
import { buildScope, createTestPort, createWorld, scopeFile, seedDelegation } from './world'
import type { Options, World } from './world'
import { commentMarker, oweComment } from '../../hooks/core/owed-comment'
import type { OwedComment } from '../../hooks/core/owed-comment'
import { composeDecision } from '../../hooks/domain/delegated-decision'

/** A scope file that delegates issue 1 to the coordinator session coord. */
export const unitScope = buildScope('coord', [1])

/** The type and priority labels every issue carries, so an edit changes triage alone. */
export const typed = ['type::feat', 'priority::medium']

/** A delegated spec as issue_create takes it, with every required section. */
export const spec = { title: 'feat(mod): delegated spec', kind: 'spec', triage: 'ready-for-agent', type: 'feat', priority: 'medium',
  sections: { Problem: 'It.', Solution: 'This.', 'Acceptance criteria': '- [ ] works' } }

/** A required delegated decision as a coordinator posts it with issue_comment, before the triage or body edit that rests on it. */
export const requiredDecision = (cost = 'medium'): string => '## Delegated decision\n\n### Question\nSet the triage?\n\n### Alternatives considered\n- leave it\n\n' +
  `### Choice\nSet it.\n\n### Reason\nThe ticket is complete.\n\n### Cost of going back\n${cost}`

/**
 * Owes the required decision of a delegated triage on an issue, as a tool that acts first owes its decision: recorded, then posted once.
 * @param world - The test world.
 * @param issue - The issue.
 * @returns The owed comment's URL once posted, and its note.
 */
export function oweTriageDecision(world: World, issue: number): Promise<OwedComment> {
  const id = `triage-${issue}`
  return oweComment(createTestPort(world), issue, id, composeDecision({ action: 'answer', question: `Set #${issue}'s triage to ready-for-agent?`,
    alternatives: '- leave it needs-info', choice: `Set #${issue}'s triage to ready-for-agent. ${commentMarker(id)}`, reason: 'The ticket is complete.', cost: 'medium' }))
}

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
