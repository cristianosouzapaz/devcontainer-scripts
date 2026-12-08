import { expect } from 'claude-code/testing'

import { createEmptySession } from '../../hooks/domain/records'
import type { SessionRecord } from '../../hooks/domain/records'
import { handOffChat, syncIssues } from '../support/child-merge'
import { callModTool } from '../support/helpers'
import { test } from '../support/kit'
import { arrangeUnit, declareInSid, judgeDependent, mirrorFile, readLink, readMirror, unknownSuccession } from '../support/succession'
import type { World } from '../support/world'

/**
 * Writes a mirror of another session holding the unit's entries of a member's record, each linked to a session.
 * @param world - The world.
 * @param member - The member whose record is copied.
 * @param sessionId - The session the mirror is written for.
 * @param carriedFrom - The session its entries link to.
 */
function seedLinked(world: World, member: SessionRecord, sessionId: string, carriedFrom: string): void {
  world.files.set(mirrorFile(sessionId), JSON.stringify({ ...member, sessionId, handoff: undefined, handoffNotice: undefined,
    units: member.units.map(entry => ({ ...entry, carriedFrom })) }))
}

// contract: members that link to each other in a cycle beside a valid chain make the succession a named unknown naming the cycle in edge order, never the valid chain's head, and spawn starts nothing
test('a cycle beside a valid chain is a named unknown, never the chain\'s head', async ($, on) => {
  const world = await arrangeUnit(on, ['b'])
  await handOffChat($, world)
  await syncIssues($)
  const head = readMirror(world, 'b')!
  // why: seeded, unreachable through the mod: no write links two sessions to each other.
  seedLinked(world, head, 'x', 'y')
  seedLinked(world, head, 'y', 'x')
  expect(await judgeDependent($, world)).toEqual(unknownSuccession('cycle: x → y → x', ['x', 'y'].map(mirrorFile)))
})

// contract: a declaration whose session write misses its compare-and-set recomputes the head inside the retry, so the new member links to the head that landed meanwhile
test('a declaration retried after a missed write links to the head that landed meanwhile', async ($, on) => {
  const fault = { isArmed: true }
  const world: World = await arrangeUnit(on, [], {
    // why: the first write of b's declaration loses its compare-and-set to x, which joined the lifetime meanwhile, carried from sid.
    missSessionWrite: value => {
      if (!fault.isArmed || value.sessionId !== 'b' || !value.units.length) return false
      fault.isArmed = false
      seedLinked(world, readMirror(world, 'sid')!, 'x', 'sid')
      return true
    },
  })
  await declareInSid($)
  world.chat.id = 'b'
  world.seedChat('b', { ...createEmptySession('b'), gh: 'connected' })
  const declared = await callModTool($, 'declare_flow', { flow: 'fix', issues: [7] })
  expect({ declared, link: readLink(readMirror(world, 'b')), isRetried: !fault.isArmed })
    .toEqual({ declared: { text: expect.stringContaining('Flow declared'), isError: false }, link: 'x', isRetried: true })
})

// contract: two sessions appending to the same head at once both keep their links, and the succession reports the fork, never a serialization the session write does not give
test('two sessions appending to one head at once keep both links and leave the unit forked', async ($, on) => {
  const fault = { isArmed: true }
  const world: World = await arrangeUnit(on, [], {
    // why: c's own declaration lands between b's head read and b's write, both computed from sid.
    beforeSessionWrite: value => {
      if (!fault.isArmed || value.sessionId !== 'b' || !value.units.length) return
      fault.isArmed = false
      seedLinked(world, readMirror(world, 'sid')!, 'c', 'sid')
    },
  })
  await declareInSid($)
  world.chat.id = 'b'
  world.seedChat('b', { ...createEmptySession('b'), gh: 'connected' })
  const declared = await callModTool($, 'declare_flow', { flow: 'fix', issues: [7] })
  const links = { b: readLink(readMirror(world, 'b')), c: readLink(readMirror(world, 'c')) }
  expect({ declared, links, judged: await judgeDependent($, world) }).toEqual({ declared: { text: expect.stringContaining('Flow declared'), isError: false },
    links: { b: 'sid', c: 'sid' }, judged: unknownSuccession('fork: sid has 2 successors, b and c', ['b', 'c', 'sid'].map(mirrorFile)) })
})
