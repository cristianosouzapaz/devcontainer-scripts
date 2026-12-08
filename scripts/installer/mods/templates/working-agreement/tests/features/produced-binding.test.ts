import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { noFlow } from '../support/builders'
import { callModTool, declareFlow, readFlowStatus, readPromptContext, startSkill } from '../support/helpers'
import type { ToolOutcome } from '../support/helpers'
import { createIssueGithub } from '../support/issue-github'
import type { IssueGithub } from '../support/issue-github'
import { test } from '../support/kit'
import { createWorld } from '../support/world'
import type { Options } from '../support/world'

/** The issue_create fields of a producing spec. */
const spec = {
  title: 'feat(mod): produced spec', kind: 'spec', triage: 'ready-for-agent', type: 'feat', priority: 'medium',
  sections: { 'Problem': 'It breaks.', 'Solution': 'Fix it.', 'Acceptance criteria': '- [ ] works' },
}

/**
 * Starts a Small feature with no issue, past Grill, inside a started to-spec, on a GitHub that keeps its issues.
 * @param $ - The test's engine.
 * @param on - The test's hook registration.
 * @param github - The fake GitHub.
 * @param options - World options beyond gh.
 * @returns The world.
 */
async function startSpec($: Engine, on: Parameters<typeof createWorld>[0], github: IssueGithub, options: Options = {}): Promise<ReturnType<typeof createWorld>> {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, isSleepInstant: true, ...options, gh: options.gh ?? github.gh })
  await declareFlow($, 'small-feature')
  await startSkill($, 'grilling')
  await startSkill($, 'to-spec')
  return world
}

/**
 * Lists the issue creates gh was asked for.
 * @param github - The fake GitHub.
 * @returns Their argument lists.
 */
const creates = (github: IssueGithub): string[][] => github.calls.filter(args => args[0] === 'issue' && args[1] === 'create')

/**
 * Reads the refusal or error of an outcome.
 * @param outcome - The tool outcome.
 * @returns The refusal text, or undefined for a success.
 */
const refusal = (outcome: ToolOutcome): string | undefined => outcome.deny ?? (outcome.isError ? outcome.text : undefined)

// contract: a kind spec create inside a started to-spec binds within the call: its result carries the declaration and the pane shows the issue
test('a spec created inside to-spec binds within the call', async ($, on) => {
  const github = createIssueGithub()
  await startSpec($, on, github)
  const outcome = await callModTool($, 'issue_create', spec)
  expect(refusal(outcome)).toBeUndefined()
  expect(outcome.text).toContain('Created https://github.com/o/r/issues/101')
  expect(outcome.text).toContain('Flow declared: Small feature for #101')
  const status = await readFlowStatus($)
  expect(status).toContain('#101')
  expect(status).not.toContain('issue not yet created')
})

// contract: a refused bind leaves the issue created and the session unbound, and a fresh turn names declare_flow <flow> issues [n] on the pane and in the instruction
test('a refused bind names the declaration to make on a fresh turn', async ($, on) => {
  const github = createIssueGithub()
  const fault = { isOn: false }
  await startSpec($, on, github, { gh: args => {
    if (fault.isOn && args.at(-1)?.includes('issue(number:101){state title')) return { exitCode: 1, stderr: 'error connecting to api.github.com' }
    const answer = github.gh(args)
    if (args[0] === 'issue' && args[1] === 'create') fault.isOn = true
    return answer
  } })
  await callModTool($, 'issue_create', spec)
  expect(github.issues.has(101)).toBe(true)
  fault.isOn = false
  const status = await readFlowStatus($)
  expect(status).toContain('#101 created, not bound: call declare_flow small-feature issues [101]')
  expect(status).not.toContain('issue not yet created')
  expect(await readPromptContext($)).toContain('declare_flow small-feature issues [101]')
})

// contract: while a refused bind leaves the produced issue unbound, a declaration that excludes it is refused, naming declare_flow small-feature issues [n], and the pending line stays until that issue is declared
test('a declaration that leaves out the unbound produced issue is refused', async ($, on) => {
  const github = createIssueGithub()
  const fault = { isOn: false }
  await startSpec($, on, github, { gh: args => {
    if (fault.isOn && args.at(-1)?.includes('issue(number:101){state title')) return { exitCode: 1, stderr: 'error connecting to api.github.com' }
    const answer = github.gh(args)
    if (args[0] === 'issue' && args[1] === 'create') fault.isOn = true
    return answer
  } })
  await callModTool($, 'issue_create', spec)
  fault.isOn = false
  expect((await declareFlow($, 'small-feature', [7])).deny).toContain('declare_flow small-feature issues [101]')
  expect((await declareFlow($, 'fix', [7])).deny).toContain('declare_flow small-feature issues [101]')
  expect(await readFlowStatus($)).toContain('#101 created, not bound')
  expect((await declareFlow($, 'small-feature', [101])).deny).toBeUndefined()
  expect(await readFlowStatus($)).not.toContain('not bound')
})

// contract: of two concurrent producing creates, exactly one issue is created and bound, and the other is refused, naming the claim
test('two concurrent producing creates make one issue', async ($, on) => {
  const github = createIssueGithub()
  await startSpec($, on, github)
  const outcomes = await Promise.all([callModTool($, 'issue_create', spec), callModTool($, 'issue_create', spec)])
  expect(creates(github)).toHaveLength(1)
  const refused = outcomes.map(refusal).filter(text => text !== undefined)
  expect(refused).toHaveLength(1)
  expect(refused[0]).toContain('a second spec is a new unit in a fresh session')
})

// contract: a second producing create after a bound one is refused, naming the issue produced
test('a second producing create after a bound one is refused, naming the issue', async ($, on) => {
  const github = createIssueGithub()
  await startSpec($, on, github)
  await callModTool($, 'issue_create', spec)
  expect(refusal(await callModTool($, 'issue_create', spec))).toContain('this session produced #101; a second spec is a new unit in a fresh session')
  expect(creates(github)).toHaveLength(1)
})

// contract: a producing create refused before dispatch releases its claim in the same call, and the corrected retry is accepted and binds
test('a create refused before dispatch releases its claim, and the retry binds', async ($, on) => {
  const github = createIssueGithub()
  await startSpec($, on, github)
  const missing = Object.fromEntries(Object.entries(spec.sections).filter(([heading]) => heading !== 'Solution'))
  expect(refusal(await callModTool($, 'issue_create', { ...spec, sections: missing }))).toContain('Solution')
  const retried = await callModTool($, 'issue_create', spec)
  expect(refusal(retried)).toBeUndefined()
  expect(retried.text).toContain('Flow declared: Small feature for #101')
})
