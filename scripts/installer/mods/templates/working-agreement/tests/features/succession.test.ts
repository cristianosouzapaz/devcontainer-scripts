import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { tickMs } from '../../hooks/core/timing'
import { createEmptySession } from '../../hooks/domain/records'
import { buildPullRequest, fixed } from '../support/builders'
import { handOffChat, syncIssues } from '../support/child-merge'
import { callModTool, runFlowCommand, startSkill } from '../support/helpers'
import { test } from '../support/kit'
import { coveredSkips, withCommit } from '../support/parallel-worktrees'
import { arrangeUnit, declareInSid, dependentStarts, judgeDependent, mirrorFile, planDependent, readMirror, unit, unitCheckout, unknownSuccession } from '../support/succession'
import { declarationFile } from '../support/world'
import type { World } from '../support/world'
import { handoffTurnText } from '../support/world'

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

// contract: a unit no spawn record names is judged by the head of its handoff succession, so a predecessor's stale cache never makes it unknown, and a dependent's plan and spawn use the head's state
test('a unit handed off twice is judged by its head, whose cache holds the approval, never by its stale predecessors', async ($, on) => {
  const world = await arrangeUnit(on, ['b', 'c'])
  await handOffChat($, world)
  await handOffChat($, world)
  await syncIssues($)
  expect(await judgeDependent($, world)).toEqual(dependentStarts)
})

// contract: a pruned root leaves a valid path: the single root's link may name a session with no mirror, and the head still judges the unit for plan and spawn
test('a chain whose root mirror is gone stays valid, judged by its head', async ($, on) => {
  const world = await arrangeUnit(on, ['b', 'c'])
  await handOffChat($, world)
  await handOffChat($, world)
  await syncIssues($)
  // why: seeded, unreachable through the mod: the root's mirror is deleted by hand, as a pruning of a concluded predecessor's record does.
  world.files.delete(mirrorFile('sid'))
  expect(await judgeDependent($, world)).toEqual(dependentStarts)
})

// contract: a resumed predecessor handed off again forks the succession, which is a named unknown in plan and spawn, never a head picked by mtime or freshness, and spawn starts nothing
test('a fork from a resumed predecessor leaves the unit unknown, naming the session and both successors', async ($, on) => {
  const world = await arrangeUnit(on, ['b', 'c'])
  await forkFromResumed($, world)
  world.modified.set(mirrorFile('c'), 1)
  world.modified.set(mirrorFile('b'), 2)
  expect(await judgeDependent($, world)).toEqual(unknownSuccession('fork: sid has 2 successors, b and c', ['b', 'c', 'sid'].map(mirrorFile)))
})

// contract: two members whose links name a session with no mirror are two roots, a disconnected succession named in plan and spawn
test('two successors of a deleted root are a disconnected succession, naming both and the missing link', async ($, on) => {
  const world = await arrangeUnit(on, ['b', 'c'])
  await forkFromResumed($, world)
  // why: seeded, unreachable through the mod: the root's mirror is deleted by hand, as a pruning of a live chain never does.
  world.files.delete(mirrorFile('sid'))
  expect(await judgeDependent($, world)).toEqual(unknownSuccession(
    'disconnected: 2 roots, b (its link names sid, which has no mirror) and c (its link names sid, which has no mirror)', ['b', 'c'].map(mirrorFile)))
})

// contract: a link naming a mirror that holds no entry of the unit's lifetime is told apart from one naming no mirror: the unknown names the identity and the generation the mirror lacks
test('two successors of a root whose mirror lost its entry are disconnected, naming the entry the mirror lacks', async ($, on) => {
  const world = await arrangeUnit(on, ['b', 'c'])
  await forkFromResumed($, world)
  const generation = await readGeneration(world)
  // why: seeded, unreachable through the mod: the root's entry is removed by hand while both successors still hold theirs.
  world.files.set(mirrorFile('sid'), JSON.stringify({ ...readMirror(world, 'sid'), units: [] }))
  const lacks = `its link names sid, whose mirror has no entry for ${unit.branch} for #7${generation === undefined ? '' : ` at generation ${generation}`}`
  expect(await judgeDependent($, world)).toEqual(unknownSuccession(`disconnected: 2 roots, b (${lacks}) and c (${lacks})`, ['b', 'c', 'sid'].map(mirrorFile)))
})

// contract: two declarations on the unit's branch whose issues both include the issue are a named unknown naming each identity and its declaration file, never one picked
test('two declarations of the issue on its branch leave the unit unknown, naming both identities and files', async ($, on) => {
  const world = await arrangeUnit(on, ['b'])
  await handOffChat($, world)
  const other = { branch: unit.branch, issues: [7, 9] }
  const declared = JSON.parse(world.files.get(await declarationFile(unit))!) as Record<string, unknown>
  // why: seeded, unreachable through the mod: declare_flow refuses issue 7 while a session holds it, so a second declaration of issue 7 on its branch is written by hand.
  world.files.set(await declarationFile(other), JSON.stringify({ ...declared, identity: other }))
  const paths = [await declarationFile(unit), await declarationFile(other)].sort()
  expect(await judgeDependent($, world)).toEqual(unknownSuccession(`${unit.branch} holds 2 declarations of #7: ${unit.branch} for #7, ${unit.branch} for #7, #9`, paths))
})

// contract: an unreadable member mirror refuses plan and spawn naming the file, never an empty succession judged from the branch alone
test('an unreadable mirror of the succession refuses plan and spawn naming the file, never an empty succession', async ($, on) => {
  const world = await arrangeUnit(on, ['b'])
  await handOffChat($, world)
  world.files.set(mirrorFile('sid'), '{')
  const unreadable = `the session mirror ${mirrorFile('sid')} is unreadable`
  expect(await judgeDependent($, world)).toEqual({ plan: expect.stringContaining(unreadable), spawn: { text: expect.stringContaining(unreadable), isError: true }, started: [] })
})

for (const [name, isSameBranch] of [['on a different branch', false], ['on U\'s branch after a commit', true]] as const) {
  // contract: a head session that declared another unit while keeping this unit's entry never stands for it: plan and spawn read the unit as a named unknown naming the session, both identities and the records to inspect, and plan never shows the other unit's failed handoff on its line
  test(`a head that declared another unit ${name} leaves the unit unknown, naming it and both identities`, async ($, on) => {
    const checkout = unitCheckout()
    const world = await arrangeUnit(on, ['b', 'c'], { issues: { 7: 'OPEN', 9: 'OPEN', 12: 'OPEN' },
      issueLabels: { 7: ['ready-for-agent'], 9: ['ready-for-agent'], 12: ['ready-for-agent'] } }, checkout)
    await handOffChat($, world)
    const other = isSameBranch ? unit.branch : 'other/9-work'
    const graph = checkout.graph!
    checkout.graph = withCommit(graph, 'v1', [graph.refs[unit.branch]!], other)
    if (!isSameBranch) Object.assign(checkout, { branch: other, worktrees: { '/repo': { branch: other } } })
    expect(await callModTool($, 'declare_flow', { flow: 'fix', issues: [9] })).toEqual({ text: expect.stringContaining('Flow declared'), isError: false })
    await runFlowCommand($, 'handoff')
    await world.clock.settle()
    await startSkill($, 'handoff')
    await $.turn.start({ text: handoffTurnText(world), turnId: 't' })
    await $.turn.complete({ reason: 'aborted', answer: '', durationMs: 0, isAborted: true, turnId: 't' })
    await world.clock.settle()
    expect(world.sessions.get('b')?.handoff?.state).toBe('failed')
    const named = `its head session b declares ${other} for #9, not ${unit.branch} for #7`
    const paths = ['b', 'sid'].map(mirrorFile)
    const unknown = `#7's succession is unknown: ${named}; inspect ${paths.join(', ')} and report the conflict to the user; no authoritative head was selected`
    const line = await planDependent($, world, 7, [7, 12])
    const judged = await judgeDependent($, world, [7, 12])
    expect({ line, hasFailure: line.includes('handoff failed'), judged })
      .toEqual({ line: expect.stringContaining(`unit unknown (${unknown})`), hasFailure: false, judged: unknownSuccession(named, paths) })
  })
}

for (const [name, isPresent] of [['an unreadable', true], ['a confirmed absent', false]] as const) {
  // contract: an unreadable declaration of the unit refuses plan and spawn naming its file, while a confirmed absent one leaves an empty succession judged from the branch alone
  test(`${name} declaration of the unit ${isPresent ? 'refuses plan and spawn naming its file' : 'is an empty succession judged from the branch'}`, async ($, on) => {
    const world = await arrangeUnit(on, ['b'])
    await handOffChat($, world)
    const path = await declarationFile(unit)
    // why: seeded, unreachable through the mod: the declaration is damaged or removed by hand while both mirrors still hold the unit's entry.
    if (isPresent) world.files.set(path, '{')
    else world.files.delete(path)
    const unreadable = `the declaration ${path} is unreadable`
    expect(await judgeDependent($, world)).toEqual(isPresent
      ? { plan: expect.stringContaining(unreadable), spawn: { text: expect.stringContaining(unreadable), isError: true }, started: [] }
      : { plan: expect.stringContaining('blocked by #7 (working)'), spawn: { text: expect.stringContaining('#7\'s unit is working'), isError: true }, started: [] })
  })
}

// contract: a pruned root leaves a valid path whose head supplies plan's suffix: the head's failed handoff shows on the unit's line though a predecessor's mirror is the newest, and no succession unknown is shown
test('a chain whose root mirror is gone shows its head\'s failed handoff on plan\'s line, never the newest mirror\'s', async ($, on) => {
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
  const handoff = world.sessions.get('c')?.handoff
  // why: seeded, unreachable through the mod: the root's mirror is deleted by hand, and the predecessor b's mirror is touched last.
  world.files.delete(mirrorFile('sid'))
  world.modified.set(mirrorFile('c'), 1)
  world.modified.set(mirrorFile('b'), world.clock.now() + 1000)
  const clause = handoff?.state === 'failed' ? handoff.reason.split('; ')[0] : '(c holds no failed handoff)'
  const line = await planDependent($, world, 7, [7, 12])
  expect({ line, isUnknown: line.includes('unknown') }).toEqual({ line: expect.stringContaining(` · handoff failed: ${clause}`), isUnknown: false })
})

// contract: a session holding the unit's entry of an earlier, concluded generation is outside the active lifetime, so it never makes the succession invalid: plan and spawn read no unknown once another session re-declares the unit
test('a predecessor outside the active generation never makes the succession invalid', async ($, on) => {
  const prs: Record<string, unknown>[] = []
  const checkout = unitCheckout()
  // why: a merged pull request's head must be a full commit id, so issue 7's branch ends on one.
  const tip = 'c'.repeat(40)
  checkout.graph = { commits: { ...checkout.graph!.commits, [tip]: { parents: ['m0'], files: { a: '1' } } }, refs: { ...checkout.graph!.refs, [unit.branch]: tip } }
  const world = await arrangeUnit(on, [], { prs, issues: { 7: 'OPEN', 8: 'OPEN', 12: 'OPEN' },
    issueLabels: { 7: ['ready-for-agent'], 8: ['ready-for-agent'], 12: ['ready-for-agent'] } }, checkout)
  await declareInSid($)
  // why: sid declares a second, unconcluded unit on its own branch, keeping issue 7's entry, so the sweep keeps its mirror whole after issue 7's lifetime concludes.
  const idle = 'feat/8-idle-parent'
  checkout.graph = withCommit(checkout.graph!, 'v1', [tip], idle)
  Object.assign(checkout, { branch: idle, worktrees: { '/repo': { branch: idle } } })
  const second = await callModTool($, 'declare_flow', { flow: 'fix', issues: [8] })
  prs.push(buildPullRequest({ state: 'MERGED', headRefOid: tip, headRefName: unit.branch, baseRefName: 'main' }))
  Object.assign(checkout, { branch: unit.branch, worktrees: { '/repo': { branch: unit.branch } } })
  world.chat.id = 'b'
  world.seedChat('b', createEmptySession('b'))
  const declared = await callModTool($, 'declare_flow', { flow: 'fix', issues: [7] })
  const generations = [readMirror(world, 'sid'), readMirror(world, 'b')].map(record => record?.units.find(entry => entry.identity.branch === unit.branch)?.generation)
  const line = await planDependent($, world, 7, [7, 12])
  const judged = await judgeDependent($, world, [7, 12])
  expect({ second: second.isError, declared: declared.isError, units: readMirror(world, 'sid')?.units.length, isNewGeneration: generations[0] !== generations[1],
    isLineUnknown: line.includes('unknown'), isPlanUnknown: judged.plan.includes('unknown'), isSpawnUnknown: judged.spawn.text.includes('unknown') })
    .toEqual({ second: false, declared: false, units: 2, isNewGeneration: true, isLineUnknown: false, isPlanUnknown: false, isSpawnUnknown: false })
})

// contract: the pane of a unit's successor shows a delegated command its predecessor recorded, merged from the unit's lifetime
test('a successor\'s pane shows the delegated command its predecessor recorded', async ($, on) => {
  const world = await arrangeUnit(on, ['b'], { unit: { ...fixed, skips: coveredSkips(), delegated: ['/flow skip diagnose'] } })
  await handOffChat($, world)
  await world.clock.advance(tickMs)
  expect({ chat: world.chat.id, meta: JSON.stringify(world.views.at(-1)?.meta ?? []) }).toEqual({ chat: 'b', meta: expect.stringContaining('took /flow skip diagnose') })
})
