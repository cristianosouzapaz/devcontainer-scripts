import { expect } from 'claude-code/testing'

import { flowDefinitions } from '../../hooks/domain/flow-definitions'
import { composeFlowLine, composeStart } from '../../hooks/domain/instruction'
import type { Session, Unit } from '../../hooks/domain/records'
import type { Position, StepState } from '../../hooks/domain/step-states'
import { test } from '../support/kit'

const unit: Unit = { skills: [], verifyRuns: [], runs: [] }
const flow = flowDefinitions.flows['fix']!
const session: Session = { v: 1, sessionId: 'sid', unit: null, units: [], flow: 'fix', issues: [], info: {}, blocked: { edits: 0 }, gh: 'connected', isLong: false }
const slice = { base: 'a', end: 'b', tree: 'b', baseTree: 'a', commits: 1, isClean: true, isFrozen: false, isRewritten: false, isShared: false }

/**
 * Places the unit at its first step, with what a case changes.
 * @param overrides - What the case changes.
 * @returns The position.
 */
const positionOf = (overrides: Partial<Position> = {}): Position => {
  const states: StepState[] = flow.steps.map((step, index) => ({ step, isError: false, isWaitingApproval: false, state: index === 0 ? 'current' : 'pending' }))
  return { flow, unit, git: { kind: 'absent' }, states, current: states[0] ?? null, slice: null, verify: { fact: 'no verify command configured', isVerified: false, isReached: true }, checks: 'off', isConcluded: false, ...overrides }
}

// contract: a start that cannot be composed says why, and whether that ends the start or only holds it until the step is known again
test('a start refused for a rewritten history or an unknown integration end holds, and one for a concluded unit or no current step ends, each with its own reason', () => {
  const cases = {
    rewritten: composeStart(positionOf({ slice: { ...slice, isRewritten: true } }), session, 'Lead.'),
    unknownEnd: composeStart(positionOf({ integration: { parent: 'par', state: 'unknown-end' } as Position['integration'] }), session, 'Lead.'),
    concluded: composeStart(positionOf({ isConcluded: true }), session, 'Lead.'),
    noStep: composeStart(positionOf({ current: null }), session, 'Lead.'),
  }
  const summary = Object.fromEntries(Object.entries(cases).map(([name, result]) => [name, result.kind === 'refused' ? { isFinal: result.isFinal, reason: result.reason } : result.kind]))
  expect(summary).toEqual({
    rewritten: { isFinal: false, reason: 'the branch history it was declared on was rewritten, so which step is current is not known yet' },
    unknownEnd: { isFinal: false, reason: 'whether its integration ended is not known yet, so which step is current is not known' },
    concluded: { isFinal: true, reason: 'the unit concluded before its turn came' },
    noStep: { isFinal: true, reason: 'the unit had no current step left to start when its turn came' },
  })
  expect(composeStart(positionOf(), session, 'Lead.').kind).toBe('prompt')
})

// contract: a flow line whose position returns early, a rewritten history, an unknown integration end, a concluded or delivered unit, an integrated one or one with no current step, still carries the cancel sentence, known or unknown, and never a next action
test('every early flow line keeps the cancel sentence, known or unknown', () => {
  const positions = {
    rewritten: positionOf({ slice: { ...slice, isRewritten: true } }),
    unknownEnd: positionOf({ integration: { parent: 'par', state: 'unknown-end', branch: 'b', end: { kind: 'ambiguous' } } as Position['integration'] }),
    concluded: positionOf({ isConcluded: true }),
    delivered: positionOf({ current: null, integration: { parent: 'par', state: 'delivered' } as Position['integration'] }),
    integrated: positionOf({ current: null, integration: { parent: 'par', state: 'integrated' } as Position['integration'] }),
    noStep: positionOf({ current: null }),
  }
  for (const [name, position] of Object.entries(positions)) {
    const known = composeFlowLine(position, session, undefined, ['c1'])
    const unknown = composeFlowLine(position, session, undefined, { unknown: 'cannot list new/; check: ls /box/new' })
    expect({ name, known: known.includes('in_reply_to c1'), unknown: unknown.includes('whether this unit owes a cancel is unknown (cannot list new/; check: ls /box/new)') })
      .toEqual({ name, known: true, unknown: true })
    expect([known, unknown].some(line => line.includes('Next action'))).toBe(false)
  }
})
