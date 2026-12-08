import { expect } from 'claude-code/testing'

import { outputCapUnits } from '../../hooks/lib/process'
import { callModTool } from '../support/helpers'
import { createIssueGithub } from '../support/issue-github'
import type { IssueGithub } from '../support/issue-github'
import { test } from '../support/kit'
import { complete, writes } from '../support/tracker-writes'
import { createWorld } from '../support/world'

/** A gh attempt whose request never left, which a readback that reads none would rule out. */
const neverSent = { exitCode: 1, stderr: 'dial tcp: lookup api.github.com: no such host' }

/**
 * Builds a comment list past the output cap whose cut falls on a row boundary, so every kept row still parses.
 * @returns The list's text.
 */
function buildCutList(): string {
  const bare = JSON.stringify({ url: 'https://github.com/o/r/issues/7#issuecomment-1', body: '' })
  // why: a row of 128 units divides the cap, a power of two, so the cut falls between two rows.
  const line = `${JSON.stringify({ url: 'https://github.com/o/r/issues/7#issuecomment-1', body: 'o'.repeat(127 - bare.length) })}\n`
  return line.repeat(outputCapUnits / line.length + 1)
}

/**
 * Answers an issue comment request with gh's output cut at the cap, after landing it on the fake when asked.
 * @param github - The fake GitHub.
 * @param isLanded - Whether the comment lands.
 * @returns The world's gh.
 */
const cutComment = (github: IssueGithub, isLanded: boolean): IssueGithub['gh'] => args => {
  if (args[0] !== 'issue' || args[1] !== 'comment') return github.gh(args)
  if (isLanded) return { stdout: `${String(github.gh(args)?.stdout ?? '')}${'x'.repeat(outputCapUnits)}` }
  github.calls.push(args)
  return { stdout: 'x'.repeat(outputCapUnits + 1) }
}

// contract: a cut paginated comment list read back after a comment that never left, whose kept rows parse and omit the write, is no proof of none: the write may have been written and is never sent again
test('a cut comment list during the readback answers may have been written, with one request', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete } } })
  const list = buildCutList()
  createWorld(on, { branch: 'feat' }, { gh: args => {
    if (args[0] === 'issue' && args[1] === 'comment') return (github.calls.push(args), neverSent)
    if (args[0] === 'api' && String(args[1]).endsWith('/comments')) return { stdout: list }
    return github.gh(args)
  } })
  // why: a failing check prints the text it read, so only a bounded head is checked, never a cut answer past the cap.
  const outcome = await callModTool($, 'issue_comment', { number: 7, body: 'Resolved.' }).then(called => ({ text: called.text.slice(0, 600) }))
  expect(outcome.text).toContain('may have been written')
  expect(writes(github)).toEqual(['issue comment'])
})

// contract: a write whose answer is cut is judged by its readback: found answers done, never unknown and never a resend
test('a cut write answer found by its readback is done, sent once', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete } } })
  createWorld(on, { branch: 'feat' }, { gh: cutComment(github, true) })
  // why: a failing check prints the text it read, so only a bounded head is checked, never a cut answer past the cap.
  const outcome = await callModTool($, 'issue_comment', { number: 7, body: 'Resolved.' }).then(called => ({ text: called.text.slice(0, 600) }))
  expect(outcome.text).toContain('Commented https://github.com/o/r/issues/7#issuecomment-1')
  expect(writes(github)).toEqual(['issue comment'])
})

// contract: a write whose answer is cut and whose readback does not find it is unknown, never refused
test('a cut write answer not found by its readback is unknown, never refused', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete } } })
  createWorld(on, { branch: 'feat' }, { gh: cutComment(github, false) })
  // why: a failing check prints the text it read, so only a bounded head is checked, never a cut answer past the cap.
  const outcome = await callModTool($, 'issue_comment', { number: 7, body: 'Resolved.' }).then(called => ({ text: called.text.slice(0, 600) }))
  expect(outcome.text).toContain('may have been written')
  expect(outcome.text).not.toContain('refused')
  expect(writes(github)).toEqual(['issue comment'])
})
