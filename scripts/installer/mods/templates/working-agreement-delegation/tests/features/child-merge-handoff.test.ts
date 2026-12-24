import { expect } from 'claude-code/testing'

import { approvalComment, arrangeSpawnedFix, childRed, coordinatorChat, fixChild, syncIssues } from '../support/child-merge'
import { seedApprovedContinuation, seedSecondContinuation, seedStaleAuthority } from '../support/child-merge-handoff'
import { callModTool } from '../support/helpers'
import { readGateFile } from '../support/gates'
import { test } from '../support/kit'
import { seedGeneration, seedUnit, tipA } from '../support/parallel-worktrees'
import { records } from '../support/world'

// contract: a child handed off twice, its failing runs in the original session, its approval and Verify in the first continuation and nothing in the second, whose original session's mirror sorts first, reaches the merge gate
test('a child handed off twice, with its pre-approval original sorting first, reaches the merge gate', async ($, on) => {
  const { world } = await arrangeSpawnedFix(on, [], { comments: { 2: [approvalComment] } })
  // why: the handoffs and the approval are the core's, so they are written as they leave the records.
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

// contract: a child declared again while its session handed off is refused on ownership: its spawn record names the continuation, which carries the earlier lifetime, while only another session holds the active declaration's, so no gate is queued and no ref moves
test('a child whose spawned session holds an earlier lifetime than its declaration is refused on ownership', async ($, on) => {
  const { live, world } = await arrangeSpawnedFix(on, [], { comments: { 2: [approvalComment] } })
  // why: the records are written as a handoff from `sid` to `t-cont1` leaves them when another chat declares the child again during its /clear.
  const cut = { base: 'p1', baseBranch: 'par' }
  await seedUnit(world, 'sid', fixChild, { ...cut, runs: [childRed], generation: 'old' }, 'fix')
  await seedUnit(world, 't-cont1', fixChild, { ...cut, carriedFrom: 'sid', generation: 'old' }, 'fix')
  await seedUnit(world, 'redeclared', fixChild, { ...cut, generation: 'new' }, 'fix')
  await seedGeneration(world, fixChild, 'new')
  const spawned = `${records}/spawn/2.json`
  world.files.set(spawned, JSON.stringify({ ...JSON.parse(world.files.get(spawned)!) as object, sessionId: 't-cont1', predecessors: ['sid'] }))
  world.chat.id = coordinatorChat
  const merged = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  expect(merged.isError).toBe(true)
  expect(merged.text).toContain('#2 has no spawn record naming its unit\'s session')
  expect(live.graph?.refs.par).toBe('p1')
  expect(readGateFile(world)).toBeUndefined()
})
