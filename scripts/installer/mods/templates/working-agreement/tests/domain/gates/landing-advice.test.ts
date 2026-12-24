import { expect } from 'claude-code/testing'

import { test } from '../../support/kit'
import { buildWriteCall, noFlow } from '../../support/builders'
import { callModel, inside, readPromptContext } from '../../support/helpers'
import { createWorld, root } from '../../support/world'
import type { Checkout, Options } from '../../support/world'

const integration = 'chore/799-integrate-milestone'
const unitBranch = 'fix/12-broken-thing'
const rule = '<landing>: the nearest native ancestor\'s unit branch, else main'

/**
 * Builds the main checkout of a milestone whose integration issue holds its unit branch.
 * @returns The checkout, on the default branch.
 */
const milestone = (): Checkout => ({
  branch: 'main',
  graph: { commits: { m0: { parents: [], files: {} }, i1: { parents: ['m0'], files: { a: '1' } } }, refs: { main: 'm0', 'origin/main': 'm0', [integration]: 'i1' } },
  worktrees: { [root]: { branch: 'main' } },
})

/**
 * Declares a Fix of issue 12, a sub-issue of the integration issue, in the session.
 * @param options - Options added to the world's.
 * @returns The world's options.
 */
const fixOn12 = (options: Options = {}): Options => ({
  session: { flow: 'fix', issues: [12], info: { 12: { title: 'fix(x): broken thing', labels: ['ready-for-agent'] } } },
  issueLabels: { 12: ['ready-for-agent'] }, parents: { 12: 799 }, ...options,
})

// contract: in a milestone, a write on main with Fix #N declared is refused naming the integration branch, nameUnitBranch's branch, the git worktree command cut from the integration branch and the new session to start in its path
test('a write on main names the integration branch and the git worktree command outside herdr', async ($, on) => {
  const world = createWorld(on, milestone(), fixOn12())
  const deny = (await callModel($, world, [buildWriteCall('src/a.ts')]))[0]?.deny ?? ''
  expect(deny).toContain(integration)
  expect(deny).toContain(`git -C ${root} worktree add -b ${unitBranch} `)
  expect(deny).toMatch(new RegExp(`worktree add -b ${unitBranch} \\S+ ${integration}`))
  expect(deny).toContain('continue in a new session started in')
  expect(deny).not.toContain('git switch -c')
})

// contract: when the declared issue already has a unit branch, the refusal names that branch and a worktree command that checks it out, never one cutting a second branch with -b
test('a write on main names the issue\'s existing unit branch, with no -b', async ($, on) => {
  const existing = 'fix/12-earlier-name'
  const checkout: Checkout = {
    branch: 'main',
    graph: { commits: { m0: { parents: [], files: {} }, i1: { parents: ['m0'], files: { a: '1' } } }, refs: { main: 'm0', 'origin/main': 'm0', [integration]: 'i1', [existing]: 'i1' } },
    worktrees: { [root]: { branch: 'main' } },
  }
  const world = createWorld(on, checkout, fixOn12())
  const deny = (await callModel($, world, [buildWriteCall('src/a.ts')]))[0]?.deny ?? ''
  expect(deny).toContain(`git -C ${root} worktree add <path> ${existing}`)
  expect(deny).not.toContain('worktree add -b')
})

// contract: when the issue's existing unit branch is already checked out in a worktree, the refusal names that worktree, since git refuses a second checkout of the branch
test('a write on main names the worktree that has the issue\'s unit branch checked out', async ($, on) => {
  const existing = 'fix/12-earlier-name'
  const checkout: Checkout = {
    branch: 'main',
    graph: { commits: { m0: { parents: [], files: {} }, i1: { parents: ['m0'], files: { a: '1' } } }, refs: { main: 'm0', 'origin/main': 'm0', [integration]: 'i1', [existing]: 'i1' } },
    worktrees: { [root]: { branch: 'main' }, '/work/earlier': { branch: existing } },
  }
  const world = createWorld(on, checkout, fixOn12())
  const deny = (await callModel($, world, [buildWriteCall('src/a.ts')]))[0]?.deny ?? ''
  expect(deny).toContain(`${existing}, checked out in /work/earlier`)
  expect(deny).not.toContain('worktree add')
})

// contract: when whether the issue already has a unit branch cannot be read, the refusal names that read and never offers a command cutting a branch with -b
test('a write on main whose unit branch is ambiguous names the read and no -b', async ($, on) => {
  const checkout: Checkout = {
    branch: 'main',
    graph: { commits: { m0: { parents: [], files: {} }, i1: { parents: ['m0'], files: { a: '1' } } },
      refs: { main: 'm0', 'origin/main': 'm0', [integration]: 'i1', 'fix/12-one': 'i1', 'feat/12-two': 'i1' } },
    worktrees: { [root]: { branch: 'main' } },
  }
  const world = createWorld(on, checkout, fixOn12())
  const deny = (await callModel($, world, [buildWriteCall('src/a.ts')]))[0]?.deny ?? ''
  expect(deny).toContain('could not be read')
  expect(deny).toContain('is ambiguous')
  expect(deny).not.toContain('worktree add -b')
})

// contract: inside herdr the same refusal gives the same git worktree command cut from the integration branch, naming no host
test('inside herdr the refusal gives the same git worktree command, naming no host', async ($, on) => {
  const world = createWorld(on, milestone(), fixOn12({ herdrEnv: inside }))
  const deny = (await callModel($, world, [buildWriteCall('src/a.ts')]))[0]?.deny ?? ''
  expect(deny).toMatch(new RegExp(`worktree add -b ${unitBranch} \\S+ ${integration}`))
  expect(deny).not.toContain('herdr')
  expect(deny).toContain('continue in a new session started in')
})

// contract: with no flow the refusal gives the rule wording and no command
test('with no flow, a write on main gives the rule wording', async ($, on) => {
  const world = createWorld(on, milestone(), { session: noFlow })
  const deny = (await callModel($, world, [buildWriteCall('src/a.ts')]))[0]?.deny ?? ''
  expect(deny).toContain(rule)
  expect(deny).not.toContain('git switch -c')
})

// contract: a failed hierarchy read is named, with the rule wording and no guessed branch
test('a failed hierarchy read is named, with the rule wording', async ($, on) => {
  const world = createWorld(on, milestone(), fixOn12({ gh: args => args.some(arg => arg.includes('{number parent{')) ? { exitCode: 1, stderr: 'HTTP 502' } : undefined }))
  const deny = (await callModel($, world, [buildWriteCall('src/a.ts')]))[0]?.deny ?? ''
  expect(deny).toContain('HTTP 502')
  expect(deny).toContain(rule)
  expect(deny).not.toContain(integration)
})

// contract: under a branchless integration issue the refusal names the wait and the issue whose branch is missing, and gives no command and no tool of the delegation layer
test('under a branchless integration issue the refusal names the wait, with no command', async ($, on) => {
  const branchless: Checkout = { branch: 'main', worktrees: { [root]: { branch: 'main' } } }
  const world = createWorld(on, branchless, fixOn12({ issueLabels: { 12: ['ready-for-agent'], 799: ['roadmap'] } }))
  const deny = (await callModel($, world, [buildWriteCall('src/a.ts')]))[0]?.deny ?? ''
  expect(deny).toContain('#12 waits for the integration branch of #799: create it')
  expect(deny).not.toContain('spawn')
  expect(deny).not.toContain('worktree add')
  expect(deny).not.toContain('git switch -c')
})

// contract: the Code-step line on the default branch gives the rule wording, and no prompt line advises git switch -c
test('the Code-step line on main gives the rule wording, never git switch -c', async ($, on) => {
  createWorld(on, milestone(), { session: { flow: 'small-feature', issues: [12], info: { 12: { title: 'feat(x): thing', labels: ['ready-for-agent'] } } }, unit: { skills: ['grilling', 'to-spec'] }, parents: { 12: 799 } })
  const context = await readPromptContext($)
  expect(context).toContain(rule)
  expect(context).not.toContain('git switch -c')
})
