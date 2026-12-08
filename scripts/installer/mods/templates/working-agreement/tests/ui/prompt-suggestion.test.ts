import { expect } from 'claude-code/testing'
import { test } from '../support/kit'
import { diagnoseRuns, diagnosisComment, noFlow, verifyFile } from '../support/builders'
import { endTurn, readCurrentStep, seedEarlierLoadView } from '../support/helpers'
import { createWorld, dispatchCommand, root, seedDelegation } from '../support/world'
import type { Options } from '../support/world'

const newer = { url: 'https://github.com/o/r/issues/1#issuecomment-2', createdAt: new Date(5).toISOString() }
const unapprovedVerify = { branch: 'feat', ahead: 8, isDirty: true, tree: 'one' }
const awaitingApproval = (): Options => ({
  session: { flow: 'fix', info: { 1: { title: 'bug', labels: ['ready-for-agent'] } } },
  unit: { runs: [diagnoseRuns[0]!] }, comments: { 1: [newer, diagnosisComment] }, issueLabels: { 1: ['ready-for-agent'] },
})

// contract: the pane's suggestion is displayed when the session is idle and the box empty
test('Diagnose waiting for approval suggests approving the newest comment after the red', async ($, on) => {
  const { suggestions, shownSuggestions } = createWorld(on, { branch: 'fix' }, awaitingApproval())
  await endTurn($)
  expect({ suggestions, shownSuggestions }).toEqual({ suggestions: [`/flow approve ${newer.url}`], shownSuggestions: [`/flow approve ${newer.url}`] })
})

// contract: the pane's suggestion refused while the session is busy is offered again and displayed at the next refresh once idle
test('a suggestion refused while the session is busy is displayed at the next refresh once idle', async ($, on) => {
  const world = createWorld(on, { branch: 'fix' }, awaitingApproval())
  await dispatchCommand(() => endTurn($))
  const during = { attempted: world.suggestions.length, shown: world.shownSuggestions.length }
  await endTurn($)
  expect({ during, after: world.shownSuggestions }).toEqual({ during: { attempted: 1, shown: 0 }, after: [`/flow approve ${newer.url}`] })
})

// contract: after a reload, while the store still holds the view an earlier load published, the current step's command is still suggested
test('after a reload, Diagnose waiting for approval still suggests approving the newest comment', async ($, on) => {
  const { suggestions } = createWorld(on, { branch: 'fix' }, awaitingApproval())
  seedEarlierLoadView(on)
  await endTurn($)
  expect(suggestions).toEqual([`/flow approve ${newer.url}`])
})

test('a delegated unit waiting for approval suggests nothing: its coordinator approves through approve_unit', async ($, on) => {
  const world = createWorld(on, { branch: 'fix' }, awaitingApproval())
  seedDelegation(world, 'coord', [1])
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  await endTurn($)
  expect(await readCurrentStep($)).toBe('Diagnose')
  expect(world.suggestions).toEqual([])
})

test('Verify with an unapproved config suggests nothing: no command typed in a session approves it', async ($, on) => {
  const { suggestions } = createWorld(on, { ...unapprovedVerify }, { verifyFile })
  await endTurn($)
  expect(await readCurrentStep($)).toBe('Verify')
  expect(suggestions).toEqual([])
})

test('a suggestion is not repeated while the step is unchanged', async ($, on) => {
  const { suggestions, clock } = createWorld(on, { branch: 'fix' }, awaitingApproval())
  await endTurn($)
  await clock.advance(61000)
  await endTurn($)
  expect(suggestions).toHaveLength(1)
})

// contract: the pane's suggestion refused while the box holds text is offered again and displayed at the next refresh once the box is empty
test('a suggestion the engine did not show is offered again at the next refresh', async ($, on) => {
  const world = createWorld(on, { branch: 'fix' }, { ...awaitingApproval(), draft: 'typed' })
  await endTurn($)
  await endTurn($)
  expect(world.suggestions).toHaveLength(2)
  world.box.text = ''
  await endTurn($)
  await endTurn($)
  expect({ attempted: world.suggestions.length, shown: world.shownSuggestions }).toEqual({ attempted: 3, shown: [`/flow approve ${newer.url}`] })
})

test('the same command is offered again after the step stopped waiting on it', async ($, on) => {
  const options = awaitingApproval()
  const { suggestions, clock } = createWorld(on, { branch: 'fix' }, options)
  await endTurn($)
  options.comments = { 1: [] }
  await clock.advance(61000)
  await endTurn($)
  options.comments = { 1: [newer, diagnosisComment] }
  await clock.advance(61000)
  await endTurn($)
  expect(suggestions).toEqual([`/flow approve ${newer.url}`, `/flow approve ${newer.url}`])
})

test('a step that waits on no command suggests nothing', async ($, on) => {
  const { suggestions } = createWorld(on, { branch: 'feat', ahead: 8, isDirty: true, tree: 'one' }, { verifyFile, approvedConfig: verifyFile })
  await endTurn($)
  expect(await readCurrentStep($)).toBe('Code')
  expect(suggestions).toEqual([])
})

test('no flow declared suggests nothing', async ($, on) => {
  const { suggestions } = createWorld(on, { ...unapprovedVerify }, { verifyFile, session: noFlow })
  await endTurn($)
  expect(suggestions).toEqual([])
})
