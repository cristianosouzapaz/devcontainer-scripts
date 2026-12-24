import { expect } from 'claude-code/testing'

import { isReviewable, rowKinds, toFlowRow } from '../../hooks/domain/rows'
import type { Row, RowKind } from '../../hooks/domain/rows'
import type { FlowView } from '../../types'
import { checkRows, rowFaults } from '../support/row-invariant'
import { noFlow } from '../support/builders'
import { test } from '../support/kit'
import { createTestPort, createWorld } from '../support/world'

/** Whether a shape is a row a producer may emit: `true` or `false` at compile time. */
type IsRow<T> = T extends Row ? true : false

/** The shapes the Row type must accept, then those it must reject, each judged at compile time. */
type RowShapes = [
  IsRow<{ kind: 'handoff'; value: string }>, IsRow<{ kind: 'blocked'; value: string }>, IsRow<{ kind: 'violation'; value: string; review: string }>,
  IsRow<{ kind: 'handoff'; value: string; action: string }>, IsRow<{ kind: 'approve-waiting'; value: string; action: string }>, IsRow<{ kind: 'blocked'; value: string; action: string }>,
  IsRow<{ kind: 'config'; value: string; review: string }>,
]

// group: Row catalog
// contract: every error kind of the catalog declares an action and a condition lifecycle, and `d` reviews only kinds the catalog flags
test('the catalog gives every error kind an action, and flags the reviewable kinds', () => {
  const kinds = Object.entries(rowKinds as Record<string, RowKind>)
  expect({
    errorsWithoutAction: kinds.filter(([, kind]) => kind.severity === 'error' && !kind.action).map(([id]) => id),
    reviewable: kinds.filter(([id]) => isReviewable(id)).map(([id]) => id).sort(),
  }).toEqual({ errorsWithoutAction: [], reviewable: ['unchecked', 'violation'] })
})

// contract: toFlowRow sets a row's key, severity and action from its kind alone
test('toFlowRow takes the key, severity and action from the catalog', () => {
  expect([toFlowRow({ kind: 'blocked', value: '1 edit' }), toFlowRow({ kind: 'handoff', value: 'no room' })]).toEqual([
    { kind: 'blocked', key: 'Blocked', value: '1 edit', severity: 'info' },
    { kind: 'handoff', key: 'Handoff', value: 'no room', severity: 'error', action: rowKinds.handoff.action },
  ])
})

// contract: the Row type rejects a row of any kind that names its own action, and a review on a kind the catalog does not flag
test('the Row type enforces the catalog at compile time', () => {
  // why: the typecheck fails unless each shape is judged as listed, so the run only restates what compiling already proved.
  const judged: RowShapes = [true, true, true, false, false, false, false]
  expect(judged).toEqual([true, true, true, false, false, false, false])
})

// contract: the test world fails a test whose published view holds a row of a kind the catalog does not hold, or with a severity or an action other than its kind's
test('the test-world invariant catches a row missing from the catalog, and a severity or an action the catalog does not give', () => {
  const view: FlowView = { flow: 'Fix', progress: '', issues: [], pending: null, meta: [], labels: [], steps: [], footer: null, notes: [
    { kind: 'made-up', key: 'Process', value: 'x', severity: 'info' }, { kind: 'blocked', key: 'Blocked', value: '1 edit', severity: 'error' }, toFlowRow({ kind: 'queue', value: 'waiting' }),
    { kind: 'handoff', key: 'Handoff', value: 'no room', severity: 'error' }, { kind: 'queue', key: 'Queue', value: 'waiting', severity: 'info', action: 'wait' },
    { kind: 'approve-waiting', key: 'Approve', value: 'config', severity: 'warn', action: 'approve it' }, toFlowRow({ kind: 'approve-waiting', value: 'config' })] }
  checkRows(view)
  const seen = [...rowFaults]
  rowFaults.length = 0
  expect(seen).toEqual([
    'Process row of kind made-up, which the catalog does not hold', 'Blocked row of kind blocked with severity error, not the catalog\'s info',
    'Handoff row of kind handoff with action none, not the catalog\'s start the handoff again: /flow handoff', 'Queue row of kind queue with action wait, not the catalog\'s none',
    'Approve row of kind approve-waiting with action approve it, not the catalog\'s run the approval command from your own terminal',
  ])
})

// contract: the test world's direct port checks a view it patches against the row catalog, as it checks a view it writes
test('the test world checks a patched view against the row catalog', async (_$, on) => {
  const port = createTestPort(createWorld(on, { branch: 'main' }, { session: noFlow }))
  const view: FlowView = { flow: 'Fix', progress: '', issues: [], pending: null, meta: [], labels: [], steps: [], footer: null, notes: [] }
  await port.writeView(view)
  await port.patchView(current => ({ ...current, notes: [{ kind: 'handoff', key: 'Handoff', value: 'no room', severity: 'error' }] }))
  const seen = [...rowFaults]
  rowFaults.length = 0
  expect(seen).toEqual(['Handoff row of kind handoff with action none, not the catalog\'s start the handoff again: /flow handoff'])
})
