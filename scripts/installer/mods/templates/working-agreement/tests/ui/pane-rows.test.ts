import { expect } from 'claude-code/testing'

import { coordinator } from '../support/builders'
import { mountPane, readFlowStatus, readKeyLabels, readStatusRow, textOf } from '../support/helpers'
import { test } from '../support/kit'
import { keyLabels, keyWidth } from '../../hooks/ui/theme'
import { createWorld, scopeFile } from '../support/world'

const watching = { ...coordinator, handoff: { state: 'failed' as const, reason: 'no single handoff document found' } }

/**
 * Reads a keyed row of `/flow status` with the lines its value wraps onto.
 * @param status - The status text.
 * @param key - The row's label.
 * @returns The row's first line and every indented line under it.
 */
function readKeyedRow(status: string, key: string): string[] {
  const lines = status.split('\n')
  const first = lines.findIndex(line => line.startsWith(`${key} `))
  if (first < 0) return []
  const rest = lines.slice(first + 1)
  const end = rest.findIndex(line => !line.startsWith(' '))
  return [lines[first] ?? '', ...rest.slice(0, end < 0 ? rest.length : end)]
}

// contract: with a coordinator's role record and a scope that hands triage over on disk, the pane and /flow status draw the session's Handoff row and no Delegating or Triage row
test('a coordinator\'s pane and /flow status show neither the issues it delegates nor its triage', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: watching })
  world.files.set(scopeFile('sid'), JSON.stringify({ v: 1, sessionId: 'sid', issues: [410, 464], coversCreated: false, triage: [410] }))
  const status = await readFlowStatus($)
  const ui = await mountPane($)
  const labels = await readKeyLabels(ui)
  expect(labels).toContain('Handoff')
  expect(readStatusRow(status, 'Handoff')).not.toBe('')
  for (const key of ['Delegating', 'Triage']) {
    expect(labels, key).not.toContain(key)
    expect(readStatusRow(status, key), key).toBe('')
  }
  await ui.unmount()
})

test('a pane row keeps a space after its label and wraps its value under the value column, never splitting a word', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: watching })
  await readFlowStatus($)
  const ui = await mountPane($, { columns: 34 })
  const lines = (await ui.findAll({ type: 'Text' })).map(found => found.text)
  const key = (await ui.findAll({ type: 'Box' })).find(box => box.props['flexShrink'] === 0 && textOf(box) === 'Handoff')
  expect(Number(key?.props['width'])).toBeGreaterThan('Handoff'.length)
  for (const line of ['not completed · no', 'single handoff', 'document found']) expect(lines, line).toContain(line)
  await ui.unmount()
})

test('every label a keyed row can carry is shorter than the key column', () => {
  expect(keyLabels.filter(label => label.length >= keyWidth)).toEqual([])
})

test('every label the pane and /flow status draw is shorter than the key column, so a space always follows it', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: watching })
  const status = (await readFlowStatus($)) ?? ''
  const ui = await mountPane($)
  const labels = await readKeyLabels(ui)
  expect(labels).toContain('Handoff')
  expect(labels.filter(label => label.length >= keyWidth)).toEqual([])
  for (const label of labels) expect(status.split('\n').filter(line => line.startsWith(label)).every(line => line[label.length] === ' ' || line[label.length] === undefined), label).toBe(true)
  await ui.unmount()
})

// contract: a handoff failure whose reason ends in the Handoff row's action shows that action once in the row
test('the Handoff row shows /flow handoff once when its reason ends in it', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: { ...coordinator, handoff: { state: 'failed', reason: 'no handoff document was found at /tmp/h.md; start the handoff again: /flow handoff' } } })
  const row = readKeyedRow((await readFlowStatus($)) ?? '', 'Handoff').join(' ').replace(/\s+/g, ' ')
  expect({ path: row.includes('/tmp/h.md'), commands: row.split('/flow handoff').length - 1 }).toEqual({ path: true, commands: 1 })
})
