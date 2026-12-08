import { expect } from 'claude-code/testing'

import { outputCapUnits } from '../../hooks/lib/process'
import { buildParentGraph, noFlow } from '../support/builders'
import { readFlowStatus, readPromptContext, runFlowCommand } from '../support/helpers'
import { test } from '../support/kit'
import { buildChildEntry, parChild, parentCheckout, seedChildren } from '../support/parallel-worktrees'
import { createWorld } from '../support/world'
import type { Checkout, Options } from '../support/world'

/** The worktree list's answers that leave it unreadable: a cut output, and git's exit 128. */
const unreadable: [string, NonNullable<Options['failRun']>][] = [
  ['cut', argv => isWorktreeList(argv) ? { exitCode: 0, stdout: `worktree /repo\n${'x'.repeat(outputCapUnits)}` } : undefined],
  ['exit 128', argv => isWorktreeList(argv) ? { exitCode: 128, stderr: 'fatal: not a git repository' } : undefined],
]

/** The PR closing the first unit's issue from the parent branch `par`, which makes a Follow-up on `par` refused for its other units. */
const closingFromPar = { number: 363, state: 'OPEN', headRefName: 'par', isCrossRepository: false, baseRepository: { nameWithOwner: 'owner/repo' } }

/**
 * Tells the worktree list command.
 * @param argv - A command.
 * @returns Whether it lists the worktrees.
 */
const isWorktreeList = (argv: string[]): boolean => argv.includes('worktree') && argv.includes('list')

/**
 * Checks out child `a` at Integrate, with no worktree holding its parent `par`.
 * @returns The checkout.
 */
const childCheckout = (): Checkout => ({ branch: 'a', graph: buildParentGraph(), worktrees: { '/repo': { branch: 'a' } } })

/**
 * Runs a Follow-up on the first unit's issue from the parent branch `par`, which carries two units, so the reply refuses it with the command that cuts a child.
 * @param $ - The test's engine.
 * @param on - The test's hook registration.
 * @param failRun - How the worktree list read fails, or undefined for a readable list.
 * @returns The reply.
 */
async function refuseFollowUp($: Parameters<typeof runFlowCommand>[0], on: Parameters<typeof createWorld>[0], failRun?: NonNullable<Options['failRun']>): Promise<string> {
  const world = createWorld(on, parentCheckout(), { session: noFlow, closingPrs: { 362: [closingFromPar], 364: [] }, failRun })
  await world.ready
  await seedChildren(world, [buildChildEntry('par', 362, { base: 'c0', baseBranch: 'main' }), buildChildEntry('par', 364, { base: 'p1', baseBranch: undefined })])
  return (await runFlowCommand($, 'follow-up #362')).text ?? ''
}

for (const [name, failRun] of unreadable) {
  // contract: an unreadable worktree list makes the Integrate guidance's merge command refuse, naming the list, never a git switch fallback
  test(`a ${name} worktree list makes the Integrate merge command refuse, naming the list`, async ($, on) => {
    createWorld(on, childCheckout(), { ...parChild(), failRun })
    const context = await readPromptContext($)
    expect(context).toContain('git worktree list --porcelain')
    expect(context).not.toContain('git switch')
  })

  // contract: an unreadable worktree list, which one read serves to both the Follow-up's slice and its cut command, refuses the Follow-up naming the list, never with a git branch cut
  test(`a ${name} worktree list refuses the Follow-up naming the list, never a branch cut`, async ($, on) => {
    const reply = await refuseFollowUp($, on, failRun)
    expect(reply).toContain('git worktree list --porcelain')
    expect(reply).not.toContain('Cut a child branch')
    expect(reply).not.toContain('git branch')
  })

  // contract: /flow status shows the Worktree row as unreadable with its check when the worktree list cannot be read, never omits it
  test(`a ${name} worktree list shows the Worktree row as unreadable`, async ($, on) => {
    createWorld(on, { branch: 'a', worktrees: { '/repo': { branch: 'a' } } }, { ...parChild(), failRun })
    const status = (await readFlowStatus($) ?? '').slice(0, 4000)
    expect(status).toMatch(/Worktree\s+unreadable/)
    expect(status).toContain('git worktree list --porcelain')
  })
}

// contract: with a readable list and no worktree holding the parent, the Integrate merge command stays a switch then merge
test('a readable list without the parent keeps the switch then merge', async ($, on) => {
  createWorld(on, childCheckout(), parChild())
  expect(await readPromptContext($)).toContain('run git switch par && git merge --no-ff a to merge this unit into par')
})

// contract: with a readable list and no worktree holding the parent, the refused Follow-up's cut command stays a branch cut
test('a readable list without the parent keeps the branch cut', async ($, on) => {
  const reply = await refuseFollowUp($, on)
  expect(reply).toContain('Cut a child branch from par')
})

// contract: with a readable list and no worktree holding the unit's branch, /flow status omits the Worktree row
test('a readable list without the branch omits the Worktree row', async ($, on) => {
  createWorld(on, { branch: 'a', worktrees: { '/other': { branch: 'main' } } }, parChild())
  expect(await readFlowStatus($)).not.toContain('Worktree')
})
