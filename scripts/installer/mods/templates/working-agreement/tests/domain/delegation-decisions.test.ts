import { expect } from 'claude-code/testing'

import { coordinator, guarded, noFlow } from '../support/builders'
import { createDelegatedUnit, decisionFields, review, typed } from '../support/delegation'
import { callModTool, declareFlow, runFlowCommand } from '../support/helpers'
import { createIssueGithub, defaultIssueLabels, ticket } from '../support/issue-github'
import { test } from '../support/kit'
import { createWorld, records, seedDelegation } from '../support/world'
import { routineMarker } from '../../hooks/domain/review-table'

const decision = (cost: string): string => '## Delegated decision\n\n### Question\nWhich store?\n\n### Alternatives considered\nA file; the session record.\n\n' +
  `### Choice\nA file.\n\n### Reason\nOne writer.\n\n### Cost of going back\n${cost}`

for (const [name, body, refusal] of [
  ['a missing field', decision('low').replace(/### Reason\nOne writer.\n\n/, ''), 'in that order'],
  ['an empty field', decision('low').replace('A file.', ' '), 'non-empty Choice'],
  ['an unknown cost', decision('huge'), 'low, medium, high'],
] as const) {
  test(`a Delegated decision comment with ${name} is refused`, async ($, on) => {
    createDelegatedUnit(on)
    const outcome = await callModTool($, 'issue_comment', { number: 3, body })
    expect(outcome.isError).toBe(true)
    expect(outcome.text).toContain(refusal)
  })
}

test('a well-formed Delegated decision comment is posted', async ($, on) => {
  createDelegatedUnit(on)
  expect((await callModTool($, 'issue_comment', { number: 3, body: decision('High') })).text).toContain('#issuecomment-1')
})

for (const [name, tool, args, refusal] of [
  ['a decision carrying ### Review', 'issue_comment', { number: 3, body: `${decision('low')}\n\n### Review\n${routineMarker}` }, 'the ### Review section is the mod\'s'],
  ['a closing of a decision', 'issue_comment', { number: 3, body: '## Delegated decision closed\n\n### Decision\nhttps://github.com/o/r/issues/3#issuecomment-1\n\n'
    + '### Fact\nsuperseded by https://github.com/o/r/issues/3#issuecomment-2' }, 'only the mod closes a delegated decision'],
  ['a delegated record as its closing comment', 'issue_close', { number: 3, reason: 'completed', comment: review(1, 'confirmed') }, 'a closing comment cannot be a delegated record'],
] as const) {
  // contract: at the tool entry point, before any write, issue_comment refuses the mod's own facts (a ### Review section, a closing) and issue_close a comment whose first line starts with ## Delegated
  test(`${tool} refuses ${name} before writing`, async ($, on) => {
    const github = createDelegatedUnit(on)
    const outcome = await callModTool($, tool, args)
    expect(outcome.isError).toBe(true)
    expect(outcome.text).toContain(refusal)
    expect(github.comments).toHaveLength(0)
    expect(github.issues.get(3)?.state).toBe('OPEN')
  })
}

// contract: a coordinator's edit of a delegated issue's body is refused without the decision fields, and with them records its own required decision before the edit
test('a coordinator edit of a delegated issue body records its own required decision', async ($, on) => {
  const github = createIssueGithub({ issues: { 3: { labels: ['ready-for-agent', ...typed] } } })
  createWorld(on, { branch: 'feat' }, { session: coordinator, gh: github.gh, isSleepInstant: true, ...guarded() })
  await runFlowCommand($, 'delegate #3')
  const body = { number: 3, kind: 'ticket', sections: ticket.sections }
  expect((await callModTool($, 'issue_edit', body)).text).toContain('is a delegated decision this edit records itself')
  expect(github.comments).toHaveLength(0)
  const edited = await callModTool($, 'issue_edit', { ...body, ...decisionFields })
  expect(edited.isError).toBe(false)
  expect(github.comments[0]?.body).toContain('### Question\nReplace the body of delegated issue #3?')
  expect(github.comments[0]?.body).not.toContain('### Review')
  expect(github.issues.get(3)?.labels).toContain('delegated-review')
})

// contract: a decision posted through issue_comment is required, whatever it decides: it adds the label
test('a delegated decision puts the delegated-review label on its issue', async ($, on) => {
  const github = createDelegatedUnit(on)
  expect((await callModTool($, 'issue_comment', { number: 3, body: decision('low') })).text).toContain('carries delegated-review')
  expect(github.issues.get(3)?.labels).toEqual(['delegated-review'])
})

test('a delegated decision on a repository without the delegated-review label is refused before anything is posted', async ($, on) => {
  const github = createIssueGithub({ issues: { 3: {} }, labels: defaultIssueLabels.filter(label => label !== 'delegated-review') })
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, gh: github.gh })
  seedDelegation(world, 'coord', [3], { spawned: [1, 3, 7] })
  const outcome = await callModTool($, 'issue_comment', { number: 3, body: decision('low') })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('/flow setup-labels')
  expect(github.comments).toHaveLength(0)
})

test('delegated-review is removed once every decision is reviewed, and not before', async ($, on) => {
  const github = createDelegatedUnit(on)
  await callModTool($, 'issue_comment', { number: 3, body: decision('low') })
  await callModTool($, 'issue_comment', { number: 3, body: decision('high') })
  expect((await callModTool($, 'issue_comment', { number: 3, body: review(1, 'confirmed') })).isError).toBe(false)
  expect(github.issues.get(3)?.labels).toEqual(['delegated-review'])
  expect((await callModTool($, 'issue_comment', { number: 3, body: review(2, 'follow-up #120') })).text).toContain('#3 holds no open delegated decision, so delegated-review was removed')
  expect(github.issues.get(3)?.labels).toEqual([])
})

// contract: a review that removes delegated-review reads the comments again after the settle wait and puts the label back when a writer left an open decision meanwhile
test('a label removal that races a new decision restores delegated-review', async ($, on) => {
  const github = createDelegatedUnit(on, [3], { beforeRun: argv => {
    if (argv[0] !== 'sleep' || github.comments.length !== 2) return
    github.comments.push({ issue: 3, url: 'https://github.com/o/r/issues/3#issuecomment-3', body: decision('high') })
    github.issues.get(3)?.labels.push('delegated-review')
  } })
  await callModTool($, 'issue_comment', { number: 3, body: decision('low') })
  const reviewed = await callModTool($, 'issue_comment', { number: 3, body: review(1, 'confirmed') })
  expect(reviewed.text).toContain('delegated-review restored for the open decision https://github.com/o/r/issues/3#issuecomment-3')
  expect(github.issues.get(3)?.labels).toEqual(['delegated-review'])
})

// contract: a review whose label removal fails transiently and does not read back names the unknown removal and where to check, never a failed removal
test('a label removal with an unknown outcome names where to check, never a failed removal', async ($, on) => {
  const github = createDelegatedUnit(on, [3], { failRun: argv => argv.includes('--remove-label') ? { exitCode: 1, stderr: 'HTTP 502: Bad Gateway' } : undefined })
  await callModTool($, 'issue_comment', { number: 3, body: decision('low') })
  const reviewed = await callModTool($, 'issue_comment', { number: 3, body: review(1, 'confirmed') })
  expect(reviewed.text).toContain('#3 holds no open delegated decision; delegated-review may have been removed from #3 (')
  expect(reviewed.text).toContain('check with gh issue view 3 --json labels')
  expect(reviewed.text).not.toContain('failed')
  expect(github.comments).toHaveLength(2)
})

// contract: a label removal whose outcome is unknown still reads the comments again and restores the label for an open decision a writer left meanwhile
test('a label removal with an unknown outcome still re-reads and restores delegated-review', async ($, on) => {
  const github = createDelegatedUnit(on, [3], {
    failRun: argv => argv.includes('--remove-label') ? { exitCode: 1, stderr: 'HTTP 502: Bad Gateway' } : undefined,
    beforeRun: argv => {
      if (argv[0] !== 'sleep' || github.comments.length !== 2) return
      github.comments.push({ issue: 3, url: 'https://github.com/o/r/issues/3#issuecomment-3', body: decision('high') })
    } })
  await callModTool($, 'issue_comment', { number: 3, body: decision('low') })
  const reviewed = await callModTool($, 'issue_comment', { number: 3, body: review(1, 'confirmed') })
  expect(reviewed.text).toContain('delegated-review restored for the open decision https://github.com/o/r/issues/3#issuecomment-3')
  expect(github.issues.get(3)?.labels).toEqual(['delegated-review'])
})

// contract: a restore whose label add fails transiently and does not read back names the unknown restore and where to check, never a failed restore
test('a label restore with an unknown outcome names where to check, never a failed restore', async ($, on) => {
  const fault = { isArmed: false }
  const github = createDelegatedUnit(on, [3], {
    failRun: argv => fault.isArmed && (argv.includes('--remove-label') || argv.includes('--add-label')) ? { exitCode: 1, stderr: 'HTTP 502: Bad Gateway' } : undefined,
    beforeRun: argv => {
      if (argv[0] !== 'sleep' || github.comments.length !== 2) return
      github.comments.push({ issue: 3, url: 'https://github.com/o/r/issues/3#issuecomment-3', body: decision('high') })
    } })
  await callModTool($, 'issue_comment', { number: 3, body: decision('low') })
  github.issues.get(3)?.labels.splice(0)
  fault.isArmed = true
  const reviewed = await callModTool($, 'issue_comment', { number: 3, body: review(1, 'confirmed') })
  expect(reviewed.text).toContain('restoring it for the open decision https://github.com/o/r/issues/3#issuecomment-3: delegated-review may have been added to #3 (')
  expect(reviewed.text).toContain('check with gh issue view 3 --json labels')
  expect(reviewed.text).not.toContain('failed')
})

// contract: a routine decision is never open, so it adds no label and keeps none, yet it can still be reviewed
test('a routine decision keeps no label but can still be reviewed', async ($, on) => {
  const github = createDelegatedUnit(on)
  github.comments.push({ issue: 3, url: 'https://github.com/o/r/issues/3#issuecomment-1', body: `${decision('low')}\n\n### Review\n${routineMarker}` })
  await callModTool($, 'issue_comment', { number: 3, body: decision('low') })
  expect(github.issues.get(3)?.labels).toEqual(['delegated-review'])
  expect((await callModTool($, 'issue_comment', { number: 3, body: review(2, 'confirmed') })).text).toContain('delegated-review was removed')
  expect(github.issues.get(3)?.labels).toEqual([])
  expect((await callModTool($, 'issue_comment', { number: 3, body: review(1, 'fix #812') })).isError).toBe(false)
})

// contract: a review's superseded Outcome names a later delegated decision on the same issue, and its not applied Outcome needs this clone's record to say not applied
test('a review says superseded only by a later decision and not applied only where the record says so', async ($, on) => {
  const github = createDelegatedUnit(on)
  await callModTool($, 'issue_comment', { number: 3, body: decision('low') })
  await callModTool($, 'issue_comment', { number: 3, body: decision('low') })
  await callModTool($, 'issue_comment', { number: 3, body: decision('low') })
  const later = 'https://github.com/o/r/issues/3#issuecomment-2'
  expect((await callModTool($, 'issue_comment', { number: 3, body: review(2, 'superseded https://github.com/o/r/issues/3#issuecomment-1') })).text)
    .toContain('is not a delegated decision on #3 posted after')
  expect((await callModTool($, 'issue_comment', { number: 3, body: review(1, `superseded ${later}`) })).isError).toBe(false)
  expect((await callModTool($, 'issue_comment', { number: 3, body: review(2, 'not applied') })).text).toContain('is not recorded not applied')
  expect(github.comments).toHaveLength(4)
  expect(github.issues.get(3)?.labels).toEqual(['delegated-review'])
})

for (const [name, body] of [
  ['a trailing space after its Decision heading', review(1, 'confirmed').replace('### Decision', '### Decision ')],
  ['a double space after the ### of its Outcome heading', review(1, 'confirmed').replace('### Outcome', '###  Outcome')],
] as const) {
  // contract: a review whose headings carry the spacing the GitHub web UI lets through reviews its decision, settles the label, and leaves later reviews on the issue working
  test(`a Delegated review with ${name} reviews its decision and later comments still work`, async ($, on) => {
    const github = createDelegatedUnit(on)
    await callModTool($, 'issue_comment', { number: 3, body: decision('low') })
    expect((await callModTool($, 'issue_comment', { number: 3, body })).text).toContain('#3 holds no open delegated decision, so delegated-review was removed')
    expect(github.issues.get(3)?.labels).toEqual([])
    await callModTool($, 'issue_comment', { number: 3, body: decision('high') })
    expect((await callModTool($, 'issue_comment', { number: 3, body: review(1, 'confirmed') })).text).toContain('is not an unreviewed delegated decision')
    expect((await callModTool($, 'issue_comment', { number: 3, body: review(3, 'confirmed') })).isError).toBe(false)
    expect(github.issues.get(3)?.labels).toEqual([])
  })
}

for (const [name, body, refusal] of [
  ['an unknown outcome', review(1, 'maybe'), 'confirmed, follow-up #<issue>, fix #<issue>, superseded <later decision URL> or not applied'],
  ['a decision that is not a comment URL', review(1, 'fix #4').replace(/https:\S+/, 'the first one'), 'decision comment\'s URL'],
  ['a decision not on the issue', review(7, 'confirmed'), 'not an unreviewed delegated decision'],
  ['an already reviewed decision', review(1, 'fix #4'), 'not an unreviewed delegated decision'],
] as const) {
  test(`a Delegated review with ${name} is refused`, async ($, on) => {
    const github = createDelegatedUnit(on)
    await callModTool($, 'issue_comment', { number: 3, body: decision('low') })
    await callModTool($, 'issue_comment', { number: 3, body: review(1, 'confirmed') })
    github.issues.get(3)?.labels.push('delegated-review')
    const outcome = await callModTool($, 'issue_comment', { number: 3, body })
    expect(outcome.isError).toBe(true)
    expect(outcome.text).toContain(refusal)
    expect(github.comments).toHaveLength(2)
  })
}

for (const [name, options, issues, refusal] of [
  ['the coordinator', { session: coordinator }, [], 'the coordinator took the decisions'],
  ['a delegated unit', {}, [3], 'a delegated unit cannot review'],
] as const) {
  test(`a Delegated review from ${name} is refused`, async ($, on) => {
    const github = createDelegatedUnit(on, [3], options)
    await callModTool($, 'issue_comment', { number: 3, body: decision('low') })
    if (issues.length) await declareFlow($, 'small-feature', [...issues])
    const outcome = await callModTool($, 'issue_comment', { number: 3, body: review(1, 'confirmed') })
    expect(outcome.isError).toBe(true)
    expect(outcome.text).toContain(refusal)
    expect(github.comments).toHaveLength(1)
    expect(github.issues.get(3)?.labels).toEqual(['delegated-review'])
  })
}

// contract: a Delegated review from a declared unit whose delegation scope cannot be read is refused and changes nothing
test('a Delegated review from a session whose delegation scope cannot be read is refused', async ($, on) => {
  const fault = { isScopeUnreadable: false }
  const github = createDelegatedUnit(on, [3], { failRead: path => fault.isScopeUnreadable && path.startsWith(`${records}/delegation/`) })
  await callModTool($, 'issue_comment', { number: 3, body: decision('low') })
  await declareFlow($, 'small-feature', [3])
  fault.isScopeUnreadable = true
  const outcome = await callModTool($, 'issue_comment', { number: 3, body: review(1, 'confirmed') })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('cannot be read')
  expect(github.comments).toHaveLength(1)
  expect(github.issues.get(3)?.labels).toEqual(['delegated-review'])
})
