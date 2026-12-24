import { expect } from 'claude-code/testing'

import type { WorkingAgreementPosition, WorkingAgreementRoute } from '../../types'
import { composeDelegatedLines } from '../../hooks/domain/delegated-steps'
import { test } from '../support/kit'

/** A unit at Code, as op 1's position answers it. */
const position = { current: { step: { label: 'Code', observe: 'none' }, label: 'Code' } } as unknown as WorkingAgreementPosition

/** Each branch op 1's route names, and the words of the layer's superseding line for it. */
const routes: [string, WorkingAgreementRoute, string][] = [
  ['Commit', { kind: 'commit', skill: null, isSkillRun: false }, 'stage the finished work with git add, commit it with the commit tool and go on'],
  ['Integrate', { kind: 'integrate', parent: 'par' }, 'the coordinator\'s step: reply done to its assignment; the coordinator integrates this unit into par with merge_child'],
  ['the Verify approval', { kind: 'verify-approval', approval: 'approve-cmd' }, 'send a question to the coordinator naming the command the user runs from their own terminal to approve the Verify config (approve-cmd)'],
  ['the hierarchy hold', { kind: 'hold', hold: 'h1' }, 'send a question to the coordinator naming the hold (h1)'],
  ['the ponytail start', { kind: 'ponytail' }, 'if the ponytail skill is not active in your context, start it first with the Skill tool, never by asking the user'],
]

for (const [name, route, words] of routes) {
  // contract: at the branch op 1's route names, a delegated unit gets the layer's superseding line first, and a user's unit gets no layer line
  test(`at ${name}, a delegated unit gets the layer's superseding line and a user's unit none`, () => {
    const view = { route, position, issues: [3] }
    const delegated = composeDelegatedLines(view, { kind: 'yes' })
    expect({ first: delegated[0], user: composeDelegatedLines(view, { kind: 'no' }) })
      .toEqual({ first: expect.stringContaining(`This unit is delegated, so at Code the next action is instead: ${words}`), user: [] })
  })
}

// contract: a route that names no branch adds no superseding line, only the delegated unit's standing lines
test('a route that names no branch adds no superseding line', () => {
  const lines = composeDelegatedLines({ route: { kind: 'none' }, position, issues: [3] }, { kind: 'yes' })
  expect(lines.some(line => line.includes('the next action is instead'))).toBe(false)
})

// contract: at the PR step with the delegation unreadable, a PR fact the core words alike for every unit gets the go-on note, and any other gets the stop, naming the step by its PR
test('at the PR step with the delegation unreadable, a shared PR fact goes on and any other stops at PR #n', () => {
  const failure = { what: 'the scope', error: 'EIO', check: 'scope.json' }
  const at = (factCode: string | null): string => composeDelegatedLines({ route: { kind: 'none' }, issues: [3], position: { current: {
    step: { label: 'PR', observe: 'pr.created' }, label: 'PR #7', factCode } } as unknown as WorkingAgreementPosition }, { kind: 'unreadable', failure })[0] ?? ''
  expect({ shared: at('pr-ambiguous'), other: at(null) })
    .toEqual({ shared: expect.stringContaining('Delegation: whether this unit is delegated is unknown'), other: expect.stringContaining('At PR #7, ') })
})
