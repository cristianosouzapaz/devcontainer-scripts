import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { createEmptySession } from '../../hooks/domain/records'
import { buildPullRequest, diagnosed, diagnosisComment, fixed } from '../support/builders'
import { handOffChat, syncIssues } from '../support/child-merge'
import { conformanceGraph } from '../support/graph-fixture'
import { callModTool, holdSpawnLock, releaseSpawnLock, startSession } from '../support/helpers'
import { test } from '../support/kit'
import { coveredSkips } from '../support/parallel-worktrees'
import { buildScope, createWorld, markSpawned, records, scopeFile, seedDelegation } from '../support/world'
import type { Options, World } from '../support/world'

/** The coordinator chat that plans issue 1. */
const coordinator = 'coord'

/** Issue 1's spawn record. */
const spawnFile = `${records}/spawn/1.json`

/**
 * Builds issue 1's Fix unit at Code in chat `sid` on `feat`, whose `/clear`s move to the next chat id, and whose spawn record's rename fails
 * in the chats named, so a handoff into one of them fails its rebind and leaves the record as it was.
 * @param on - The hook registrar.
 * @param ids - The chat id each `/clear` moves to, in order.
 * @param failing - The chats whose rebind rename fails.
 * @param options - World options laid over the unit's.
 * @returns The world, in chat `sid`.
 */
function arrangeUnit(on: Parameters<typeof createWorld>[0], ids: string[], failing: string[], options: Options = {}): World {
  const queue = [...ids]
  // why: this probe precedes the world, whose command handler ends the chain.
  on('command.run', { command: 'clear' }, (_$, event, next) => { world.chat.id = queue.shift() ?? world.chat.id; return next(event) })
  const world = createWorld(on, { branch: 'feat', graph: structuredClone(conformanceGraph) }, {
    session: { flow: 'fix', issues: [1], info: { 1: { title: 'x', labels: ['ready-for-agent'], comments: [] } } }, unit: diagnosed, issueLabels: { 1: ['ready-for-agent'] }, issues: { 1: 'OPEN' }, comments: { 1: [diagnosisComment] },
    renameFails: target => target === spawnFile && failing.includes(world.chat.id), ...options,
  })
  return world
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
  const handoff = world.sessions.get(sessionId)?.handoff
  if (handoff?.state !== 'failed') throw new Error(`${sessionId} holds no failed handoff`)
  return handoff.reason.split('; ')[1] ?? handoff.reason
}

/**
 * Writes a mirror of a session outside the unit's lifetime: it names issue 1, holds no entry of it, and holds a failed handoff copied from another session.
 * @param world - The world.
 * @param sessionId - The outside session.
 * @param source - The session whose failed handoff it holds.
 */
function seedOutside(world: World, sessionId: string, source: string): void {
  const record = world.sessions.get(source)!
  world.files.set(`${records}/s/${sessionId}.json`, JSON.stringify({ ...record, sessionId, units: [] }))
}

// contract: plan's failed-handoff clause for a spawned unit comes from its succession's head, so a predecessor resumed by hand, its mirror the newest, never hides the head's failed rebind
test('a failed rebind in the head stays on plan\'s line though the spawn anchor\'s mirror is the newest', async ($, on) => {
  const world = arrangeUnit(on, ['c'], ['c'])
  seedDelegation(world, coordinator, [1])
  await handOffChat($, world)
  expect(JSON.parse(world.files.get(spawnFile)!)).toMatchObject({ sessionId: 'sid' })
  world.modified.set(`${records}/s/c.json`, 1)
  world.modified.set(`${records}/s/sid.json`, world.clock.now() + 1000)
  expect(await planUnit($, world)).toMatch(new RegExp(` · handoff failed: ${escape(readFailedClause(world, 'c'))}$`))
})

// contract: a spawned unit whose succession lost an intermediate mirror shows the disconnected succession on plan's line in place of the head's clause, its state still judged from its spawn record's session, and a failure outside its lifetime is still added
test('a deleted intermediate mirror shows a disconnected succession on plan\'s line, never a clean one, beside an outside failure', async ($, on) => {
  const world = arrangeUnit(on, ['b', 'c'], ['b', 'c'])
  seedDelegation(world, coordinator, [1])
  await handOffChat($, world)
  await handOffChat($, world)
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

// contract: with its spawn anchor in the middle of its succession, a unit's plan line shows the head's failed rebind while its state is judged from the anchor, never from the root or the head
test('a chain whose spawn anchor is in the middle shows the head\'s failure, its state judged from the anchor', async ($, on) => {
  const served: NonNullable<Options['comments']> = { 1: [diagnosisComment] }
  // why: the root's cache never holds the approval, the anchor's holds it and the head's lost it, so only the anchor's state is finished.
  const world = arrangeUnit(on, ['a', 'c'], ['c'], { unit: { ...fixed, skips: coveredSkips() }, comments: served })
  await handOffChat($, world)
  await syncIssues($)
  seedDelegation(world, coordinator, [1], { spawned: [] })
  markSpawned(world, [1], 'a')
  await handOffChat($, world)
  served[1] = []
  await syncIssues($)
  expect(JSON.parse(world.files.get(spawnFile)!)).toMatchObject({ sessionId: 'a' })
  const line = await planUnit($, world)
  expect({ line, isUnknown: /(unit|succession) unknown/.test(line) }).toEqual({
    line: expect.stringMatching(new RegExp(`^#1 .* · unit finished · .* · handoff failed: ${escape(readFailedClause(world, 'c'))}$`)), isUnknown: false })
})

// contract: a session that names the unit but holds no entry of its lifetime is outside it: its failed handoff is added to plan's line named by session, in session-id order, its pending carry adds nothing, and it never judges the unit
test('a failed handoff outside the unit\'s lifetime is named by session on plan\'s line, and adds nothing while pending', async ($, on) => {
  const world = arrangeUnit(on, ['next'], ['next'], { unit: { ...diagnosed, base: 'm1', baseBranch: 'main' },
    prs: [buildPullRequest({ state: 'MERGED', headRefOid: 'f2', headRefName: 'feat' })] })
  seedDelegation(world, coordinator, [1])
  await world.ready
  // why: the startup sweep removes the session's own concluded entry and leaves its unit named.
  await startSession($)
  expect(world.sessions.get('sid')?.units).toEqual([])
  holdSpawnLock(world)
  await handOffChat($, world)
  expect(world.sessions.get('next')?.units).toEqual([])
  expect(await planUnit($, world)).not.toContain('handoff failed')
  releaseSpawnLock(world)
  await world.clock.settle()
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
