import { expect } from 'claude-code/testing'

import { tickMs } from '../../hooks/core/timing'
import { diagnoseRuns, diagnosisComment } from '../support/builders'
import { conformanceGraph } from '../support/graph-fixture'
import { callModTool, readFlowStatus, readPromptContext, startSession } from '../support/helpers'
import { test } from '../support/kit'
import { createWorld, records } from '../support/world'
import type { Options, World } from '../support/world'

/** The approved diagnosis comment's URL. */
const approved = diagnosisComment.url

/** What a cache that lacks the approval proves: nothing yet, until a refresh in the session that holds it. */
const cacheMiss = 'approval not in cached comments'

/** The advice a cache miss gives about a new diagnosis: only once a successful fresh read still lacks the approval. */
const conditionalAdvice = 'if a successful fresh read of #1\'s comments still lacks the approved comment and holds no replacement after the red, post a new diagnosis comment '
  + 'after the red run for the user\'s /flow approve'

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

/**
 * Reads the Diagnose row as the pane last painted it.
 * @param world - The world.
 * @returns The row's state, its fact and its full detail.
 */
function readDiagnoseRow(world: World): { state?: string; fact?: string; detail?: string } {
  const step = world.views.at(-1)?.steps.find(each => each.id === 'diagnose')
  return { state: step?.state, fact: step?.detail, detail: step?.fullDetail }
}

// contract: a cached comment list that lacks an approval another session of the unit recorded shows a cache miss naming the judged session and /flow status, never a deletion, and Diagnose is not done
test('a cache that never held the approval shows a cache miss naming the session, never a deleted comment', async ($, on) => {
  // why: GitHub cannot answer, so no refresh replaces the cache the pane judges.
  const world = await arrangeUnit(on, { comments: { 1: { error: 'HTTP 502' } } })
  await startSession($)
  await world.clock.advance(tickMs)
  const row = readDiagnoseRow(world)
  expect(row.fact).toBe(cacheMiss)
  expect(row.detail).toContain('session sid')
  expect(row.detail).toContain('/flow status')
  expect(row.state).not.toBe('done')
})

// contract: /flow status refreshes the cached comments, and once the approved comment is among them Diagnose is done
test('a refresh that finds the approved comment completes Diagnose', async ($, on) => {
  await arrangeUnit(on)
  expect(await readFlowStatus($)).toContain('✓ Diagnose')
})

// contract: a failed comments refresh keeps the cached list, so the cache miss stays and no absence is claimed
test('a failed comments refresh keeps the cache miss', async ($, on) => {
  await arrangeUnit(on, { comments: { 1: { error: 'HTTP 502' } } })
  const status = await readFlowStatus($)
  expect(status).toContain(`Diagnose · ${cacheMiss}`)
  expect(status).not.toContain('deleted')
})

// contract: the agent instruction and the run reply word a cache miss by the judged session and /flow status first, then advise a new diagnosis only if a successful fresh read still lacks the approval, never as a missing diagnosis comment
test('the instruction and the run reply send a cache miss to /flow status in the judged session first', async ($, on) => {
  await arrangeUnit(on)
  // why: both are read before either is asserted, so a failing instruction never hides the run reply's outcome.
  const context = await readPromptContext($)
  const reply = await callModTool($, 'run', { argv: ['./check'] })
  const expected = { retry: true, conditional: true, needsComment: false }
  const judge = (text: string): typeof expected => ({ retry: text.includes('the comments session sid caches for #1; run /flow status in session sid to retry refreshing'),
    conditional: text.includes(conditionalAdvice), needsComment: text.includes('needs a diagnosis comment') })
  expect({ context: judge(context), reply: judge(reply.text) }).toEqual({ context: expected, reply: expected })
})

// contract: a successful fresh read that lacks the approved comment never shows a deletion on the pane: the cache miss stays, naming the session
test('a fresh read without the approved comment still shows the cache miss, never a deletion', async ($, on) => {
  await arrangeUnit(on, { comments: { 1: [] } })
  const status = await readFlowStatus($)
  expect(status).toContain(`Diagnose · ${cacheMiss}`)
  expect(status).toContain('session sid')
  expect(status).not.toContain('deleted')
})
