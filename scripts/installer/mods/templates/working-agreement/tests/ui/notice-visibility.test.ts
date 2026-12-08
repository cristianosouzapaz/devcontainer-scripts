import { expect } from 'claude-code/testing'

import { toFlowRow } from '../../hooks/domain/rows'
import { readShownRows } from '../../hooks/ui/pane-layout'
import type { FlowRow, FlowView } from '../../types'
import { test } from '../support/kit'

const reviewed = toFlowRow({ kind: 'unchecked', value: 'the default branch could not be read at the end of a turn' })

/**
 * Builds a view whose reviewable row follows the rows a case puts before it.
 * @param before - The rows above it, or the values of plain rows.
 * @returns The view.
 */
const viewWith = (before: (string | FlowRow)[]): FlowView => ({
  flow: 'Fix', progress: '', issues: [], pending: null, meta: [], labels: [], steps: [], footer: null,
  notes: [...before.map(row => typeof row === 'string' ? toFlowRow({ kind: 'process-read', value: row }) : row), reviewed],
})

/**
 * Tells whether a render of the view certainly showed the reviewable row.
 * @param view - The view drawn.
 * @param columns - The body's width.
 * @param rows - How many rows the window shows.
 * @param hasLiveRun - Whether a live run is drawn above the notes.
 * @returns Whether it did.
 */
const isShown = (view: FlowView, columns: number, rows: number, hasLiveRun = false): boolean =>
  readShownRows(view, columns, { offset: 0, rows }, hasLiveRun).includes(reviewed)

// contract: a render counts a row as shown only when the whole view's extent above it, as drawn, is certainly within the window: never while a live run or a failed issue open, drawn above the notes, may push it down, never for a body too narrow to bound, and line breaks count as rows
test('a row counts as shown only when its extent is known to fit: no live run, a body wide enough, and every line break counted', () => {
  const view = viewWith([])
  expect({
    fits: isShown(view, 80, 50),
    live: isShown(view, 80, 50, true),
    narrow: isShown(view, 20, 50),
    multiline: isShown(viewWith([Array.from({ length: 40 }, () => 'x').join('\n')]), 80, 50),
    openFailure: isShown({ ...view, openFailure: { issue: 7, reason: 'no browser', url: 'https://github.com/o/r/issues/7' } }, 80, 50),
  }).toEqual({ fits: true, live: false, narrow: false, multiline: false, openFailure: false })
})

// contract: the extent a render bounds counts each row's action line, so a row an action pushes below the window is not counted as shown
test('an action line above a row counts toward its extent', () => {
  const acting = viewWith([toFlowRow({ kind: 'config', value: 'x' })])
  expect({ plain: isShown(viewWith(['x']), 80, 20), acting: isShown(acting, 80, 20) }).toEqual({ plain: true, acting: false })
})
