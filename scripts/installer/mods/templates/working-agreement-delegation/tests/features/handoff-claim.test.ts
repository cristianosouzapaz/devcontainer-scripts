import { expect } from 'claude-code/testing'

import type { EnginePort } from '../../hooks/core/engine-port'
import { createFeaturePort } from '../../.claude-plugin/types/working-agreement/hooks/core/feature-port'
import { rebindCarried } from '../../hooks/core/rebind'
import { stampHost } from '../../.claude-plugin/types/working-agreement/hooks/core/host'
import { handoffResumeLead, startHandoff } from '../../.claude-plugin/types/working-agreement/hooks/features/handoff'
import { composeClearContext } from '../../hooks/handlers/delegation-session'
import { arrangeUnit } from '../support/auto-handoff'
import { buildSavedSession } from '../support/builders'
import { completeTurnDirect, startTurnDirect, stopDirect, writeHandoffDocument } from '../support/auto-handoff-run'
import { callModTool, failRootRead } from '../support/helpers'
import { test } from '../support/kit'
import { become, mailBox, readBox } from '../support/mail'
import { createModuleHarness, newProcess, nextTurnId, reloadModule } from '../support/reload'
import type { ModuleHarness } from '../support/reload'
import { createSpawnWorld, readSpawnRecord } from '../support/spawn'
import { coordinatorHost, createTestPort, createWorld, handoffTurnText, markSpawned, records, root } from '../support/world'
import type { World } from '../support/world'
import type { ProcessHost } from '../../types'

/** The document a /handoff turn writes in these tests. */
const documentPath = '/tmp/handoff.md'

/** The spawn record of the unit's issue. */
const spawnFile = `${records}/spawn/1.json`

/** The instructions a unit is spawned with in these tests. */
const instructions = 'ask before a suite run:\n  verify waits for my go'

/**
 * Builds the continuation prompt for a document.
 * @param path - The document.
 * @returns The prompt.
 */
const continuationFor = (path: string): string => `${handoffResumeLead}${path}. Read it first, then follow its suggested skills.`

/**
 * Reads the coordinator mail whose body carries a text.
 * @param world - The world.
 * @param text - The text.
 * @returns The bodies.
 */
const noticesWith = (world: World, text: string): string[] =>
  readBox(world, mailBox('coordinator-coord'), 'new').map(mail => mail.body).filter(body => body.includes(text))

/**
 * Lists the continuation prompts the engine was asked to submit.
 * @param world - The world.
 * @returns The prompts.
 */
const continuations = (world: World): string[] => world.prompts.filter(text => text.startsWith(handoffResumeLead))

/**
 * Counts the /clear calls the engine was asked for.
 * @param world - The world.
 * @returns The count.
 */
const clears = (world: World): number => world.commands.filter(command => command === 'clear').length

/**
 * Reads the session the unit's spawn record names.
 * @param world - The world.
 * @returns The session id, empty when none.
 */
const spawnedSession = (world: World): string => (JSON.parse(world.files.get(spawnFile) ?? '{}') as { sessionId?: string }).sessionId ?? ''

/**
 * Copies the spawn record a coordinator's world wrote for issue 1 into the unit's world, keeping the session, its predecessors and the mail epoch the unit's world records.
 * @param from - The coordinator's world.
 * @param to - The unit's world.
 */
function shareSpawnRecord(from: World, to: World): void {
  const { sessionId, predecessors, mailEpoch } = JSON.parse(to.files.get(spawnFile) ?? '{}') as Record<string, unknown>
  // why: the coordinator and its unit share the records directory under the git common dir; each test world holds its own copy of it.
  to.files.set(spawnFile, JSON.stringify({ ...readSpawnRecord(from, 1), sessionId, predecessors, mailEpoch }))
}

/**
 * Leaves a session that claimed a handoff for a unit as the claiming load does before /clear: its mirror holds the claim, stamped with the
 * claiming process and its worktree's top level, and the unit, whose spawn record keeps instructions.
 * @param world - The world.
 * @param sessionId - The claiming session.
 * @param branch - The unit's branch.
 * @param issue - The unit's issue.
 * @param text - The unit's spawn instructions.
 * @param claimRoot - The claim's worktree top level; the world's own by default.
 * @param host - The claiming process; this process by default.
 */
async function mirrorClaim(world: World, sessionId: string, branch: string, issue: number, text: string, claimRoot = root, host?: ProcessHost): Promise<void> {
  markSpawned(world, [issue], sessionId)
  const path = `${records}/spawn/${issue}.json`
  world.files.set(path, JSON.stringify({ ...JSON.parse(world.files.get(path) ?? '{}') as object, instructions: text }))
  const claimHost = host ?? await stampHost(createTestPort(world))
  world.files.set(`${records}/s/${sessionId}.json`, JSON.stringify({ ...buildSavedSession(sessionId), unit: { branch, issues: [issue] },
    claim: { key: `${sessionId}:1`, document: documentPath, isAutomatic: true, ...claimHost ? { host: claimHost } : {}, root: claimRoot } }))
}

/**
 * Builds a direct-dispatch harness whose each /clear moves the chat to the next of `next` and `third`, then runs `atClear` in it.
 * @param world - The world.
 * @param atClear - What happens once the chat moved, before the /clear call returns.
 * @param overrides - Engine calls the test replaces.
 * @returns The harness.
 */
function arrange(world: World, atClear: (harness: ModuleHarness) => Promise<void>, overrides: Partial<EnginePort> = {}): ModuleHarness {
  const queue = ['next', 'third']
  const harness: ModuleHarness = createModuleHarness(world, {
    runSlashCommand: async command => {
      world.commands.push(command)
      if (command !== 'clear') return
      become(world, queue.shift() ?? world.chat.id)
      // why: the engine runs the SessionStart hooks after a /clear with source clear ("SessionStart hooks after /clear threw", claude.exe 2.1.351); this direct harness runs the layer's.
      world.clearStarts.push(await composeClearContext(harness.port))
      await atClear(harness)
    },
    ...overrides,
  })
  return harness
}

/**
 * Binds the queued /handoff turn of the chat now running, writes its document and ends that turn.
 * @param harness - The harness.
 * @returns Once the turn's end settled.
 */
async function completeHandoffTurn(harness: ModuleHarness): Promise<void> {
  await harness.world.clock.settle()
  const turnId = nextTurnId(harness)
  await startTurnDirect(harness, turnId, handoffTurnText(harness.world))
  await writeHandoffDocument(harness, documentPath)
  await completeTurnDirect(harness, turnId)
}

/**
 * Starts an automatic handoff in a new process and runs its /handoff turn to its end.
 * @param harness - The harness.
 * @returns Once the turn's end settled.
 */
async function runHandoff(harness: ModuleHarness): Promise<void> {
  await newProcess(harness)
  await startHandoff(createFeaturePort(harness.port), true)
  await completeHandoffTurn(harness)
}

/**
 * Reloads the mod in the cleared chat, and never returns, as the replaced load's /clear after a worker respawn.
 * @param harness - The harness.
 * @returns Never.
 */
async function reloadAndHang(harness: ModuleHarness): Promise<void> {
  await reloadModule(harness)
  await new Promise<never>(() => undefined)
}

// group: A handoff a reload loses after /clear
// contract: a Stop in a chat that took a lost handoff over, with no intake before it, rebinds the unit's spawn record from the claiming session to that chat, though its record shows the handoff as failed
test('a Stop binds the unit of a taken-over handoff to the chat that took it over', async (_$, on) => {
  const world = arrangeUnit(on).world
  const identity = { branch: 'feature', issues: [1] }
  world.seedChat('next', { ...buildSavedSession('next'), unit: identity, units: [{ identity, skills: [], verifyRuns: [], runs: [], carriedFrom: 'sid' }], carried: 'sid:1',
    handoff: { state: 'failed', key: 'sid:1', reason: 'the load that cleared the session ended before it carried the handoff here' } })
  become(world, 'next')
  const before = spawnedSession(world)
  await stopDirect(createModuleHarness(world))
  expect({ before, after: spawnedSession(world) }).toEqual({ before: 'sid', after: 'next' })
})

// group: Retired and retiring units
// contract: a unit whose spawn record a retirement marks is recovered as the carry-over handles it: the layer's rebind in the cleared chat finds the unit being retired, and no continuation is submitted
test('a retiring unit\'s lost handoff says the unit is being retired', async (_$, on) => {
  const world = arrangeUnit(on).world
  const harness = arrange(world, async each => {
    world.files.set(spawnFile, JSON.stringify({ ...JSON.parse(world.files.get(spawnFile) ?? '{}') as object, retiring: 'r1' }))
    await reloadAndHang(each)
  })
  await runHandoff(harness)
  await harness.tick()
  expect({ rebind: (await rebindCarried(harness.port)).kind, prompts: continuations(world) }).toEqual({ rebind: 'retiring', prompts: [] })
})

for (const given of [{ name: 'with instructions', text: instructions }, { name: 'with none', text: '' }]) {
  // group: Spawn instructions
  // contract: a delegated unit's successor starts with the spawn instructions its spawn record keeps, verbatim, under the start assignment's heading, beside the unchanged continuation prompt; a unit spawned with none starts with no such context
  test(`the successor's continuation carries the spawn instructions, ${given.name}`, async (_$, on) => {
    const world = arrangeUnit(on).world
    world.files.set(spawnFile, JSON.stringify({ ...JSON.parse(world.files.get(spawnFile) ?? '{}') as object, ...given.text ? { instructions: given.text } : {} }))
    const harness = arrange(world, async () => {})
    await runHandoff(harness)
    expect({ prompts: continuations(world), starts: world.clearStarts })
      .toEqual({ prompts: [continuationFor(documentPath)], starts: [given.text ? [`User's instructions:\n${given.text}`] : []] })
  })
}

// contract: the spawn instructions survive a handoff's rebind: two successive handoffs with no reload both carry them into their successors
test('two successive handoffs both carry the spawn instructions', async (_$, on) => {
  const world = arrangeUnit(on).world
  world.files.set(spawnFile, JSON.stringify({ ...JSON.parse(world.files.get(spawnFile) ?? '{}') as object, instructions }))
  const harness = arrange(world, async () => {})
  await runHandoff(harness)
  await startHandoff(createFeaturePort(harness.port), true)
  await completeHandoffTurn(harness)
  // why: the layer rebinds a carried unit at its intake, tool call, Stop, turn end or tick, so a Stop with no intake binds it here.
  await stopDirect(harness)
  const expected = [`User's instructions:\n${instructions}`]
  expect({ prompts: continuations(world), starts: world.clearStarts, bound: spawnedSession(world) })
    .toEqual({ prompts: [continuationFor(documentPath), continuationFor(documentPath)], starts: [expected, expected], bound: 'third' })
})

// contract: a handoff whose unit's spawn instructions cannot be read once it is claimed is not stopped before /clear: it clears once, submits its continuation, and the successor starts told the instructions could not be read and to ask its coordinator, with no failure notice
test('a handoff whose spawn instructions cannot be read still clears, and its successor is told to ask its coordinator', async (_$, on) => {
  const world = arrangeUnit(on).world
  const base = createTestPort(world)
  const record = world.files.get(spawnFile) ?? ''
  // why: a transient fault from the claim to the /clear: the rebind after it reads the same spawn record, so it is restored once the chat moved.
  const harness = arrange(world, async () => { world.files.set(spawnFile, record) }, {
    writeSessionState: async (value, version) => {
      if (value.claim) world.files.set(spawnFile, '{')
      return base.writeSessionState(value, version)
    },
  })
  await runHandoff(harness)
  expect({ clears: clears(world), notices: noticesWith(world, 'could not be read').length, prompts: continuations(world), starts: world.clearStarts })
    .toEqual({ clears: 1, notices: 0, prompts: [continuationFor(documentPath)], starts: [[expect.stringMatching(/spawn instructions could not be read .*: ask your coordinator/)]] })
})

// contract: the instructions a real spawn tool call gives a unit reach its successor verbatim after a completed automatic handoff, and a later spawn of that prompted unit with other instructions leaves the next successor carrying the first ones
test('a spawn\'s instructions reach the continuation of an automatic handoff, and a respawn with others leaves them', async ($, on) => {
  const unit = arrangeUnit((() => undefined) as unknown as Parameters<typeof arrangeUnit>[0]).world
  const coordinator = createSpawnWorld(on, [], { 1: {} })
  expect((await callModTool($, 'spawn', { number: 1, instructions })).isError).toBe(false)
  shareSpawnRecord(coordinator, unit)
  const harness = arrange(unit, async () => {})
  await runHandoff(harness)
  const respawn = await callModTool($, 'spawn', { number: 1, instructions: 'no verify' })
  shareSpawnRecord(coordinator, unit)
  await startHandoff(createFeaturePort(harness.port), true)
  await completeHandoffTurn(harness)
  const expected = [`User's instructions:\n${instructions}`]
  expect({ respawn: respawn.text.includes('send them with unit_prompt'), prompts: continuations(unit), starts: unit.clearStarts })
    .toEqual({ respawn: true, prompts: [continuationFor(documentPath), continuationFor(documentPath)], starts: [expected, expected] })
})

// contract: a cleared chat takes the uncarried claim made in its own worktree, whatever branch the claim names, and never one made in another worktree on its checked-out branch
test('a cleared chat takes the claim of its own worktree, not another worktree\'s on its branch', async (_$, on) => {
  const world = createWorld(on, { branch: 'feature' })
  await mirrorClaim(world, 'a', 'renamed', 1, 'rules of one')
  await mirrorClaim(world, 'b', 'feature', 2, 'rules of two', '/elsewhere')
  become(world, 'cleared')
  expect(await composeClearContext(createTestPort(world))).toEqual(['User\'s instructions:\nrules of one'])
})

// contract: a cleared chat whose own record already carried a unit starts with that unit's instructions, though the carry-over settled and dropped the claim before the start read it
test('a cleared chat whose own record carried the claim first still gets its unit\'s instructions', async (_$, on) => {
  const world = createWorld(on, { branch: 'feature' })
  await mirrorClaim(world, 'a', 'feature', 1, 'rules of one')
  // why: once the carry-over settled, the claiming session's mirror holds its unit and no claim.
  world.files.set(`${records}/s/a.json`, JSON.stringify({ ...buildSavedSession('a'), unit: { branch: 'feature', issues: [1] } }))
  world.seedChat('cleared', { ...buildSavedSession('cleared'), unit: { branch: 'feature', issues: [1] }, carried: 'a:1' })
  become(world, 'cleared')
  expect(await composeClearContext(createTestPort(world))).toEqual(['User\'s instructions:\nrules of one'])
})

// contract: of several uncarried claims in the cleared chat's worktree, the one this process made wins over a stale claim of another process
test('a stale claim of another process leaves the cleared chat its own process\'s claim', async (_$, on) => {
  const world = createWorld(on, { branch: 'feature' })
  await mirrorClaim(world, 'a', 'feature', 1, 'rules of one')
  await mirrorClaim(world, 'b', 'feature', 2, 'rules of two', root, { ...coordinatorHost, pid: 999, pidStart: '1' })
  become(world, 'cleared')
  expect(await composeClearContext(createTestPort(world))).toEqual(['User\'s instructions:\nrules of one'])
})

// contract: two uncarried claims this process made in the cleared chat's worktree leave it one line saying whether a handoff cleared it could not be read, naming the ambiguity and each claim's mirror to inspect, never an empty context
test('two claims of this process in the cleared chat\'s worktree leave it a line naming the ambiguity', async (_$, on) => {
  const world = createWorld(on, { branch: 'feature' })
  await mirrorClaim(world, 'a', 'feature', 1, 'rules of one')
  await mirrorClaim(world, 'b', 'feature', 2, 'rules of two')
  become(world, 'cleared')
  expect(await composeClearContext(createTestPort(world)))
    .toEqual([expect.stringMatching(/Whether a handoff cleared this session could not be read .*2 uncarried handoff claims name this worktree.*jq '\.claim,\.unit' .*a\.json.*: if one did, ask your coordinator/)])
})

// contract: a /clear no handoff claimed, with no uncarried claim in its worktree, starts the chat with no context
test('a cleared chat with no uncarried claim in its worktree starts with no context', async (_$, on) => {
  const world = createWorld(on, { branch: 'feature' })
  await mirrorClaim(world, 'b', 'feature', 2, 'rules of two', '/elsewhere')
  become(world, 'cleared')
  expect(await composeClearContext(createTestPort(world))).toEqual([])
})

// contract: a cleared chat on a detached HEAD still takes the claim made in its worktree
test('a cleared chat on a detached HEAD takes the claim of its worktree', async (_$, on) => {
  const world = createWorld(on, { branch: 'HEAD' })
  await mirrorClaim(world, 'a', 'feature', 1, 'rules of one')
  become(world, 'cleared')
  expect(await composeClearContext(createTestPort(world))).toEqual(['User\'s instructions:\nrules of one'])
})

// contract: a cleared chat outside every repository matches no claim and starts with no context
test('a cleared chat outside a repository starts with no context', async (_$, on) => {
  const world = createWorld(on, { branch: 'feature' }, { isOutsideRepo: true })
  await mirrorClaim(world, 'a', 'feature', 1, 'rules of one')
  become(world, 'cleared')
  expect(await composeClearContext(createTestPort(world))).toEqual([])
})

// contract: a cleared chat inside a repository whose worktree top level git cannot read starts with one line saying whether a handoff cleared it could not be read, and to ask its coordinator only if one did
test('a cleared chat whose worktree cannot be read is told to ask its coordinator if a handoff cleared it', async (_$, on) => {
  const world = createWorld(on, { branch: 'feature' }, { failRun: failRootRead })
  await mirrorClaim(world, 'a', 'feature', 1, 'rules of one')
  become(world, 'cleared')
  expect(await composeClearContext(createTestPort(world))).toEqual([expect.stringMatching(/^(?!.*continues a handoff).*Whether a handoff cleared this session could not be read .*: if one did, ask your coordinator/s)])
})

// contract: a plain /clear with no claim, in a repository where an unrelated session's mirror cannot be read, starts with one line saying whether a handoff cleared it could not be read, never that it continues one
test('a plain /clear beside an unreadable unrelated mirror is never told it continues a handoff', async (_$, on) => {
  const world = createWorld(on, { branch: 'feature' })
  world.files.set(`${records}/s/spoiled.json`, '{')
  become(world, 'cleared')
  expect(await composeClearContext(createTestPort(world))).toEqual([expect.stringMatching(/^(?!.*continues a handoff).*Whether a handoff cleared this session could not be read .*: if one did, ask your coordinator/s)])
})
