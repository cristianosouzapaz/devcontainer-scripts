import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

import { test } from '../support/kit'
import { buildParentGraph, buildParentPullRequest, noFlow, verifyFile } from '../support/builders'
import { approveVerify, callModTool, completeDelivery, declareFlow, readCurrentStep, readFlowStatus, runFlowCommand } from '../support/helpers'
import { createEmptySession } from '../../hooks/domain/records'
import { buildChildEntry, buildRoundPullRequest, observedEndFile, parentCheckout, roundCloseOut, seedChildren, seedObservedEnd, withCommit, withoutBranch } from '../support/parallel-worktrees'
import { createWorld, delegatedFile, linearGraph, root, scopeFile, seedDelegation } from '../support/world'
import type { Checkout, Options, World } from '../support/world'

test('a Close out starts at Verify', async ($, on) => {
  const git: Checkout = { branch: 'feat', isDirty: true }
  const options: Options = { session: noFlow, verifyFile }
  createWorld(on, git, options)
  await declareFlow($, 'close-out', [1])
  expect(await readCurrentStep($)).toBe('Verify')

})

/** A delegated unit's Close out world after its Verify passed on c1, whose fault is armed only once Verify ran. */
interface CommittedAfterVerify { world: World; fault: { isOn: boolean } }

/**
 * Builds a delegated Close out unit whose Verify passed, then commits c2 after it, a change no delegated-commit record holds.
 * @param $ - The engine.
 * @param on - The test's hook registration.
 * @param options - Faults asked only while the returned fault is on.
 * @returns The world and its fault switch.
 */
async function commitAfterVerify($: Engine, on: On, options: (fault: { isOn: boolean }) => Options = () => ({})): Promise<CommittedAfterVerify> {
  const branch = 'feat/1-close'
  const graph = linearGraph({ [branch]: 1 }, verifyFile, 1)
  const outside = { ...graph, commits: { ...graph.commits, c2: { parents: ['c1'], files: { ...graph.commits.c1!.files, 'src/a.ts': 'two' } } } }
  const git: Checkout = { branch, graph }
  const fault = { isOn: false }
  const world = createWorld(on, git, { session: noFlow, verifyFile, ...options(fault) })
  seedDelegation(world, 'coord', [1])
  world.seedChat('coord', { ...createEmptySession('coord'), role: 'coordinator' })
  await declareFlow($, 'close-out', [1])
  approveVerify(world)
  expect((await $.tool.call({ tool: 'mcp__working-agreement__verify' })).result).toContain('Verify passed')
  git.graph = { ...outside, refs: { ...outside.refs, [branch]: 'c2' } }
  return { world, fault }
}

// contract: a commit after Verify whose change no readable record holds, while a delegated-commit record is unreadable, is never judged made outside the tools, and /flow status names the record and its cause until it reads
test('a delegated unit\'s commit after Verify is not set aside while a delegated-commit record is unreadable', async ($, on) => {
  const { world } = await commitAfterVerify($, on)
  world.files.set(delegatedFile('broken'), '{')
  const unread = await readFlowStatus($)
  expect(unread).not.toContain('committed outside Verify')
  expect(unread).toMatch(new RegExp(`Verify +not set aside: 1 delegated-commit record\\(s\\) are unreadable: ${delegatedFile('broken')}: [^;]*JSON[^;]*; check `))
  world.files.delete(delegatedFile('broken'))
  const read = await readFlowStatus($)
  expect(read).toContain('↷ Verify · committed outside Verify')
  expect(read).not.toContain('not set aside')
})

// contract: a commit after Verify whose change cannot be keyed is never set aside, and /flow status names the change read and its cause
test('a delegated unit\'s commit after Verify whose change cannot be read is not set aside, and the status names the read', async ($, on) => {
  const { fault } = await commitAfterVerify($, on, fault => ({ failRun: argv => fault.isOn && argv.includes('diff-tree') ? { exitCode: 128, stderr: 'fatal: bad object' } : undefined }))
  fault.isOn = true
  const status = await readFlowStatus($)
  expect(status).not.toContain('committed outside Verify')
  expect(status).toMatch(/Verify +not set aside: the change of c2 is unreadable: [^;]*fatal: bad object[^;]*; check git diff-tree/)
})

// contract: a commit after Verify whose delegation scope cannot be read is never set aside, and /flow status names the scope read and its cause
test('a delegated unit\'s commit after Verify whose delegation cannot be read is not set aside, and the status names the read', async ($, on) => {
  const { fault } = await commitAfterVerify($, on, fault => ({ failRead: path => fault.isOn && path === scopeFile('coord') }))
  fault.isOn = true
  const status = await readFlowStatus($)
  expect(status).not.toContain('committed outside Verify')
  expect(status).toContain(`not set aside: the delegation scope ${scopeFile('coord')} is unreadable: the read failed (no implementation for fs.read); check ${scopeFile('coord')}`)
})

// contract: each unreadable delegated-commit record is named with its own cause, never one cause for all
test('a delegated unit\'s commit after Verify with two unreadable records names each record with its own cause', async ($, on) => {
  const { world } = await commitAfterVerify($, on, () => ({ failRead: path => path === delegatedFile('eio') }))
  world.files.set(delegatedFile('broken'), '{')
  world.files.set(delegatedFile('eio'), '{}')
  world.files.set(delegatedFile('shape'), '{"v":1}')
  const status = await readFlowStatus($)
  expect(status).not.toContain('committed outside Verify')
  expect(status).toMatch(new RegExp(`not set aside: 3 delegated-commit record\\(s\\) are unreadable: .*${delegatedFile('broken')}: [^,;]*JSON`))
  expect(status).toContain(`${delegatedFile('eio')}: the read failed (no implementation for fs.read)`)
  expect(status).toContain(`${delegatedFile('shape')}: its keys or values are not those of a delegated-commit record`)
})

// contract: a commit after Verify whose delegated-commit records cannot be listed is never set aside, and /flow status names the listing and its cause
test('a delegated unit\'s commit after Verify whose delegated-commit records cannot be listed is not set aside, and the status names the listing', async ($, on) => {
  const records = delegatedFile('x').slice(0, delegatedFile('x').lastIndexOf('/'))
  const { world, fault } = await commitAfterVerify($, on, fault => ({ listFails: directory => fault.isOn && directory === records }))
  // why: a record in the directory keeps its absence unproven, so the failed listing is unknown, never no records.
  world.files.set(delegatedFile('held'), '{}')
  fault.isOn = true
  const status = await readFlowStatus($)
  expect(status).not.toContain('committed outside Verify')
  expect(status).toContain(`not set aside: the delegated-commit records in ${records} are unreadable: no implementation for fs.list; check ${records}`)
})

test('a delegated unit\'s commit made outside its tools after Verify sets Verify aside on the pane only, until a pass on its tree', async ($, on) => {
  const branch = 'feat/1-close'
  const graph = linearGraph({ [branch]: 1 }, verifyFile, 1)
  const outside = { ...graph, commits: { ...graph.commits, c2: { parents: ['c1'], files: { ...graph.commits.c1!.files, 'src/a.ts': 'two' } } } }
  const git: Checkout = { branch, graph }
  const world = createWorld(on, git, { session: noFlow, verifyFile })
  seedDelegation(world, 'coord', [1])
  world.seedChat('coord', { ...createEmptySession('coord'), role: 'coordinator' })
  await declareFlow($, 'close-out', [1])
  // why: work committed before any Verify of the unit is still verified first.
  expect(await readCurrentStep($)).toBe('Verify')
  approveVerify(world)
  expect((await $.tool.call({ tool: 'mcp__working-agreement__verify' })).result).toContain('Verify passed')
  git.graph = { ...outside, refs: { ...outside.refs, [branch]: 'c2' } }
  const aside = await readFlowStatus($)
  expect(aside).toContain('↷ Verify · committed outside Verify')
  expect(aside).toContain('✓ Commit')
  expect(await readCurrentStep($)).toBe('PR')
  /**
   * Reads the unit's state as the coordinator's plan reports it.
   * @returns The plan's line for the unit's issue.
   */
  const readPlan = async (): Promise<string> => {
    world.chat.id = 'coord'
    const line = (await callModTool($, 'plan')).text.split('\n').find(each => each.startsWith('#1 ')) ?? ''
    world.chat.id = 'sid'
    return line
  }
  // why: the set-aside frees the pane only: a tip no Verify ran on is not finished for spawn and plan.
  expect(await readPlan()).toContain('unit working')
  expect((await $.tool.call({ tool: 'mcp__working-agreement__verify' })).result).toContain('Verify passed')
  expect(await readFlowStatus($)).toContain('✓ Verify')
  expect(await readPlan()).toContain('unit finished')
})

test('a Close out unit runs from Verify to a merged PR', async ($, on) => {
  const graph = linearGraph({ feat: 0 }, verifyFile, 1)
  const git: Checkout = { branch: 'feat', graph, isDirty: true }
  const options: Options = { session: noFlow, verifyFile }
  const { clock, views, approveConfig } = createWorld(on, git, options)
  expect((await declareFlow($, 'close-out', [1])).result).toContain('current step: Verify')
  await completeDelivery($, { git, options, clock, views, approveConfig })
})

test('a Close out on an integration branch requires a child merged later until its PR closes that issue too', async ($, on) => {
  const checkout = parentCheckout({ par: 'mpar', b: 'b2' })
  checkout.graph = withCommit(checkout.graph!, 'cc1', ['p2'], 'c')
  const options: Options = { ...roundCloseOut, prs: [buildRoundPullRequest('mpar', [1, 2, 3])] }
  const world = createWorld(on, checkout, options)
  await world.ready
  await seedChildren(world, [buildChildEntry('a', 2), buildChildEntry('b', 3), buildChildEntry('c', 4, { base: 'p2' })])
  expect(await readFlowStatus($)).toContain('✓ PR #10')
  checkout.graph = withCommit(checkout.graph, 'mc', ['mpar', 'cc1'], 'par')
  options.prs = [buildRoundPullRequest('mc', [1, 2, 3])]
  await world.clock.advance(61000)
  expect(await readFlowStatus($)).toContain('▸ PR #10 · missing Closes #4')
  options.prs = [buildRoundPullRequest('mc', [1, 2, 3, 4])]
  await world.clock.advance(61000)
  expect(await readFlowStatus($)).toContain('✓ PR #10')
})

test('a child deleted at an observed end its parent does not reach blocks the Close out until its issue is closed', async ($, on) => {
  const checkout = { ...parentCheckout(), graph: withoutBranch(buildParentGraph(), 'b') }
  const options: Options = { ...roundCloseOut, prs: [buildRoundPullRequest('p1', [1])] }
  const world = createWorld(on, checkout, options)
  await world.ready
  const child = buildChildEntry('b', 3)
  await seedChildren(world, [child])
  await seedObservedEnd(world, child.identity, 'dead', 'b1', child.generation!)
  expect(await readFlowStatus($)).toContain('▸ PR #10 · child #3: branch b deleted unmerged — restore it with git branch b b1')
  options.issues = { 3: 'CLOSED' }
  await world.clock.advance(61000)
  expect(await readFlowStatus($)).toContain('✓ PR #10')
})

test('a Close out whose PR targets a non-default branch keeps its PR step, requires its children and closes through body keywords', async ($, on) => {
  const checkout = parentCheckout({ par: 'mpar', next: 'c0', 'origin/next': 'c0' })
  const pullRequest = (body: string): Record<string, unknown> =>
    buildParentPullRequest({ number: 10, state: 'OPEN', baseRefName: 'next', headRefOid: 'mpar', closingIssuesReferences: [], body })
  const options: Options = { session: noFlow, prs: [pullRequest('Closes #1\nCloses #3')] }
  const world = createWorld(on, checkout, options)
  await world.ready
  await seedChildren(world, [buildChildEntry('a', 2), buildChildEntry('b', 3)])
  await declareFlow($, 'close-out', [1])
  await runFlowCommand($, 'skip verify covered separately')
  const status = await readFlowStatus($)
  expect(status).toContain('▸ PR #10 · missing Closes #2')
  expect(status).not.toContain('Integrate')
  options.prs = [pullRequest('Closes #1\nCloses #2\nCloses #3')]
  await world.clock.advance(61000)
  expect(await readFlowStatus($)).toContain('✓ PR #10')
})

test('a Close out on a branch cut from a parent branch keeps its PR step', async ($, on) => {
  const checkout: Checkout = { branch: 'b', graph: buildParentGraph(), worktrees: { '/repo': { branch: 'b' } } }
  createWorld(on, checkout, { session: noFlow })
  await declareFlow($, 'close-out', [3])
  await runFlowCommand($, 'skip verify covered separately')
  const status = await readFlowStatus($)
  expect(status).toContain('▸ PR\n')
  expect(status).not.toContain('Integrate')
})

test("a child merged, observed once, then deleted is required by the Close out, concluded by its merged PR, then pruned with its observed ends", async ($, on) => {
  const checkout = parentCheckout({ par: 'mpar', b: 'b2' })
  const options: Options = { ...roundCloseOut, prs: [buildRoundPullRequest('mpar', [1])] }
  const world = createWorld(on, checkout, options)
  await world.ready
  const child = buildChildEntry('b', 3)
  const paths = await seedChildren(world, [child])
  expect(await readFlowStatus($)).toContain('▸ PR #10 · missing Closes #3')
  const end = await observedEndFile(child.identity, 'sid')
  expect(world.files.has(end)).toBe(true)
  checkout.graph = withoutBranch(checkout.graph!, 'b')
  await world.clock.advance(61000)
  expect(await readFlowStatus($)).toContain('▸ PR #10 · missing Closes #3')
  options.prs = [buildParentPullRequest({ number: 10, headRefOid: 'mpar', closingIssuesReferences: [{ number: 1 }, { number: 3 }] })]
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  for (const path of [...paths, end]) expect(world.files.has(path)).toBe(false)
})

test('a child never observed before its branch was deleted blocks the Close out until its issue is closed, then retires with its records', async ($, on) => {
  const checkout = { ...parentCheckout(), graph: withoutBranch(parentCheckout({ par: 'mpar' }).graph!, 'b') }
  const options: Options = { ...roundCloseOut, prs: [buildRoundPullRequest('mpar', [1])] }
  const world = createWorld(on, checkout, options)
  await world.ready
  const paths = await seedChildren(world, [buildChildEntry('b', 3)])
  expect(await readFlowStatus($)).toContain('▸ PR #10 · child #3: end never observed (branch deleted)')
  options.issues = { 3: 'CLOSED' }
  await world.clock.advance(61000)
  expect(await readFlowStatus($)).toContain('✓ PR #10')
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  for (const path of paths) expect(world.files.has(path)).toBe(false)
})
