import { expect } from 'claude-code/testing'
import { test } from '../../support/kit'
import type { IssueInfo, RunRecord } from '../../../types'
import { findFixGreen, judgeDiagnose } from '../../../hooks/domain/step-states'
import { describeDiagnoseNeed } from '../../../hooks/domain/instruction'
import { diagnosed, diagnoseRuns, diagnosisComment } from '../../support/builders'

const red = diagnoseRuns[0]!
const green = diagnoseRuns[1]!
const info = { 1: { title: 'bug', labels: [], comments: [diagnosisComment] } }
const cache = { kind: 'cache', sessionId: 'sid' } as const
const fresh = { kind: 'fresh' } as const

for (const runs of [[], [green]] as RunRecord[][]) {
  test(`Diagnose needs a failing run first, its normal state, with no fact: ${JSON.stringify(runs)}`, () => {
    expect(judgeDiagnose({ runs }, [1], info, cache)).toEqual({ done: false, need: 'red' })
  })
}

test('Diagnose is done by a red, a later comment and its approval, with no green and no code change', () => {
  const approved = { runs: [red], approval: diagnosisComment.url }
  expect(judgeDiagnose(approved, [1], info, cache)).toEqual({ done: true, approvedAt: Date.parse(diagnosisComment.createdAt) })
  expect(judgeDiagnose({ runs: [{ ...red, outcome: { kind: 'timeout', minutes: 1 } }], approval: approved.approval }, [1], info, cache).done).toBe(true)
})

test('a red recorded after the approval does not undo Diagnose, because the earliest red is the reference', () => {
  const later = { ...red, runId: 'later', tree: 'attempt', at: 50 }
  expect(judgeDiagnose({ runs: [later, red], approval: diagnosisComment.url }, [1], info, cache).done).toBe(true)
})

test('Diagnose waits for a comment strictly after the earliest red, then approval naming that comment', () => {
  const second = { ...red, runId: 'second', at: 5 }
  for (const at of [0.5, 1]) expect(judgeDiagnose({ runs: [red, second] }, [1], {
    1: { ...info[1], comments: [{ ...diagnosisComment, createdAt: new Date(at).toISOString() }] },
  }, cache)).toEqual({ done: false, need: 'comment' })
  expect(judgeDiagnose({ runs: [red] }, [1], info, cache)).toMatchObject({ fact: 'waiting for /flow approve', need: 'approval', isWaitingApproval: true })
  expect(judgeDiagnose({ runs: [red], approval: 'other' }, [1], info, cache).done).toBe(false)
})

test('findFixGreen needs a pass after the bound with an earlier red of the same argv on another tree', () => {
  const latest = { ...green, runId: 'latest', at: 4 }
  expect(findFixGreen([latest, red, green, { ...green, argv: ['unrelated'], runId: 'unpaired', at: 5 }], 0)).toEqual(latest)
  expect(findFixGreen([red, green, latest], 2)).toEqual(latest)
  expect(findFixGreen([red, green], 2)).toBeUndefined()
  expect(findFixGreen([red, { ...green, tree: red.tree }], 0)).toBeUndefined()
  expect(findFixGreen([red, { ...green, argv: ['other'] }], 0)).toBeUndefined()
  expect(findFixGreen([{ ...red, at: green.at }, green], 0)).toBeUndefined()
  expect(findFixGreen([{ ...red, outcome: { kind: 'timeout', minutes: 1 } }, green], 0)).toEqual(green)
})

test('a pinned red keeps Diagnose done whatever the retained runs hold, while the approved comment exists', () => {
  const { outcome, ...approvedRed } = red
  for (const runs of [[], [green], [{ ...red, runId: 'later', at: 50 }]]) {
    expect(judgeDiagnose({ runs, approval: diagnosisComment.url, approvedRed }, [1], info, cache)).toEqual({ done: true, approvedAt: Date.parse(diagnosisComment.createdAt) })
  }
  expect(judgeDiagnose({ runs: [], approval: diagnosisComment.url, approvedRed }, [1], { 1: { ...info[1], comments: [] } }, cache).fact).toBe('approval not in cached comments')
})

test('a pinned red takes only its own argv passing on another tree after the bound as the fix green', () => {
  const { outcome, ...approvedRed } = red
  const regressionRed = { ...red, argv: ['./regression'], runId: 'regression-red', at: 4 }
  const regressionGreen = { ...green, argv: ['./regression'], runId: 'regression-green', at: 5 }
  const fix = { ...green, runId: 'fix', at: 6 }
  expect(findFixGreen([regressionGreen, regressionRed], 3, approvedRed)).toBeUndefined()
  expect(findFixGreen([regressionGreen, fix, regressionRed], 3, approvedRed)).toEqual(fix)
  expect(findFixGreen([{ ...fix, tree: red.tree }], 3, approvedRed)).toBeUndefined()
  expect(findFixGreen([fix], 7, approvedRed)).toBeUndefined()
  expect(findFixGreen([regressionGreen, regressionRed], 3)).toEqual(regressionGreen)
})

// contract: a cache without the approved comment proves no absence: Diagnose reopens with a cache miss naming the session, never a deletion, while the approved comment among newer ones keeps it done
test('a cache without the approved comment reopens Diagnose as a cache miss naming its session', () => {
  const approved = { runs: [red], approval: diagnosisComment.url }
  const newer = { ...diagnosisComment, url: 'https://github.com/o/r/issues/1#issuecomment-2', createdAt: new Date(10).toISOString() }
  for (const comments of [[], [newer]]) {
    expect(judgeDiagnose(approved, [1], { 1: { ...info[1], comments } }, cache)).toMatchObject({ done: false, need: 'refresh', fact: 'approval not in cached comments',
      miss: { approval: diagnosisComment.url, sessionId: 'sid' }, detail: expect.stringContaining('session sid') })
  }
  expect(judgeDiagnose(approved, [1], { 1: { ...info[1], comments: [diagnosisComment, newer] } }, cache).done).toBe(true)
})

// contract: a fresh read without the approved comment waits for the approval of the newest replacement after the red, a delegated record never being one, and with none asks for a new diagnosis
test('a fresh read without the approved comment waits for a replacement after the red, never a delegated record', () => {
  const approved = { runs: [red], approval: diagnosisComment.url }
  const newer = { ...diagnosisComment, url: 'https://github.com/o/r/issues/1#issuecomment-2', createdAt: new Date(10).toISOString(), body: 'Cause: y.' }
  const decision = { url: 'https://github.com/o/r/issues/1#issuecomment-3', createdAt: new Date(11).toISOString(), body: '## Delegated decision\n\n### Question\nx' }
  expect(judgeDiagnose(approved, [1], { 1: { ...info[1], comments: [newer, decision] } }, fresh)).toEqual({ done: false, need: 'approval', fact: 'waiting for replacement approval',
    isWaitingApproval: true, command: `/flow approve ${newer.url}`, miss: { approval: diagnosisComment.url } })
  for (const comments of [[], [decision]]) {
    expect(judgeDiagnose(approved, [1], { 1: { ...info[1], comments } }, fresh)).toEqual({ done: false, need: 'reapprove', miss: { approval: diagnosisComment.url } })
  }
})

test('Diagnose displays unavailable issue and comment facts, including a comments read error', () => {
  expect(judgeDiagnose(diagnosed, [], {}, cache)).toEqual({ done: false, need: 'issue' })
  expect(judgeDiagnose(diagnosed, [1], {}, cache).fact).toBe('issue facts unavailable')
  expect(judgeDiagnose(diagnosed, [1], { 1: { error: 'issue missing' } }, cache)).toMatchObject({ fact: 'issue unreadable', detail: 'issue missing' })
  expect(judgeDiagnose(diagnosed, [1], { 1: { title: 'bug', labels: [] } }, cache).fact).toBe('issue comments unavailable')
  expect(judgeDiagnose(diagnosed, [1], { 1: { ...info[1], comments: { error: 'comments unreadable' } } }, cache)).toMatchObject({ fact: 'issue comments unavailable', detail: 'comments unreadable' })
  expect(judgeDiagnose(diagnosed, [], {}, cache)).toMatchObject({ need: 'issue' })
  const unreadableIssues: Record<string, IssueInfo>[] = [{}, { 1: { error: 'issue missing' } }, { 1: { title: 'bug', labels: [] } }, { 1: { ...info[1], comments: { error: 'comments unreadable' } } }]
  for (const unreadable of unreadableIssues) {
    expect(judgeDiagnose(diagnosed, [1], unreadable, cache)).toMatchObject({ need: 'comments' })
  }
})

test('Diagnose agent sentences follow the requirement, independently of pane wording', () => {
  const noComment = { 1: { ...info[1], comments: [] } }
  const cases = [
    [judgeDiagnose({ runs: [] }, [1], info, cache), 'Diagnose next needs a failing red run through the run tool'],
    [judgeDiagnose(diagnosed, [], {}, cache), 'Diagnose next needs the issue to exist, for the diagnosis comment'],
    [judgeDiagnose(diagnosed, [1], {}, cache), 'Diagnose cannot read the comments on #1 yet; retry, and if it keeps failing, stop and tell the user'],
    [judgeDiagnose({ runs: [red] }, [1], noComment, cache), "Diagnose next needs a diagnosis comment on #1 after the red run, then the user's /flow approve <comment URL>"],
    [judgeDiagnose(diagnosed, [1], noComment, cache), `Diagnose cannot find the approved comment ${diagnosed.approval} among the comments session sid caches for #1; run /flow status in session sid to retry refreshing; `
      + "a failed refresh retains the cache and proves no absence; if a successful fresh read of #1's comments still lacks the approved comment and holds no replacement after the red, "
      + "post a new diagnosis comment after the red run for the user's /flow approve"],
    [judgeDiagnose({ runs: [red] }, [1], info, cache), "Diagnose next needs the user's /flow approve <comment URL> naming the diagnosis comment after the red run"],
    [judgeDiagnose(diagnosed, [1], info, cache), 'Diagnose is done'],
  ] as const
  for (const [judgement, sentence] of cases) {
    expect(describeDiagnoseNeed(judgement.done ? undefined : judgement.need, [1], judgement.done ? undefined : judgement.miss)).toBe(sentence)
  }
  const missing = judgeDiagnose({ runs: [red] }, [12, 13], { 12: { ...info[1], comments: [] }, 13: { ...info[1], comments: [] } }, cache)
  expect(missing).toEqual({ done: false, need: 'comment' })
  expect(describeDiagnoseNeed(missing.done ? undefined : missing.need, [12, 13])).toBe("Diagnose next needs a diagnosis comment on #12 or #13 after the red run, then the user's /flow approve <comment URL>")
})
