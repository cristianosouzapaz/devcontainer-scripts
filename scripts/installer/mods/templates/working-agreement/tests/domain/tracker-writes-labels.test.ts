import { expect } from 'claude-code/testing'

import { runFlowCommand } from '../support/helpers'
import { createIssueGithub } from '../support/issue-github'
import type { IssueGithub } from '../support/issue-github'
import { test } from '../support/kit'
import { createTrackerWorld } from '../support/tracker-writes'

/** A gh attempt whose request went out and whose answer never came back, so it may have landed. */
const readTimeout = { exitCode: 1, stderr: 'Post "https://api.github.com/graphql": read tcp 10.0.0.2:51234->140.82.121.6:443: i/o timeout' }
/** A permanent gh failure. */
const refused = { exitCode: 1, stderr: 'HTTP 422: Validation Failed' }
/** Label readbacks that are valid JSON but whose fields cannot be trusted: a wrongly typed or missing description or color. */
const malformedFields: [string, object][] = [
  ['a numeric description', { name: 'needs-triage', color: 'abcdef', description: 42 }],
  ['no description', { name: 'needs-triage', color: 'abcdef' }],
  ['a numeric color', { name: 'needs-triage', color: 42, description: 'd' }],
  ['no color', { name: 'needs-triage', description: 'd' }],
]

/**
 * Fails `gh label create` of one label, after applying the given style to the fake or none, and passes every other call to the fake.
 * @param github - The fake GitHub.
 * @param name - The label whose create fails.
 * @param failure - gh's answer.
 * @param style - What the failed create left on GitHub, or undefined when it never landed.
 * @param style.color - The color it reads back.
 * @param style.description - The description it reads back.
 * @returns The world's gh.
 */
function failCreate(github: IssueGithub, name: string, failure: typeof refused, style?: { color: string; description: string }) {
  return (args: string[]) => {
    if (args[0] !== 'label' || args[1] !== 'create' || args[2] !== name) return github.gh(args)
    github.calls.push(args)
    if (style) github.labelStyles.set(name, style)
    return failure
  }
}

/**
 * Runs `/flow setup-labels` in a tracker world over this gh and this issues config.
 * @param $ - The test's engine.
 * @param on - The test's hook registration.
 * @param github - The fake GitHub.
 * @param gh - The world's gh.
 * @param issues - The issues config.
 * @returns The command's text.
 */
async function setUp($: Parameters<typeof runFlowCommand>[0], on: Parameters<typeof createTrackerWorld>[0], github: IssueGithub, gh: IssueGithub['gh'], issues: object): Promise<string> {
  createTrackerWorld(on, { ...github, gh }, issues)
  return (await runFlowCommand($, 'setup-labels')).text ?? ''
}

for (const [name, spec, read] of [
  ['an unstyled label', {}, { color: '123456', description: 'anything' }],
  ['a color only, read back with a hash in upper case', { color: 'abcdef' }, { color: '#ABCDEF', description: 'other' }],
  ['a description only', { description: 'Triage me' }, { color: '000000', description: 'Triage me' }],
] as const) {
  // contract: a label create that timed out and reads back with every requested field is set, comparing only what was asked
  test(`a timed-out create of ${name} that reads back as asked is set`, async ($, on) => {
    const github = createIssueGithub()
    const text = await setUp($, on, github, failCreate(github, 'needs-triage', readTimeout, read), { labels: { 'needs-triage': spec } })
    expect(text).toContain('Labels set up: needs-triage')
  })
}

for (const [name, style] of [['absent', undefined], ['a readable mismatch', { color: '000000', description: 'other' }]] as const) {
  // contract: a label create that timed out and reads back absent or mismatched may still land, so it is unknown
  test(`a timed-out create that reads back ${name} is unknown`, async ($, on) => {
    const github = createIssueGithub()
    const text = await setUp($, on, github, failCreate(github, 'needs-triage', readTimeout, style), { labels: { 'needs-triage': { color: 'abcdef' } } })
    expect(text).toContain('may have been')
    expect(text).not.toContain('Labels set up')
  })

  // contract: a label create that failed for good and reads back absent or mismatched is refused
  test(`a refused create that reads back ${name} is refused`, async ($, on) => {
    const github = createIssueGithub()
    const text = await setUp($, on, github, failCreate(github, 'needs-triage', refused, style), { labels: { 'needs-triage': { color: 'abcdef' } } })
    expect(text).toContain('gh label create needs-triage failed')
    expect(text).not.toContain('may have been')
  })
}

for (const [name, answer] of [['unreadable', { exitCode: 1, stderr: 'HTTP 502: Bad Gateway' }], ['malformed', { stdout: 'HTTP/2.0 200 OK\r\n\r\nnot json' }]] as const) {
  // contract: a label readback that cannot be read, or is malformed, leaves the create unknown
  test(`an ${name} label readback is unknown`, async ($, on) => {
    const github = createIssueGithub()
    const failing = failCreate(github, 'needs-triage', refused)
    const gh: IssueGithub['gh'] = args => args[0] === 'api' && args[1] === '--include' ? answer : failing(args)
    const text = await setUp($, on, github, gh, { labels: { 'needs-triage': { color: 'abcdef' } } })
    expect(text).toContain('may have been')
  })
}

for (const [name, body] of malformedFields) {
  for (const [end, failure, spec] of [['timed-out', readTimeout, {}], ['refused', refused, { description: 'Triage me' }]] as const) {
    // contract: a label readback that is valid JSON with a missing or wrongly typed color or description leaves the create unknown, never set or refused, whatever was asked
    test(`a ${end} create whose readback has ${name} is unknown`, async ($, on) => {
      const github = createIssueGithub()
      const failing = failCreate(github, 'needs-triage', failure)
      const gh: IssueGithub['gh'] = args => args[0] === 'api' && args[1] === '--include' ? { stdout: `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify(body)}` } : failing(args)
      const text = await setUp($, on, github, gh, { labels: { 'needs-triage': spec } })
      expect(text).toContain('may have been')
      expect(text).not.toContain('Labels set up')
      expect(text).not.toContain('gh label create needs-triage failed')
    })
  }
}

// contract: a label readback whose description is an explicit null reads as an empty description, so a timed-out unstyled create is set
test('a readback with a null description is read as empty', async ($, on) => {
  const github = createIssueGithub()
  const failing = failCreate(github, 'needs-triage', readTimeout)
  const gh: IssueGithub['gh'] = args => args[0] === 'api' && args[1] === '--include'
    ? { stdout: `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify({ name: 'needs-triage', color: 'abcdef', description: null })}` } : failing(args)
  const text = await setUp($, on, github, gh, { labels: { 'needs-triage': {} } })
  expect(text).toContain('Labels set up: needs-triage')
})

// contract: a label name with a space is read back by its encoded path, and a landed create reads set
test('a label name with a space is read back by its encoded path', async ($, on) => {
  const github = createIssueGithub()
  const text = await setUp($, on, github, failCreate(github, 'needs review', readTimeout, { color: 'abcdef', description: '' }),
    { labels: { 'needs review': { color: 'abcdef' } } })
  expect(github.calls.some(args => args.join(' ') === 'api --include repos/{owner}/{repo}/labels/needs%20review')).toBe(true)
  expect(text).toContain('needs review')
  expect(text).toContain('Labels set up')
})

// contract: a failure on a later label after earlier ones were set is a stop naming the labels set
test('a failure after earlier labels were set is a stop naming them', async ($, on) => {
  const github = createIssueGithub()
  const text = await setUp($, on, github, failCreate(github, 'needs-info', refused), {})
  expect(text).toContain('Labels set up: needs-triage; gh label create needs-info failed')
})
