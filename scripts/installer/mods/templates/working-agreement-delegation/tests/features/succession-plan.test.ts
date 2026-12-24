import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { createEmptySession } from '../../hooks/domain/records'
import type { SessionRecord } from '../../hooks/domain/records'
import type { HandoffNotice, IssueComment } from '../../types'
import { buildPullRequest, diagnosed, diagnosisComment, fixed } from '../support/builders'
import { writeMirror } from '../support/child-merge-handoff'
import { conformanceGraph } from '../support/graph-fixture'
import { callModTool, inside } from '../support/helpers'
import { test } from '../support/kit'
import { coveredSkips } from '../support/parallel-worktrees'
import { buildScope, createWorld, markSpawned, records, scopeFile, seedDelegation } from '../support/world'
import type { Options, World } from '../support/world'

/** The coordinator chat that plans issue 1. */
const coordinator = 'coord'

/** The session of issue 1's Fix unit. */
const unitSession = { flow: 'fix', issues: [1], info: { 1: { title: 'x', labels: ['ready-for-agent'], comments: [] } } }

/** Issue 1's spawn record. */
const spawnFile = `${records}/spawn/1.json`

/**
 * Builds issue 1's Fix unit at Code in chat `sid` on `feat`, inside herdr.
 * @param on - The hook registrar.
 * @param options - World options laid over the unit's.
 * @returns The world, in chat `sid`.
 */
async function arrangeUnit(on: Parameters<typeof createWorld>[0], options: Options = {}): Promise<World> {
  const world = createWorld(on, { branch: 'feat', graph: structuredClone(conformanceGraph) }, {
    session: unitSession, unit: diagnosed, issueLabels: { 1: ['ready-for-agent'] }, issues: { 1: 'OPEN' }, comments: { 1: [diagnosisComment] },
    herdrEnv: inside, ...options,
  })
  await world.ready
  return world
}

/**
 * Leaves the unit as a handoff from the world's chat to a new one leaves it: the chat's mirror as its record stands, and the new chat's
 * record and mirror holding the carried lifetime alone, or no entry when the chat holds none; the world moves to the new chat.
 * @param world - The world.
 * @param to - The new chat's id.
 * @param comments - The comments of issue 1 the new chat caches.
 */
function seedHandoff(world: World, to: string, comments: IssueComment[] = []): void {
  const own = world.sessions.get(world.chat.id)!
  const next: SessionRecord = { ...own, sessionId: to, info: { 1: { ...own.info[1]!, comments } },
    units: own.units.map(({ identity }) => ({ identity, skills: [], verifyRuns: [], runs: [], carriedFrom: own.sessionId })) }
  writeMirror(world, own)
  world.seedChat(to, next)
  writeMirror(world, next)
  world.chat.id = to
}

/**
 * Moves the world to the coordinator chat, whose scope delegates issue 1, and reads issue 1's line of its plan.
 * @param $ - The engine.
 * @param world - The world.
 * @returns The plan's line for issue 1, or the whole plan when it has none.
 */
async function planUnit($: Engine, world: World): Promise<string> {
  const back = world.chat.id
  world.chat.id = coordinator
  if (!world.sessions.has(coordinator)) world.seedChat(coordinator, { ...createEmptySession(coordinator), role: 'coordinator' })
  world.files.set(scopeFile(coordinator), buildScope(coordinator, [1]))
  const plan = await callModTool($, 'plan')
  world.chat.id = back
  return plan.text.split('\n').find(line => line.startsWith('#1 ')) ?? plan.text
}

/**
 * Reads the clause of a session's failed handoff that plan shows: the one after what the carry-over did.
 * @param world - The world.
 * @param sessionId - The session holding the failed row.
 * @returns The clause.
 */
function readFailedClause(world: World, sessionId: string): string {
  const handoff = readMirror(world, sessionId).handoff
  if (handoff?.state !== 'failed') throw new Error(`${sessionId} holds no failed handoff`)
  return handoff.reason.split('; ')[1] ?? handoff.reason
}

/**
 * Reads a session's mirror, as plan reads it.
 * @param world - The world.
 * @param sessionId - The session.
 * @returns The record.
 */
function readMirror(world: World, sessionId: string): SessionRecord {
  return JSON.parse(world.files.get(`${records}/s/${sessionId}.json`) ?? '{}') as SessionRecord
}

/**
 * Writes a failed handoff into a session's mirror, as a carry-over that failed leaves it.
 * @param world - The world.
 * @param sessionId - The session.
 * @param handoffNotice - The carry-over's notice while it is still under way, none once it ended.
 */
function seedFailedHandoff(world: World, sessionId: string, handoffNotice?: HandoffNotice): void {
  const reason = `cleared and carried #1; the carry-over failed in ${sessionId}`
  world.files.set(`${records}/s/${sessionId}.json`, JSON.stringify({ ...readMirror(world, sessionId), handoff: { state: 'failed', reason }, handoffNotice }))
}

/**
 * Writes a mirror of a session outside the unit's lifetime: it names issue 1, holds no entry of it, and holds a failed handoff copied from another session.
 * @param world - The world.
 * @param sessionId - The outside session.
 * @param source - The session whose failed handoff it holds.
 */
function seedOutside(world: World, sessionId: string, source: string): void {
  const record = readMirror(world, source)
  world.files.set(`${records}/s/${sessionId}.json`, JSON.stringify({ ...record, sessionId, units: [] }))
}

// contract: plan's failed-handoff clause for a spawned unit comes from its succession's head, so a predecessor resumed by hand, its mirror the newest, never hides the head's failed handoff
test('a failed handoff in the head stays on plan\'s line though the spawn anchor\'s mirror is the newest', async ($, on) => {
  const world = await arrangeUnit(on)
  // why: the spawn record stays on the anchor, as one no rebind reached, and the head holds a failed handoff.
  seedDelegation(world, coordinator, [1])
  seedHandoff(world, 'c')
  seedFailedHandoff(world, 'c')
  world.modified.set(`${records}/s/c.json`, 1)
  world.modified.set(`${records}/s/sid.json`, world.clock.now() + 1000)
  expect(await planUnit($, world)).toMatch(new RegExp(` · handoff failed: ${escape(readFailedClause(world, 'c'))}$`))
})

// contract: a spawned unit whose succession lost an intermediate mirror shows the disconnected succession on plan's line in place of the head's clause, its state still judged from its spawn record's session, and a failure outside its lifetime is still added
test('a deleted intermediate mirror shows a disconnected succession on plan\'s line, never a clean one, beside an outside failure', async ($, on) => {
  const world = await arrangeUnit(on)
  // why: the spawn record stays on the anchor, as one no rebind reached, and the head holds a failed handoff.
  seedDelegation(world, coordinator, [1])
  seedHandoff(world, 'b')
  seedHandoff(world, 'c')
  seedFailedHandoff(world, 'c')
  // why: seeded, unreachable through the mod: an intermediate mirror of a live chain is deleted by hand.
  world.files.delete(`${records}/s/b.json`)
  // why: seeded: a session the sweep emptied of issue 1's entry, as R11's is, holding a failed handoff of its own.
  seedOutside(world, 'z', 'c')
  const line = await planUnit($, world)
  const disconnected = ' · succession unknown (disconnected: 2 roots, c (its link names b, which has no mirror) and sid (no link); '
    + `inspect ${records}/s/c.json, ${records}/s/sid.json and report the conflict to the user; no authoritative head was selected)`
  const outside = ` · handoff failed in z, outside #1's lifetime: ${readFailedClause(world, 'c')}`
  expect({ line, hasHeadClause: line.includes(' · handoff failed: '), isUnknown: /unit unknown/.test(line) })
    .toEqual({ line: expect.stringContaining(`${disconnected}${outside}`), hasHeadClause: false, isUnknown: false })
})

// contract: with its spawn anchor in the middle of its succession, a unit's plan line shows the head's failed handoff while its state is judged from the anchor, never from the root or the head
test('a chain whose spawn anchor is in the middle shows the head\'s failure, its state judged from the anchor', async ($, on) => {
  // why: the root's cache never holds the approval, the anchor's holds it and the head's lost it, so only the anchor's state is finished.
  const world = await arrangeUnit(on, { unit: { ...fixed, skips: coveredSkips() } })
  seedHandoff(world, 'a', [diagnosisComment])
  // why: the spawn record stays on the anchor, as one no rebind reached, and the head holds a failed handoff.
  seedDelegation(world, coordinator, [1], { spawned: [] })
  markSpawned(world, [1], 'a')
  seedHandoff(world, 'c')
  seedFailedHandoff(world, 'c')
  expect(JSON.parse(world.files.get(spawnFile)!)).toMatchObject({ sessionId: 'a' })
  const line = await planUnit($, world)
  expect({ line, isUnknown: /(unit|succession) unknown/.test(line) }).toEqual({
    line: expect.stringMatching(new RegExp(`^#1 .* · unit finished · .* · handoff failed: ${escape(readFailedClause(world, 'c'))}$`)), isUnknown: false })
})

// contract: a session that names the unit but holds no entry of its lifetime is outside it: its failed handoff is added to plan's line named by session, in session-id order, and it never judges the unit
test('a failed handoff outside the unit\'s lifetime is named by session on plan\'s line, and adds nothing while pending', async ($, on) => {
  // why: as the core's startup sweep leaves a session whose unit concluded: its own entry removed, its unit still named.
  const world = await arrangeUnit(on, { session: { ...unitSession, units: [] }, prs: [buildPullRequest({ state: 'MERGED', headRefOid: 'f2', headRefName: 'feat' })] })
  seedDelegation(world, coordinator, [1])
  seedHandoff(world, 'next')
  seedFailedHandoff(world, 'next', { kind: 'pending', key: 'k', document: '/tmp/handoff.md', isAutomatic: false })
  expect(await planUnit($, world)).not.toContain('handoff failed')
  seedFailedHandoff(world, 'next')
  world.modified.set(`${records}/s/next.json`, 1)
  world.modified.set(`${records}/s/sid.json`, world.clock.now() + 1000)
  // why: seeded: a second session the sweep emptied of issue 1's entry, whose id sorts before next's.
  seedOutside(world, 'early', 'next')
  const clause = readFailedClause(world, 'next')
  expect(await planUnit($, world)).toContain(` · handoff failed in early, outside #1's lifetime: ${clause} · handoff failed in next, outside #1's lifetime: ${clause}`)
})

/**
 * Escapes a text for a regular expression.
 * @param text - The text.
 * @returns The pattern matching it literally.
 */
function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
