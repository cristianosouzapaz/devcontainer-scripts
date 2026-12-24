import { expect } from 'claude-code/testing'
import type { Plugin } from 'claude-code/testing'

import { coordinator, guarded, noFlow } from '../support/builders'
import { createDelegatedUnit, createTicket, requiredDecision, review, typed } from '../support/delegation'
import { callModTool, declareFlow, runFlowCommand } from '../support/helpers'
import { createIssueGithub, defaultIssueLabels, ticket } from '../support/issue-github'
import { test } from '../support/kit'
import { createWorld, records, scopeFile, seedDelegation } from '../support/world'
import { composeRoutineMarker } from '../../hooks/domain/review-table'
import { findDecisionDefect } from '../../hooks/domain/delegated-decision'

// why: it runs in its own environment, which gets this function's text alone, so a command tells how often it was called.
/** A plugin outside the core that lets an issue write through op 5 land, then answers it as unknown, as the core does once its hook failed after the write. */
const lostIssueWrites: Plugin = { name: 'lost-issue-writes', tier: 'prepend', register: on => {
  const calls = { count: 0 }
  on('command.run', { command: 'lost-issue-writes' }, () => ({ text: String(calls.count) }))
  on('workingAgreement.writeIssue', async (_$, e, next) => {
    calls.count += 1
    await next(e)
    return { value: { kind: 'unknown', text: 'the write may have landed (timeout)' } }
  })
} }

/** A plugin outside the core that denies every issue write through op 5. */
const deniedIssueWrites: Plugin = { name: 'denied-issue-writes', tier: 'prepend', register: on => {
  on('workingAgreement.writeIssue', () => ({ deny: 'not this session' }))
} }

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
  ['a decision carrying ### Review', 'issue_comment', { number: 3, body: `${decision('low')}\n\n### Review\n${composeRoutineMarker('answer')}` }, 'the ### Review section is the mod\'s'],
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

// contract: a coordinator's edit of a delegated issue's body with no required decision posted on the issue first is refused and writes nothing; once one is posted, the edit takes it and records it applied
test('a coordinator edit of a delegated issue body rests on a required decision posted first', async ($, on) => {
  const github = createIssueGithub({ issues: { 3: { labels: ['ready-for-agent', ...typed] } } })
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, gh: github.gh, isSleepInstant: true, ...guarded() })
  await runFlowCommand($, 'delegate #3')
  const body = { number: 3, kind: 'ticket', sections: ticket.sections }
  const refused = await callModTool($, 'issue_edit', body)
  expect(refused.isError).toBe(true)
  expect(refused.text).toContain('Replacing delegated issue #3\'s body is a delegated decision the user reviews')
  expect(github.comments).toHaveLength(0)
  expect(github.calls.filter(args => args[0] === 'issue' && args[1] === 'edit')).toHaveLength(0)
  expect((await callModTool($, 'issue_comment', { number: 3, body: requiredDecision() })).isError).toBe(false)
  const edited = await callModTool($, 'issue_edit', body)
  expect(edited.isError).toBe(false)
  expect(edited.text).toContain('#issuecomment-1 taken, recorded applied')
  expect(github.issues.get(3)?.labels).toContain('delegated-review')
  expect(world.files.get(`${records}/dd/1.json`)).toContain('"state":"applied"')
})

// contract: a delegated triage whose gh edit fails with nothing applied settles its decision not applied, as the edit took it only after every check
test('a delegated triage whose gh edit is refused with nothing applied records its decision not applied', async ($, on) => {
  const github = createIssueGithub({ issues: { 3: { labels: ['needs-info', ...typed] } } })
  const gh: typeof github.gh = args => args[0] === 'issue' && args[1] === 'edit' && args.includes('ready-for-agent')
    ? { exitCode: 1, stderr: 'GraphQL: Resource not accessible by integration (updateIssue)' } : github.gh(args)
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, gh, isSleepInstant: true, ...guarded() })
  await runFlowCommand($, 'delegate triage #3')
  expect((await callModTool($, 'issue_comment', { number: 3, body: requiredDecision() })).isError).toBe(false)
  const refused = await callModTool($, 'issue_edit', { number: 3, triage: 'ready-for-agent' })
  expect(refused.isError).toBe(true)
  expect(refused.text).toContain('#issuecomment-1 taken, recorded not applied')
  expect(world.files.get(`${records}/dd/1.json`)).toContain('"state":"not applied"')
  expect(github.issues.get(3)?.labels).toContain('needs-info')
})

// contract: a delegated triage a field check refuses before gh runs leaves its decision pending, so the corrected edit takes that same decision
test('a delegated triage refused by a field check leaves its decision pending for the corrected edit', async ($, on) => {
  const github = createIssueGithub({ issues: { 3: { labels: ['needs-info', ...typed] } } })
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, gh: github.gh, isSleepInstant: true, ...guarded() })
  await runFlowCommand($, 'delegate triage #3')
  expect((await callModTool($, 'issue_comment', { number: 3, body: requiredDecision() })).isError).toBe(false)
  const refused = await callModTool($, 'issue_edit', { number: 3, triage: 'ready-for-agent', labels: ['priority::high'] })
  expect(refused.isError).toBe(true)
  expect(refused.text).toContain('priority::high is set through triage, type or priority, not labels.')
  expect(refused.text).not.toContain('taken')
  expect(world.files.get(`${records}/dd/1.json`) ?? '').not.toContain('"state"')
  expect((await callModTool($, 'issue_edit', { number: 3, triage: 'ready-for-agent' })).text).toContain('#issuecomment-1 taken, recorded applied')
})

// contract: a delegated triage whose op-5 write may have landed is answered as unfinished and its decision recorded unknown, and the layer makes that write once, never again
test('a delegated triage whose write may have landed is made once and records its decision unknown', { plugins: [lostIssueWrites] }, async ($, on) => {
  const github = createIssueGithub({ issues: { 3: { labels: ['needs-info', ...typed] } } })
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, gh: github.gh, isSleepInstant: true, ...guarded() })
  await runFlowCommand($, 'delegate triage #3')
  expect((await callModTool($, 'issue_comment', { number: 3, body: requiredDecision() })).isError).toBe(false)
  const edited = await callModTool($, 'issue_edit', { number: 3, triage: 'ready-for-agent' })
  expect(edited.isError).toBe(true)
  expect(edited.text).toContain('issue_edit did not finish (')
  expect(edited.text).toContain('#issuecomment-1 taken, recorded unknown')
  expect(edited.text).toContain('check gh issue view 3 before retrying')
  expect(world.files.get(`${records}/dd/1.json`)).toContain('"state":"unknown"')
  expect(github.issues.get(3)?.labels).toContain('ready-for-agent')
  const counted = await $.command.run({ command: 'lost-issue-writes', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
  expect(counted.text).toBe('1')
})

for (const [how, plugins, state, answered] of [
  ['throws after its write records its decision unknown', [], 'unknown', 'issue_edit did not finish (the core ended'],
  ['is denied leaves its decision pending', [deniedIssueWrites], undefined, 'the core refused the call: not this session'],
] as const) {
  // contract: a delegated triage whose op 5 throws once the write landed records its decision unknown, so no later edit rests on it; one whose op 5 never ran leaves it pending and is refused with the deny's reason, never told that it may have landed
  test(`a delegated triage whose op 5 ${how}`, { plugins }, async ($, on) => {
    const github = createIssueGithub({ issues: { 3: { labels: ['needs-info', ...typed] } } })
    const world = createWorld(on, { branch: 'feat' }, { session: coordinator, gh: github.gh, isSleepInstant: true, ...guarded(),
      wrapNoun: noun => ({ ...noun, writeIssue: async write => { await noun.writeIssue(write); throw new Error('the core ended') } }) })
    await runFlowCommand($, 'delegate triage #3')
    expect((await callModTool($, 'issue_comment', { number: 3, body: requiredDecision() })).isError).toBe(false)
    const edited = await callModTool($, 'issue_edit', { number: 3, triage: 'ready-for-agent' })
    expect({ isError: edited.isError, mayHaveLanded: edited.text.includes('it may have done part of its work') }).toEqual({ isError: true, mayHaveLanded: state === 'unknown' })
    expect(edited.text).toContain(answered)
    expect((JSON.parse(world.files.get(`${records}/dd/1.json`) ?? 'null') as { state?: string }).state).toBe(state)
  })
}

// contract: a coordinator's create whose op-5 answer names no issue points at the issue list, since there is no number to view
test('a create whose write may have landed names the issue list to check', { plugins: [lostIssueWrites] }, async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: coordinator, gh: createIssueGithub().gh, isSleepInstant: true })
  expect(await createTicket($)).toMatch(/issue_create did not finish \(.*; check gh issue list before retrying/)
})

// contract: a coordinator's create whose op 5 never ran is refused with the deny's reason, never told that it may have landed
test('a create whose op 5 is denied is refused, as nothing was written', { plugins: [deniedIssueWrites] }, async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: coordinator, gh: createIssueGithub().gh, isSleepInstant: true })
  const text = await createTicket($)
  expect(text).toContain('the core refused the call: not this session')
  expect(text).not.toContain('it may have done part of its work')
})

// contract: a coordinator's create while its own scope cannot be read is refused, naming the read and saying nothing was written, and creates no issue
test('a create while the coordinator\'s scope is damaged is refused with nothing written', async ($, on) => {
  const github = createIssueGithub()
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, gh: github.gh, isSleepInstant: true })
  await world.ready
  world.files.set(scopeFile('sid'), '{ not json')
  expect(await createTicket($)).toMatch(/Whether this create is delegated cannot be read \(.*delegation scope.*\), so it is refused; nothing was written\./)
  expect(github.calls.filter(args => args[0] === 'issue' && args[1] === 'create')).toEqual([])
})

// contract: a delegated triage whose triage read before the write fails leaves its decision pending, so the retry takes that same decision
test('a delegated triage whose issue read fails before the write leaves its decision pending for the retry', async ($, on) => {
  const github = createIssueGithub({ issues: { 3: { labels: ['needs-info', ...typed] } } })
  const fault = { isArmed: false }
  // why: only the triage read op 5 makes before its write fails, once, so the layer's own read of the issue before it still answers.
  const gh: typeof github.gh = args => {
    if (!fault.isArmed || !(args.at(-1) ?? '').includes('issue(number:3){state stateReason')) return github.gh(args)
    fault.isArmed = false
    return { exitCode: 1, stderr: 'GraphQL: Resource not accessible by integration' }
  }
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, gh, isSleepInstant: true, ...guarded() })
  await runFlowCommand($, 'delegate triage #3')
  expect((await callModTool($, 'issue_comment', { number: 3, body: requiredDecision() })).isError).toBe(false)
  fault.isArmed = true
  const refused = await callModTool($, 'issue_edit', { number: 3, triage: 'ready-for-agent' })
  expect(refused.isError).toBe(true)
  expect(refused.text).toContain('#3\'s triage is unknown (')
  expect(refused.text).not.toContain('taken')
  expect(world.files.get(`${records}/dd/1.json`) ?? '').not.toContain('"state"')
  expect((await callModTool($, 'issue_edit', { number: 3, triage: 'ready-for-agent' })).text).toContain('#issuecomment-1 taken, recorded applied')
})

test('a delegated decision on a repository without the delegated-review label is refused before anything is posted', async ($, on) => {
  const github = createIssueGithub({ issues: { 3: {} }, labels: defaultIssueLabels.filter(label => label !== 'delegated-review') })
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, gh: github.gh })
  seedDelegation(world, 'coord', [3], { spawned: [1, 3, 7] })
  const outcome = await callModTool($, 'issue_comment', { number: 3, body: decision('medium') })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('/flow setup-labels')
  expect(github.comments).toHaveLength(0)
})

test('delegated-review is removed once every decision is reviewed, and not before', async ($, on) => {
  const github = createDelegatedUnit(on)
  await callModTool($, 'issue_comment', { number: 3, body: decision('medium') })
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
  await callModTool($, 'issue_comment', { number: 3, body: decision('medium') })
  const reviewed = await callModTool($, 'issue_comment', { number: 3, body: review(1, 'confirmed') })
  expect(reviewed.text).toContain('delegated-review restored for the open decision https://github.com/o/r/issues/3#issuecomment-3')
  expect(github.issues.get(3)?.labels).toEqual(['delegated-review'])
})

// contract: a review whose label removal fails transiently and does not read back names the unknown removal and where to check, never a failed removal
test('a label removal with an unknown outcome names where to check, never a failed removal', async ($, on) => {
  const github = createDelegatedUnit(on, [3], { failRun: argv => argv.includes('--remove-label') ? { exitCode: 1, stderr: 'HTTP 502: Bad Gateway' } : undefined })
  await callModTool($, 'issue_comment', { number: 3, body: decision('medium') })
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
  await callModTool($, 'issue_comment', { number: 3, body: decision('medium') })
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
  await callModTool($, 'issue_comment', { number: 3, body: decision('medium') })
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
  github.comments.push({ issue: 3, url: 'https://github.com/o/r/issues/3#issuecomment-1', body: `${decision('low')}\n\n### Review\n${composeRoutineMarker('answer')}` })
  await callModTool($, 'issue_comment', { number: 3, body: decision('medium') })
  expect(github.issues.get(3)?.labels).toEqual(['delegated-review'])
  expect((await callModTool($, 'issue_comment', { number: 3, body: review(2, 'confirmed') })).text).toContain('delegated-review was removed')
  expect(github.issues.get(3)?.labels).toEqual([])
  expect((await callModTool($, 'issue_comment', { number: 3, body: review(1, 'fix #812') })).isError).toBe(false)
})

// contract: a review's superseded Outcome names a later delegated decision on the same issue, and its not applied Outcome needs this clone's record to say not applied
test('a review says superseded only by a later decision and not applied only where the record says so', async ($, on) => {
  const github = createDelegatedUnit(on)
  await callModTool($, 'issue_comment', { number: 3, body: decision('medium') })
  await callModTool($, 'issue_comment', { number: 3, body: decision('medium') })
  await callModTool($, 'issue_comment', { number: 3, body: decision('medium') })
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
    await callModTool($, 'issue_comment', { number: 3, body: decision('medium') })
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
    await callModTool($, 'issue_comment', { number: 3, body: decision('medium') })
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
    await callModTool($, 'issue_comment', { number: 3, body: decision('medium') })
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
  await callModTool($, 'issue_comment', { number: 3, body: decision('medium') })
  await declareFlow($, 'small-feature', [3])
  fault.isScopeUnreadable = true
  const outcome = await callModTool($, 'issue_comment', { number: 3, body: review(1, 'confirmed') })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('cannot be read')
  expect(github.comments).toHaveLength(1)
  expect(github.issues.get(3)?.labels).toEqual(['delegated-review'])
})

for (const [cost, isRequired] of [['low', false], ['medium', true]] as const) {
  // contract: a decision an agent posts through issue_comment is an answer: at cost low routine, with the mod's marker naming answer and no label; at medium or high required, with the label
  test(`an issue_comment answer at cost ${cost} is ${isRequired ? 'required and adds' : 'routine and adds no'} label`, async ($, on) => {
    const github = createDelegatedUnit(on)
    const posted = await callModTool($, 'issue_comment', { number: 3, body: decision(cost) })
    expect(posted.isError).toBe(false)
    expect(posted.text.includes('delegated-review')).toBe(isRequired)
    expect(github.comments).toHaveLength(1)
    expect(github.comments[0]?.body.includes('### Review\nroutine: answer, cost low')).toBe(!isRequired)
    expect(github.issues.get(3)?.labels.includes('delegated-review')).toBe(isRequired)
  })
}

// contract: a coordinator's body edit of a native sub-issue of an issue its scope holds, which no spawn of this session admitted, is refused with no decision posted first and applied with one, as the parent read fresh from GitHub covers it
test('a coordinator edit of a sub-issue its scope covers through a fresh parent rests on a required decision posted first', async ($, on) => {
  const github = createIssueGithub({ issues: { 3: { labels: ['ready-for-agent', ...typed] }, 5: { labels: ['ready-for-agent', ...typed], parent: 3 } } })
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, gh: github.gh, isSleepInstant: true, ...guarded() })
  await runFlowCommand($, 'delegate #3')
  expect(world.files.get(scopeFile(world.chat.id))).not.toContain('admitted')
  const edit = { number: 5, kind: 'ticket', sections: ticket.sections }
  const refused = await callModTool($, 'issue_edit', edit)
  expect(refused.isError).toBe(true)
  expect(refused.text).toContain('no decision posted on #5 awaits it')
  expect(github.calls.filter(args => args[0] === 'issue' && args[1] === 'edit')).toHaveLength(0)
  expect((await callModTool($, 'issue_comment', { number: 5, body: requiredDecision() })).isError).toBe(false)
  const edited = await callModTool($, 'issue_edit', edit)
  expect(edited.isError).toBe(false)
  expect(edited.text).toContain('#issuecomment-1 taken, recorded applied')
  expect(github.issues.get(5)?.labels).toContain('delegated-review')
})

// contract: a coordinator's body edit of an issue its scope does not list, whose native parent cannot be read fresh, is refused and writes nothing, never taken for an undelegated issue
test('a coordinator edit of a body whose native parent cannot be read is refused and writes nothing', async ($, on) => {
  const github = createIssueGithub({ issues: { 3: { labels: ['ready-for-agent', ...typed] }, 5: { labels: ['ready-for-agent', ...typed], parent: 3 } } })
  const fault = { isArmed: false }
  createWorld(on, { branch: 'feat' }, { session: coordinator, isSleepInstant: true, ...guarded(),
    gh: args => fault.isArmed && args.some(arg => /:issue\(number:\d+\)\{number parent\{/.test(arg)) ? { exitCode: 1, stderr: 'HTTP 502: Bad Gateway' } : github.gh(args) })
  await runFlowCommand($, 'delegate #3')
  fault.isArmed = true
  const refused = await callModTool($, 'issue_edit', { number: 5, kind: 'ticket', sections: ticket.sections })
  expect(refused.isError).toBe(true)
  expect(refused.text).toContain('Whether this edit is delegated cannot be read (')
  expect(github.calls.filter(args => args[0] === 'issue' && args[1] === 'edit')).toHaveLength(0)
  expect(github.comments).toHaveLength(0)
})

// contract: a body edit from a session that is not the coordinator (the user's or the manager's, who act for the user) raises no decision
test('a body edit from outside the coordinator raises no decision', async ($, on) => {
  const github = createIssueGithub({ issues: { 3: { labels: ['ready-for-agent', ...typed] } } })
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, gh: github.gh, isSleepInstant: true, ...guarded() })
  seedDelegation(world, 'coord', [3])
  expect((await callModTool($, 'issue_edit', { number: 3, kind: 'ticket', sections: ticket.sections })).isError).toBe(false)
  expect(github.comments).toHaveLength(0)
  expect(github.issues.get(3)?.labels).not.toContain('delegated-review')
})

// contract: a ### Review section naming an action the review table classes required reads back as malformed, never as routine
test('a routine marker naming skip_unit reads back as malformed', () => {
  expect(findDecisionDefect(`${decision('low')}\n\n### Review\nroutine: skip_unit, cost low`)).toContain('### Review section reads exactly one of')
})
