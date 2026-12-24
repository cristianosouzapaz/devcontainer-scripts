import { expect } from 'claude-code/testing'

import { coordinator, diagnoseRuns, diagnosisComment } from '../support/builders'
import { conformanceGraph } from '../support/graph-fixture'
import { callModTool, inside } from '../support/helpers'
import { test } from '../support/kit'
import { seedUnit } from '../support/parallel-worktrees'
import { buildScope, coordinatorHost, createWorld, markSpawned, records, scopeFile, seedHostRecord } from '../support/world'
import type { Options, World } from '../support/world'

/** The approved diagnosis comment's URL. */
const approved = diagnosisComment.url

/** The approval unit3 recorded. */
const lostApproval = 'https://github.com/o/r/issues/3#issuecomment-9'

/** The arguments of approve_unit for issue 3. */
const approveThree = { number: 3, kind: 'approve', diagnosis: 'https://github.com/o/r/issues/3#issuecomment-8', red: './check', alternatives: '- send it back', reason: 'The red fails.', cost: 'low' }

/**
 * Builds issue 1's Fix unit at Diagnose in chat `sid`, whose cache of issue 1's comments never held the approval another session of the unit recorded.
 * @param on - The hook registrar.
 * @param options - World options laid over the unit's, such as the comments GitHub answers.
 * @returns The world, in chat `sid`.
 */
async function arrangeUnit(on: Parameters<typeof createWorld>[0], options: Options = {}): Promise<World> {
  const world = createWorld(on, { branch: 'feat', graph: structuredClone(conformanceGraph) }, Object.assign(options, {
    session: { flow: 'fix', issues: [1], info: { 1: { title: 'bug', labels: ['ready-for-agent'], comments: [] } } }, unit: { runs: diagnoseRuns },
    issueLabels: { 1: ['ready-for-agent'] }, issues: { 1: 'OPEN' }, comments: { 1: [diagnosisComment] }, ...options,
  }))
  await world.ready
  const own = world.sessions.get('sid')!
  // why: the approval lives in another session's entry of the same lifetime, as one recorded before a handoff does; approvals merge across sessions, so succession does not matter here.
  world.files.set(`${records}/s/other.json`, JSON.stringify({ ...own, units: own.units.map(entry => ({ ...entry, approval: approved })), sessionId: 'other' }))
  return world
}

// contract: with a fresh read that lacks the approved comment, the Commit refusal says a fresh read of the issue's comments lacks it, names the comment and claims no deletion
test('the Commit refusal words a fresh read without the approved comment, never a deletion', async ($, on) => {
  await arrangeUnit(on, { comments: { 1: [] } })
  const denied = (await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })).deny ?? ''
  expect(denied).toContain(`a fresh read of #1's comments lacks the approved comment ${approved}`)
  expect(denied).not.toContain('deleted')
})

/**
 * Builds a coordinator world delegating issue 3, whose spawned unit session `unit3` recorded an approval of a comment GitHub's comments may lack.
 * @param on - The hook registrar.
 * @param comments - What GitHub answers for issue 3's comments.
 * @returns The world, in the coordinator chat.
 */
async function arrangeCoordinator(on: Parameters<typeof createWorld>[0], comments: NonNullable<Options['comments']>[number]): Promise<World> {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, herdrEnv: inside, herdrReply: () => '{}', comments: { 3: comments } })
  world.files.set(scopeFile('sid'), buildScope('sid', [3]))
  await seedUnit(world, 'unit3', { branch: 'fix/3-bug', issues: [3] }, { runs: [diagnoseRuns[0]!], approval: lostApproval }, 'fix')
  markSpawned(world, [3], 'unit3')
  seedHostRecord(world, 'unit3', JSON.stringify(coordinatorHost))
  return world
}

// contract: approve_unit's refusal over a fresh read that lacks the approved comment, with no comment after the red to replace it, says so, names the unit session it judged, asks for a new diagnosis and claims no deletion
test('approve_unit words a fresh read without the approved comment or a replacement, naming the judged session', async ($, on) => {
  // why: the only comment GitHub answers predates the red, so it is no eligible replacement.
  const world = await arrangeCoordinator(on, [{ url: approveThree.diagnosis, createdAt: new Date(0).toISOString() }])
  const refused = await callModTool($, 'approve_unit', approveThree)
  expect({ refused, posted: world.runs.filter(run => run.includes(' comment ')) }).toEqual({ refused: {
    text: expect.stringMatching(new RegExp(`a fresh read of #3's comments lacks the approved comment ${lostApproval}.*post a new diagnosis comment`)), isError: true }, posted: [] })
  expect(refused.text).toContain('unit3')
  expect(refused.text).not.toContain('deleted')
})

// contract: a failed fresh read of the comments refuses approve_unit naming the read, offering no replacement approval and posting nothing
test('approve_unit over a failed fresh read names the read and offers no replacement approval', async ($, on) => {
  const world = await arrangeCoordinator(on, { error: 'HTTP 502' })
  const refused = await callModTool($, 'approve_unit', approveThree)
  expect({ refused, offers: refused.text.includes('/flow approve'), posted: world.runs.filter(run => run.includes(' comment ')) })
    .toEqual({ refused: { text: expect.stringContaining('HTTP 502'), isError: true }, offers: false, posted: [] })
})

// contract: with a fresh read that lacks the approved comment and a replacement comment after the red, Diagnose waits for the replacement's approval: the Commit refusal names the missing comment and the replacement's /flow approve separately, and asks for no new diagnosis
test('the Commit refusal over a replacement names the lost approval and waits for the replacement\'s', async ($, on) => {
  const replacement = { url: 'https://github.com/o/r/issues/1#issuecomment-2', createdAt: new Date(3).toISOString() }
  await arrangeUnit(on, { comments: { 1: [replacement] } })
  const denied = (await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })).deny ?? ''
  expect({ denied: [denied, denied], asksNew: denied.includes('new diagnosis') }).toEqual({ denied: [expect.stringContaining(`a fresh read of #1's comments lacks the approved comment ${approved}`),
    expect.stringContaining(`/flow approve ${replacement.url}`)], asksNew: false })
})

// contract: a failed fresh read of the comments refuses Commit naming no replacement approval and no new diagnosis, since it proves no absence
test('the Commit refusal over a failed fresh read offers neither a replacement approval nor a new diagnosis', async ($, on) => {
  await arrangeUnit(on, { comments: { 1: { error: 'HTTP 502' } } })
  const denied = (await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })).deny ?? ''
  expect({ isRefused: denied.length > 0, offers: denied.includes('/flow approve'), asksNew: denied.includes('new diagnosis') })
    .toEqual({ isRefused: true, offers: false, asksNew: false })
})
