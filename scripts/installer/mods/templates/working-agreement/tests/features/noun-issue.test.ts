import { expect } from 'claude-code/testing'
import { createIssueGithub } from '../support/issue-github'
import type { IssueGithub } from '../support/issue-github'
import { test } from '../support/kit'
import { complete, writes } from '../support/tracker-writes'
import { createTestPort, createWorld } from '../support/world'
import type { World } from '../support/world'

/** A gh attempt whose request never left the host. */
const neverSent = { exitCode: 1, stderr: 'dial tcp: lookup api.github.com: no such host' }
/** A gh attempt whose request went out and whose answer never came back, so it may have landed. */
const readTimeout = { exitCode: 1, stderr: 'Post "https://api.github.com/graphql": read tcp 10.0.0.2:51234->140.82.121.6:443: i/o timeout' }
const issueInput = { title: 'fix(mod): x', kind: 'bug', triage: 'needs-triage', type: 'fix', priority: 'high',
  sections: { 'Observed': 'o', 'Expected': 'e', 'Evidence': 'v', 'Impact': 'i', 'Acceptance criteria': '- [ ] a' } }

/**
 * Starts a world over a fake GitHub holding issue 7, whose `issue comment` gh answers as given when an answer is given.
 * @param on - The hook registrar.
 * @param comment - The comment request's answer, or undefined to let the fake post it.
 * @returns The world and the fake GitHub.
 */
function arrange(on: Parameters<typeof createWorld>[0], comment?: { exitCode: number; stderr: string }): { world: World; github: IssueGithub } {
  const github = createIssueGithub({ issues: { 7: { labels: complete } } })
  const gh = (args: string[]): ReturnType<IssueGithub['gh']> => comment && args[0] === 'issue' && args[1] === 'comment' ? (github.calls.push(args), comment) : github.gh(args)
  return { world: createWorld(on, { branch: 'feat' }, { gh }), github }
}

// contract: op 5 applies a create through the issue tool's path and answers the created number
test('op 5 applies a create and answers its number', async (_$, on) => {
  const { world } = arrange(on)
  await world.ready
  expect(await createTestPort(world).writeIssue({ tool: 'issue_create', fields: issueInput })).toEqual({ kind: 'applied', text: expect.stringContaining('Created '), number: expect.any(Number) })
})

// contract: op 5 refuses, with no gh write, an issue whose triage differs from the one expected, and a call the field check refuses
test('op 5 refuses before any gh write on another triage and on a field check', async (_$, on) => {
  const { world, github } = arrange(on)
  await world.ready
  const port = createTestPort(world)
  expect(await port.writeIssue({ tool: 'issue_comment', fields: { number: 7, body: 'Done.' }, expectTriage: 'needs-triage' }))
    .toEqual({ kind: 'refused', text: '#7 is ready-for-agent, not needs-triage, so it is not written; read it again and decide anew' })
  expect(await port.writeIssue({ tool: 'issue_comment', fields: { number: 7 } })).toMatchObject({ kind: 'refused' })
  expect(writes(github)).toEqual([])
})

// contract: op 5 answers not applied when its gh write ran and nothing landed
test('op 5 answers not applied for a write whose request never left', async (_$, on) => {
  const lost = arrange(on, neverSent).world
  await lost.ready
  expect(await createTestPort(lost).writeIssue({ tool: 'issue_comment', fields: { number: 7, body: 'Done.' }, expectTriage: 'ready-for-agent' })).toMatchObject({ kind: 'not applied' })
})

// contract: op 5 answers unknown for a write that may have landed
test('op 5 answers unknown for a write that timed out', async (_$, on) => {
  const { world } = arrange(on, readTimeout)
  await world.ready
  expect(await createTestPort(world).writeIssue({ tool: 'issue_comment', fields: { number: 7, body: 'Done.' } })).toMatchObject({ kind: 'unknown', text: expect.stringContaining('may have been written') })
})
