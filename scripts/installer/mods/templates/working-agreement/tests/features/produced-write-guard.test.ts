import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { noFlow } from '../support/builders'
import { callModTool, declareFlow, readCurrentStep, readFlowStatus, startSkill } from '../support/helpers'
import { createIssueGithub, defaultIssueLabels } from '../support/issue-github'
import type { IssueGithub } from '../support/issue-github'
import { test } from '../support/kit'
import { createWorld } from '../support/world'
import type { Checkout, Options } from '../support/world'

/** The type and priority labels a typed issue carries on GitHub. */
const typed = ['type::feat', 'priority::medium']
/** The repository's labels, with the map label added. */
const labels = [...defaultIssueLabels, 'wayfinder:map']

/** The issue_create fields of a producing spec. */
const spec = {
  title: 'feat(mod): produced spec', kind: 'spec', triage: 'ready-for-agent', type: 'feat', priority: 'medium',
  sections: { 'Problem': 'It breaks.', 'Solution': 'Fix it.', 'Acceptance criteria': '- [ ] works' },
}
/** The issue_create fields of a producing bug report. */
const bug = {
  title: 'fix(mod): produced bug', kind: 'bug', triage: 'ready-for-agent', type: 'fix', priority: 'medium',
  sections: { Observed: 'It breaks.', Expected: 'It works.', Evidence: 'A log.', Impact: 'Users.' },
}
/** The issue_create fields of a producing map. */
const map = { title: 'feat(mod): produced map', kind: 'decision', triage: 'needs-triage', type: 'feat', priority: 'medium', labels: ['wayfinder:map'], sections: { Destination: 'There.' } }

/**
 * Builds a ticket under a parent, or with none.
 * @param triage - Its triage label.
 * @param parent - Its native parent, if any.
 * @returns The issue_create fields.
 */
const ticketUnder = (triage: string, parent?: number): Record<string, unknown> => ({
  title: 'feat(mod): a ticket', kind: 'ticket', triage, type: 'feat', priority: 'medium', ...(parent ? { parent } : {}),
  sections: { 'Parent': parent ? `#${parent}` : 'none', 'What to build': 'It.', 'Acceptance criteria': '- [ ] works', 'Blocked by': 'none' },
})

/**
 * Reads a refusal from a mod tool's outcome.
 * @param $ - The test's engine.
 * @param tool - The issue tool.
 * @param fields - Its fields.
 * @returns The refusal's text, or undefined when the call succeeded.
 */
async function refusalOf($: Engine, tool: string, fields: Record<string, unknown>): Promise<string | undefined> {
  const outcome = await callModTool($, tool, fields)
  return outcome.deny ?? (outcome.isError ? outcome.text : undefined)
}

/**
 * Starts a world on a GitHub that keeps its issues, with the session given.
 * @param on - The test's hook registration.
 * @param github - The fake GitHub.
 * @param options - The world's options beyond gh.
 * @param git - The checkout.
 */
function createGuardWorld(on: Parameters<typeof createWorld>[0], github: IssueGithub, options: Options = { session: noFlow }, git: Checkout = { branch: 'feat' }): void {
  createWorld(on, git, { ...options, gh: github.gh })
}

/**
 * Builds a declared issue 1, which this session did not create, with the given labels and flow.
 * @param flow - The declared flow.
 * @param issueLabels - The labels GitHub reports on issue 1.
 * @param parent - Issue 1's native parent, if any.
 * @returns The world's options.
 */
const declaredOn1 = (flow: string, issueLabels: string[], parent?: number): Options => ({
  session: { flow, issues: [1], info: { 1: { title: 'x', labels: issueLabels, ...(parent ? { parent } : {}) } } }, issueLabels: { 1: issueLabels },
  ...(parent ? { parents: { 1: parent } } : {}),
})

// group: Provenance
// contract: a ticket this session created, then declared and made ready on GitHub, leaves Grill and Spec undone: provenance outweighs the label
test('a created ticket declared and made ready on GitHub leaves Grill and Spec undone', async ($, on) => {
  const github = createIssueGithub()
  createGuardWorld(on, github)
  await declareFlow($, 'small-feature')
  expect(await refusalOf($, 'issue_create', ticketUnder('needs-triage'))).toBeUndefined()
  github.issues.get(101)!.labels.push('ready-for-agent')
  expect((await declareFlow($, 'small-feature', [101])).deny).toBeUndefined()
  expect(await readCurrentStep($)).toBe('Grill')
  expect(await readFlowStatus($)).not.toContain('✓ Spec')
})

// contract: an issue created before any flow is declared is this session's once declared, so Grill and Spec stay undone though GitHub labels it ready
test('an issue created before a flow is declared counts as this session\'s', async ($, on) => {
  const github = createIssueGithub()
  createGuardWorld(on, github)
  expect(await refusalOf($, 'issue_create', spec)).toBeUndefined()
  expect((await declareFlow($, 'small-feature', [101])).deny).toBeUndefined()
  expect(await readCurrentStep($)).toBe('Grill')
  expect(await readFlowStatus($)).not.toContain('✓ Spec')
})

// contract: provenance survives the attach and the hop to the unit's branch, so Spec still needs to-spec
test('provenance survives the attach and the hop to the unit\'s branch', async ($, on) => {
  const github = createIssueGithub()
  const git: Checkout = { branch: 'main' }
  createGuardWorld(on, github, { session: noFlow }, git)
  await declareFlow($, 'small-feature')
  await startSkill($, 'grilling')
  expect(await refusalOf($, 'issue_create', ticketUnder('needs-triage'))).toBeUndefined()
  github.issues.get(101)!.labels.push('ready-for-agent')
  expect((await declareFlow($, 'small-feature', [101])).deny).toBeUndefined()
  git.branch = 'feat'
  expect((await declareFlow($, 'small-feature', [101])).deny).toBeUndefined()
  expect(await readCurrentStep($)).toBe('Spec')
})

// group: Spec, Triage and Map writes
// contract: issue_edit setting ready-for-agent on the declared issue of a Small feature with no to-spec is refused
test('an edit making the declared issue ready with no to-spec is refused', async ($, on) => {
  const github = createIssueGithub({ issues: { 1: { labels: ['needs-triage', ...typed] } } })
  createGuardWorld(on, github, declaredOn1('small-feature', ['needs-triage', ...typed]))
  expect(await refusalOf($, 'issue_edit', { number: 1, triage: 'ready-for-agent' })).toContain('/to-spec')
  expect(github.issues.get(1)?.labels).not.toContain('ready-for-agent')
})

for (const to of ['ready-for-agent', 'ready-for-human']) {
  // contract: in a Fix, setting ready-for-agent or ready-for-human by issue_edit with no triage is refused
  test(`a Fix edit setting ${to} with no triage is refused`, async ($, on) => {
    const github = createIssueGithub({ issues: { 1: { labels: ['needs-triage', ...typed] } } })
    createGuardWorld(on, github, declaredOn1('fix', ['needs-triage', ...typed]))
    expect(await refusalOf($, 'issue_edit', { number: 1, triage: to })).toContain('/triage')
  })
}

// contract: a Fix's producing bug create with no triage is refused, and inside triage it binds
test('a Fix\'s producing bug create needs triage and binds inside it', async ($, on) => {
  const github = createIssueGithub()
  createGuardWorld(on, github)
  await declareFlow($, 'fix')
  expect(await refusalOf($, 'issue_create', bug)).toContain('/triage')
  expect(github.issues.size).toBe(1)
  await startSkill($, 'triage')
  expect(await refusalOf($, 'issue_create', bug)).toBeUndefined()
  const status = await readFlowStatus($)
  expect(status).toContain('#101')
  expect(status).not.toContain('issue not yet created')
})

// contract: a Large feature's producing map create with no wayfinder is refused, and inside wayfinder it binds
test('a Large feature\'s map create needs wayfinder', async ($, on) => {
  const github = createIssueGithub({ labels })
  createGuardWorld(on, github)
  await declareFlow($, 'large-feature')
  expect(await refusalOf($, 'issue_create', map)).toContain('/wayfinder')
  await startSkill($, 'wayfinder')
  expect(await refusalOf($, 'issue_create', map)).toBeUndefined()
  expect(await readFlowStatus($)).not.toContain('issue not yet created')
})

// contract: an edit adding wayfinder:map to a Large feature's declared issue with no wayfinder is refused
test('an edit adding wayfinder:map to the declared issue with no wayfinder is refused', async ($, on) => {
  const github = createIssueGithub({ labels, issues: { 1: { labels: ['needs-triage', ...typed] } } })
  createGuardWorld(on, github, declaredOn1('large-feature', ['needs-triage', ...typed]))
  expect(await refusalOf($, 'issue_edit', { number: 1, labels: ['wayfinder:map'] })).toContain('/wayfinder')
})

for (const parent of [1, 50]) {
  // group: Tickets writes
  // contract: with no to-tickets, a ready child create, an edit making a child ready, attaching a ready issue and re-parenting a made-ready issue are refused, under the declared issue and under its native parent
  test(`every route to a ready child under #${parent} needs to-tickets`, async ($, on) => {
    const github = createIssueGithub({ issues: { 1: { labels: ['ready-for-agent', ...typed], parent: 50 }, 50: { labels: ['needs-triage', ...typed] } } })
    createGuardWorld(on, github, declaredOn1('small-feature', ['ready-for-agent', ...typed], 50))
    expect(await refusalOf($, 'issue_create', ticketUnder('ready-for-agent', parent))).toContain('/to-tickets')
    expect(await refusalOf($, 'issue_create', ticketUnder('needs-triage', parent))).toBeUndefined()
    expect(await refusalOf($, 'issue_edit', { number: 102, triage: 'ready-for-agent' })).toContain('/to-tickets')
    expect(await refusalOf($, 'issue_create', ticketUnder('ready-for-agent'))).toBeUndefined()
    expect(await refusalOf($, 'issue_edit', { number: 103, parent })).toContain('/to-tickets')
    expect(await refusalOf($, 'issue_create', ticketUnder('needs-triage'))).toBeUndefined()
    expect(await refusalOf($, 'issue_edit', { number: 104, triage: 'ready-for-agent' })).toBeUndefined()
    expect(await refusalOf($, 'issue_edit', { number: 104, parent })).toContain('/to-tickets')
  })
}

// contract: a ready ticket whose create timed out and landed later is still this session's: attaching it under the declared issue with no to-tickets is refused
test('a timed-out ticket that lands later needs to-tickets to join the declared issue', async ($, on) => {
  const github = createIssueGithub({ issues: { 1: { labels: ['ready-for-agent', ...typed] } } })
  const held: string[][] = []
  createGuardWorld(on, { ...github, gh: args => {
    if (args[0] !== 'issue' || args[1] !== 'create') return github.gh(args)
    held.push(args)
    return { exitCode: 1, stderr: 'Post "https://api.github.com/graphql": read tcp 10.0.0.2:51234->140.82.121.6:443: i/o timeout' }
  } }, declaredOn1('small-feature', ['ready-for-agent', ...typed]))
  expect((await callModTool($, 'issue_create', ticketUnder('ready-for-agent'))).text).toContain('may have been written')
  for (const args of held) github.gh(args)
  expect(await refusalOf($, 'issue_edit', { number: 101, parent: 1 })).toContain('/to-tickets')
})

// contract: Tickets counts only children to-tickets produced or this session did not create, judged by child number
test('Tickets is done only through a child this session did not create', async ($, on) => {
  const github = createIssueGithub({ issues: { 1: { labels: ['ready-for-agent', 'wayfinder:map', ...typed] } } })
  const options: Options = { ...declaredOn1('large-feature', ['ready-for-agent', 'wayfinder:map', ...typed]), gh: github.gh,
    subIssues: { 1: [{ number: 9, state: 'closed', labels: ['wayfinder:task'] }] } }
  const { clock } = createWorld(on, { branch: 'feat' }, options)
  expect(await refusalOf($, 'issue_create', ticketUnder('needs-triage', 1))).toBeUndefined()
  options.subIssues = { 1: [{ number: 9, state: 'closed', labels: ['wayfinder:task'] }, { number: 101, state: 'open', labels: ['ready-for-agent'] }] }
  await clock.advance(61000)
  expect(await readFlowStatus($)).not.toContain('✓ Tickets')
  options.subIssues = { 1: [...options.subIssues[1]!, { number: 7, state: 'open', labels: ['ready-for-agent'] }] }
  await clock.advance(61000)
  expect(await readFlowStatus($)).toContain('✓ Tickets')
})

// group: Integration issue
// contract: a declared spec under the integration issue becomes ready after to-spec with no to-tickets and Spec is done, while making ready a sibling this session did not create is never refused
test('a spec under the integration issue needs only to-spec, and a foreign sibling stays free', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: ['needs-triage', ...typed], parent: 50 }, 50: { labels: ['needs-triage', ...typed] } } })
  createGuardWorld(on, github)
  await declareFlow($, 'small-feature')
  await startSkill($, 'grilling')
  await startSkill($, 'to-spec')
  expect(await refusalOf($, 'issue_create', { ...spec, parent: 50 })).toBeUndefined()
  expect(await readFlowStatus($)).toContain('✓ Spec')
  expect(await refusalOf($, 'issue_edit', { number: 7, triage: 'ready-for-agent' })).toBeUndefined()
})
