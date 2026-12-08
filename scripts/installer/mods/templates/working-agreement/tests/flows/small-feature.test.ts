import { expect } from 'claude-code/testing'

import { test } from '../support/kit'
import { buildParentGraph, buildPullRequest, noFlow, verifyFile } from '../support/builders'
import { approveVerify, completeDelivery, declareFlow, readCurrentStep, readFlowStatus, runFlowCommand, startSkill } from '../support/helpers'
import { createEmptySession } from '../../hooks/domain/records'
import { createWorld, delegatedFile, linearGraph, seedDelegation } from '../support/world'
import type { Checkout, Options } from '../support/world'

test('a Small feature moves from Grill to Spec once grilling starts, and keeps Spec current until GitHub marks its issue ready', async ($, on) => {
  const git: Checkout = { branch: 'feat' }
  const options: Options = { session: noFlow, verifyFile, issueLabels: { 1: ['needs-triage'] } }
  createWorld(on, git, options)
  await declareFlow($, 'small-feature', [1])
  expect(await readCurrentStep($)).toBe('Grill')

  await startSkill($, 'grilling')
  expect(await readCurrentStep($)).toBe('Spec')
  await startSkill($, 'to-spec')
  expect(await readCurrentStep($)).toBe('Spec')
})

test('new work after a green PR shows the PR step pending until Code, Verify, Commit and PR are reached again', async ($, on) => {
  const graph = linearGraph({ feat: 0 }, verifyFile, 1)
  const git: Checkout = { branch: 'feat', graph, isDirty: true, changed: ['src/a.ts'], tree: 'tree' }
  const options: Options = { session: noFlow, verifyFile, issueLabels: { 1: ['ready-for-agent'] } }
  const world = createWorld(on, git, options)
  const { clock } = world
  await declareFlow($, 'small-feature', [1])
  approveVerify(world)
  await $.tool.call({ tool: 'mcp__working-agreement__verify' })
  Object.assign(git, { graph: { ...graph, refs: { ...graph.refs, feat: 'c1' } }, isDirty: false, changed: [], tree: undefined })
  Object.assign(options, { prs: [buildPullRequest()], statuses: { c1: [{ context: 'test', state: 'success' }] } })
  await clock.advance(61000)
  expect(await readCurrentStep($)).toBeUndefined()
  Object.assign(git, { isDirty: true, changed: ['src/b.ts'], tree: 'tree2' })
  expect(await readCurrentStep($)).toBe('Code')
  const status = await readFlowStatus($)
  expect(status).toContain('Small feature  3/7')
  expect(status).toContain('○ PR #5')
  expect(status).not.toContain('✓ PR #5')
  const reply = (await declareFlow($, 'small-feature', [1])).result
  expect(reply).toContain('○ PR #5 (')
  expect(reply).not.toContain('✓ PR #5')
})

test('a Small feature unit runs from Grill to a merged PR', async ($, on) => {
  const graph = linearGraph({ feat: 0 }, verifyFile, 1)
  const git: Checkout = { branch: 'feat', graph }
  const options: Options = { session: noFlow, verifyFile, approvedConfig: verifyFile, issueLabels: { 1: ['needs-triage'] } }
  const { clock, views, approveConfig } = createWorld(on, git, options)
  expect((await declareFlow($, 'small-feature', [1])).result).toContain('current step: Grill')
  await startSkill($, 'grilling')
  await startSkill($, 'to-spec')
  options.issueLabels = { 1: ['ready-for-agent'] }
  await clock.advance(61000)
  const specified = await readFlowStatus($)
  expect(specified).toContain('✓ Grill')
  expect(specified).toContain('✓ Spec')
  expect(specified).toContain('↷ Tickets\n')
  expect(await readCurrentStep($)).toBe('Code')
  git.isDirty = true
  git.changed = ['src/a.ts']
  git.tree = 'tree'
  expect(await readCurrentStep($)).toBe('Code')
  expect(await readFlowStatus($)).toContain('▸ Code\n')
  await completeDelivery($, { git, options, clock, views, approveConfig })
})

test('a child Small feature cut from a parent branch runs from Grill to integrated, with Integrate in place of PR', async ($, on) => {
  const graph = buildParentGraph()
  const git: Checkout = { branch: 'a', graph, worktrees: { '/repo': { branch: 'a' }, '/par': { branch: 'par' } } }
  const options: Options = { session: noFlow, issueLabels: { 1: ['needs-triage'] }, parents: { 1: 60 }, holders: { 60: 'par' } }
  const world = createWorld(on, git, options)
  const { clock } = world
  const reply = (await declareFlow($, 'small-feature', [1])).result
  expect(reply).toContain('base from par (branch reflog)')
  expect(reply).toContain('○ Integrate (the user\'s step: stop and ask them to run git -C /par merge --no-ff a to merge this unit into par (never merge yourself))')
  expect(reply).not.toContain('○ PR')
  await startSkill($, 'grilling')
  await startSkill($, 'to-spec')
  options.issueLabels = { 1: ['ready-for-agent'] }
  await clock.advance(61000)
  await runFlowCommand($, 'skip verify covered by the parent\'s Close out')
  expect(await readCurrentStep($)).toBe('Integrate')
  expect(await readFlowStatus($)).toContain('▸ Integrate\n')
  git.graph = { ...graph, refs: { ...graph.refs, par: 'ma' } }
  expect(await readCurrentStep($)).toBeUndefined()
  const integrated = await readFlowStatus($)
  expect(integrated).toContain("✓ Integrate · awaiting par's PR")
  expect(integrated).toContain('Start new session: /clear')
})

// contract: a delegated Small feature whose commit after Verify cannot be judged, while Code is current and Verify pending, keeps those steps and names why Verify is not set aside in /flow status and the pane's notes
test('a delegated Small feature with Code current names why its commit after Verify is not set aside', async ($, on) => {
  const branch = 'feat/1-small'
  const graph = linearGraph({ [branch]: 0 }, verifyFile, 1)
  const git: Checkout = { branch, graph, isDirty: true, changed: ['src/a.ts'], tree: 'tree' }
  const world = createWorld(on, git, { session: noFlow, verifyFile, issueLabels: { 1: ['ready-for-agent'] } })
  seedDelegation(world, 'coord', [1])
  world.seedChat('coord', { ...createEmptySession('coord'), role: 'coordinator' })
  await declareFlow($, 'small-feature', [1])
  approveVerify(world)
  expect((await $.tool.call({ tool: 'mcp__working-agreement__verify' })).result).toContain('Verify passed')
  const committed = { ...graph, commits: { ...graph.commits, c2: { parents: ['c0'], files: { ...graph.commits.c1!.files, 'src/a.ts': 'two' } } } }
  Object.assign(git, { graph: { ...committed, refs: { ...committed.refs, [branch]: 'c2' } }, isDirty: false, changed: [], tree: undefined })
  world.files.set(delegatedFile('broken'), '{')
  const status = await readFlowStatus($)
  expect(status).toContain('▸ Code')
  expect(status).toContain('○ Verify')
  expect(status).toMatch(new RegExp(`Verify +not set aside: 1 delegated-commit record\\(s\\) are unreadable: ${delegatedFile('broken')}: `))
  expect(world.views.at(-1)?.notes.find(note => note.key === 'Verify')?.value).toMatch(/^not set aside: 1 delegated-commit record\(s\) are unreadable: /)
})
