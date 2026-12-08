import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { CommandRunResult } from 'claude-code'

import { noFlow } from '../support/builders'
import { callModTool, readCurrentStep, readFlowStatus } from '../support/helpers'
import { createIssueGithub, defaultIssueLabels } from '../support/issue-github'
import type { IssueGithub } from '../support/issue-github'
import { test } from '../support/kit'
import { createWorld, dispatchCommand } from '../support/world'
import type { Options } from '../support/world'

/** The type and priority labels a typed issue carries on GitHub. */
const typed = ['type::feat', 'priority::medium']
/** The issue_create fields of an out-of-scope bug report. */
const bug = {
  title: 'fix(mod): an out-of-scope finding', kind: 'bug', triage: 'needs-triage', type: 'fix', priority: 'medium',
  sections: { Observed: 'It breaks.', Expected: 'It works.', Evidence: 'A log.', Impact: 'Users.' },
}

/**
 * Builds a ticket under a parent, or with none.
 * @param triage - Its triage label.
 * @param parent - Its native parent, if any.
 * @param labels - Its other labels.
 * @returns The issue_create fields.
 */
const ticketUnder = (triage: string, parent?: number, labels: string[] = []): Record<string, unknown> => ({
  title: 'feat(mod): a ticket', kind: 'ticket', triage, type: 'feat', priority: 'medium', ...(parent ? { parent } : {}), ...(labels.length ? { labels } : {}),
  sections: { 'Parent': parent ? `#${parent}` : 'none', 'What to build': 'It.', 'Acceptance criteria': '- [ ] works', 'Blocked by': 'none' },
})

/**
 * Builds a declared issue 1, which this session did not create, with the given labels and flow.
 * @param flow - The declared flow.
 * @param labels - The labels GitHub reports on issue 1.
 * @param github - The fake GitHub.
 * @returns The world's options.
 */
const declaredOn1 = (flow: string, labels: string[], github: IssueGithub): Options => ({
  session: { flow, issues: [1], info: { 1: { title: 'x', labels } } }, issueLabels: { 1: labels }, gh: github.gh,
})

/**
 * Reads the refusal or error of an issue tool call.
 * @param $ - The test's engine.
 * @param tool - The issue tool.
 * @param fields - Its fields.
 * @returns The refusal, or undefined when the call succeeded.
 */
async function refusalOf($: Engine, tool: string, fields: Record<string, unknown>): Promise<string | undefined> {
  const outcome = await callModTool($, tool, fields)
  return outcome.deny ?? (outcome.isError ? outcome.text : undefined)
}

/**
 * Types a slash command in the prompt box, as the user does.
 * @param $ - The test's engine.
 * @param command - The command's name.
 * @returns What it answered.
 */
const typeCommand = ($: Engine, command: string): Promise<CommandRunResult> =>
  dispatchCommand(() => $.command.run({ command, args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } }))

// contract: a unit declared on an issue already ready-for-agent, which this session did not create, shows Grill and Spec done with no skill, and no guard refuses its work
test('an issue ready when declared has Grill and Spec done, and its writes stay free', async ($, on) => {
  const github = createIssueGithub({ issues: { 1: { labels: ['ready-for-agent', ...typed] } } })
  createWorld(on, { branch: 'feat' }, declaredOn1('small-feature', ['ready-for-agent', ...typed], github))
  const status = await readFlowStatus($)
  expect(status).toContain('✓ Grill')
  expect(status).toContain('✓ Spec')
  expect(await readCurrentStep($)).toBe('Code')
  expect(await refusalOf($, 'issue_edit', { number: 1, triage: 'ready-for-agent' })).toBeUndefined()
})

for (const [flow, fields] of [['fix', bug], ['small-feature', ticketUnder('needs-triage')]] as const) {
  // contract: a needs-triage bug filed in a Fix session and a needs-triage ticket filed in a Small feature session, each with its issue declared, are created and bind nothing
  test(`a needs-triage finding filed in a declared ${flow} is created and binds nothing`, async ($, on) => {
    const github = createIssueGithub({ issues: { 1: { labels: ['ready-for-agent', ...typed] } } })
    const world = createWorld(on, { branch: 'feat' }, declaredOn1(flow, ['ready-for-agent', ...typed], github))
    expect(await refusalOf($, 'issue_create', fields)).toBeUndefined()
    expect(github.issues.has(101)).toBe(true)
    expect(world.sessions.get('sid')?.unit?.issues).toEqual([1])
  })
}

// contract: a child that is not ready can be created under the declared issue
test('a child that is not ready is created under the declared issue', async ($, on) => {
  const github = createIssueGithub({ issues: { 1: { labels: ['ready-for-agent', ...typed] } } })
  createWorld(on, { branch: 'feat' }, declaredOn1('small-feature', ['ready-for-agent', ...typed], github))
  expect(await refusalOf($, 'issue_create', ticketUnder('needs-triage', 1))).toBeUndefined()
})

// contract: a session with no flow can type /triage and /to-spec, and can create and label issues
test('a session with no flow types user-step skills and writes issues freely', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: ['needs-triage', ...typed] } } })
  createWorld(on, { branch: 'feat' }, { session: noFlow, gh: github.gh })
  for (const command of ['triage', 'to-spec']) expect((await typeCommand($, command)).text ?? '').not.toContain('/flow skip')
  expect(await refusalOf($, 'issue_create', ticketUnder('ready-for-agent'))).toBeUndefined()
  expect(await refusalOf($, 'issue_edit', { number: 7, triage: 'ready-for-agent' })).toBeUndefined()
})

for (const [flow, skill] of [['small-feature', 'grilling'], ['fix', 'diagnosing-bugs']] as const) {
  // contract: the main agent's Skill grilling and Skill diagnosing-bugs are never refused
  test(`the main agent's Skill ${skill} is never refused`, async ($, on) => {
    createWorld(on, { branch: 'feat' }, { session: { flow, issues: [1], info: { 1: { title: 'x', labels: [] } } }, issueLabels: { 1: [] } })
    expect((await $.tool.call({ tool: 'Skill', skill } as never)).deny).toBeUndefined()
  })
}

// contract: a wayfinder decision ticket made ready under the map with no to-tickets is never refused
test('a wayfinder ticket made ready under the map needs no to-tickets', async ($, on) => {
  const labels = [...defaultIssueLabels, 'wayfinder:map', 'wayfinder:task']
  const github = createIssueGithub({ labels, issues: { 1: { labels: ['ready-for-agent', 'wayfinder:map', ...typed] } } })
  createWorld(on, { branch: 'feat' }, { ...declaredOn1('large-feature', ['ready-for-agent', 'wayfinder:map', ...typed], github),
    subIssues: { 1: [{ number: 9, state: 'closed', labels: ['wayfinder:task'] }] } })
  expect(await refusalOf($, 'issue_create', { ...ticketUnder('needs-triage', 1, ['wayfinder:task']), kind: 'decision', sections: { Question: 'Which?' } })).toBeUndefined()
  expect(await refusalOf($, 'issue_edit', { number: 101, triage: 'ready-for-agent' })).toBeUndefined()
})
