import { expect } from 'claude-code/testing'

import type { SessionRecord, UnitEntry } from '../../hooks/domain/records'
import type { RunRecord } from '../../types'
import { callModTool, handOffChat, runFlowCommand } from '../support/helpers'
import { test } from '../support/kit'
import { coveredSkips, gatedCheckout, gateOptions, seedGeneration, seedUnit } from '../support/parallel-worktrees'
import { createWorld, declarationFile, records } from '../support/world'
import type { Checkout, Options, World } from '../support/world'

/** The child unit under test: a Fix of issue 2 on branch `a`, cut from `par`. */
const fixChild = { branch: 'a', issues: [2] }
/** The child's red run, recorded before the diagnosis comment. */
const childRed: RunRecord = { argv: ['./check'], tree: 'red', outcome: { kind: 'fail', code: 1, signal: null }, runId: 'red', at: 1 }
/** The diagnosis comment the child's Fix is approved on. */
const approvalComment = { url: 'https://github.com/o/r/issues/2#issuecomment-1', createdAt: new Date(3).toISOString() }
/**
 * The child's entry in its continuation once the diagnosis is approved there: the approval writes the unit merged with the source's evidence
 * back onto the continuation's own entry, so it holds the red, the skip and the /handoff skill too.
 */
const approvedEntry: UnitEntry = {
  identity: fixChild, base: 'p1', baseBranch: 'par', carriedFrom: 'sid', skills: ['handoff'], verifyRuns: [], runs: [childRed], skips: [{ step: 'code', reason: 'covered' }],
  steps: ['/flow approve'], approval: approvalComment.url, approvedRed: { argv: childRed.argv, tree: childRed.tree, at: childRed.at, runId: childRed.runId },
}

/**
 * Finds the child's entry in a chat's session record.
 * @param world - The world.
 * @param sessionId - The chat.
 * @returns The entry, or undefined when the chat holds none.
 */
const readEntry = (world: World, sessionId: string): UnitEntry | undefined => world.sessions.get(sessionId)?.units.find(entry => entry.identity.branch === 'a')

/**
 * Arranges the child as the world's own chat, `sid`, with its red run and Code covered, beside its parent unit `par`; each `/clear` a
 * handoff runs moves the world to the next chat id given.
 * @param on - The hook registrar.
 * @param ids - The chat id each `/clear` moves to, in order.
 * @param changes - World options laid over the child's, such as the comments GitHub answers.
 * @returns The world and its options, which a test changes to change what GitHub answers.
 */
async function arrangeChild(on: Parameters<typeof createWorld>[0], ids: string[], changes: Options = {}): Promise<{ world: World; options: Options }> {
  const queue = [...ids]
  // why: this probe precedes the world, whose command handler ends the chain.
  on('command.run', { command: 'clear' }, (_$, event, next) => { world.chat.id = queue.shift() ?? world.chat.id; return next(event) })
  const checkout = gatedCheckout()
  // why: the child's chat is the world's own, so its worktree is the session's.
  const live: Checkout = { ...checkout, branch: 'a', worktrees: { '/repo': { branch: 'a' }, '/par': { branch: 'par' } } }
  const options: Options = { ...gateOptions, session: { flow: 'fix', issues: [2], info: { 2: { title: 'a', labels: ['ready-for-agent'] } } },
    unit: { base: 'p1', baseBranch: 'par', skips: [{ step: 'code', reason: 'covered' }], runs: [childRed] }, issueLabels: { 2: ['ready-for-agent'] }, ...changes }
  const world = createWorld(on, live, options)
  await seedUnit(world, 'parent', { branch: 'par', issues: [1] }, { skips: coveredSkips() })
  world.nativeParents[2] = 1
  return { world, options }
}

/**
 * Leaves the child as a handoff from `sid` to `t-cont1` and the approval there leave it, both chats' mirrors published, and moves the world to
 * `t-cont1`.
 * @param world - The arranged world, in chat `sid`.
 */
function seedApprovedContinuation(world: World): void {
  const source = world.sessions.get('sid')!
  const continuation: SessionRecord = { ...source, sessionId: 't-cont1', info: { 2: { ...source.info[2]!, comments: [approvalComment] } }, units: [approvedEntry] }
  for (const session of [source, continuation]) world.files.set(`${records}/s/${session.sessionId}.json`, JSON.stringify(session))
  world.seedChat('t-cont1', continuation)
  world.chat.id = 't-cont1'
}

// contract: after a real handoff, the continuation's /flow approve lands on the continuation's own entry of the unit, merged with the source's evidence and linked to it, never on the source session's
test('a child\'s approval after a real handoff lands on the continuation\'s unit', async ($, on) => {
  const { world, options } = await arrangeChild(on, ['t-cont1'], { comments: { 2: [] } })
  await handOffChat($, world)
  options.comments = { 2: [approvalComment] }
  expect((await runFlowCommand($, `approve ${approvalComment.url}`)).text).toContain('Diagnosis approved')
  expect(readEntry(world, 't-cont1')).toEqual(approvedEntry)
  expect(readEntry(world, 'sid')?.approval).toBeUndefined()
})

// contract: a child's Verify in its approved continuation lands on the continuation's own entry of the unit, never on the source session's
test('a child\'s Verify in its approved continuation lands on the continuation\'s unit', async ($, on) => {
  const { world } = await arrangeChild(on, [], { comments: { 2: [approvalComment] } })
  // why: the handoff and the approval are written as they leave the records; 'a child's approval after a real handoff…' above drives them for real.
  seedApprovedContinuation(world)
  expect((await callModTool($, 'verify')).text).toContain('Verify passed')
  expect(readEntry(world, 't-cont1')?.verifyRuns.map(run => run.outcome.kind)).toEqual(['pass'])
  expect(readEntry(world, 'sid')?.verifyRuns).toEqual([])
})

// contract: a handoff carries the generation the source's own entry holds at carry time and never one the source lacks, though that entry was written for an earlier declaration
test('a handoff of a session of an earlier declaration carries the source\'s entry generation at carry time', async ($, on) => {
  const { world } = await arrangeChild(on, ['t-cont1'], { comments: { 2: [approvalComment] }, unit: { base: 'p1', baseBranch: 'par', skips: [{ step: 'code', reason: 'covered' }], generation: 'old' } })
  await seedGeneration(world, fixChild, 'old')
  await seedUnit(world, 'redeclared', fixChild, { base: 'p1', baseBranch: 'par', generation: 'new' }, 'fix')
  await seedGeneration(world, fixChild, 'new')
  await handOffChat($, world)
  const source = readEntry(world, 'sid')
  const carried = world.sessions.get('t-cont1')?.units ?? []
  expect(carried.map(entry => entry.generation)).toEqual([source?.generation])
  expect(carried.every(entry => world.sessions.get('sid')?.units.some(own => own.generation === entry.generation))).toBe(true)
})

// contract: a newer declaration made after the source's last evidence write never moves the lifetime a handoff carries: the continuation holds exactly the source's earlier one, linked to the source and with no evidence
test('a declaration renewed at /clear leaves the continuation the source\'s earlier lifetime', async ($, on) => {
  const renewed: { path?: string; world?: { files: Map<string, string> } } = {}
  // why: this probe precedes the fixture's, so the newer declaration lands after the source's last evidence write and before the carry.
  on('command.run', { command: 'clear' }, (_$, event, next) => {
    renewed.world!.files.set(renewed.path!, JSON.stringify({ v: 1, identity: fixChild, flow: 'fix', generation: 'new' }))
    return next(event)
  })
  const { world } = await arrangeChild(on, ['t-cont1'], { comments: { 2: [approvalComment] }, unit: { base: 'p1', baseBranch: 'par', skips: [{ step: 'code', reason: 'covered' }], runs: [childRed], generation: 'old' } })
  await seedUnit(world, 'redeclared', fixChild, { base: 'p1', baseBranch: 'par', generation: 'new' }, 'fix')
  await seedGeneration(world, fixChild, 'old')
  Object.assign(renewed, { world, path: await declarationFile(fixChild) })
  await handOffChat($, world)
  expect(readEntry(world, 'sid')?.generation).toBe('old')
  expect(world.sessions.get('t-cont1')?.units).toStrictEqual([{ identity: fixChild, skills: [], verifyRuns: [], runs: [], generation: 'old', base: 'p1', baseBranch: 'par', carriedFrom: 'sid' }])
})
