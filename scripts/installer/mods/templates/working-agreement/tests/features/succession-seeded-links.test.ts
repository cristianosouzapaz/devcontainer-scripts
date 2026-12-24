import { expect } from 'claude-code/testing'

import { createEmptySession } from '../../hooks/domain/records'
import type { SessionRecord } from '../../hooks/domain/records'
import type { UnitBranch, WorkingAgreementFlow } from '../../types'
import { become, handOffChat, syncIssues, callModTool } from '../support/helpers'
import { test } from '../support/kit'
import { arrangeUnit, declareInSid, mirrorFile, readLink, readMirror, unit } from '../support/succession'
import { createTestPort } from '../support/world'
import type { World } from '../support/world'

/** Issue 7's unit branch as a caller of the issue form resolves one no spawn record names. */
const resolved: UnitBranch = { kind: 'found', value: { branch: unit.branch, session: null, isSpawned: false, how: 'declared' } }

/**
 * Asks op 1 for issue 7's succession from a chat outside the unit, as a coordinator's plan does.
 * @param world - The world, whose chat moves to that one.
 * @returns The succession, as op 1 answers it.
 */
async function askSuccession(world: World): Promise<WorkingAgreementFlow['unit.succession']> {
  become(world, 'coord')
  return (await createTestPort(world).readFlow({ form: 'issue', issue: 7, resolved, fields: ['unit.succession'] }))['unit.succession']
}

/**
 * Builds what op 1 answers for an invalid succession: the reason with the records to inspect.
 * @param named - What makes the succession unknown.
 * @param paths - The records the reason names for inspection, in order.
 * @returns The succession, for toMatchObject.
 */
function invalidSuccession(named: string, paths: string[]): Record<string, unknown> {
  return { kind: 'found', value: { kind: 'invalid', reason: `${named}; inspect ${paths.join(', ')} and report the conflict to the user; no authoritative head was selected` } }
}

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

// contract: members that link to each other in a cycle beside a valid chain make op 1 answer the succession invalid, naming the cycle in edge order with its records, never valid with the chain's head
test('op 1 answers a cycle beside a valid chain as invalid, never with the chain\'s head', async ($, on) => {
  const world = await arrangeUnit(on, ['b'])
  await handOffChat($, world)
  await syncIssues($)
  const head = readMirror(world, 'b')!
  // why: seeded, unreachable through the mod: no write links two sessions to each other.
  seedLinked(world, head, 'x', 'y')
  seedLinked(world, head, 'y', 'x')
  expect(await askSuccession(world)).toMatchObject(invalidSuccession('cycle: x → y → x', ['x', 'y'].map(mirrorFile)))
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

// contract: two sessions appending to the same head at once both keep their links, and op 1 answers the fork, never a serialization the session write does not give
test('two sessions appending to one head at once keep both links, and op 1 answers the fork', async ($, on) => {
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
  expect({ declared, links }).toEqual({ declared: { text: expect.stringContaining('Flow declared'), isError: false }, links: { b: 'sid', c: 'sid' } })
  expect(await askSuccession(world)).toMatchObject(invalidSuccession('fork: sid has 2 successors, b and c', ['b', 'c', 'sid'].map(mirrorFile)))
})
