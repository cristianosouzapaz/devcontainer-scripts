import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { createEmptySession } from '../../hooks/domain/records'
import type { UnitBranch, WorkingAgreementFlow } from '../../types'
import { buildPullRequest } from '../support/builders'
import { become, handOffChat, syncIssues, callModTool, runFlowCommand, startSkill } from '../support/helpers'
import { test } from '../support/kit'
import { withCommit } from '../support/parallel-worktrees'
import { arrangeUnit, declareInSid, mirrorFile, readMirror, unit, unitCheckout } from '../support/succession'
import { createTestPort, declarationFile, handoffTurnText } from '../support/world'
import type { World } from '../support/world'

/** Issue 7's unit branch as a caller of the issue form resolves one no spawn record names. */
const resolved: UnitBranch = { kind: 'found', value: { branch: unit.branch, session: null, isSpawned: false, how: 'declared' } }

/** What op 1 answers once head `c`, whose cache holds the approval, judges the unit. */
const finishedByC = { 'unit.identity': { kind: 'found', value: { state: 'finished' } }, 'unit.succession': { kind: 'found', value: { kind: 'valid', head: { id: 'c' } } } }

/**
 * Asks op 1 for issue 7's state and succession from a chat outside the unit, as a coordinator's plan does.
 * @param world - The world, whose chat moves to that one.
 * @returns The answer.
 */
async function askUnit(world: World): Promise<WorkingAgreementFlow> {
  become(world, 'coord')
  return createTestPort(world).readFlow({ form: 'issue', issue: 7, resolved, fields: ['unit.identity', 'unit.succession'] })
}

/**
 * Builds what op 1 answers while issue 7's succession is invalid: the reason with the records to inspect, and a state no head was picked for.
 * @param named - What makes the succession unknown.
 * @param paths - The records the reason names for inspection, in order.
 * @returns The two fields, for toMatchObject.
 */
function invalidSuccession(named: string, paths: string[]): Record<string, unknown> {
  const reason = `${named}; inspect ${paths.join(', ')} and report the conflict to the user; no authoritative head was selected`
  return { 'unit.identity': { kind: 'unreadable', why: `#7's succession is unknown: ${reason}` }, 'unit.succession': { kind: 'found', value: { kind: 'invalid', reason } } }
}

/**
 * Hands the unit off from `sid` to `b`, then resumes `sid` by hand and hands it off again to `c`, as a resumed predecessor can.
 * @param $ - The engine.
 * @param world - The world, whose `/clear`s move to `b` then `c`.
 */
async function forkFromResumed($: Engine, world: World): Promise<void> {
  await handOffChat($, world)
  world.chat.id = 'sid'
  await handOffChat($, world)
}

/**
 * Reads the generation issue 7's declaration is at.
 * @param world - The world.
 * @returns The generation.
 */
async function readGeneration(world: World): Promise<string | undefined> {
  return (JSON.parse(world.files.get(await declarationFile(unit))!) as { generation?: string }).generation
}

// contract: op 1 judges a unit handed off twice by the head of its succession: the succession is valid with that head, and the unit is finished on the approval only the head's cache holds, so a predecessor's stale cache never leaves it working
test('op 1 judges a unit handed off twice by its head, whose cache holds the approval, never by its stale predecessors', async ($, on) => {
  const world = await arrangeUnit(on, ['b', 'c'])
  await handOffChat($, world)
  await handOffChat($, world)
  await syncIssues($)
  expect(await askUnit(world)).toMatchObject(finishedByC)
})

// contract: a pruned root leaves a valid path: the single root's link may name a session with no mirror, and op 1 still judges the unit by the head
test('op 1 keeps a chain whose root mirror is gone valid, judged by its head', async ($, on) => {
  const world = await arrangeUnit(on, ['b', 'c'])
  await handOffChat($, world)
  await handOffChat($, world)
  await syncIssues($)
  // why: seeded, unreachable through the mod: the root's mirror is deleted by hand, as a pruning of a concluded predecessor's record does.
  world.files.delete(mirrorFile('sid'))
  expect(await askUnit(world)).toMatchObject(finishedByC)
})

// contract: a resumed predecessor handed off again forks the succession, which op 1 answers as invalid, naming the three records, never a head picked by mtime or freshness
test('op 1 answers a fork from a resumed predecessor as invalid, naming the session and both successors', async ($, on) => {
  const world = await arrangeUnit(on, ['b', 'c'])
  await forkFromResumed($, world)
  world.modified.set(mirrorFile('c'), 1)
  world.modified.set(mirrorFile('b'), 2)
  expect(await askUnit(world)).toMatchObject(invalidSuccession('fork: sid has 2 successors, b and c', ['b', 'c', 'sid'].map(mirrorFile)))
})

// contract: two members whose links name a session with no mirror are two roots, which op 1 answers as a disconnected succession naming each link
test('op 1 answers two successors of a deleted root as disconnected, naming both and the missing link', async ($, on) => {
  const world = await arrangeUnit(on, ['b', 'c'])
  await forkFromResumed($, world)
  // why: seeded, unreachable through the mod: the root's mirror is deleted by hand, as a pruning of a live chain never does.
  world.files.delete(mirrorFile('sid'))
  expect(await askUnit(world)).toMatchObject(invalidSuccession(
    'disconnected: 2 roots, b (its link names sid, which has no mirror) and c (its link names sid, which has no mirror)', ['b', 'c'].map(mirrorFile)))
})

// contract: a link naming a mirror that holds no entry of the unit's lifetime is told apart from one naming no mirror: op 1's reason names the identity and the generation the mirror lacks
test('op 1 answers two successors of a root whose mirror lost its entry as disconnected, naming the entry the mirror lacks', async ($, on) => {
  const world = await arrangeUnit(on, ['b', 'c'])
  await forkFromResumed($, world)
  const generation = await readGeneration(world)
  // why: seeded, unreachable through the mod: the root's entry is removed by hand while both successors still hold theirs.
  world.files.set(mirrorFile('sid'), JSON.stringify({ ...readMirror(world, 'sid'), units: [] }))
  const lacks = `its link names sid, whose mirror has no entry for ${unit.branch} for #7${generation === undefined ? '' : ` at generation ${generation}`}`
  expect(await askUnit(world)).toMatchObject(invalidSuccession(`disconnected: 2 roots, b (${lacks}) and c (${lacks})`, ['b', 'c', 'sid'].map(mirrorFile)))
})

// contract: two declarations on the unit's branch whose issues both include the issue make op 1 answer the succession invalid, naming each identity and its declaration file, never one picked
test('op 1 answers two declarations of the issue on its branch as invalid, naming both identities and files', async ($, on) => {
  const world = await arrangeUnit(on, ['b'])
  await handOffChat($, world)
  const other = { branch: unit.branch, issues: [7, 9] }
  const declared = JSON.parse(world.files.get(await declarationFile(unit))!) as Record<string, unknown>
  // why: seeded, unreachable through the mod: declare_flow refuses issue 7 while a session holds it, so a second declaration of issue 7 on its branch is written by hand.
  world.files.set(await declarationFile(other), JSON.stringify({ ...declared, identity: other }))
  const paths = [await declarationFile(unit), await declarationFile(other)].sort()
  expect(await askUnit(world)).toMatchObject(invalidSuccession(`${unit.branch} holds 2 declarations of #7: ${unit.branch} for #7, ${unit.branch} for #7, #9`, paths))
})

// contract: an unreadable member mirror makes op 1 answer the succession and the unit's state unreadable, naming the file, the succession marked as a failure every unit shares, never an empty succession judged from the branch alone
test('op 1 answers an unreadable mirror of the succession as a failure every unit shares, naming the file', async ($, on) => {
  const world = await arrangeUnit(on, ['b'])
  await handOffChat($, world)
  world.files.set(mirrorFile('sid'), '{')
  const why = expect.stringContaining(`the session mirror ${mirrorFile('sid')} is unreadable`)
  expect(await askUnit(world)).toMatchObject({ 'unit.identity': { kind: 'unreadable', why }, 'unit.succession': { kind: 'unreadable', why, isShared: true } })
})

for (const [name, isSameBranch] of [['on a different branch', false], ['on U\'s branch after a commit', true]] as const) {
  // contract: a head session that declared another unit while keeping this unit's entry never stands for it: op 1 answers the succession invalid, naming the session, both identities and the records to inspect
  test(`op 1 answers a head that declared another unit ${name} as invalid, naming it and both identities`, async ($, on) => {
    const checkout = unitCheckout()
    const world = await arrangeUnit(on, ['b'], { issues: { 7: 'OPEN', 9: 'OPEN', 12: 'OPEN' },
      issueLabels: { 7: ['ready-for-agent'], 9: ['ready-for-agent'], 12: ['ready-for-agent'] } }, checkout)
    await handOffChat($, world)
    const other = isSameBranch ? unit.branch : 'other/9-work'
    const graph = checkout.graph!
    checkout.graph = withCommit(graph, 'v1', [graph.refs[unit.branch]!], other)
    if (!isSameBranch) Object.assign(checkout, { branch: other, worktrees: { '/repo': { branch: other } } })
    expect(await callModTool($, 'declare_flow', { flow: 'fix', issues: [9] })).toEqual({ text: expect.stringContaining('Flow declared'), isError: false })
    expect(await askUnit(world)).toMatchObject(invalidSuccession(`its head session b declares ${other} for #9, not ${unit.branch} for #7`, ['b', 'sid'].map(mirrorFile)))
  })
}

for (const [name, isPresent] of [['an unreadable', true], ['a confirmed absent', false]] as const) {
  // contract: an unreadable declaration of the unit makes op 1 answer its state and succession unreadable, naming the file, while a confirmed absent one leaves no succession and a unit judged working from the branch alone
  test(`op 1 answers ${name} declaration of the unit ${isPresent ? 'as unreadable, naming its file' : 'as no succession, the unit judged from the branch'}`, async ($, on) => {
    const world = await arrangeUnit(on, ['b'])
    await handOffChat($, world)
    const path = await declarationFile(unit)
    // why: seeded, unreachable through the mod: the declaration is damaged or removed by hand while both mirrors still hold the unit's entry.
    if (isPresent) world.files.set(path, '{')
    else world.files.delete(path)
    const unreadable = { kind: 'unreadable', why: expect.stringContaining(`the declaration ${path} is unreadable`) }
    expect(await askUnit(world)).toMatchObject(isPresent ? { 'unit.identity': unreadable, 'unit.succession': unreadable }
      : { 'unit.identity': { kind: 'found', value: { state: 'working' } }, 'unit.succession': { kind: 'found', value: { kind: 'none' } } })
  })
}

// contract: a pruned root leaves a valid path whose head op 1 answers with its own failed handoff, though a predecessor's mirror is the newest
test('op 1 answers the head of a chain whose root mirror is gone with its failed handoff, never the newest mirror', async ($, on) => {
  const world = await arrangeUnit(on, ['b', 'c'])
  await handOffChat($, world)
  await handOffChat($, world)
  await syncIssues($)
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  await startSkill($, 'handoff')
  await $.turn.start({ text: handoffTurnText(world), turnId: 't' })
  await $.turn.complete({ reason: 'aborted', answer: '', durationMs: 0, isAborted: true, turnId: 't' })
  await world.clock.settle()
  // why: seeded, unreachable through the mod: the root's mirror is deleted by hand, and the predecessor b's mirror is touched last.
  world.files.delete(mirrorFile('sid'))
  world.modified.set(mirrorFile('c'), 1)
  world.modified.set(mirrorFile('b'), world.clock.now() + 1000)
  expect((await askUnit(world))['unit.succession']).toMatchObject({ kind: 'found',
    value: { kind: 'valid', head: { id: 'c', handoff: { state: 'failed', reason: expect.stringMatching(/^turn interrupted/) } } } })
})

// contract: a session holding the unit's entry of an earlier, concluded generation is outside the active lifetime, so op 1 answers the succession valid with the session that re-declared the unit as its head
test('op 1 never counts a predecessor outside the active generation, so the succession stays valid', async ($, on) => {
  const prs: Record<string, unknown>[] = []
  const checkout = unitCheckout()
  // why: a merged pull request's head must be a full commit id, so issue 7's branch ends on one.
  const tip = 'c'.repeat(40)
  checkout.graph = { commits: { ...checkout.graph!.commits, [tip]: { parents: ['m0'], files: { a: '1' } } }, refs: { ...checkout.graph!.refs, [unit.branch]: tip } }
  const world = await arrangeUnit(on, [], { prs, issues: { 7: 'OPEN', 8: 'OPEN', 12: 'OPEN' },
    issueLabels: { 7: ['ready-for-agent'], 8: ['ready-for-agent'], 12: ['ready-for-agent'] } }, checkout)
  await declareInSid($)
  // why: sid declares a second, unconcluded unit on its own branch, keeping issue 7's entry, so the sweep keeps its mirror whole after issue 7's lifetime concludes.
  // why: the shared repository already holds 8-idle-parent, so a second branch named for issue 8 would make its declaration ambiguous.
  const idle = '8-idle-parent'
  checkout.graph = withCommit(checkout.graph!, 'v1', [tip], idle)
  Object.assign(checkout, { branch: idle, worktrees: { '/repo': { branch: idle } } })
  const second = await callModTool($, 'declare_flow', { flow: 'fix', issues: [8] })
  prs.push(buildPullRequest({ state: 'MERGED', headRefOid: tip, headRefName: unit.branch, baseRefName: 'main' }))
  Object.assign(checkout, { branch: unit.branch, worktrees: { '/repo': { branch: unit.branch } } })
  become(world, 'b')
  world.seedChat('b', createEmptySession('b'))
  const declared = await callModTool($, 'declare_flow', { flow: 'fix', issues: [7] })
  const generations = [readMirror(world, 'sid'), readMirror(world, 'b')].map(record => record?.units.find(entry => entry.identity.branch === unit.branch)?.generation)
  expect({ second: second.isError, declared: declared.isError, units: readMirror(world, 'sid')?.units.length, isNewGeneration: generations[0] !== generations[1] })
    .toEqual({ second: false, declared: false, units: 2, isNewGeneration: true })
  expect((await askUnit(world))['unit.succession']).toMatchObject({ kind: 'found', value: { kind: 'valid', head: { id: 'b' } } })
})
