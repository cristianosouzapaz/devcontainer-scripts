import { expect } from 'claude-code/testing'

import { test } from '../support/kit'
import { flowDefinitions, resolveUnitFlow } from '../../hooks/domain/flow-definitions'
import { facts } from '../../hooks/domain/facts'
import { composeInstruction } from '../../hooks/domain/instruction'
import type { Session, Unit } from '../../hooks/domain/records'
import type { Position, StepState } from '../../hooks/domain/step-states'
import { symbol } from '../../hooks/ui/symbols'
import { buildView } from '../../hooks/ui/view-model'
import { rowLine } from '../../hooks/ui/status-text'

const unit: Unit = { skills: [], verifyRuns: [], runs: [] }
const flow = flowDefinitions.flows['fix']!
const childFlow = resolveUnitFlow(flow, true)
const integration = { parent: 'par', state: 'pending' as const, command: 'git -C /par merge --no-ff a' }

const session = (overrides: Partial<Session> = {}): Session => ({
  v: 1, sessionId: 'sid', unit: null, units: [], flow: 'fix', issues: [], info: {},
  blocked: { edits: 0 }, gh: 'connected', isLong: false, ...overrides,
})
const positionOf = (overrides: Partial<Position> = {}, currentIndex = 0): Position => {
  const states: StepState[] = flow.steps.map((step, index) => ({ step, isError: false, isWaitingApproval: false, state: index < currentIndex ? 'done' : index === currentIndex ? 'current' : 'pending' }))
  return { flow, unit, git: { kind: 'absent' }, states, current: states[currentIndex] ?? null, slice: null, verify: { fact: 'no verify command configured', isVerified: false, isReached: true }, checks: 'off', isConcluded: false, ...overrides }
}

/**
 * Places a child unit at Integrate, current or done.
 * @param isIntegrated - Whether the child is integrated, which leaves no current step.
 * @returns The position.
 */
const childAt = (isIntegrated: boolean): Position => {
  const states: StepState[] = childFlow.steps.map((step, index) => ({ step, isError: false, isWaitingApproval: false,
    state: index < childFlow.steps.length - 1 || isIntegrated ? 'done' : 'current', fact: step.id === 'integrate' ? isIntegrated ? 'in PR #9' : 'not merged into par' : undefined }))
  return positionOf({ flow: childFlow, states, current: isIntegrated ? null : states.at(-1)!,
    integration: isIntegrated ? { parent: 'par', state: 'integrated' as const, parentPullRequest: 9 } : integration })
}


test('the progress counts the steps settled out of all of them', () => {
  expect(buildView(session(), positionOf({}, 2), null, false).progress).toBe(`2/${flow.steps.length}`)
})

test('every issue is listed with its title, and the labels are the first issue\'s, the one the pane shows', () => {
  const view = buildView(session({
    issues: [1, 2], info: { 1: { title: 'one', labels: ['bug', 'ready'] }, 2: { title: 'two', labels: ['needs-info'] } },
  }), positionOf(), null, false)
  expect(view.issues).toEqual([{ number: 1, title: 'one', url: '' }, { number: 2, title: 'two', url: '' }])
  expect(view.labels).toEqual(['bug', 'ready'])
})

test('a flow that produces its issue says so until it exists', () => {
  const produced = { ...flow, issue: 'produced' as const }
  expect(buildView(session(), positionOf({ flow: produced }), null, false).pending).toBe('issue not yet created')
  expect(buildView(session({ issues: [1] }), positionOf({ flow: produced }), null, false).pending).toBeNull()
})

test('the Branch row names the branch without a commit count', () => {
  const git = { kind: 'found' as const, value: { root: '/r', branch: 'feat', head: 'c2', base: 'main', isUpToDate: true } }
  const view = buildView(session(), positionOf({ git }), null, false)
  expect(view.meta).toEqual([{ kind: 'branch', key: 'Branch', value: 'feat', severity: 'info' }])
})

// contract: a unit whose branch was deleted unmerged shows an error Branch row that names how to recover: restore the branch, or retire the unit
test('a deleted branch is an error row with its recovery', () => {
  const deleted = { parent: 'par', state: 'deleted-unmerged' as const, branch: 'a', end: 'c9', command: 'git branch a c9' }
  const git = { kind: 'found' as const, value: { root: '/r', branch: 'a', head: 'c9', base: 'par', isUpToDate: true } }
  const view = buildView(session(), { ...childAt(false), integration: deleted, git }, null, false)
  expect(view.meta.find(row => row.key === 'Branch')).toMatchObject({ kind: 'branch-deleted', suffix: 'deleted', severity: 'error', action: 'restore the branch, or retire the unit' })
})

test('the checkout indicator is a warning note rather than branch metadata', () => {
  const git = { kind: 'found' as const, value: { root: '/r', branch: 'other', head: 'c2', base: 'main', isUpToDate: true } }
  const view = buildView(session({ unit: { branch: 'feat', issues: [] } }), positionOf({ git }), null, false)
  expect(view.meta).toEqual([{ kind: 'branch', key: 'Branch', value: 'feat', severity: 'info' }])
  expect(view.notes).toEqual([{ kind: 'checkout', key: 'Checkout', value: "other, not this unit's branch", severity: 'warn' }])
})

test('blocked writes are counted in singular and plural', () => {
  const notesOf = (blocked: Session['blocked']) => buildView(session({ blocked }), positionOf(), null, false).notes
  expect(notesOf({ edits: 1 })).toEqual([{ kind: 'blocked', key: 'Blocked', value: '1 edit', severity: 'info' }])
  expect(notesOf({ edits: 2 })).toEqual([{ kind: 'blocked', key: 'Blocked', value: '2 edits', severity: 'info' }])
})

test('a step carries the mark of its state', () => {
  const view = buildView(session(), positionOf({}, 1), null, false)
  expect(view.steps.map(step => step.symbol).slice(0, 3)).toEqual([symbol.done, symbol.current, symbol.pending])
})

test('a done step after the current step shows as pending, a skipped one stays skipped, and neither is counted', () => {
  const position = positionOf({ pullRequest: { number: 5, state: 'OPEN' } }, 3)
  const states = position.states.map((entry): StepState => entry.step.observe === 'pr.created' ? { ...entry, state: 'done', fact: '✓ PR #5' }
    : entry.step.observe === 'commit' ? { ...entry, state: 'skipped', reason: 'covered' } : entry)
  const real = structuredClone(states)
  const view = buildView(session(), { ...position, states }, null, false)
  expect(view.progress).toBe(`3/${flow.steps.length}`)
  expect(view.steps.find(step => step.id === 'commit')).toMatchObject({ symbol: '↷', state: 'skipped', detail: 'covered' })
  expect(view.steps.at(-1)).toMatchObject({ symbol: '○', label: 'PR #5', state: 'pending', detail: undefined })
  expect(states).toEqual(real)
})

test('guidance reads the real states: a done human step after the current one is not handed over', () => {
  const steps = [flow.steps[2]!, { id: 'review', label: 'Review', skill: 'review', isHuman: true }, flow.steps.at(-1)!]
  const states: StepState[] = steps.map((step, index) => ({ step, isError: false, isWaitingApproval: false, state: (['current', 'done', 'pending'] as const)[index]! }))
  const position = positionOf({ flow: { ...flow, steps }, states, current: states[0]! })
  expect(buildView(session(), position, null, false).steps[1]).toMatchObject({ symbol: '○', state: 'pending' })
  expect(composeInstruction(position, session())).not.toContain('/review')
})

test('every step done renders done, without a current step to project from', () => {
  const position = positionOf({ pullRequest: { number: 5, state: 'OPEN' } }, flow.steps.length)
  const view = buildView(session(), { ...position, current: null }, null, false)
  expect(view.progress).toBe(`${flow.steps.length}/${flow.steps.length}`)
  expect(view.steps.every(step => step.symbol === symbol.done)).toBe(true)
})

test('the footer offers a fresh session once the unit finished, and not before', () => {
  expect(buildView(session(), positionOf(), null, false).footer).toBeNull()
  const done = positionOf({ pullRequest: { number: 5, state: 'OPEN' } }, flow.steps.length)
  expect(buildView(session(), { ...done, current: null }, null, false).footer).toEqual({ action: 'start', isRunning: false })
})

test('done steps omit their facts with an open PR', () => {
  const position = positionOf({ pullRequest: { number: 5, state: 'OPEN' } })
  const states = position.states.map(entry => ({ ...entry, state: 'done' as const, fact: entry.step.observe === 'verify.passed' ? 'passed' : entry.step.observe === 'pr.created' ? 'merged #5' : undefined }))
  const view = buildView(session(), { ...position, states, current: null }, null, false)
  expect(view.steps.find(step => step.label === 'Verify')?.detail).toBeUndefined()
  expect(view.steps.find(step => step.label === 'PR #5')).toMatchObject({ symbol: symbol.done, state: 'done', detail: undefined })
})

// contract: a Verify step done with no local check selected keeps saying it was left to CI, since nothing ran on the unit's tree
test('a done Verify step left to CI keeps its fact', () => {
  const position = positionOf({}, flow.steps.length)
  const states = position.states.map(entry => ({ ...entry, state: 'done' as const, fact: entry.step.observe === 'verify.passed' ? facts.leftToCi : undefined }))
  const view = buildView(session(), { ...position, states, current: null }, null, false)
  expect(view.steps.find(step => step.label === 'Verify')).toMatchObject({ symbol: symbol.done, state: 'done', detail: facts.leftToCi })
})

for (const handoff of [undefined, { state: 'failed', reason: 'failed' }, { state: 'running', key: 'sid:1', isAutomatic: false, startedAt: 1, document: '/tmp/handoff-sid-1.md' }] as const) {
  test(`finished and long footer chooses the action with ${handoff?.state ?? 'no handoff'}`, () => {
    const done = positionOf({ pullRequest: { number: 5, state: 'OPEN' } }, flow.steps.length)
    expect(buildView(session({ isLong: true, handoff }), done, null, false).footer).toEqual({
      action: handoff?.state === 'running' ? 'continue' : 'start', isRunning: handoff?.state === 'running',
    })
  })
}

test('long sessions and failed handoffs offer continuation before the unit finishes', () => {
  for (const state of [session({ isLong: true }), session({ handoff: { state: 'failed', reason: 'failed' } })]) {
    expect(buildView(state, positionOf(), null, false).footer).toEqual({ action: 'continue', isRunning: false })
  }
})

test('rewritten units never offer a fresh session for finished steps', () => {
  const done = positionOf({ slice: { base: 'a', end: 'b', tree: 'b', baseTree: 'a', commits: 1, isClean: true, isFrozen: false, isRewritten: true, isShared: false } }, flow.steps.length)
  expect(buildView(session(), done, null, false).footer).toBeNull()
})

test('a child before its merge shows Integrate current with its fact and the merge command as a note', () => {
  const view = buildView(session(), childAt(false), null, false)
  expect(view.steps.at(-1)).toMatchObject({ label: 'Integrate', symbol: '▸', detail: 'not merged into par' })
  // why: the idle unit waits on the merge, someone's routine step, so the row warns, as an approval it waits on does; the copy button is its only action.
  expect(view.notes).toContainEqual({ kind: 'merge-waiting', key: 'Merge', value: 'git -C /par merge --no-ff a', severity: 'warn' })
  expect(view.notes.map(rowLine).join('\n')).not.toContain('copy the merge command')
  expect(buildView(session(), { ...childAt(false), isWorking: true }, null, false).notes).toContainEqual({ kind: 'merge', key: 'Merge', value: 'git -C /par merge --no-ff a', severity: 'info' })
  expect(view.footer).toBeNull()
})

for (const [label, delegated, expected] of [
  ['a delegated child', { kind: 'yes' }, { kind: 'merge-coordinator', key: 'Merge', value: 'merge by the coordinator', severity: 'info' }],
  ['a child that is not delegated', { kind: 'no' }, { kind: 'merge-waiting', key: 'Merge', value: 'git -C /par merge --no-ff a', severity: 'warn' }],
  ['a child whose delegation is unreadable', { kind: 'unreadable', failure: { what: 'the spawn/ records', error: 'EACCES', check: '/flow status' } },
    { kind: 'merge-waiting', key: 'Merge', value: 'git -C /par merge --no-ff a', severity: 'warn' }],
] as const) {
  // contract: a delegated unit's Merge row names the coordinator's merge with no command and no action; any other, an unreadable delegation included, offers the command
  test(`${label} waiting on its merge shows the ${expected.kind} Merge row`, () => {
    const notes = buildView(session(), childAt(false), null, false, delegated).notes
    expect(notes.filter(note => note.key === 'Merge')).toEqual([expected])
    const status = notes.map(rowLine).join('\n')
    expect(status).not.toContain('copy the merge command')
    if (delegated.kind === 'yes') expect(status).not.toContain('git -C /par merge')
  })
}

test('an integrated child is finished: Integrate done with where it is delivered from, no merge note, and its flow line', () => {
  const position = childAt(true)
  const view = buildView(session({ issues: [1] }), position, null, false)
  expect(view.steps.every(step => step.symbol === symbol.done)).toBe(true)
  expect(view.steps.at(-1)).toMatchObject({ label: 'Integrate', state: 'done', detail: 'in PR #9' })
  expect(view.notes.some(note => note.key === 'Merge')).toBe(false)
  expect(view.footer).toEqual({ action: 'start', isRunning: false })
  expect(composeInstruction(position, session({ issues: [1] }))).toBe('Fix #1 — integrated into par; delivered by the Close out on par.')
})

test('a child with every step done but not integrated is not finished', () => {
  const position = { ...childAt(true), integration }
  expect(buildView(session(), position, null, false).footer).toBeNull()
  expect(composeInstruction(position, session())).toBe('Fix — all steps done.')
})
