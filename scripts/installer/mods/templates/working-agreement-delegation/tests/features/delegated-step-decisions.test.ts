import { expect } from 'claude-code/testing'

import { postBoundDecision } from '../../hooks/core/decision-write'
import { bodyLimit } from '../../hooks/domain/mail'
import { coordinator, unitBox, reason, skipChoice, decisionFields, approveArgs, amendment, arrange, decisionBody, recordSkipDecision, approveAsCoordinator, readDone, reviewNotApplied, deliverStep, approveChoice, failCommonDir, relayArgs } from '../support/delegated-step'
import { callModTool, enterOwnPrompt, settleWhileClockRuns } from '../support/helpers'
import { composedBody } from '../support/issue-github'
import type { IssueGithub } from '../support/issue-github'
import { test } from '../support/kit'
import { become, mailBox, mailNudge, readBox } from '../support/mail'
import { buildScope, createTestPort, markSpawned, records, scopeFile } from '../support/world'
import type { Options, World } from '../support/world'

/**
 * Lists the delegated records the fake GitHub holds: decisions, reviews and closings.
 * @param github - The fake GitHub.
 * @returns Their bodies, in posting order.
 */
const listRecords = (github: IssueGithub): string[] => github.comments.map(comment => composedBody(comment.body)).filter(body => body.startsWith('## Delegated'))

for (const [name, extra, isRequired] of [['an amendment at cost low', { amendments: amendment }, false], ['a declared cost of medium', { cost: 'medium' }, true]] as const) {
  // contract: an approval at cost low is routine, amendments included: a ### Review section naming approve_unit and no label; a declared cost of medium or high makes it required, with the label
  test(`approve_unit with ${name} posts a ${isRequired ? 'required' : 'routine'} decision`, async ($, on) => {
    const { world, github } = await arrange(on)
    become(world, coordinator)
    expect((await callModTool($, 'approve_unit', { ...approveArgs, ...extra })).isError).toBe(false)
    const posted = listRecords(github)
    expect(posted).toHaveLength(1)
    expect(posted[0]!.includes('### Review\nroutine: approve_unit, cost low')).toBe(!isRequired)
    expect(github.issues.get(3)!.labels.includes('delegated-review')).toBe(isRequired)
  })
}

for (const tool of ['skip_unit', 'follow_up_unit'] as const) {
  // contract: skip_unit's and follow_up_unit's decisions are required even at cost low: no ### Review section, and the delegated-review label
  test(`${tool} at cost low posts a required decision and adds the label`, async ($, on) => {
    const { world, github } = await arrange(on)
    become(world, coordinator)
    expect((await callModTool($, tool, relayArgs(tool))).isError).toBe(false)
    const posted = listRecords(github)
    expect(posted).toHaveLength(1)
    expect(posted[0]).not.toContain('### Review')
    expect(github.issues.get(3)!.labels).toContain('delegated-review')
  })
}

// contract: a step tool refused by a check posts nothing and sends nothing
test('skip_unit refused by a check posts no decision', async ($, on) => {
  const { world, github } = await arrange(on)
  become(world, coordinator)
  const result = await callModTool($, 'skip_unit', { number: 9, step: 'diagnose', reason, ...decisionFields })
  expect(result.isError).toBe(true)
  expect(result.text).toContain('#9 is not in this coordinator\'s scope (#3)')
  expect(listRecords(github)).toEqual([])
  expect(readBox(world, unitBox, 'new')).toEqual([])
})

for (const [name, text, expected] of [['that is no valid record', '[]', `the spawn record ${records}/spawn/3.json is unreadable`], ['proven missing', null, '#3 has no unit spawn started']] as const) {
  // contract: a relay on an unreadable spawn record names it and sends nothing, never saying no unit spawn started; a missing record keeps that negative
  test(`skip_unit on a spawn record ${name} is refused naming why, posts no decision and sends nothing`, async ($, on) => {
    const { world, github } = await arrange(on)
    become(world, coordinator)
    if (text === null) world.files.delete(`${records}/spawn/3.json`)
    else world.files.set(`${records}/spawn/3.json`, text)
    const result = await callModTool($, 'skip_unit', { number: 3, step: 'diagnose', reason, ...decisionFields })
    expect(result.isError).toBe(true)
    expect(result.text).toContain(expected)
    if (text !== null) expect(result.text).toContain('nothing sent')
    if (text !== null) expect(result.text).not.toContain('no unit spawn started')
    expect(listRecords(github)).toEqual([])
    expect(readBox(world, unitBox, 'new')).toEqual([])
  })
}

for (const [name, stderr, words] of [
  ['fails', 'HTTP 422: Validation Failed', 'nothing was posted'],
  ['has an unknown outcome', 'HTTP 502: Bad Gateway', 'may have been written'],
] as const) {
  // contract: a decision post that fails, or whose outcome is unknown, stops the step tool before it acts: nothing is sent to the unit
  test(`skip_unit whose decision post ${name} relays nothing`, async ($, on) => {
    const { world } = await arrange(on, 'fix', { isSleepInstant: true,
      failRun: argv => argv[0] === 'gh' && argv[1] === 'issue' && argv[2] === 'comment' ? { exitCode: 1, stderr } : undefined })
    become(world, coordinator)
    const result = await callModTool($, 'skip_unit', { number: 3, step: 'diagnose', reason, ...decisionFields })
    expect(result.isError).toBe(true)
    expect(result.text).toContain(words)
    expect(readBox(world, unitBox, 'new')).toEqual([])
  })
}

// contract: a failure between the post and the act stops with nothing applied, names what landed (post and record) and what did not (label), and records the decision not applied
test('skip_unit whose label fails after the post relays nothing and records the decision not applied', async ($, on) => {
  const { world, github } = await arrange(on, 'fix', { isSleepInstant: true,
    failRun: argv => argv.includes('--add-label') && argv.includes('delegated-review') ? { exitCode: 1, stderr: 'HTTP 422: Validation Failed' } : undefined })
  become(world, coordinator)
  const result = await callModTool($, 'skip_unit', { number: 3, step: 'diagnose', reason, ...decisionFields })
  expect(result.isError).toBe(true)
  const url = /decision posted (\S+) and recorded/.exec(result.text)?.[1] ?? ''
  expect(url).toMatch(/#issuecomment-\d+$/)
  expect(result.text).toContain('adding delegated-review failed')
  expect(result.text).toContain('nothing applied, and the decision is recorded not applied')
  expect(result.text).not.toContain('/flow setup-labels')
  expect(listRecords(github)).toHaveLength(1)
  expect(readBox(world, unitBox, 'new')).toEqual([])
  expect((await reviewNotApplied($, world, url)).isError).toBe(false)
})

// contract: a decision post whose label add fails transiently and does not read back stops with nothing applied, states the decision recorded not applied and the label's unknown state as separate clauses, and claims no failed add
test('skip_unit whose label add has an unknown outcome relays nothing and words the record and the label apart', async ($, on) => {
  const { world } = await arrange(on, 'fix', { isSleepInstant: true,
    failRun: argv => argv.includes('--add-label') && argv.includes('delegated-review') ? { exitCode: 1, stderr: 'HTTP 502: Bad Gateway' } : undefined })
  become(world, coordinator)
  const result = await callModTool($, 'skip_unit', { number: 3, step: 'diagnose', reason, ...decisionFields })
  expect(result.isError).toBe(true)
  expect(result.text).toContain('nothing applied; the decision is recorded not applied; delegated-review may have been added to #3 (')
  expect(result.text).toContain('check with gh issue view 3 --json labels')
  expect(result.text).not.toContain('adding delegated-review failed')
  expect(readBox(world, unitBox, 'new')).toEqual([])
})

// contract: a decision post whose label add fails but reads back present proceeds as a labelled decision and acts
test('skip_unit whose label add fails but reads back present relays the step', async ($, on) => {
  const { world, github } = await arrange(on, 'fix', { isSleepInstant: true,
    failRun: argv => {
      if (!argv.includes('--add-label') || !argv.includes('delegated-review')) return undefined
      github.issues.get(3)?.labels.push('delegated-review')
      return { exitCode: 1, stderr: 'HTTP 422: Validation Failed' }
    } })
  become(world, coordinator)
  const result = await callModTool($, 'skip_unit', { number: 3, step: 'diagnose', reason, ...decisionFields })
  expect(result.isError).toBe(false)
  expect(result.text).not.toContain('nothing applied')
  expect(readBox(world, unitBox, 'new')).toHaveLength(1)
})

// contract: issue_comment's required decision whose label add fails transiently and does not read back names the unknown label and where to check, never a failed add
test('issue_comment whose decision label has an unknown outcome names where to check, never a failed edit', async ($, on) => {
  const { world } = await arrange(on, 'fix', { isSleepInstant: true,
    failRun: argv => argv.includes('--add-label') && argv.includes('delegated-review') ? { exitCode: 1, stderr: 'HTTP 502: Bad Gateway' } : undefined })
  become(world, 'sid')
  const result = await callModTool($, 'issue_comment', { number: 3, body: decisionBody(skipChoice, 'Decided.') })
  expect(result.isError).toBe(true)
  expect(result.text).toContain('delegated-review may have been added to #3 (')
  expect(result.text).toContain('check with gh issue view 3 --json labels')
  expect(result.text).not.toContain('failed')
})

// contract: issue_comment's decision whose record fails and whose label add has an unknown outcome names the unrecorded decision and the unknown label, never a failed add
test('issue_comment whose decision record fails and whose label has an unknown outcome names both, never a failed add', async ($, on) => {
  const { world } = await arrange(on, 'fix', { isSleepInstant: true,
    beforeRun: argv => { if (['ln', 'mv'].includes(argv[0] ?? '') && (argv.at(-1) ?? '').startsWith(`${records}/dd/`)) throw new Error('disk full') },
    failRun: argv => argv.includes('--add-label') && argv.includes('delegated-review') ? { exitCode: 1, stderr: 'HTTP 502: Bad Gateway' } : undefined })
  become(world, coordinator)
  const result = await callModTool($, 'issue_comment', { number: 3, body: decisionBody(skipChoice, 'Decided.') })
  expect(result.text).toContain('its provenance record was not written (')
  expect(result.text).toContain('delegated-review may have been added to #3 (')
  expect(result.text).toContain('check with gh issue view 3 --json labels')
  expect(result.text).not.toContain('failed too')
})

// contract: issue_comment's delegated decision whose label fails after the post names the failed label edit and never sends the user to /flow setup-labels
test('issue_comment whose decision label fails names the failed edit, never /flow setup-labels', async ($, on) => {
  const { world } = await arrange(on, 'fix', { isSleepInstant: true,
    failRun: argv => argv.includes('--add-label') && argv.includes('delegated-review') ? { exitCode: 1, stderr: 'HTTP 422: Validation Failed' } : undefined })
  become(world, 'sid')
  const result = await callModTool($, 'issue_comment', { number: 3, body: decisionBody(skipChoice, 'Decided.') })
  expect({ isError: result.isError, isNamed: result.text.includes('--add-label delegated-review failed: HTTP 422'), isHinted: result.text.includes('/flow setup-labels') })
    .toEqual({ isError: true, isNamed: true, isHinted: false })
})

// contract: issue_comment's delegated decision whose record and label both fail after the post names both failures and never sends the user to /flow setup-labels
test('issue_comment whose decision record and label both fail names both, never /flow setup-labels', async ($, on) => {
  const { world } = await arrange(on, 'fix', { isSleepInstant: true,
    beforeRun: argv => { if (['ln', 'mv'].includes(argv[0] ?? '') && (argv.at(-1) ?? '').startsWith(`${records}/dd/`)) throw new Error('disk full') },
    failRun: argv => argv.includes('--add-label') && argv.includes('delegated-review') ? { exitCode: 1, stderr: 'HTTP 422: Validation Failed' } : undefined })
  // why: only a coordinator's decision is recorded, so only its record write can fail.
  become(world, coordinator)
  const result = await callModTool($, 'issue_comment', { number: 3, body: decisionBody(skipChoice, 'Decided.') })
  expect({ isError: result.isError, isUnrecorded: result.text.includes('its provenance record was not written ('),
    isNamed: result.text.includes('adding delegated-review failed too ('), isHinted: result.text.includes('/flow setup-labels') })
    .toEqual({ isError: true, isUnrecorded: true, isNamed: true, isHinted: false })
})

for (const [tool, args] of [
  ['approve_unit', approveArgs],
  ['skip_unit', { number: 3, step: 'diagnose', reason, ...decisionFields }],
  ['follow_up_unit', { number: 3, issue: 3, ...decisionFields, reason: 'The PR is open.' }],
] as const) {
  // contract: a step tool whose decision post has an unknown outcome says nothing was relayed
  test(`${tool} whose decision post has an unknown outcome says nothing was relayed`, async ($, on) => {
    const { world } = await arrange(on, 'fix', { isSleepInstant: true,
      failRun: argv => argv[0] === 'gh' && argv[1] === 'issue' && argv[2] === 'comment' ? { exitCode: 1, stderr: 'HTTP 502: Bad Gateway' } : undefined })
    become(world, coordinator)
    const result = await callModTool($, tool, args)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('nothing was relayed')
    expect(readBox(world, unitBox, 'new')).toEqual([])
  })
}

// contract: a skip_unit whose step command is longer than a message carries is refused before anything is posted
test('skip_unit whose step command is over a message\'s limit is refused before anything is posted', async ($, on) => {
  const { world, github } = await arrange(on)
  become(world, coordinator)
  const result = await callModTool($, 'skip_unit', { number: 3, step: 'diagnose', reason: 'x'.repeat(bodyLimit), ...decisionFields })
  expect(result.isError).toBe(true)
  expect(result.text).toContain(`over the ${bodyLimit}`)
  expect(listRecords(github)).toEqual([])
  expect(readBox(world, unitBox, 'new')).toEqual([])
})

// contract: a refused step from the live coordinator whose first ref names another issue's decision leaves that decision pending: a not applied review of it is refused, and a later decision on its subject does not close it
test('a refused step citing another issue\'s decision leaves that decision pending', async ($, on) => {
  const { world, github } = await arrange(on, 'fix', { isSleepInstant: true })
  github.issues.set(7, { labels: [], assignees: [], parent: null, blockedBy: [], state: 'OPEN', stateReason: null })
  world.files.set(scopeFile(coordinator), buildScope(coordinator, [3, 7]))
  markSpawned(world, [3, 7])
  become(world, coordinator)
  expect((await callModTool($, 'skip_unit', { number: 7, step: 'diagnose', reason, ...decisionFields })).isError).toBe(false)
  const foreign = readBox(world, mailBox(7), 'new').find(mail => mail.kind === 'step')!.refs[0]!
  const id = deliverStep(world, `/flow skip diagnose ${reason}`, [foreign])
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).toContain(`${foreign} is a decision of #7, not of #3`)
  expect(readDone(world, id)?.body).not.toContain('recorded not applied')
  expect((await reviewNotApplied($, world, foreign)).text).toContain('is not recorded not applied')
  become(world, coordinator)
  const again = await callModTool($, 'skip_unit', { number: 7, step: 'diagnose', reason, ...decisionFields })
  expect(again).toEqual({ text: expect.stringContaining('decision posted'), isError: false })
  expect(again.text).not.toContain('closed as superseded')
})

// contract: a refused step whose decision record cannot be read when its state is recorded says the recording failed, never that it was recorded not applied
test('a refused step whose decision record turns unreadable says recording its state failed', async ($, on) => {
  const fault = { isArmed: false, isFailing: false }
  const { world } = await arrange(on, 'fix', {
    beforeRun: argv => { if (fault.isArmed && argv[0] === 'mv' && (argv.at(-1) ?? '').startsWith(`${records}/dd/`)) fault.isFailing = true },
    failRead: path => fault.isFailing && path.startsWith(`${records}/dd/`) })
  const decision = await recordSkipDecision($, world)
  deliverStep(world, '/flow skip code because', [decision])
  fault.isArmed = true
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  expect(context).toContain('recording its decision not applied failed (')
  expect(context).not.toContain('its decision is recorded not applied')
})

// contract: a not applied review of a decision whose record cannot be read is refused naming the failed read, and nothing is posted
test('a not applied review of a decision whose record cannot be read is refused naming the read', async ($, on) => {
  const fault = { isArmed: false }
  const { world, github } = await arrange(on, 'fix', { failRead: path => fault.isArmed && path.startsWith(`${records}/dd/`) })
  const decision = await recordSkipDecision($, world)
  fault.isArmed = true
  const reviewed = await reviewNotApplied($, world, decision)
  expect(reviewed.isError).toBe(true)
  expect(reviewed.text).toContain(`the decision record of ${decision} is unreadable: `)
  expect(listRecords(github).filter(body => body.startsWith('## Delegated review'))).toEqual([])
})

// contract: a closing that leaves the issue no open decision takes delegated-review off it
test('closing the last open decision takes delegated-review off the issue', async ($, on) => {
  const { world, github } = await arrange(on, 'fix', { isSleepInstant: true })
  become(world, coordinator)
  expect((await callModTool($, 'approve_unit', { ...approveArgs, cost: 'medium' })).isError).toBe(false)
  github.faults.isCommentReadFailing = true
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).toContain('refused: ')
  github.faults.isCommentReadFailing = false
  expect(github.issues.get(3)!.labels).toContain('delegated-review')
  const again = await approveAsCoordinator($, world)
  expect(again.text).toContain('closed as superseded')
  expect(again.text).toContain('#3 holds no open delegated decision, so delegated-review was removed')
  expect(github.issues.get(3)!.labels).not.toContain('delegated-review')
})

// contract: a later decision on the same subject never closes an earlier one whose action is unknown
test('a decision recorded unknown is never closed by a later decision on its subject', async ($, on) => {
  const fault = { isArmed: true }
  const { world, github } = await arrange(on, 'fix', { isSleepInstant: true, beforeRun: argv => {
    if (fault.isArmed && argv[0] === 'ln' && (argv.at(-1) ?? '').startsWith(`${unitBox}/new/`)) {
      fault.isArmed = false
      throw new Error('disk full')
    }
  } })
  become(world, coordinator)
  expect((await callModTool($, 'skip_unit', { number: 3, step: 'diagnose', reason, ...decisionFields })).text).toContain('is recorded unknown')
  const again = await callModTool($, 'skip_unit', { number: 3, step: 'diagnose', reason, ...decisionFields })
  expect(again).toEqual({ text: expect.stringContaining('decision posted'), isError: false })
  expect(again.text).not.toContain('closed as superseded')
  expect(listRecords(github).filter(body => body.startsWith('## Delegated decision closed'))).toEqual([])
})

// contract: a routine decision is never open, so a later decision on its subject never closes it, even once it is not applied
test('a routine decision is never closed by a later decision on its subject', async ($, on) => {
  const { world, github } = await arrange(on, 'fix', { isSleepInstant: true })
  expect((await approveAsCoordinator($, world)).isError).toBe(false)
  github.faults.isCommentReadFailing = true
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).toContain('refused: ')
  github.faults.isCommentReadFailing = false
  const again = await approveAsCoordinator($, world)
  expect(again).toEqual({ text: expect.stringContaining('decision posted'), isError: false })
  expect(again.text).not.toContain('closed as superseded')
  expect(listRecords(github).filter(body => body.startsWith('## Delegated decision closed'))).toEqual([])
})

// contract: a relayed step the unit refuses before any effect records its decision not applied, and the next posting tool on the same subject closes it with a mod-posted closing that names the fact
test('a refused step is recorded not applied and closed as superseded by the next decision on its subject', async ($, on) => {
  const { world, github } = await arrange(on, 'fix', { isSleepInstant: true })
  become(world, coordinator)
  expect((await callModTool($, 'skip_unit', { number: 3, step: 'nope', reason, ...decisionFields })).isError).toBe(false)
  const first = readBox(world, unitBox, 'new').find(mail => mail.kind === 'step')!.refs[0]!
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).toContain('refused: Unknown step')
  become(world, coordinator)
  const again = await callModTool($, 'skip_unit', { number: 3, step: 'nope', reason, ...decisionFields })
  const second = /decision posted (\S+) \(/.exec(again.text)?.[1] ?? ''
  expect(again.text).toContain(`closed as superseded: ${first}`)
  expect(listRecords(github).at(-1)).toBe(`## Delegated decision closed\n\n### Decision\n${first}\n\n### Fact\nsuperseded by ${second}`)
  expect(github.issues.get(3)!.labels).toContain('delegated-review')
})

// contract: a decision that is pending when a later decision on its subject is posted is never closed: it stays for the user
test('a pending decision is left open by a later decision on its subject', async ($, on) => {
  const { world, github } = await arrange(on, 'fix', { isSleepInstant: true })
  become(world, coordinator)
  expect((await callModTool($, 'skip_unit', { number: 3, step: 'diagnose', reason, ...decisionFields })).isError).toBe(false)
  const again = await callModTool($, 'skip_unit', { number: 3, step: 'diagnose', reason, ...decisionFields })
  expect(again.text).not.toContain('closed as superseded')
  expect(listRecords(github).filter(body => body.startsWith('## Delegated decision closed'))).toEqual([])
})

for (const [name, args] of [
  ['an amendment', { ...approveArgs, amendments: 'Change the parser.\n### X\nAnd more.' }],
  ['alternatives', { ...approveArgs, alternatives: '### Another heading' }],
] as const) {
  // contract: caller text holding a line that starts with "### " is refused before anything is posted or relayed, since it would add a section that makes the mod's own decision malformed
  test(`approve_unit refuses ${name} holding a ### line and posts nothing`, async ($, on) => {
    const { world, github } = await arrange(on)
    become(world, coordinator)
    const result = await callModTool($, 'approve_unit', args)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('must not hold a line starting with "### "')
    expect(listRecords(github)).toEqual([])
    expect(readBox(world, unitBox, 'new')).toEqual([])
  })
}

// contract: a required decision whose record write fails is posted, still labelled, and named as such, and nothing is relayed
test('skip_unit whose decision record cannot be written labels the posted decision and relays nothing', async ($, on) => {
  const { world, github } = await arrange(on, 'fix', { isSleepInstant: true, beforeRun: argv => {
    if (argv[0] === 'ln' && (argv.at(-1) ?? '').startsWith(`${records}/dd/`)) throw new Error('disk full')
  } })
  become(world, coordinator)
  const result = await callModTool($, 'skip_unit', { number: 3, step: 'diagnose', reason, ...decisionFields })
  expect(result.isError).toBe(true)
  expect(result.text).toContain('its decision record was not written (')
  expect(result.text).toContain('delegated-review added; nothing applied')
  expect(listRecords(github)).toHaveLength(1)
  expect(github.issues.get(3)!.labels).toContain('delegated-review')
  expect(readBox(world, unitBox, 'new')).toEqual([])
})

// contract: regression: approve_unit with the git common directory unreadable took it for outside a repository; it is now refused naming the read, posting and relaying nothing
test('approve_unit with the git common directory unreadable is refused naming the read, and posts and relays nothing', async ($, on) => {
  const fault = { isArmed: false }
  const { world, github } = await arrange(on, 'fix', { isSleepInstant: true, failRun: failCommonDir(fault) })
  become(world, coordinator)
  fault.isArmed = true
  const result = await callModTool($, 'approve_unit', approveArgs)
  expect(result.deny ?? result.text).toContain('the git common directory is unreadable')
  expect(listRecords(github)).toEqual([])
  expect(readBox(world, unitBox, 'new')).toEqual([])
})

// contract: regression: at the post-and-record seam approve_unit shares, a decision posted while the git common directory turned unreadable was taken as outside a repository, left unrecorded, and reported posted
test('a bound decision whose common directory turns unreadable after the post stops, posted and not recorded', async (_$, on) => {
  const fault = { isArmed: false }
  const { world, github } = await arrange(on, 'fix', { isSleepInstant: true, failRun: failCommonDir(fault),
    // why: armed by the decision's post, so the record write is the first read to find the common directory unreadable.
    beforeRun: argv => { if (argv[0] === 'gh' && argv[1] === 'issue' && argv[2] === 'comment') fault.isArmed = true } })
  become(world, coordinator)
  // why: a tool call shares one common-directory read, so the post-and-record step runs on a fresh port whose first read is the record write's.
  const posted = await postBoundDecision(createTestPort(world), { issue: 3, action: 'approve_unit', question: 'Approve?', choice: approveChoice,
    alternatives: '- none', reason: 'The red fails.', cost: 'low', subject: '(3, diagnose)', step: approveChoice })
  expect(posted).toMatchObject({ isOk: false, isStopped: true })
  const error = posted.isOk ? '' : posted.error
  expect(error).toContain('its decision record was not written (')
  expect(error).toContain('the git common directory is unreadable')
  expect(error).toContain('nothing applied')
  expect(listRecords(github)).toHaveLength(1)
})

// contract: a step send that throws after the post is caught: the result names the posted decision and records it unknown
test('skip_unit whose step send throws names the decision and records it unknown', async ($, on) => {
  const { world } = await arrange(on, 'fix', { isSleepInstant: true, beforeRun: argv => {
    if (argv[0] === 'ln' && (argv.at(-1) ?? '').startsWith(`${unitBox}/new/`)) throw new Error('disk full')
  } })
  become(world, coordinator)
  const result = await callModTool($, 'skip_unit', { number: 3, step: 'diagnose', reason, ...decisionFields })
  expect(result.isError).toBe(true)
  const url = /the decision (\S+#issuecomment-\d+) is recorded unknown/.exec(result.text)?.[1] ?? ''
  expect(url).not.toBe('')
  deliverStep(world, `/flow skip diagnose ${reason}`, [url])
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).toContain(`refused: ${url} is already recorded unknown`)
})

// contract: an approval the unit refuses before any effect once the live coordinator's sender check passed, such as a red that no longer pins, records its decision not applied
test('an approval the unit refuses at its red check records its decision not applied', async ($, on) => {
  const { world, github } = await arrange(on, 'fix', { isSleepInstant: true })
  become(world, coordinator)
  expect((await callModTool($, 'approve_unit', approveArgs)).isError).toBe(false)
  const step = readBox(world, unitBox, 'new').find(mail => mail.kind === 'step')!
  github.faults.isCommentReadFailing = true
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  github.faults.isCommentReadFailing = false
  expect(context).toContain('refused: ')
  expect((await reviewNotApplied($, world, step.refs[0]!)).isError).toBe(false)
})


/**
 * Ends the link of a decision record by a signal or by no answer at all, after leaving its path as the read-back case says.
 * @param holder - Holds the world, set once it exists.
 * @param holder.world - The world.
 * @param end - How the link ends.
 * @param readback - What the path holds after it.
 * @returns The world's options for it.
 */
const endRecordLink = (holder: { world?: World }, end: 'signal' | 'timeout', readback: 'landed' | 'absent' | 'other' | 'unreadable'): Options => ({
  isSleepInstant: true,
  failRead: path => readback === 'unreadable' && path.startsWith(`${records}/dd/`),
  failRun: argv => {
    const target = argv.at(-1) ?? ''
    if (argv[0] !== 'ln' || !target.startsWith(`${records}/dd/`) || !holder.world) return undefined
    const intended = holder.world.files.get(argv.at(-2) ?? '') ?? ''
    if (readback !== 'absent') holder.world.files.set(target, readback === 'other' ? '{"other":true}' : intended)
    return end === 'signal' ? { signal: 'SIGKILL' } : { isHung: true }
  },
})

for (const end of ['signal', 'timeout'] as const) {
  for (const readback of ['landed', 'absent', 'other', 'unreadable'] as const) {
    // contract: a delegated decision whose record link a signal or a timeout ended is judged by the path read back: the intended record is created, anything else is unknown, never "not written"
    test(`skip_unit whose decision record link a ${end} ended, read back ${readback}, never says the record was not written`, async ($, on) => {
      const holder: { world?: World } = {}
      const { world } = await arrange(on, 'fix', endRecordLink(holder, end, readback))
      holder.world = world
      become(world, coordinator)
      const result = await settleWhileClockRuns(world, callModTool($, 'skip_unit', { number: 3, step: 'diagnose', reason, ...decisionFields }))
      expect(result.text).not.toContain('was not written')
      if (readback === 'landed') expect(result.text).not.toContain('skip_unit did not finish')
      else {
        expect(result.text).toContain('skip_unit did not finish (decision posted ')
        expect(result.text).toContain(`the path now reads ${readback === 'other' ? 'present with other content' : readback}`)
        expect(result.text).toContain('so whether it was created is unknown')
        expect(readBox(world, unitBox, 'new')).toEqual([])
      }
    })

    // contract: issue_comment's decision whose record link a signal or a timeout ended is judged by the path read back: the intended record is created, anything else is unknown, never "not written"
    test(`issue_comment whose decision record link a ${end} ended, read back ${readback}, never says the record was not written`, async ($, on) => {
      const holder: { world?: World } = {}
      const { world } = await arrange(on, 'fix', endRecordLink(holder, end, readback))
      holder.world = world
      become(world, coordinator)
      const result = await settleWhileClockRuns(world, callModTool($, 'issue_comment', { number: 3, body: decisionBody(skipChoice, 'Decided.') }))
      expect(result.text).not.toContain('was not written')
      if (readback === 'landed') expect(result.text).toContain('Commented ')
      else {
        expect(result.text).toContain('issue_comment did not finish (Commented ')
        expect(result.text).toContain('so whether it was created is unknown')
      }
    })
  }
}
