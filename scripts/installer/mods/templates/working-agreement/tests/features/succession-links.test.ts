import { expect } from 'claude-code/testing'

import { createEmptySession } from '../../hooks/domain/records'
import type { SessionRecord } from '../../hooks/domain/records'
import { handOffChat, syncIssues } from '../support/child-merge'
import { callModTool } from '../support/helpers'
import { test } from '../support/kit'
import { seedUnit, withCommit } from '../support/parallel-worktrees'
import { arrangeUnit, declareInSid, dependentStarts, judgeDependent, readLink, readMirror, unit, unitCheckout } from '../support/succession'

// contract: a handoff's carry-over writes the continuation's entry of the unit with carriedFrom naming the source session in the same write as that lifetime entry, never in a later one
test('a handoff records its source session in the continuation\'s first write', async ($, on) => {
  const writes: SessionRecord[] = []
  const world = await arrangeUnit(on, ['next'], { beforeSessionWrite: value => { if (value.sessionId === 'next') writes.push(value) } })
  await handOffChat($, world)
  // why: the cleared chat writes its own empty record before the carry-over replaces it.
  const carried = writes.slice(writes.findIndex(write => write.units.length > 0))
  expect(carried[0]?.units.map(entry => entry.identity)).toEqual([unit])
  expect(carried.map(record => readLink(record))).toEqual(carried.map(() => 'sid'))
  expect(readLink(readMirror(world, 'next'))).toBe('sid')
})

// contract: a plain re-declaration of a unit in a new session records the head it continues as carriedFrom, so the unit is judged by the new session, never reads two roots, and a dependent's spawn starts on its state
test('a unit re-declared in a new session without a handoff continues from the session that held it', async ($, on) => {
  const world = await arrangeUnit(on, [])
  await declareInSid($)
  world.chat.id = 'b'
  world.seedChat('b', { ...createEmptySession('b'), gh: 'connected' })
  expect(await callModTool($, 'declare_flow', { flow: 'fix', issues: [7] })).toEqual({ text: expect.stringContaining('Flow declared'), isError: false })
  await syncIssues($)
  const link = readLink(readMirror(world, 'b'))
  expect({ link, judged: await judgeDependent($, world) }).toEqual({ link: 'sid', judged: dependentStarts })
})

// contract: a resumed root that declares its unit again keeps its entry's link exactly, absent included, so it never links to its own successor and the succession stays one path
test('a resumed root re-declaring its unit keeps no link, so its successor stays the head', async ($, on) => {
  const world = await arrangeUnit(on, ['b'])
  await handOffChat($, world)
  await syncIssues($)
  world.chat.id = 'sid'
  const declared = await callModTool($, 'declare_flow', { flow: 'fix', issues: [7] })
  const links = { sid: readLink(readMirror(world, 'sid')), b: readLink(readMirror(world, 'b')) }
  expect({ declared, links, judged: await judgeDependent($, world) })
    .toEqual({ declared: { text: expect.stringContaining('Flow declared'), isError: false }, links: { sid: undefined, b: 'sid' }, judged: dependentStarts })
})

// contract: a session joining a second unit's lifetime links that entry to the second unit's head, and keeps its first unit's entry linked to that unit's own predecessor
test('a session holding two lifetimes keeps one link per lifetime entry', async ($, on) => {
  const checkout = unitCheckout()
  const world = await arrangeUnit(on, ['b'], { issues: { 7: 'OPEN', 9: 'OPEN', 12: 'OPEN' },
    issueLabels: { 7: ['ready-for-agent'], 9: ['ready-for-agent'], 12: ['ready-for-agent'] } }, checkout)
  await handOffChat($, world)
  const other = { branch: 'other/9-work', issues: [9] }
  const graph = checkout.graph!
  checkout.graph = withCommit(graph, 'v1', [graph.refs[unit.branch]!], other.branch)
  Object.assign(checkout, { branch: other.branch, worktrees: { '/repo': { branch: other.branch } } })
  // why: another session already holds issue 9's lifetime, so b joins it as a new member.
  await seedUnit(world, 'x', other, {}, 'fix')
  expect(await callModTool($, 'declare_flow', { flow: 'fix', issues: [9] })).toEqual({ text: expect.stringContaining('Flow declared'), isError: false })
  const mirror = readMirror(world, 'b')
  expect({ seven: readLink(mirror), nine: readLink(mirror, other) }).toEqual({ seven: 'sid', nine: 'x' })
})
