import { expect } from 'claude-code/testing'
import { noFlow } from '../support/builders'
import { callModTool, declareFlow, readCurrentStep, readFlowStatus, readPromptContext, startSkill } from '../support/helpers'
import { createIssueGithub } from '../support/issue-github'
import { test } from '../support/kit'
import { createWorld } from '../support/world'
import type { Options } from '../support/world'

const spec = {
  title: 'feat(mod): produced spec', kind: 'spec', triage: 'ready-for-agent', type: 'feat', priority: 'medium',
  sections: { 'Problem': 'It breaks.', 'Solution': 'Fix it.', 'Acceptance criteria': '- [ ] works' },
}

/**
 * Builds a Small feature on issue 1, which this session did not create, whose labels GitHub reports as given.
 * @param labels - The labels GitHub reports on issue 1.
 * @param skills - The skills already started.
 * @returns The world's options.
 */
const onIssue = (labels: string[], skills: string[]): Options => ({
  session: { flow: 'small-feature', issues: [1], info: { 1: { title: 'feat', labels } } }, unit: { skills }, issueLabels: { 1: labels },
})

// group: Grill and Spec
// contract: a Small feature with no issue shows Spec as the current step once grilling has started, and names /to-spec as the user's step
test('grilling started makes Spec current with /to-spec as the user\'s step', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  await declareFlow($, 'small-feature')
  await startSkill($, 'grilling')
  expect(await readCurrentStep($)).toBe('Spec')
  const status = await readFlowStatus($)
  expect(status).toContain('✓ Grill')
  expect(status).toContain('▸ Spec')
  expect(await readPromptContext($)).toContain('/to-spec')
})

// contract: once to-spec has started, Spec's pane fact reads /to-spec started and the instruction and the declaration reply say to continue it, never to ask for it again
test('a started to-spec is shown as started and continued, never asked for again', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  await declareFlow($, 'small-feature')
  await startSkill($, 'grilling')
  await startSkill($, 'to-spec')
  expect(await readFlowStatus($)).toContain('/to-spec started')
  const context = await readPromptContext($)
  expect(context).toContain('current step: Spec')
  expect(context).toContain('continue the to-spec skill the user started (no need to run it again)')
  expect(context).not.toContain('stop and ask them to run /to-spec')
  const reply = (await declareFlow($, 'small-feature')).result ?? ''
  expect(reply).toContain('continue the to-spec skill the user started (no need to run it again)')
  expect(reply).not.toContain('stop and ask them to run /to-spec')
})

// contract: a kind spec issue_create in a Small feature with no to-spec recorded is refused, naming /to-spec, and creates no issue
test('a spec created without to-spec is refused and creates no issue', async ($, on) => {
  const github = createIssueGithub()
  createWorld(on, { branch: 'feat' }, { session: noFlow, gh: github.gh })
  await declareFlow($, 'small-feature')
  await startSkill($, 'grilling')
  const outcome = await callModTool($, 'issue_create', spec)
  expect(outcome.deny ?? (outcome.isError ? outcome.text : undefined)).toContain('/to-spec')
  expect(github.calls.some(args => args[0] === 'issue' && args[1] === 'create')).toBe(false)
})

// group: Optional steps
// contract: with Spec done and no to-tickets, Tickets is set aside and Code is current; once to-tickets starts, Tickets is current and shown as started
test('an optional Tickets is set aside until to-tickets starts, then current and started', async ($, on) => {
  createWorld(on, { branch: 'feat' }, onIssue(['ready-for-agent'], []))
  expect(await readFlowStatus($)).toContain('↷ Tickets')
  expect(await readCurrentStep($)).toBe('Code')
  await startSkill($, 'to-tickets')
  expect(await readCurrentStep($)).toBe('Tickets')
  expect(await readFlowStatus($)).toContain('/to-tickets started')
})
