import { expect } from 'claude-code/testing'

import { approvalComment, arrangeSpawnedFix, childRed, coordinatorChat, fixChild, handOffChat, syncIssues } from '../support/child-merge'
import { buildApprovedContinuationEntry, seedApprovedContinuation, seedSecondContinuation, seedStaleAuthority } from '../support/child-merge-handoff'
import { callModTool, runFlowCommand } from '../support/helpers'
import { readGateFile } from '../support/gates'
import { test } from '../support/kit'
import { seedGeneration, seedUnit, tipA } from '../support/parallel-worktrees'
import { declarationFile, records } from '../support/world'

/** The diagnosis approval the child's continuation records. */
const approve = `approve ${approvalComment.url}`

// contract: a child handed off twice, its failing runs in the original session, its approval and Verify in the first continuation and nothing in the second, whose original session's mirror sorts first, reaches the merge gate
test('a child handed off twice, with its pre-approval original sorting first, reaches the merge gate', async ($, on) => {
  const { world } = await arrangeSpawnedFix(on, [], { comments: { 2: [approvalComment] } })
  // why: the handoffs and the approval are written as they leave the records; 'a child's approval after a real handoff…' below drives them for real.
  seedApprovedContinuation(world)
  expect((await callModTool($, 'verify')).text).toContain('Verify passed')
  seedSecondContinuation(world)
  expect(JSON.parse(world.files.get(`${records}/spawn/2.json`)!)).toMatchObject({ sessionId: 'u-cont2', predecessors: ['sid', 't-cont1'] })
  world.chat.id = coordinatorChat
  expect((await callModTool($, 'merge_child', { child: 'a', tip: tipA })).text).toContain('gate queued for par')
  expect(readGateFile(world)?.children.map(entry => entry.branch)).toEqual(['a'])
})

// contract: merge_child judges a child's Diagnose from the issue facts its spawn record's session caches, so a predecessor whose mirror sorts first and whose cache predates the approval never decides it
test('a stale predecessor cache that sorts first never decides a child\'s Diagnose', async ($, on) => {
  // why: `sid`'s record starts with the empty comments cache a sync before the approval leaves; the handoff and the approval are written as they leave the records.
  const { world } = await arrangeSpawnedFix(on, [], { comments: { 2: [approvalComment] },
    session: { flow: 'fix', issues: [2], info: { 2: { title: 'a', labels: ['ready-for-agent'], comments: [] } } } })
  seedApprovedContinuation(world)
  expect((await callModTool($, 'verify')).text).toContain('Verify passed')
  world.chat.id = coordinatorChat
  const merged = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  expect(merged.text).not.toContain('is not finished')
  expect(merged.text).toContain('gate queued for par')
})

// contract: after a real handoff, the continuation's /flow approve lands on the continuation's own entry of the unit, the whole entry as the seeding builder writes it, never on the source session's
test('a child\'s approval after a real handoff lands on the continuation\'s unit', async ($, on) => {
  const { world, options } = await arrangeSpawnedFix(on, ['t-cont1'], { comments: { 2: [] } })
  await handOffChat($, world)
  options.comments = { 2: [approvalComment] }
  expect((await runFlowCommand($, approve)).text).toContain('Diagnosis approved')
  const continued = world.sessions.get('t-cont1')?.units.find(entry => entry.identity.branch === 'a')
  expect(continued).toEqual(buildApprovedContinuationEntry(world))
  expect(world.sessions.get('sid')?.units.find(entry => entry.identity.branch === 'a')?.approval).toBeUndefined()
})

// contract: a child's Verify in its approved continuation lands on the continuation's own entry of the unit, never on the source session's
test('a child\'s Verify in its approved continuation lands on the continuation\'s unit', async ($, on) => {
  const { world } = await arrangeSpawnedFix(on, [], { comments: { 2: [approvalComment] } })
  // why: the handoff and the approval are written as they leave the records; 'a child's approval after a real handoff…' above drives them for real.
  seedApprovedContinuation(world)
  expect((await callModTool($, 'verify')).text).toContain('Verify passed')
  expect(world.sessions.get('t-cont1')?.units.find(entry => entry.identity.branch === 'a')?.verifyRuns.map(run => run.outcome.kind)).toEqual(['pass'])
  expect(world.sessions.get('sid')?.units.find(entry => entry.identity.branch === 'a')?.verifyRuns).toEqual([])
})

// contract: the spawn record's session's cache decides a child's Diagnose even when a predecessor's newer cache holds the approved comment, and the refusal names that session and what its cache shows, never a deletion checked on GitHub
test('an authoritative cache without the approved comment refuses at Diagnose, naming its session, though a predecessor\'s newer cache holds it', async ($, on) => {
  // why: the continuation `a-cont1` sorts before the predecessor `sid`, so a first-mirror pick reaches Diagnose on the same session.
  const { live, world } = await arrangeSpawnedFix(on, [], { comments: { 2: [approvalComment] } })
  seedStaleAuthority(world)
  world.chat.id = coordinatorChat
  const merged = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  expect(merged.isError).toBe(true)
  expect(merged.text).toContain('a is not finished: its unit is at Diagnose')
  expect(merged.text).toContain('a-cont1')
  expect(merged.text).toContain('approved comment is not among the issue comments')
  expect(merged.text).not.toContain('deleted')
  expect(live.graph?.refs.par).toBe('p1')
  expect(readGateFile(world)).toBeUndefined()
})

// contract: a child whose spawn record's session stored a failed comments read, with no earlier good list, is refused at Diagnose naming that session and that its issue comments are unavailable
test('a child whose session stored a failed comments read is refused at Diagnose, naming the session and the unavailable comments', async ($, on) => {
  const { live, world } = await arrangeSpawnedFix(on, [], { comments: { 2: { error: 'HTTP 502' } } })
  await syncIssues($)
  world.chat.id = coordinatorChat
  const merged = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  expect(merged.isError).toBe(true)
  expect(merged.text).toContain('a is not finished: its unit is at Diagnose')
  expect(merged.text).toContain('session sid')
  expect(merged.text).toContain('issue comments unavailable')
  expect(live.graph?.refs.par).toBe('p1')
  expect(readGateFile(world)).toBeUndefined()
})

// contract: a handoff carries the generation the source's own entry holds at carry time and never one the source lacks, though that entry was written for an earlier declaration
test('a handoff of a session of an earlier declaration carries the source\'s entry generation at carry time', async ($, on) => {
  const { world } = await arrangeSpawnedFix(on, ['t-cont1'], { comments: { 2: [approvalComment] }, unit: { base: 'p1', baseBranch: 'par', skips: [{ step: 'code', reason: 'covered' }], generation: 'old' } })
  await seedGeneration(world, fixChild, 'old')
  await seedUnit(world, 'redeclared', fixChild, { base: 'p1', baseBranch: 'par', generation: 'new' }, 'fix')
  await seedGeneration(world, fixChild, 'new')
  await handOffChat($, world)
  const source = world.sessions.get('sid')?.units.find(entry => entry.identity.branch === 'a')
  const carried = world.sessions.get('t-cont1')?.units ?? []
  expect(carried.map(entry => entry.generation)).toEqual([source?.generation])
  expect(carried.every(entry => world.sessions.get('sid')?.units.some(own => own.generation === entry.generation))).toBe(true)
})

// contract: a newer declaration made after the source's last evidence write never moves the lifetime a handoff carries: the continuation carries exactly the source's earlier one with no evidence, and merge_child refuses the child on ownership, queueing no gate and moving no ref
test('a declaration renewed at /clear leaves the continuation the source\'s earlier lifetime, and the merge is refused on ownership', async ($, on) => {
  const renewed: { path?: string; world?: { files: Map<string, string> } } = {}
  // why: this probe precedes the fixture's, so the newer declaration lands after the source's last evidence write and before the carry.
  on('command.run', { command: 'clear' }, (_$, event, next) => {
    renewed.world!.files.set(renewed.path!, JSON.stringify({ v: 1, identity: fixChild, flow: 'fix', generation: 'new' }))
    return next(event)
  })
  const { live, world } = await arrangeSpawnedFix(on, ['t-cont1'], { comments: { 2: [approvalComment] }, unit: { base: 'p1', baseBranch: 'par', skips: [{ step: 'code', reason: 'covered' }], runs: [childRed], generation: 'old' } })
  await seedUnit(world, 'redeclared', fixChild, { base: 'p1', baseBranch: 'par', generation: 'new' }, 'fix')
  await seedGeneration(world, fixChild, 'old')
  Object.assign(renewed, { world, path: await declarationFile(fixChild) })
  await handOffChat($, world)
  expect(world.sessions.get('sid')?.units.find(entry => entry.identity.branch === 'a')?.generation).toBe('old')
  expect(world.sessions.get('t-cont1')?.units).toStrictEqual([{ identity: fixChild, skills: [], verifyRuns: [], runs: [], generation: 'old', base: 'p1', baseBranch: 'par', carriedFrom: 'sid' }])
  world.chat.id = coordinatorChat
  const merged = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  expect(merged.isError).toBe(true)
  expect(live.graph?.refs.par).toBe('p1')
  expect(readGateFile(world)).toBeUndefined()
  expect(merged.text).toContain('#2 has no spawn record naming its unit\'s session')
})
