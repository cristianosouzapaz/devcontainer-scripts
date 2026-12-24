import { expect } from 'claude-code/testing'

import { coordinator, guarded, noFlow } from '../support/builders'
import { createDelegatedUnit, createTicket, oweTriageDecision, readScope, requiredDecision, spec, typed } from '../support/delegation'
import { advanceTicks, callModTool, declareFlow, runFlowCommand, startSession } from '../support/helpers'
import { createIssueGithub, defaultIssueLabels, ticket } from '../support/issue-github'
import { test } from '../support/kit'
import { coordinatorHost, createTestPort, createWorld, records, seedDelegation } from '../support/world'
import type { Options } from '../support/world'
import { retryOwedComments } from '../../hooks/core/owed-comment'

test('a delegated unit\'s spec needs a Delegated decisions section', async ($, on) => {
  createDelegatedUnit(on)
  await declareFlow($, 'small-feature', [3])
  expect((await callModTool($, 'issue_create', spec)).text).toContain('needs a Delegated decisions section')
  const withDecisions = { ...spec, sections: { ...spec.sections, 'Delegated decisions': '- Which store? → a file → one writer → low' } }
  expect((await callModTool($, 'issue_create', withDecisions)).text).toContain('Created')
})

test('an undelegated unit\'s spec needs no Delegated decisions section', async ($, on) => {
  createDelegatedUnit(on, [7])
  await declareFlow($, 'small-feature', [3])
  expect((await callModTool($, 'issue_create', spec)).text).toContain('Created')
})

// contract: a scope that cannot be read refuses a spec without decisions, and arms the word guard as for a unit that may be delegated
test('an unreadable delegation scope refuses a spec without decisions and arms the word guard', async ($, on) => {
  const options: Options = { session: noFlow, gh: createIssueGithub().gh }
  const world = createWorld(on, { branch: 'feat' }, options)
  seedDelegation(world, 'coord', [3], { spawned: [1, 3, 7] })
  await declareFlow($, 'small-feature', [3])
  options.readFailurePrefix = `${records}/delegation/`
  expect((await callModTool($, 'issue_create', spec)).text).toContain('Whether this session is delegated cannot be read')
  expect((await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })).deny).toContain('This unit may be delegated, so this command is refused')
})

test('/flow delegate names each delegated issue that is not ready-for-agent, and triage hands those over', async ($, on) => {
  const github = createIssueGithub({ issues: { 3: { labels: ['ready-for-agent'] }, 4: { labels: ['needs-triage'] }, 5: { labels: ['needs-info'] } } })
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, gh: github.gh, ...guarded() })
  const reply = (await runFlowCommand($, 'delegate #3 #4 #5')).text
  expect(reply).toContain('#4 needs-triage: not started until you triage it')
  expect(reply).toContain('#5 needs-info: not started until you triage it')
  expect(reply).not.toContain('#3 ready-for-agent')
  expect((await runFlowCommand($, 'delegate triage #4')).text).toContain('Delegating #3 #4 #5 · triage #4')
  expect(readScope(world)).toEqual({ v: 1, sessionId: 'sid', issues: [3, 4, 5], coversCreated: false, triage: [4], target: { model: 'default' }, host: coordinatorHost })
  expect((await runFlowCommand($, 'delegate triage')).text).toContain('Usage: /flow delegate')
})

test('/flow delegate names a missing delegated-review label', async ($, on) => {
  const github = createIssueGithub({ issues: { 3: { labels: ['ready-for-agent'] } }, labels: defaultIssueLabels.filter(label => label !== 'delegated-review') })
  createWorld(on, { branch: 'feat' }, { session: coordinator, gh: github.gh, ...guarded() })
  expect((await runFlowCommand($, 'delegate #3')).text).toContain('lacks the label delegated-review — the user runs /flow setup-labels')
})

test('/flow delegate is silent about a present delegated-review label', async ($, on) => {
  const github = createIssueGithub({ issues: { 3: { labels: ['ready-for-agent'] } } })
  createWorld(on, { branch: 'feat' }, { session: coordinator, gh: github.gh, ...guarded() })
  expect((await runFlowCommand($, 'delegate #3')).text).not.toContain('delegated-review')
})

for (const [name, from, to, isAllowed] of [
  ['sets needs-info', 'needs-triage', 'needs-info', true],
  ['cannot set ready-for-agent', 'needs-triage', 'ready-for-agent', false],
  ['cannot remove ready-for-agent', 'ready-for-agent', 'needs-info', false],
  ['cannot unblock ready-for-human', 'ready-for-human', 'needs-triage', false],
  ['cannot set wontfix', 'needs-info', 'wontfix', false],
] as const) {
  for (const [who, options, issues] of [['the coordinator', { session: coordinator }, []], ['a delegated unit', {}, [3]]] as const) {
    test(`without triage handed over, ${who} ${name}`, async ($, on) => {
      const github = createIssueGithub({ issues: { 3: { labels: [from, ...typed] } } })
      const world = createWorld(on, { branch: 'feat' }, { session: noFlow, ...options, gh: github.gh })
      seedDelegation(world, 'coord', [3], { spawned: [1, 3, 7] })
      if (issues.length) await declareFlow($, 'small-feature', [...issues])
      const outcome = await callModTool($, 'issue_edit', { number: 3, triage: to })
      expect(outcome.isError).toBe(!isAllowed)
      expect(github.issues.get(3)?.labels).toContain(isAllowed ? to : from)
    })
  }
}

for (const [name, from, to, named] of [
  ['removing ready-for-agent', ['ready-for-agent'], 'needs-triage', 'removing ready-for-agent stays the user\'s'],
  ['setting ready-for-agent', ['needs-triage'], 'ready-for-agent', 'setting ready-for-agent stays the user\'s'],
  ['an unlabeled issue taking needs-info', [], 'needs-info', 'an issue with no triage label takes needs-triage first'],
] as const) {
  for (const [who, options, issues, route] of [['the coordinator', { session: coordinator }, [], 'a coordinator in a delegated decision'],
    ['a delegated unit', {}, [3], 'a unit in a question to its coordinator']] as const) {
    test(`without triage handed over, ${who} is refused ${name} in words that name it`, async ($, on) => {
      const github = createIssueGithub({ issues: { 3: { labels: [...from, ...typed] } } })
      const world = createWorld(on, { branch: 'feat' }, { session: noFlow, ...options, gh: github.gh })
      seedDelegation(world, 'coord', [3], { spawned: [1, 3, 7] })
      if (issues.length) await declareFlow($, 'small-feature', [...issues])
      const outcome = await callModTool($, 'issue_edit', { number: 3, triage: to })
      expect(outcome.isError).toBe(true)
      expect(outcome.text).toContain(named)
      expect(outcome.text).toContain('the user may hand this issue\'s triage to the coordinator with /flow delegate triage')
      expect(outcome.text).toContain(route)
      expect(outcome.text).not.toContain('without /flow delegate triage')
      expect(outcome.text).not.toContain('created')
      expect(github.issues.get(3)?.labels).toEqual([...from, ...typed])
    })
  }
}

// contract: with triage handed over, a coordinator's create with a triage only the hand-over allows is refused before anything is created, naming the decision to post on the issue first
test('a coordinator creates needs-triage issues, and never with a triage only the hand-over allows', async ($, on) => {
  const github = createIssueGithub()
  createWorld(on, { branch: 'feat' }, { session: coordinator, gh: github.gh, ...guarded() })
  expect((await callModTool($, 'issue_create', ticket)).text).toContain('created as needs-triage')
  expect(await createTicket($)).toContain('Created')
  await runFlowCommand($, 'delegate triage #3')
  const before = github.issues.size
  const refused = await callModTool($, 'issue_create', ticket)
  expect(refused.isError).toBe(true)
  expect(refused.text).toContain('create it as needs-triage, post the "## Delegated decision" on it with issue_comment at cost medium or high')
  expect(github.issues.size).toBe(before)
  expect(github.comments).toHaveLength(0)
  expect((await callModTool($, 'issue_create', { ...ticket, triage: 'wontfix' })).text).toContain('wontfix stays the user\'s')
})

// contract: an owed decision whose post lands but whose label fails stays owed; the coordinator's tick retry finds its marker, adds the label, and never posts it twice
test('an owed triage decision whose label failed is labelled by the retry and never posted twice', async ($, on) => {
  const github = createIssueGithub({ issues: { 3: { labels: ['needs-info', ...typed] } } })
  const fault = { isArmed: true }
  const world = createWorld(on, { branch: 'feat' }, { ...guarded(), session: coordinator, gh: github.gh, isSleepInstant: true,
    failRun: argv => fault.isArmed && argv.includes('--add-label') && argv.includes('delegated-review') ? { exitCode: 1, stderr: 'HTTP 422: Validation Failed' } : undefined })
  await runFlowCommand($, 'delegate triage #3')
  const number = 3
  expect((await oweTriageDecision(world, number)).note).toContain('the coordinator retries it')
  expect(github.issues.get(number)?.labels).not.toContain('delegated-review')
  fault.isArmed = false
  await retryOwedComments(createTestPort(world))
  expect(github.issues.get(number)?.labels).toContain('delegated-review')
  expect(github.comments.filter(comment => comment.issue === number)).toHaveLength(1)
})

// contract: an owed decision posted with its write marker after its mail marker is found by that mail marker at the coordinator's tick, labelled, and never posted twice
test('an owed decision carrying the write marker is found by its mail marker at the tick', async ($, on) => {
  const github = createIssueGithub({ issues: { 3: { labels: ['needs-info', ...typed] } } })
  const fault = { isArmed: true }
  const world = createWorld(on, { branch: 'feat' }, { ...guarded(), session: coordinator, gh: github.gh, isSleepInstant: true,
    failRun: argv => fault.isArmed && argv.includes('--add-label') && argv.includes('delegated-review') ? { exitCode: 1, stderr: 'HTTP 422: Validation Failed' } : undefined })
  await runFlowCommand($, 'delegate triage #3')
  const number = 3
  await oweTriageDecision(world, number)
  expect(github.comments.find(comment => comment.issue === number)?.body).toMatch(/\n<!-- wa-write:[0-9a-f-]{36} -->$/)
  fault.isArmed = false
  await startSession($)
  await advanceTicks(world, 2)
  expect(github.issues.get(number)?.labels).toContain('delegated-review')
  expect(github.comments.filter(comment => comment.issue === number)).toHaveLength(1)
})

// contract: an owed decision whose label add fails transiently and does not read back stays owed, its record naming the unknown label and where to check, never a failed add
test('an owed triage decision whose label has an unknown outcome stays owed and names where to check', async ($, on) => {
  const github = createIssueGithub({ issues: { 3: { labels: ['needs-info', ...typed] } } })
  const fault = { isArmed: true }
  const world = createWorld(on, { branch: 'feat' }, { ...guarded(), session: coordinator, gh: github.gh, isSleepInstant: true,
    failRun: argv => fault.isArmed && argv.includes('--add-label') && argv.includes('delegated-review') ? { exitCode: 1, stderr: 'HTTP 502: Bad Gateway' } : undefined })
  await runFlowCommand($, 'delegate triage #3')
  const number = 3
  const owedNote = (await oweTriageDecision(world, number)).note
  expect(owedNote).toContain('the coordinator retries it')
  expect(owedNote).not.toContain('failed')
  await retryOwedComments(createTestPort(world))
  const owed = [...world.files.entries()].filter(([path]) => path.startsWith(`${records}/comments/`)).map(([, text]) => String(text))
  expect(owed).toHaveLength(1)
  expect(owed[0]).toContain(`delegated-review may have been added to #${number} (`)
  expect(owed[0]).toContain(`check with gh issue view ${number} --json labels`)
  expect(owed[0]).not.toContain('failed')
  fault.isArmed = false
  await retryOwedComments(createTestPort(world))
  expect(github.issues.get(number)?.labels).toContain('delegated-review')
  expect(github.comments.filter(comment => comment.issue === number)).toHaveLength(1)
})

// contract: an owed decision whose record cannot be written never throws: the post is still tried, and a failed one says no retry is kept
test('an owed triage decision whose record and post both fail says no retry is kept', async ($, on) => {
  const github = createIssueGithub({ issues: { 3: { labels: ['needs-info', ...typed] } } })
  const world = createWorld(on, { branch: 'feat' }, { ...guarded(), session: coordinator, gh: github.gh, isSleepInstant: true,
    beforeRun: argv => { if (argv[0] === 'mv' && (argv.at(-1) ?? '').startsWith(`${records}/comments/`)) throw new Error('disk full') },
    failRun: argv => argv[0] === 'gh' && argv[1] === 'issue' && argv[2] === 'comment' ? { exitCode: 1, stderr: 'HTTP 422: Validation Failed' } : undefined })
  await runFlowCommand($, 'delegate triage #3')
  const owed = await oweTriageDecision(world, 3)
  expect(owed.url).toBe('')
  expect(owed.note).toContain('so no retry is kept: post it again')
})

// contract: a delegated triage with no required decision posted on its issue first is refused and writes nothing; once one is posted with issue_comment, the triage takes it and records it applied
test('with triage handed over, the coordinator sets ready-for-agent only on a decision posted first, and never touches ready-for-human', async ($, on) => {
  const github = createIssueGithub({ issues: { 3: { labels: ['needs-info', ...typed] }, 4: { labels: ['ready-for-human', ...typed] } } })
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, gh: github.gh, ...guarded() })
  await runFlowCommand($, 'delegate triage #3 #4')
  const refused = await callModTool($, 'issue_edit', { number: 3, triage: 'ready-for-agent' })
  expect(refused.isError).toBe(true)
  expect(refused.text).toContain('no decision posted on #3 awaits it: post the "## Delegated decision" on #3 with issue_comment at cost medium or high first')
  expect(github.comments).toHaveLength(0)
  expect(github.issues.get(3)?.labels).toEqual(['needs-info', ...typed])
  expect((await callModTool($, 'issue_comment', { number: 3, body: requiredDecision() })).isError).toBe(false)
  const edited = await callModTool($, 'issue_edit', { number: 3, triage: 'ready-for-agent' })
  expect(edited.isError).toBe(false)
  expect(edited.text).toContain('#issuecomment-1 taken, recorded applied')
  expect(github.issues.get(3)?.labels).toContain('ready-for-agent')
  expect(github.issues.get(3)?.labels).toContain('delegated-review')
  expect(github.comments).toHaveLength(1)
  expect(world.files.get(`${records}/dd/1.json`)).toContain('"state":"applied"')
  expect((await callModTool($, 'issue_edit', { number: 4, triage: 'ready-for-agent' })).text).toContain('ready-for-human stays the user\'s')
  expect(github.issues.get(4)?.labels).toContain('ready-for-human')
})

// contract: a coordinator's delegated triage with no decision posted on its issue is refused and writes nothing, also once the delegation layer's host-held state alone is reset
test('a delegated triage with no decision posted stays refused after the layer\'s host-held state alone is reset', async ($, on) => {
  const github = createIssueGithub({ issues: { 3: { labels: ['needs-info', ...typed] } } })
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, gh: github.gh, ...guarded() })
  await runFlowCommand($, 'delegate triage #3')
  world.delegationState.clear()
  const refused = await callModTool($, 'issue_edit', { number: 3, triage: 'ready-for-agent' })
  expect(refused.isError).toBe(true)
  expect(refused.text).toContain('no decision posted on #3 awaits it')
  expect(github.comments).toHaveLength(0)
  expect(github.issues.get(3)?.labels).toEqual(['needs-info', ...typed])
})

// contract: each delegated triage takes the oldest required decision posted on its issue that no edit took yet, one decision per edit, so an edit with none left is refused and writes nothing
test('two decisions posted first let two delegated triages through, oldest first, and a third is refused', async ($, on) => {
  const github = createIssueGithub({ issues: { 3: { labels: ['needs-info', ...typed] } } })
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, gh: github.gh, ...guarded() })
  await runFlowCommand($, 'delegate triage #3')
  expect((await callModTool($, 'issue_comment', { number: 3, body: requiredDecision() })).isError).toBe(false)
  expect((await callModTool($, 'issue_comment', { number: 3, body: requiredDecision('high') })).isError).toBe(false)
  expect((await callModTool($, 'issue_edit', { number: 3, triage: 'ready-for-agent' })).text).toContain('#issuecomment-1 taken, recorded applied')
  expect((await callModTool($, 'issue_edit', { number: 3, triage: 'needs-info' })).text).toContain('#issuecomment-2 taken, recorded applied')
  const third = await callModTool($, 'issue_edit', { number: 3, triage: 'ready-for-agent' })
  expect(third.isError).toBe(true)
  expect(third.text).toContain('no decision posted on #3 awaits it')
  expect(github.issues.get(3)?.labels).toContain('needs-info')
  expect(world.files.get(`${records}/dd/2.json`)).toContain('"state":"applied"')
})

// contract: a decision posted at cost low is routine and never one a delegated triage rests on, so the triage is refused, writes nothing and names the cost the decision needs
test('a cost-low decision posted first leaves a delegated triage refused', async ($, on) => {
  const github = createIssueGithub({ issues: { 3: { labels: ['needs-info', ...typed] } } })
  createWorld(on, { branch: 'feat' }, { session: coordinator, gh: github.gh, ...guarded() })
  await runFlowCommand($, 'delegate triage #3')
  expect((await callModTool($, 'issue_comment', { number: 3, body: requiredDecision('low') })).isError).toBe(false)
  const refused = await callModTool($, 'issue_edit', { number: 3, triage: 'ready-for-agent' })
  expect(refused.isError).toBe(true)
  expect(refused.text).toContain('with issue_comment at cost medium or high first')
  expect(github.issues.get(3)?.labels).toEqual(['needs-info', ...typed])
  expect(github.comments).toHaveLength(1)
})

// contract: a reserved triage label the coordinator may not set is refused with the instruction to propose it in a delegated decision at cost medium, so the user reviews it
test('a coordinator setting wontfix is told to propose it at cost medium', async ($, on) => {
  const github = createIssueGithub({ issues: { 3: { labels: ['needs-info', ...typed] } } })
  createWorld(on, { branch: 'feat' }, { session: coordinator, gh: github.gh, ...guarded() })
  await runFlowCommand($, 'delegate triage #3')
  const refused = await callModTool($, 'issue_edit', { number: 3, triage: 'wontfix' })
  expect(refused.isError).toBe(true)
  expect(refused.text).toContain('propose it in a delegated decision at cost medium')
  expect(github.comments).toHaveLength(0)
})
