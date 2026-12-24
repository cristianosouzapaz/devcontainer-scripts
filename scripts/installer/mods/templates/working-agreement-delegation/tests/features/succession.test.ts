import { expect } from 'claude-code/testing'

import { createEmptyUnit } from '../../hooks/domain/records'
import type { SessionRecord } from '../../hooks/domain/records'
import { diagnosisComment, fixed } from '../support/builders'
import { become, readFlowReport, readFlowStatus, readStatusRow } from '../support/helpers'
import { test } from '../support/kit'
import { coveredSkips, withCommit } from '../support/parallel-worktrees'
import { arrangeUnit, dependentStarts, judgeDependent, mirrorFile, planDependent, unit, unitCheckout, unknownSuccession } from '../support/succession'
import { buildScope, declarationFile, markSpawned, scopeFile } from '../support/world'
import type { World } from '../support/world'

/** Issue 7's cache as a sync after the approval leaves it, without which its unit reads as working. */
const approved = { 7: { title: 'x', labels: ['ready-for-agent'], comments: [diagnosisComment] } }

/**
 * Seeds a session's mirror that declares issue 7's unit and holds its evidence, linked to the session it continues, with the cache from
 * before the approval.
 * @param world - The world, in chat `sid`.
 * @param id - The session.
 * @param link - The session its entry continues; none for a root.
 * @param changes - Record fields that replace the seeded ones.
 */
function seedMember(world: World, id: string, link?: string, changes: Partial<SessionRecord> = {}): void {
  const record = world.sessions.get('sid')!
  world.files.set(mirrorFile(id), JSON.stringify({ ...record, sessionId: id, units: record.units.map(entry => ({ ...entry, ...link === undefined ? {} : { carriedFrom: link } })), ...changes }))
}

// contract: a dependent's plan and spawn use the state of the head of its blocker's succession, so a predecessor's cache that lacks the approval never holds the dependent back
test('plan and spawn judge a unit handed off twice by its head, whose cache holds the approval, and start its dependent', async ($, on) => {
  const world = await arrangeUnit(on, [])
  seedMember(world, 'sid')
  seedMember(world, 'b', 'sid')
  seedMember(world, 'c', 'b', { info: approved })
  expect(await judgeDependent($, world)).toEqual(dependentStarts)
})

// contract: a chain whose root has no mirror any more is still judged by its head for plan and spawn, which start the dependent
test('plan and spawn judge a chain whose root mirror is gone by its head, and start its dependent', async ($, on) => {
  const world = await arrangeUnit(on, [])
  seedMember(world, 'b', 'sid')
  seedMember(world, 'c', 'b', { info: approved })
  expect(await judgeDependent($, world)).toEqual(dependentStarts)
})

// contract: an invalid succession is a named unknown in plan and spawn, the core's reason with the records to inspect, and spawn starts nothing though either successor alone would read as finished
test('plan and spawn name a forked succession as unknown, with the session and both successors, and start nothing', async ($, on) => {
  const world = await arrangeUnit(on, [])
  seedMember(world, 'sid')
  seedMember(world, 'b', 'sid', { info: approved })
  seedMember(world, 'c', 'sid', { info: approved })
  expect(await judgeDependent($, world)).toEqual(unknownSuccession('fork: sid has 2 successors, b and c', ['b', 'c', 'sid'].map(mirrorFile)))
})

// contract: two declarations on the unit's branch whose issues both include the issue leave the branch resolved and the unit a named unknown in plan and spawn, naming each identity and its declaration file, and spawn starts nothing
test('plan and spawn name two declarations of the issue on its branch as unknown, with both identities and files, and start nothing', async ($, on) => {
  const world = await arrangeUnit(on, [])
  seedMember(world, 'sid')
  seedMember(world, 'b', 'sid', { info: approved })
  const other = { branch: unit.branch, issues: [7, 9] }
  world.files.set(await declarationFile(other), JSON.stringify({ v: 1, identity: other, flow: 'fix' }))
  const paths = [await declarationFile(unit), await declarationFile(other)].sort()
  expect(await judgeDependent($, world)).toEqual(unknownSuccession(`${unit.branch} holds 2 declarations of #7: ${unit.branch} for #7, ${unit.branch} for #7, #9`, paths))
})

// contract: an unreadable member mirror refuses plan and spawn naming the file, never an empty succession judged from the branch alone, and spawn starts nothing
test('plan and spawn refuse on an unreadable mirror of the succession, naming the file, and start nothing', async ($, on) => {
  const world = await arrangeUnit(on, [])
  seedMember(world, 'b', 'sid', { info: approved })
  world.files.set(mirrorFile('sid'), '{')
  const unreadable = `the session mirror ${mirrorFile('sid')} is unreadable`
  expect(await judgeDependent($, world)).toEqual({ plan: expect.stringContaining(unreadable), spawn: { text: expect.stringContaining(unreadable), isError: true }, started: [] })
})

for (const [name, isSameBranch] of [['on a different branch', false], ['on U\'s branch after a commit', true]] as const) {
  // contract: a head session that declared another unit while keeping this unit's entry never stands for it: plan and spawn read the unit as a named unknown, plan never shows the other unit's failed handoff on its line, and spawn starts nothing
  test(`plan and spawn name a head that declared another unit ${name} as unknown, never showing its failed handoff, and start nothing`, async ($, on) => {
    const checkout = unitCheckout()
    const world = await arrangeUnit(on, [], { issues: { 7: 'OPEN', 9: 'OPEN', 12: 'OPEN' },
      issueLabels: { 7: ['ready-for-agent'], 9: ['ready-for-agent'], 12: ['ready-for-agent'] } }, checkout)
    const other = { branch: isSameBranch ? unit.branch : 'other/9-work', issues: [9] }
    const graph = checkout.graph!
    checkout.graph = withCommit(graph, 'v1', [graph.refs[unit.branch]!], other.branch)
    if (!isSameBranch) Object.assign(checkout, { branch: other.branch, worktrees: { '/repo': { branch: other.branch } } })
    world.files.set(await declarationFile(other), JSON.stringify({ v: 1, identity: other, flow: 'fix' }))
    seedMember(world, 'sid')
    seedMember(world, 'b', 'sid', { unit: other, info: approved, handoff: { state: 'failed', reason: 'turn interrupted' },
      units: [...world.sessions.get('sid')!.units.map(entry => ({ ...entry, carriedFrom: 'sid' })), { ...createEmptyUnit(), identity: other, base: 'v1' }] })
    const named = `its head session b declares ${other.branch} for #9, not ${unit.branch} for #7`
    const paths = ['b', 'sid'].map(mirrorFile)
    const unknown = `#7's succession is unknown: ${named}; inspect ${paths.join(', ')} and report the conflict to the user; no authoritative head was selected`
    const line = await planDependent($, world, 7, [7, 12])
    const judged = await judgeDependent($, world, [7, 12])
    expect({ line, hasFailure: line.includes('handoff failed'), judged })
      .toEqual({ line: expect.stringContaining(`unit unknown (${unknown})`), hasFailure: false, judged: unknownSuccession(named, paths) })
  })
}

for (const [name, isPresent] of [['an unreadable', true], ['a confirmed absent', false]] as const) {
  // contract: an unreadable declaration of the unit refuses plan and spawn naming its file, while a confirmed absent one leaves the unit judged working from its branch alone, whatever its sessions' mirrors hold, and spawn starts nothing in either case
  test(`plan and spawn ${isPresent ? 'refuse on' : 'read as working a unit with'} ${name} declaration${isPresent ? ' of the unit, naming its file' : ', judged from its branch'}`, async ($, on) => {
    const world = await arrangeUnit(on, [])
    seedMember(world, 'sid')
    seedMember(world, 'b', 'sid', { info: approved })
    const path = await declarationFile(unit)
    if (isPresent) world.files.set(path, '{')
    else world.files.delete(path)
    const unreadable = `the declaration ${path} is unreadable`
    expect(await judgeDependent($, world)).toEqual(isPresent
      ? { plan: expect.stringContaining(unreadable), spawn: { text: expect.stringContaining(unreadable), isError: true }, started: [] }
      : { plan: expect.stringContaining('blocked by #7 (working)'), spawn: { text: expect.stringContaining('#7\'s unit is working'), isError: true }, started: [] })
  })
}

// contract: the head of the succession supplies the suffix of plan's line: its failed handoff's first clause ends the unit's line though a predecessor's mirror is the newest, and no succession unknown is shown for a root with no mirror
test('plan\'s line of a chain whose root mirror is gone ends in its head\'s failed handoff, never the newest mirror\'s', async ($, on) => {
  const world = await arrangeUnit(on, [])
  seedMember(world, 'b', 'sid')
  seedMember(world, 'c', 'b', { info: approved, handoff: { state: 'failed', reason: 'turn interrupted; trail: the turn started' } })
  world.modified.set(mirrorFile('c'), 1)
  world.modified.set(mirrorFile('b'), world.clock.now() + 1000)
  const line = await planDependent($, world, 7, [7, 12])
  expect(line).toEndWith(' · handoff failed: turn interrupted')
  expect(line).not.toContain('unknown')
})

// contract: a session that holds the unit's entry of an earlier generation is outside the active lifetime, so plan and spawn judge the unit by the session that re-declared it and start its dependent, reading no unknown
test('a predecessor outside the active generation never holds a dependent back', async ($, on) => {
  const world = await arrangeUnit(on, [])
  const idle = { branch: '8-idle-parent', issues: [8] }
  const inGeneration = (generation: string): SessionRecord['units'] => world.sessions.get('sid')!.units.map(entry => ({ ...entry, generation }))
  seedMember(world, 'sid', undefined, { unit: idle, units: [...inGeneration('first'), { ...createEmptyUnit(), identity: idle }] })
  seedMember(world, 'b', undefined, { units: inGeneration('second'), info: approved })
  world.files.set(await declarationFile(unit), JSON.stringify({ v: 1, identity: unit, flow: 'fix', generation: 'second' }))
  const line = await planDependent($, world, 7, [7, 12])
  expect({ line, isUnknown: line.includes('unknown') }).toEqual({ line: expect.stringContaining(' · unit finished · '), isUnknown: false })
  expect(await judgeDependent($, world, [7, 12])).toEqual(dependentStarts)
})

// contract: the report of a unit's successor shows a delegated command its predecessor recorded, merged from the unit's lifetime, while the core's /flow status shows no delegation row
test('a successor\'s report shows the delegated command its predecessor recorded', async ($, on) => {
  const world = await arrangeUnit(on, [], { unit: { ...fixed, skips: coveredSkips(), steps: ['/flow skip diagnose'] } })
  world.files.set(scopeFile('coord'), buildScope('coord', [7]))
  markSpawned(world, [7], 'b')
  seedMember(world, 'sid')
  // why: a carry-over gives the successor its link and none of the evidence, so the command can come from the predecessor alone.
  world.seedChat('b', { ...world.sessions.get('sid')!, sessionId: 'b', units: [{ ...createEmptyUnit(), identity: unit, carriedFrom: 'sid' }] })
  become(world, 'b')
  expect({ report: readStatusRow(await readFlowReport($), 'Delegation'), status: readStatusRow(await readFlowStatus($), 'Delegation') })
    .toEqual({ report: 'Delegation  on · took /flow skip diagnose', status: '' })
})
