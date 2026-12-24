import { expect } from 'claude-code/testing'
import { createWorkingAgreement } from '../../hooks/core/noun'
import { defaultFields } from '../../hooks/core/noun-flow'
import { unknownAnswers } from '../../hooks/core/noun-unknown'
import type { GateRunEnqueue } from '../../types'
import { noFlow } from '../support/builders'
import { advanceTicks, slowClockReads, startSession } from '../support/helpers'
import { createIssueGithub } from '../support/issue-github'
import { test } from '../support/kit'
import { callNoun, nounCaller } from '../support/noun-caller'
import { gatedCheckout, gateOptions, tipA } from '../support/parallel-worktrees'
import { complete } from '../support/tracker-writes'
import { createWorld, records } from '../support/world'

/** The list of settled handoff notices of the branch `feature`. */
const reportedFile = `${records}/reported/feature.json`
/** A scope that cannot be read, which holds the owed notice at the session's start, so no step but the test's settles it. */
const unreadableScope = `${records}/delegation/x.json`
/** How many times a session write is tried before it is given up, as the core's compare-and-set does. */
const writeAttempts = 5
/** The noun's base, which answers a call its hook's `.catch` did not: each row tells the two answers apart, since both are of the unknown kind. */
const base = createWorkingAgreement()
const issueInput = { title: 'fix(mod): x', kind: 'bug', triage: 'needs-triage', type: 'fix', priority: 'high',
  sections: { 'Observed': 'o', 'Expected': 'e', 'Evidence': 'v', 'Impact': 'i', 'Acceptance criteria': '- [ ] a' } }

// group: A hook that throws after its effect
// contract: an op 4 settle that lists its notice as reported and then fails to clear it answers unfinished, and nothing runs the step again: its session write is tried by one run alone
test('op 4 answers unfinished when its hook throws after its effect, and its step runs once', { plugins: [nounCaller] }, async ($, on) => {
  const missed = { count: 0 }
  const world = createWorld(on, { branch: 'feature' }, { session: { handoffNotice: { kind: 'continued', key: 'k1', document: '/tmp/h.md' } },
    missSessionWrite: value => {
      const isSettling = world.files.has(reportedFile) && value.handoffNotice === undefined
      if (isSettling) missed.count += 1
      return isSettling
    } })
  await world.ready
  world.files.set(unreadableScope, 'not json')
  // why: the core's start opens the session's store, so a second run of the step would reach it too.
  await startSession($)
  const answer = await callNoun($, 'step', { form: 'settle', notice: 'k1' })
  expect(answer).toEqual({ kind: 'unfinished', why: expect.stringContaining('may still be running') })
  expect(answer).not.toEqual(await base.step({ form: 'settle', notice: 'k1' }))
  expect(JSON.parse(world.files.get(reportedFile) ?? 'null')).toEqual(['k1'])
  expect(missed.count).toBe(writeAttempts)
})

// contract: an op 5 create whose number cannot be recorded after gh created the issue answers unknown, and one issue exists
test('op 5 answers unknown when its hook throws after its effect, and one issue is created', { plugins: [nounCaller] }, async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete } } })
  const world = createWorld(on, { branch: 'feat' }, { gh: github.gh, session: noFlow, missSessionWrite: value => value.created?.some(entry => entry.number !== undefined) ?? false })
  await world.ready
  await startSession($)
  const before = github.issues.size
  const answer = await callNoun($, 'writeIssue', { tool: 'issue_create', fields: issueInput })
  expect(answer).toEqual({ kind: 'unknown', text: expect.stringContaining('may have landed') })
  expect(answer).not.toEqual(await base.writeIssue({ tool: 'issue_create', fields: issueInput }))
  expect(github.issues.size).toBe(before + 1)
})

// contract: an op 3 enqueue whose hook throws after it created the run's record answers unknown with the throw, never refused; the same key enqueued again, as the layer's next tick does, answers that run, which runs once
test('op 3 answers unknown when its hook throws after its create, and the run enqueued again under its key runs once', { plugins: [nounCaller] }, async ($, on) => {
  const gate: GateRunEnqueue = { key: 'g1:0', target: tipA, base: 'p1', root: '/par', origin: { branch: 'a', issues: [2] }, isFailSlow: false }
  const path = `${records}/gates/${encodeURIComponent(gate.key)}.json`
  const created = { text: '' }
  const world = createWorld(on, gatedCheckout(), { session: noFlow, ...gateOptions, beforeRead: read => {
    if (read !== path || created.text) return
    created.text = world.files.get(path) ?? ''
    // why: a state with no text form makes the hook's own check of the record throw, where a failed read is only an answer.
    world.files.set(path, JSON.stringify({ ...JSON.parse(created.text) as object, state: { toString: null } }))
  } })
  await startSession($)
  const answer = await callNoun($, 'enqueueRun', gate) as { kind: string; why: string }
  expect(answer.kind).toBe('unknown')
  // why: the answer the hook gives itself on a failed read-back names the record, so this one is its catch's.
  expect(answer.why).not.toContain('gate run record')
  expect(answer).not.toEqual(await base.enqueueRun(gate))
  world.files.set(path, created.text)
  expect(await callNoun($, 'enqueueRun', gate)).toEqual({ kind: 'enqueued', runId: gate.key })
  await advanceTicks(world, 10)
  expect(await callNoun($, 'verifyRun', { runId: gate.key })).toMatchObject({ kind: 'settled', run: { end: { kind: 'pass' } } })
  expect(world.runs.filter(run => run.startsWith('["./check"'))).toHaveLength(1)
})

// group: A hook past its budget
// contract: an op 4 settle whose hook runs past its real budget after it listed its notice answers unfinished, never the answer of a second run
test('op 4 answers unfinished when its hook outlasts its budget', { plugins: [nounCaller], timeoutMs: 60_000 }, async ($, on) => {
  const slow = { ms: 0 }
  const world = createWorld(slowClockReads(on, () => slow.ms), { branch: 'feature' }, { session: { handoffNotice: { kind: 'continued', key: 'k1', document: '/tmp/h.md' } },
    // why: the clock reads that follow the effect, of the mirror's publish, take the hook past its ten seconds.
    afterWrite: path => { if (path.startsWith(`${records}/reported/`)) slow.ms = 11_000 } })
  await world.ready
  world.files.set(unreadableScope, 'not json')
  await startSession($)
  expect(slow.ms).toBe(0)
  const answer = await callNoun($, 'step', { form: 'settle', notice: 'k1' })
  slow.ms = 0
  expect(answer).toEqual({ kind: 'unfinished', why: expect.stringContaining('may still be running') })
  expect(answer).not.toEqual(await base.step({ form: 'settle', notice: 'k1' }))
})

// group: The unknown answers
// contract: op 1's failed answer marks itself failed and makes each field its form would have answered unreadable with the cause, a list's at each call's position; no other op's unknown kind is a write's refusal, and a tree with no verdict is refused so nothing merges
test('every op\'s failed answer is its unknown kind', () => {
  const lost = { kind: 'unreadable', why: 'timeout' }
  expect(unknownAnswers.flow({ form: 'session' }, 'timeout')).toEqual({ failed: 'timeout', ...Object.fromEntries(defaultFields.map(field => [field, lost])) })
  expect(unknownAnswers.flow({ form: 'list', calls: [{ form: 'branch', branch: 'b', fields: ['unsettled'] }, { form: 'mirror', session: 's' }] }, 'timeout'))
    .toEqual({ failed: 'timeout', list: [{ failed: 'timeout', branch: lost }, { failed: 'timeout', mirror: lost }] })
  expect([unknownAnswers.verifyRun('timeout').kind, unknownAnswers.enqueueRun('timeout').kind, unknownAnswers.step('timeout').kind, unknownAnswers.writeIssue('timeout').kind,
    unknownAnswers.release('timeout').kind, unknownAnswers.allowRemoteCommands().kind]).toEqual(['unreadable', 'unknown', 'unfinished', 'unknown', 'failed', 'unknown'])
  expect(unknownAnswers.verifyTree('timeout')).toEqual({ kind: 'refused', why: expect.stringContaining('nothing merges') })
})
