import { expect } from 'claude-code/testing'

import { arrange, beginMarker, countSkips, relaySkip, skipChoice } from '../support/delegated-step'
import { callModTool, enterOwnPrompt } from '../support/helpers'
import { createIssueGithub } from '../support/issue-github'
import type { IssueGithub } from '../support/issue-github'
import { test } from '../support/kit'
import { readAuthoredComment } from '../../hooks/lib/github'
import { complete, writes } from '../support/tracker-writes'
import { become, mailNudge } from '../support/mail'
import { createTestPort, createWorld } from '../support/world'

/** A gh attempt whose request never left the host. */
const neverSent = { exitCode: 1, stderr: 'dial tcp: lookup api.github.com: no such host' }
/** A gh attempt whose request went out and whose answer never came back, so it may have landed. */
const readTimeout = { exitCode: 1, stderr: 'Post "https://api.github.com/graphql": read tcp 10.0.0.2:51234->140.82.121.6:443: i/o timeout' }
/** A permanent gh failure. */
const refused = { exitCode: 1, stderr: 'HTTP 422: Validation Failed' }
/** The hidden marker a write appends, as GitHub stores it. */
const markerPattern = /\n<!-- wa-write:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12} -->$/
const issueSections = { 'Observed': 'o', 'Expected': 'e', 'Evidence': 'v', 'Impact': 'i', 'Acceptance criteria': '- [ ] a' }
const issueInput = { title: 'fix(mod): x', kind: 'bug', triage: 'needs-triage', type: 'fix', priority: 'high', sections: issueSections }

/**
 * Builds a gh stub over the fake that answers one `issue` subcommand its own way and passes every other call to the fake.
 * @param github - The fake GitHub.
 * @param verb - The subcommand the stub answers.
 * @param answer - Its answer, after any effect on the fake.
 * @returns The world's gh.
 */
function stub(github: IssueGithub, verb: string, answer: (args: string[]) => { exitCode?: number; stdout?: string; stderr?: string }) {
  return (args: string[]) => args[0] === 'issue' && args[1] === verb ? (github.calls.push(args), answer(args)) : github.gh(args)
}

/**
 * Lands the write on the fake, as gh would, and answers a failure instead of its output.
 * @param github - The fake GitHub.
 * @param failure - The failure gh answers.
 * @param times - How many copies land.
 * @returns The stub's answer.
 */
const landing = (github: IssueGithub, failure: typeof readTimeout, times = 1) => (args: string[]) => {
  Array.from({ length: times }).forEach(() => {
    github.gh(args)
    github.calls.pop()
  })
  return failure
}

/**
 * Counts the requests of one `issue` subcommand.
 * @param github - The fake GitHub.
 * @param verb - The subcommand.
 * @returns The count.
 */
const requests = (github: IssueGithub, verb: string): number => github.calls.filter(args => args[0] === 'issue' && args[1] === verb).length

// group: no resend
// contract: a create whose request never left but that landed is found by its readback, and exactly one create is sent
test('a never-sent create found by its readback is done with one request', async ($, on) => {
  const github = createIssueGithub()
  createWorld(on, { branch: 'feat' }, { gh: stub(github, 'create', landing(github, neverSent)) })
  const outcome = await callModTool($, 'issue_create', issueInput)
  expect(outcome.text).toContain('Created https://github.com/o/r/issues/')
  expect(requests(github, 'create')).toBe(1)
})

// contract: a create that failed for good and reads back none may still have made the issue, so it is unknown, never failed
test('a permanently failed create that reads back none is unknown', async ($, on) => {
  const github = createIssueGithub()
  createWorld(on, { branch: 'feat' }, { gh: stub(github, 'create', () => refused) })
  const outcome = await callModTool($, 'issue_create', issueInput)
  expect(outcome.text).toContain('may have been written')
  expect(outcome.text).not.toContain('gh issue create failed')
  expect(requests(github, 'create')).toBe(1)
})

// contract: a comment whose request never left and that reads back none is refused, with exactly one comment request
test('a never-sent comment that reads back none is refused, sent once', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete } } })
  createWorld(on, { branch: 'feat' }, { gh: stub(github, 'comment', () => neverSent) })
  const outcome = await callModTool($, 'issue_comment', { number: 7, body: 'Resolved.' })
  expect(outcome.text).toContain('refused')
  expect(requests(github, 'comment')).toBe(1)
})

// contract: a comment that timed out and reads back none is unknown
test('a timed-out comment that reads back none is unknown', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete } } })
  createWorld(on, { branch: 'feat' }, { gh: stub(github, 'comment', () => readTimeout) })
  const outcome = await callModTool($, 'issue_comment', { number: 7, body: 'Resolved.' })
  expect(outcome.text).toContain('may have been written')
})

for (const [name, createdAt, marker] of [
  ['in the start second', (now: number) => new Date(now).toISOString(), ''],
  ['after the start, with the local clock behind', (now: number) => new Date(now + 30000).toISOString(), ''],
  ['by a concurrent identical write', (now: number) => new Date(now).toISOString(), '\n<!-- wa-write:00000000-0000-4000-8000-000000000000 -->'],
] as const) {
  for (const [failure, verdict] of [[readTimeout, 'may have been written'], [neverSent, 'refused']] as const) {
    // contract: an identical text by the same login without this write's marker is never the write; the call answers by its own failure, and a close with a comment sends no close
    test(`an identical comment ${name} is never the write (${verdict})`, async ($, on) => {
      const github = createIssueGithub({ issues: { 7: { labels: complete } } })
      const world = createWorld(on, { branch: 'feat' }, { gh: stub(github, 'comment', () => failure) })
      github.comments.push({ issue: 7, url: 'https://github.com/o/r/issues/7#issuecomment-99', body: `Done.${marker}`, createdAt: createdAt(world.clock.now()) })
      const outcome = await callModTool($, 'issue_close', { number: 7, reason: 'completed', comment: 'Done.' })
      expect(outcome.text).toContain(verdict === 'refused' ? 'refused' : 'may have been posted')
      expect(outcome.text).not.toContain('issuecomment-99')
      expect(writes(github)).toEqual(['issue comment'])
    })
  }
}

// contract: the write's own row, carrying its marker, is found after a timeout whatever its creation time
test('the write own row is found whatever its timestamp', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete } } })
  createWorld(on, { branch: 'feat' }, { gh: stub(github, 'comment', args => {
    landing(github, readTimeout)(args)
    const own = github.comments.at(-1)
    if (own) own.createdAt = new Date(0).toISOString()
    return readTimeout
  }) })
  const outcome = await callModTool($, 'issue_comment', { number: 7, body: 'Resolved.' })
  expect(outcome.text).toContain('Commented https://github.com/o/r/issues/7#issuecomment-1')
})

// contract: two rows carrying the same write marker are uncertain, so the write is unknown
test('two rows with the same marker leave the write unknown', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete } } })
  createWorld(on, { branch: 'feat' }, { gh: stub(github, 'comment', landing(github, readTimeout, 2)) })
  const outcome = await callModTool($, 'issue_comment', { number: 7, body: 'Resolved.' })
  expect(outcome.text).toContain('may have been written')
})

// group: the marker is invisible
// contract: a delegated decision posted with the marker as its last line on GitHub is checked and applied by the unit's mod through its injection exactly as composed: its kind, reasoning, Choice and hash read through the marker
test('a decision posted with the marker is applied by the unit as composed', async ($, on) => {
  const { world, github } = await arrange(on, 'fix')
  const step = await relaySkip($, world)
  expect(github.comments.at(-1)?.body).toMatch(markerPattern)
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  expect(context).toContain(beginMarker)
  expect(context).toContain(skipChoice)
  expect(context).not.toContain(step.body)
  expect(countSkips(world)).toBe(1)
})

// contract: a body ending in a newline is found by its readback after a timeout, its marker split off exactly, and reads back byte for byte
test('a body ending in a newline is found by its readback and reads back byte for byte', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete } } })
  const world = createWorld(on, { branch: 'feat' }, { gh: stub(github, 'comment', landing(github, readTimeout)) })
  const outcome = await callModTool($, 'issue_comment', { number: 7, body: 'Line.\n' })
  expect(outcome.text).toContain('Commented https://github.com/o/r/issues/7#issuecomment-1')
  expect(github.comments.at(-1)?.body).toMatch(/^Line\.\n\n<!-- wa-write:/)
  const read = await readAuthoredComment(createTestPort(world).processes, 7, 'https://github.com/o/r/issues/7#issuecomment-1')
  expect(read.isOk ? read.value.body : '').toBe('Line.\n')
})

// contract: a body that already holds a write marker is refused before any request, naming the marker
test('a body holding a copied write marker is refused before any request', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete } } })
  createWorld(on, { branch: 'feat' }, { gh: github.gh })
  const outcome = await callModTool($, 'issue_comment', { number: 7, body: 'Copied.\n<!-- wa-write:00000000-0000-4000-8000-000000000000 -->' })
  expect(outcome.text).toContain('the body contains a write marker (`<!-- wa-write:`); remove it')
  expect(writes(github)).toEqual([])
})

// contract: a body whose length with the marker passes GitHub's 65536-character limit is refused before any request, naming both lengths; one at the limit is sent
test('a body past the limit with its marker is refused, one at the limit sent', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete } } })
  createWorld(on, { branch: 'feat' }, { gh: github.gh })
  const over = await callModTool($, 'issue_comment', { number: 7, body: 'a'.repeat(65482) })
  expect(over.text).toContain('65482 characters, 65537 with its write marker')
  expect(writes(github)).toEqual([])
  const at = await callModTool($, 'issue_comment', { number: 7, body: 'a'.repeat(65481) })
  expect(at.text).toContain('Commented https://github.com/o/r/issues/7#issuecomment-')
})
