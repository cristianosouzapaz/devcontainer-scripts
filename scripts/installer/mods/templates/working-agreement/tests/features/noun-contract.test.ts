import { expect } from 'claude-code/testing'
import { createWorkingAgreement } from '../../hooks/core/noun'
import { renewModuleState } from '../../hooks/lib/module-state'
import type { GateRunEnqueue, WorkingAgreementFlowArgs, WorkingAgreementIssueArgs, WorkingAgreementReleaseArgs, WorkingAgreementStepArgs } from '../../types'
import { test } from '../support/kit'
import { callNoun, notPlainMark, nounCaller, readMarks } from '../support/noun-caller'
import { seedUnit } from '../support/parallel-worktrees'
import { createWorld, records } from '../support/world'
import type { Checkout } from '../support/world'

/** A repository whose main is m0, on feat/1-x, with feat/2-x at m0. */
const checkout: Checkout = { branch: 'feat/1-x', graph: {
  commits: { m0: { parents: [], files: { 'src/a.ts': 'a0' } } },
  refs: { main: 'm0', 'origin/main': 'm0', 'feat/1-x': 'm0', 'feat/2-x': 'm0' },
} }

/**
 * Round-trips a value through JSON, the only shape the noun carries between the layer and the core.
 * @param value - The value.
 * @returns Its copy.
 */
const viaJson = (value: unknown): unknown => JSON.parse(JSON.stringify(value)) as unknown

// contract: every op of the core's noun, called from another plugin's hook as the layer calls it, takes and answers plain data: each input equals its JSON round-trip and no answer holds a class instance, a function or a number that is not finite, op 1 answers each of its forms and the session's own facts, the branch form's resolved entries reach the core, and an enqueued run records the request without its key
test('every op of the core\'s noun takes and answers plain data from another plugin\'s hook', { plugins: [nounCaller] }, async ($, on) => {
  const world = createWorld(on, checkout, { parents: { 9: 2 } })
  await seedUnit(world, 'other', { branch: 'feat/2-x', issues: [2] })
  const flow: WorkingAgreementFlowArgs = { form: 'list', calls: [{ form: 'branch', branch: 'feat/2-x', fields: ['unsettled'],
    resolved: [[9, { kind: 'found', value: { branch: 'feat/2-x', session: null, isSpawned: true } }]] },
    { form: 'start', chain: [], blockers: [], resolved: [], live: { kind: 'found', value: [] } }, { form: 'mirror', session: 'other' }, { form: 'named', issue: 2 },
    { form: 'session', fields: ['session', 'stateOwner', 'clearedUnit', 'liveCopy', 'github', 'modulesAhead'] }] }
  const run: GateRunEnqueue = { key: '00000000-0000-4000-8000-000000000001:0', target: 'm0', base: 'm0', root: '/par', origin: { branch: 'feat/2-x', issues: [2] }, isFailSlow: true }
  const step: WorkingAgreementStepArgs = { form: 'settle', notice: 'none' }
  const issue: WorkingAgreementIssueArgs = { tool: 'issue_comment', fields: { number: 2, body: 'x' }, expectTriage: 'ready-for-agent' }
  const release: WorkingAgreementReleaseArgs = { issue: 2, branch: 'feat/2-x', sessions: [], probe: true }
  const calls: [Parameters<typeof callNoun>[1], unknown][] = [['flow', flow], ['enqueueRun', run], ['verifyRun', { runId: run.key }], ['verifyTree', { target: 'm0', base: 'm0' }],
    ['step', step], ['writeIssue', issue], ['release', release], ['beat', null], ['allowRemoteCommands', null]]
  const answers: unknown[] = []
  for (const [op, input] of calls) {
    expect(viaJson(input)).toStrictEqual(input)
    const answer = await callNoun($, op, input)
    expect(JSON.stringify(answer)).not.toContain(notPlainMark)
    answers.push(answer)
  }
  expect(answers[0]).toMatchObject({ list: [{ branch: { kind: 'found', value: { unsettled: [] } } }, { start: { kind: 'found', value: { kind: 'base' } } },
    { mirror: { kind: 'found', value: { sessionId: 'other' } } }, { named: { kind: 'found', value: { kind: 'found', value: { branch: 'feat/2-x' } } } },
    { session: { kind: 'found' }, stateOwner: { kind: 'found' }, clearedUnit: { kind: 'absent' }, liveCopy: { kind: 'found' }, github: { kind: 'found' }, modulesAhead: { kind: 'found' } }] })
  const { key, ...request } = run
  expect((JSON.parse(world.files.get(`${records}/gates/${encodeURIComponent(key)}.json`) ?? '{}') as { request?: unknown }).request).toStrictEqual(request)
})

// contract: the caller marks every value JSON would drop or change, so an answer that is not plain data never reaches the test body looking like it
test('the caller marks what is not plain data', { plugins: [nounCaller] }, async $ => {
  expect(await readMarks($)).toEqual({ map: `${notPlainMark}[object Map]>`, date: `${notPlainMark}[object Date]>`, nan: `${notPlainMark}NaN>`, call: `${notPlainMark}function>`,
    none: '<undefined>', plain: [{ a: null, b: 'x' }] })
})

// contract: the noun's base, which a call reaches only when none of the core's hooks on the op ran, answers every op with its unknown kind, never an answer of its own, and op 7 with no beat before the core's first tick
test('the noun\'s base answers every op as unknown', async () => {
  renewModuleState()
  const base = createWorkingAgreement()
  const why = 'no hook of the working-agreement core answered this call'
  expect(await base.flow({ form: 'session', fields: ['boundary'] })).toEqual({ failed: why, boundary: { kind: 'unreadable', why } })
  expect(await base.verifyRun({ runId: 'r' })).toEqual({ kind: 'unreadable', why })
  expect(await base.verifyTree({ target: 'a', base: 'b' })).toEqual({ kind: 'refused', why: expect.stringContaining(why) })
  expect(await base.enqueueRun({} as never)).toEqual({ kind: 'unknown', why })
  expect(await base.step({ form: 'settle', notice: 'k1' })).toEqual({ kind: 'unfinished', why: expect.stringContaining(why) })
  expect(await base.writeIssue({} as never)).toEqual({ kind: 'unknown', text: expect.stringContaining(why) })
  expect(await base.release({} as never)).toEqual({ kind: 'failed', error: why })
  expect(await base.allowRemoteCommands()).toEqual({ kind: 'unknown' })
  expect(await base.beat()).toEqual({ kind: 'none' })
})
