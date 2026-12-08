import { expect } from 'claude-code/testing'

import { callModTool } from '../support/helpers'
import { createIssueGithub } from '../support/issue-github'
import { test } from '../support/kit'
import { complete, writes } from '../support/tracker-writes'
import { createWorld } from '../support/world'

/** A gh attempt whose request never left the host. */
const neverSent = { exitCode: 1, stderr: 'dial tcp: lookup api.github.com: no such host' }
/** A gh attempt whose request went out and whose answer never came back, so it may have landed. */
const readTimeout = { exitCode: 1, stderr: 'Post "https://api.github.com/graphql": read tcp 10.0.0.2:51234->140.82.121.6:443: i/o timeout' }

// contract: a close with a comment on an issue already closed is refused before any write, naming its reason
test('a close with a comment on a closed issue is refused and posts nothing', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete, state: 'CLOSED', stateReason: 'COMPLETED' } } })
  createWorld(on, { branch: 'feat' }, { gh: github.gh })
  const outcome = await callModTool($, 'issue_close', { number: 7, reason: 'completed', comment: 'Done.' })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('#7 is already closed (as completed); nothing was posted')
  expect(writes(github)).toEqual([])
})

// contract: a close with a comment posts the comment first; a comment refused for good sends no close
test('a close whose comment is refused sends no close', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete } } })
  createWorld(on, { branch: 'feat' }, { gh: args => args[0] === 'issue' && args[1] === 'comment' ? (github.calls.push(args), { exitCode: 1, stderr: 'HTTP 422: Validation Failed' }) : github.gh(args) })
  const outcome = await callModTool($, 'issue_close', { number: 7, reason: 'completed', comment: 'Done.' })
  expect(outcome.text).toContain('refused')
  expect(writes(github)).toEqual(['issue comment'])
  expect(github.issues.get(7)?.state).toBe('OPEN')
})

// contract: a closing comment that landed before the close failed is named by its URL, never reported refused
test('a close that fails after its comment landed names the posted comment', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete } } })
  const failClose = (args: string[]): { exitCode: number; stderr: string } => {
    // why: gh's own close posts its --comment as a separate request before it closes, so model that comment landing first.
    const [body] = args.flatMap((arg, index) => args[index - 1] === '--comment' ? [arg] : [])
    if (body !== undefined) github.comments.push({ issue: 7, url: 'https://github.com/o/r/issues/7#issuecomment-1', body, createdAt: new Date(1000).toISOString() })
    return { exitCode: 1, stderr: 'HTTP 422: Validation Failed' }
  }
  createWorld(on, { branch: 'feat' }, { gh: args => args[0] === 'issue' && args[1] === 'close' ? (github.calls.push(args), failClose(args)) : github.gh(args) })
  const outcome = await callModTool($, 'issue_close', { number: 7, reason: 'completed', comment: 'Done.' })
  expect(outcome.text).toMatch(/Posted https:\/\/github\.com\/o\/r\/issues\/7#issuecomment-\d+/)
  expect(github.issues.get(7)?.state).toBe('OPEN')
})

// contract: a create whose request never left and that reads back none is sent once, never again
test('a never-sent create that reads back none is never resent', async ($, on) => {
  const github = createIssueGithub()
  createWorld(on, { branch: 'feat' }, { gh: args => args[0] === 'issue' && args[1] === 'create' ? (github.calls.push(args), neverSent) : github.gh(args) })
  const outcome = await callModTool($, 'issue_create', { title: 'fix(mod): x', kind: 'bug', triage: 'needs-triage', type: 'fix', priority: 'high',
    sections: { 'Observed': 'o', 'Expected': 'e', 'Evidence': 'v', 'Impact': 'i', 'Acceptance criteria': '- [ ] a' } })
  expect(github.calls.filter(args => args[0] === 'issue' && args[1] === 'create')).toHaveLength(1)
  expect(outcome.text).toContain('may have been written')
})

// contract: an identical comment by the same login in the write's start second is not the write: a timed-out comment reads back unknown
test('a pre-existing identical comment is never taken for a timed-out write', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete } } })
  const world = createWorld(on, { branch: 'feat' }, { gh: args => args[0] === 'issue' && args[1] === 'comment' ? readTimeout : github.gh(args) })
  github.comments.push({ issue: 7, url: 'https://github.com/o/r/issues/7#issuecomment-99', body: 'Resolved.', createdAt: new Date(world.clock.now()).toISOString() })
  const outcome = await callModTool($, 'issue_comment', { number: 7, body: 'Resolved.' })
  expect(outcome.text).toContain('may have been written')
  expect(outcome.text).not.toContain('issuecomment-99')
})

/**
 * Builds a gh stub over the fake that answers one command its own way and passes every other call to the fake, recording it.
 * @param github - The fake GitHub.
 * @param verb - The `issue` subcommand the stub answers, such as `comment` or `close`.
 * @param answer - Its answer, after any effect on the fake.
 * @returns The world's gh.
 */
function stub(github: ReturnType<typeof createIssueGithub>, verb: string, answer: (args: string[]) => { exitCode?: number; stdout?: string; stderr?: string }) {
  return (args: string[]) => args[0] === 'issue' && args[1] === verb ? (github.calls.push(args), answer(args)) : github.gh(args)
}

/** Lands a comment on the fake, as gh would, before its answer is lost. */
const landed = (github: ReturnType<typeof createIssueGithub>) => (args: string[]) => {
  github.gh(args)
  github.calls.pop()
  return readTimeout
}

// contract: a closing comment that timed out but reads back by its marker is posted, and the close then runs
test('a timed-out closing comment found by its readback is followed by the close', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete } } })
  createWorld(on, { branch: 'feat' }, { gh: stub(github, 'comment', landed(github)) })
  const outcome = await callModTool($, 'issue_close', { number: 7, reason: 'completed', comment: 'Done.' })
  expect(outcome.text).toMatch(/Posted https:\/\/github\.com\/o\/r\/issues\/7#issuecomment-1; #7 reads closed as completed/)
  expect(writes(github)).toEqual(['issue comment', 'issue close'])
})

// contract: a closing comment that timed out and reads back none is unknown, and no close is sent
test('a timed-out closing comment that reads back none sends no close', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete } } })
  createWorld(on, { branch: 'feat' }, { gh: stub(github, 'comment', () => readTimeout) })
  const outcome = await callModTool($, 'issue_close', { number: 7, reason: 'completed', comment: 'Done.' })
  expect(outcome.text).toContain('the closing comment may have been posted')
  expect(outcome.text).toContain('this call did not close #7')
  expect(writes(github)).toEqual(['issue comment'])
})

// contract: a posted closing comment whose close then times out while the issue reads open is a stop naming the comment, the close unknown
test('a close that times out after its comment names the comment and leaves the close unknown', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete } } })
  createWorld(on, { branch: 'feat' }, { gh: stub(github, 'close', () => readTimeout) })
  const outcome = await callModTool($, 'issue_close', { number: 7, reason: 'completed', comment: 'Done.' })
  expect(outcome.text).toContain('stopped: Posted https://github.com/o/r/issues/7#issuecomment-1; gh issue close may have been applied')
  expect(outcome.text).toContain('#7 reads open')
})

// contract: a posted closing comment whose close fails while the issue reads closed with the reason asked is a stop naming gh's error, never "Closed #n as"
test('a close that fails while the issue reads closed as asked names gh error, never Closed as', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete } } })
  createWorld(on, { branch: 'feat' }, { gh: stub(github, 'close', () => {
    Object.assign(github.issues.get(7) ?? {}, { state: 'CLOSED', stateReason: 'COMPLETED' })
    return { exitCode: 1, stderr: 'HTTP 422: Validation Failed' }
  }) })
  const outcome = await callModTool($, 'issue_close', { number: 7, reason: 'completed', comment: 'Done.' })
  expect(outcome.text).toContain('stopped: Posted https://github.com/o/r/issues/7#issuecomment-1; #7 reads closed as completed; gh issue close failed: HTTP 422: Validation Failed')
  expect(outcome.text).not.toContain('Closed #7 as')
})

// contract: an issue closed by someone else with another reason between the read and the close reads as a stop naming the reason read now
test('a close raced to another reason is a stop naming the reason read now', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete } } })
  createWorld(on, { branch: 'feat' }, { gh: stub(github, 'close', () => {
    Object.assign(github.issues.get(7) ?? {}, { state: 'CLOSED', stateReason: 'NOT_PLANNED' })
    return { stdout: '' }
  }) })
  const outcome = await callModTool($, 'issue_close', { number: 7, reason: 'completed', comment: 'Done.' })
  expect(outcome.text).toContain('stopped: Posted https://github.com/o/r/issues/7#issuecomment-1; #7 reads closed as not planned, not completed')
  expect(outcome.text).not.toContain('Closed #7 as')
})

// contract: an issue closed by someone else with the same reason reads as closed, with no claim of who closed it
test('a close raced to the same reason reads closed without saying who closed it', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete } } })
  createWorld(on, { branch: 'feat' }, { gh: stub(github, 'close', () => {
    Object.assign(github.issues.get(7) ?? {}, { state: 'CLOSED', stateReason: 'COMPLETED' })
    return { stdout: '' }
  }) })
  const outcome = await callModTool($, 'issue_close', { number: 7, reason: 'completed', comment: 'Done.' })
  expect(outcome.isError).toBe(false)
  expect(outcome.text).toContain('Posted https://github.com/o/r/issues/7#issuecomment-1; #7 reads closed as completed')
  expect(outcome.text).not.toContain('Closed #7 as')
})

// contract: a duplicate close with a comment carries --duplicate-of on the plain close
test('a duplicate close with a comment carries the duplicate on the plain close', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete } } })
  createWorld(on, { branch: 'feat' }, { gh: github.gh })
  const outcome = await callModTool($, 'issue_close', { number: 7, reason: 'duplicate', duplicateOf: 3, comment: 'Same as #3.' })
  expect(outcome.text).toContain('#7 reads closed as duplicate')
  const close = github.calls.find(args => args[0] === 'issue' && args[1] === 'close') ?? []
  expect(close).toContain('--duplicate-of')
  expect(close).not.toContain('--comment')
})
