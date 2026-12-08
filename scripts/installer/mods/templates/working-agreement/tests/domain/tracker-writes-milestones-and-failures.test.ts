import { expect } from 'claude-code/testing'

import { coordinator } from '../support/builders'
import { callModTool } from '../support/helpers'
import { createIssueGithub, defaultIssueLabels } from '../support/issue-github'
import { test } from '../support/kit'
import { complete, createTrackerWorld, writes } from '../support/tracker-writes'
import { createWorld } from '../support/world'
import { judgeUnlanded, readBackFailedWrite, settleSeconds } from '../../hooks/lib/gh-call'
import type { ProcessPort } from '../../hooks/lib/process'

/** A gh attempt whose request went out and whose answer never came back, so it may have landed. */
const readTimeout = { exitCode: 1, stderr: 'Post "https://api.github.com/graphql": read tcp 10.0.0.2:51234->140.82.121.6:443: i/o timeout' }
/** A gh attempt GitHub rate limited, a failure no retry repeats. */
const rateLimited = { exitCode: 1, stderr: 'HTTP 429: API rate limit exceeded (https://api.github.com/graphql)' }
/** A transient server error: GitHub may have acted on the request before failing. */
const badGateway = { exitCode: 1, stderr: 'HTTP 502: Bad Gateway (https://api.github.com/graphql)' }
/** A refusal that rules the write out, with no attempt transient. */
const validationFailed = { exitCode: 1, stderr: 'HTTP 422: Validation Failed' }
/** The issue writes a failure table drives: the tool call, the gh subcommand it fails, and the issue it starts from. */
const issueWrites = [
  ['edit', { number: 7, labels: ['needs-design'] }, 'issue_edit', { labels: complete }],
  ['reopen', { number: 7, state: 'open' }, 'issue_edit', { labels: complete, state: 'CLOSED', stateReason: 'COMPLETED' }],
  ['close', { number: 7, reason: 'completed' }, 'issue_close', { labels: complete }],
] as const

test('milestone create creates a milestone with its description and due date and reads it back', async ($, on) => {
  const github = createIssueGithub()
  createTrackerWorld(on, github)
  const outcome = await callModTool($, 'milestone', { action: 'create', title: '4.4.4', description: 'Next patch.', dueOn: '2026-12-01' })
  expect(outcome.isError).toBe(false)
  expect(outcome.text).toContain('Created milestone 4.4.4 (#1), with its description, due 2026-12-01')
  expect(github.milestones).toEqual([{ number: 1, title: '4.4.4', state: 'open', description: 'Next patch.', dueOn: '2026-12-01T07:00:00Z' }])
})

test('milestone create refuses a title already taken', async ($, on) => {
  const github = createIssueGithub({ milestones: [{ title: '4.4.3', state: 'open', description: '', dueOn: null }] })
  createTrackerWorld(on, github)
  const outcome = await callModTool($, 'milestone', { action: 'create', title: '4.4.3' })
  expect(outcome.text).toContain('A milestone titled 4.4.3 already exists')
  expect(writes(github)).toEqual([])
})

for (const [name, answer, fragment] of [
  ['a 502, whose request may still land,', { exitCode: 1, stderr: 'HTTP 502: Bad Gateway (https://api.github.com/milestones)' }, 'milestone did not finish ('],
  ['a validation error, which rules the write out,', { exitCode: 1, stderr: 'HTTP 422: Validation Failed' }, 'milestone refused: gh api failed: HTTP 422'],
] as const) {
  test(`milestone create that fails with ${name} and does not read back is ${fragment.includes('refused') ? 'refused' : 'unfinished'}`, async ($, on) => {
    const github = createIssueGithub()
    createWorld(on, { branch: 'feat' }, { gh: args => args.includes('POST') ? answer : github.gh(args) })
    const outcome = await callModTool($, 'milestone', { action: 'create', title: '4.4.4' })
    expect(outcome.isError).toBe(true)
    expect(outcome.text).toContain(fragment)
  })
}

test('milestone close closes an empty milestone and reads it back', async ($, on) => {
  const github = createIssueGithub({ milestones: [{ title: '4.4.2', state: 'open', description: '', dueOn: null }] })
  createTrackerWorld(on, github)
  const outcome = await callModTool($, 'milestone', { action: 'close', title: '4.4.2' })
  expect(outcome.isError).toBe(false)
  expect(outcome.text).toContain('Closed milestone 4.4.2 (#1)')
  expect(github.milestones[0]?.state).toBe('closed')
})

test('milestone close refuses a milestone with open issues and lists them', async ($, on) => {
  const github = createIssueGithub({ milestones: [{ title: '4.4.3', state: 'open', description: '', dueOn: null }], openIssuesByMilestone: { 1: [771, 772] } })
  createTrackerWorld(on, github)
  const outcome = await callModTool($, 'milestone', { action: 'close', title: '4.4.3' })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('Milestone 4.4.3 still has open issues: #771, #772')
  expect(github.milestones[0]?.state).toBe('open')
})

test('the coordinator cannot call milestone', async ($, on) => {
  const github = createIssueGithub()
  createWorld(on, { branch: 'feat' }, { gh: github.gh, session: coordinator })
  const outcome = await callModTool($, 'milestone', { action: 'create', title: '4.4.4' })
  expect(outcome.deny).toContain('coordinator')
  expect(github.milestones).toEqual([])
})

for (const [name, fields, fragment] of [
  ['a due date that is no day', { action: 'create', title: '4.4.4', dueOn: '2026-02-30' }, 'dueOn must be a date written YYYY-MM-DD.'],
  ['a description on close', { action: 'close', title: '4.4.3', description: 'x' }, 'close takes only the title'],
  ['a due date on close', { action: 'close', title: '4.4.3', dueOn: '2026-12-01' }, 'close takes only the title'],
  ['an unknown action', { action: 'delete', title: '4.4.3' }, 'action must be create or close.'],
] as const) {
  test(`milestone refuses ${name} before any write`, async ($, on) => {
    const github = createIssueGithub({ milestones: [{ title: '4.4.3', state: 'open', description: '', dueOn: null }] })
    createTrackerWorld(on, github)
    const outcome = await callModTool($, 'milestone', fields)
    expect(outcome.isError || outcome.deny !== undefined).toBe(true)
    expect(outcome.deny ?? outcome.text).toContain(fragment)
    expect(writes(github)).toEqual([])
  })
}

test('milestone close refuses a milestone that does not exist', async ($, on) => {
  const github = createIssueGithub()
  createTrackerWorld(on, github)
  const outcome = await callModTool($, 'milestone', { action: 'close', title: '4.4.9' })
  expect(outcome.text).toContain('milestone refused: No milestone is titled 4.4.9.')
  expect(writes(github)).toEqual([])
})

test('milestone close of an already closed milestone is done and says so', async ($, on) => {
  const github = createIssueGithub({ milestones: [{ title: '4.4.2', state: 'closed', description: '', dueOn: null }] })
  createTrackerWorld(on, github)
  const outcome = await callModTool($, 'milestone', { action: 'close', title: '4.4.2' })
  expect(outcome.isError).toBe(false)
  expect(outcome.text).toContain('Milestone 4.4.2 (#1) is already closed')
  expect(writes(github)).toEqual([])
})

for (const [name, stderr, after, fragments] of [
  ['the read-back fails', 'HTTP 502: Bad Gateway', 'unreadable', ['milestone did not finish (', 'cannot read the milestones']],
  ['it reads closed', 'HTTP 502: Bad Gateway', 'closed', ['milestone stopped: Closed milestone 4.4.3 (#1); gh api failed: ']],
  ['it reads open after a failure whose outcome is unknown', 'HTTP 502: Bad Gateway', 'open', ['milestone did not finish (', 'it still reads open']],
  // why: a never-sent failure may follow an earlier attempt of the retried, idempotent PATCH that landed late, so its outcome stays unknown.
  ['it reads open after every attempt failed as never sent', 'dial tcp: lookup api.github.com: no such host', 'open', ['milestone did not finish (', 'it still reads open']],
  ['it reads open after a certain failure', 'HTTP 422: Validation Failed', 'open', ['milestone refused: gh api failed: HTTP 422: Validation Failed; milestone 4.4.3 is still open']],
  ['the milestone is gone', 'HTTP 502: Bad Gateway', 'missing', ['milestone did not finish (', 'it does not read back']],
] as const) {
  test(`milestone close whose PATCH fails is classified when ${name}`, async ($, on) => {
    const github = createIssueGithub({ milestones: [{ title: '4.4.3', state: 'open', description: '', dueOn: null }] })
    const patched = { isDone: false }
    createWorld(on, { branch: 'feat' }, { gh: args => {
      if (args.includes('PATCH')) {
        patched.isDone = true
        if (after === 'closed') github.milestones[0]!.state = 'closed'
        if (after === 'missing') github.milestones.splice(0)
        return { exitCode: 1, stderr }
      }
      if (patched.isDone && after === 'unreadable' && (args[1] ?? '').startsWith('repos/{owner}/{repo}/milestones?')) return { exitCode: 1, stderr: 'HTTP 401: Bad credentials' }
      return github.gh(args)
    } })
    const outcome = await callModTool($, 'milestone', { action: 'close', title: '4.4.3' })
    expect(outcome.isError).toBe(true)
    for (const fragment of fragments) expect(outcome.text).toContain(fragment)
  })
}

// contract: an edit whose first attempt timed out and whose last was rate limited, with nothing read back, did not finish, never refused as nothing applied
test('issue_edit whose attempt 1 times out and attempt 2 is rate limited answers that it did not finish', async ($, on) => {
  const github = createIssueGithub({ labels: [...defaultIssueLabels, 'needs-design'], issues: { 7: { labels: complete } } })
  const attempts = { count: 0 }
  createWorld(on, { branch: 'feat' }, { gh: args => args[0] === 'issue' && args[1] === 'edit' ? (++attempts.count === 1 ? readTimeout : rateLimited) : github.gh(args) })
  const outcome = await callModTool($, 'issue_edit', { number: 7, labels: ['needs-design'] })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('issue_edit did not finish (')
  expect(outcome.text).not.toContain('nothing was applied')
})

// contract: a milestone close whose first attempt timed out and whose last was rate limited, still reading open, did not finish, never refused
test('milestone close whose attempt 1 times out and attempt 2 is rate limited answers that it did not finish', async ($, on) => {
  const github = createIssueGithub({ milestones: [{ title: '4.4.3', state: 'open', description: '', dueOn: null }] })
  const attempts = { count: 0 }
  createWorld(on, { branch: 'feat' }, { gh: args => args.includes('PATCH') ? (++attempts.count === 1 ? readTimeout : rateLimited) : github.gh(args) })
  const outcome = await callModTool($, 'milestone', { action: 'close', title: '4.4.3' })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('milestone did not finish (')
  expect(outcome.text).not.toContain('milestone refused')
})

for (const [subcommand, args, tool, issue] of issueWrites) {
  // contract: an issue edit, reopen or close without a comment whose every attempt failed transiently, with nothing read back, did not finish and claims no failure
  test(`${subcommand} whose every attempt fails transiently and reads nothing back answers that it did not finish`, async ($, on) => {
    const github = createIssueGithub({ labels: [...defaultIssueLabels, 'needs-design'], issues: { 7: { ...issue } } })
    createWorld(on, { branch: 'feat' }, { gh: argv => argv[0] === 'issue' && argv[1] === subcommand ? badGateway : github.gh(argv) })
    const outcome = await callModTool($, tool, args)
    expect(outcome.isError).toBe(true)
    expect(outcome.text).toContain(`${tool} did not finish (`)
    expect(outcome.text).toContain(`gh issue ${subcommand} may have been applied`)
    expect(outcome.text).not.toContain('refused')
    expect(outcome.text).not.toContain(`gh issue ${subcommand} failed`)
  })

  // contract: an issue edit, reopen or close without a comment refused for good on its only attempt, with nothing read back, is a refusal
  test(`${subcommand} refused with a validation error and reading nothing back is refused`, async ($, on) => {
    const github = createIssueGithub({ labels: [...defaultIssueLabels, 'needs-design'], issues: { 7: { ...issue } } })
    createWorld(on, { branch: 'feat' }, { gh: argv => argv[0] === 'issue' && argv[1] === subcommand ? validationFailed : github.gh(argv) })
    const outcome = await callModTool($, tool, args)
    expect(outcome.isError).toBe(true)
    expect(outcome.text).toContain(`${tool} refused: gh issue ${subcommand} failed: HTTP 422: Validation Failed`)
  })
}

// contract: a close without a comment that reads back closed with the reason asked after a gh error is a stop naming gh's error
test('a close whose read-back shows it closed as asked after a gh error answers a stop naming the error', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete } } })
  createWorld(on, { branch: 'feat' }, { gh: argv => {
    if (argv[0] !== 'issue' || argv[1] !== 'close') return github.gh(argv)
    github.issues.set(7, { ...github.issues.get(7)!, state: 'CLOSED', stateReason: 'COMPLETED' })
    return badGateway
  } })
  const outcome = await callModTool($, 'issue_close', { number: 7, reason: 'completed' })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('issue_close stopped: Closed #7 as completed, but gh issue close failed: GitHub unreachable after 3 attempts: HTTP 502')
})

// contract: pinned: a comment refused for good whose read-back is uncertain is reported as possibly written, never as failed
test('a comment refused with a validation error whose read-back fails is reported as possibly written', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete } } })
  createWorld(on, { branch: 'feat' }, { gh: argv => {
    if (argv[0] === 'issue' && argv[1] === 'comment') return validationFailed
    return /^api repos\/\{owner\}\/\{repo\}\/issues\/\d+\/comments/.test(argv.join(' ')) ? { exitCode: 1, stderr: 'HTTP 403: Resource not accessible by integration' } : github.gh(argv)
  } })
  const outcome = await callModTool($, 'issue_comment', { number: 7, body: 'Resolved.' })
  expect(outcome.text).toContain('may have been written')
  expect(outcome.text).not.toContain('gh issue comment failed')
})

// contract: a failed write's read-back waits the settle seconds in a host sleep, then runs the caller's read and returns what it read
test('readBackFailedWrite waits settleSeconds, then reads', async () => {
  const seen: string[] = []
  const processes: ProcessPort = { run: async argv => { seen.push(argv.join(' ')); return { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } } }
  const read = await readBackFailedWrite(processes, async () => { seen.push('read'); return 'value' })
  expect({ read, seen }).toEqual({ read: 'value', seen: [`sleep ${settleSeconds}`, 'read'] })
})

// contract: a write the read-back does not show is unknown when gh's failure may still land, and refused otherwise
test('judgeUnlanded answers unknown or refused from isOutcomeUnknown', () => {
  expect([judgeUnlanded({ isOutcomeUnknown: true }), judgeUnlanded({})]).toEqual(['unknown', 'refused'])
})
