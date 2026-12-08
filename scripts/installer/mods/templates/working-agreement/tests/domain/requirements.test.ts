import { expect } from 'claude-code/testing'
import { test } from '../support/kit'
import { flowDefinitions } from '../../hooks/domain/flow-definitions'
import { createEmptySession, createEmptyUnit } from '../../hooks/domain/records'
import { describeRequirement } from '../../hooks/domain/requirements'
import { resolveStepStates } from '../../hooks/domain/step-states'
import type { ChildUnit, Evidence, Position } from '../../hooks/domain/step-states'

test('fact codes keep next actions stable when the displayed facts are reworded', () => {
  const flow = flowDefinitions.flows['close-out']!
  const session = { ...createEmptySession('sid'), flow: 'close-out', issues: [1], unit: { branch: 'feature', issues: [1] } }
  const unit = createEmptyUnit()
  const evidence: Evidence = {
    git: { kind: 'absent' }, slice: null, verify: { isVerified: false, isReached: true, fact: 'reworded config fact', factCode: 'verify-config-missing' },
    checks: 'off', isConcluded: false, pullRequest: { number: 5, state: 'OPEN' },
  }
  for (const code of ['github-unreachable', 'read-failed', 'push-required'] as const) {
    const changed = { ...evidence, prFact: 'reworded delivery fact', prFactCode: code }
    const states = resolveStepStates(flow, session, unit, changed)
    const position: Position = { ...changed, flow, unit, states, current: null }
    const pr = states.find(state => state.step.observe === 'pr.created')!
    expect(describeRequirement(pr, session, position)).toBe({
      'push-required': 'stop and ask the user to push the branch to PR #5; before the unit counts as finished, record on the issue or PR any session context no issue captured (a dead end explored, an approach ruled out)',
      'github-unreachable': 'retry; if it keeps failing, stop and tell the user',
      'read-failed': 'stop and tell the user: reworded delivery fact',
    }[code])
    const verify = states.find(state => state.step.observe === 'verify.passed')!
    expect(describeRequirement(verify, session, position)).toContain('propose the minimum .claude/working-agreement.json')
  }
})

// contract: the PR step ends with the delivered label's Closes rule, after the record-context clause, with or without a skill; an integration branch's clause stays right after the body; a Trivial change's PR step never names the rule
test('the PR step ends with the delivered Closes rule, after the record-context clause, with or without a skill', () => {
  const unit = createEmptyUnit()
  const evidence: Evidence = { git: { kind: 'absent' }, slice: null, verify: { isVerified: true, isReached: true }, checks: 'off', isConcluded: false }
  const describe = (name: string, withSkill: boolean, children: ChildUnit[] = []): string => {
    const flow = flowDefinitions.flows[name]!
    const session = { ...createEmptySession('sid'), flow: name, issues: [1], unit: { branch: 'feature', issues: [1] } }
    const states = resolveStepStates(flow, session, unit, evidence)
    const pr = states.find(state => state.step.observe === 'pr.created')!
    return describeRequirement(withSkill ? pr : { ...pr, step: { ...pr.step, skill: undefined } }, session, { ...evidence, flow, unit, states, current: null, children })
  }
  const record = '; before the unit counts as finished, record on the issue or PR any session context no issue captured (a dead end explored, an approach ruled out)'
  const rule = '; the PR body also carries Closes #<n> for each open issue labelled delivered whose work was delivered elsewhere or without code'
  expect(describe('close-out', true)).toContain(`(body must carry Closes #1)${record}${rule}`)
  expect(describe('close-out', false)).toContain(`open the PR with gh pr create${record}${rule}`)
  for (const withSkill of [true, false]) expect(describe('close-out', withSkill).endsWith(rule)).toBe(true)
  const round = "; this branch is an integration branch: its round is delivered by a Close out, whose PR also closes the integrated child units' issues"
  const integrated: ChildUnit = { identity: { branch: 'b', issues: [3] }, state: 'integrated' }
  expect(describe('fix', true, [integrated])).toContain(`(body must carry Closes #1)${round}${record}${rule}`)
  expect(describe('trivial', false)).not.toContain('labelled delivered')
})
