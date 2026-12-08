import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'

import { buildParentGraph } from '../support/builders'
import { mountPane, readFlowStatus, seedEarlierLoadView, textOf } from '../support/helpers'
import { test } from '../support/kit'
import { parChild } from '../support/parallel-worktrees'
import { createGate, createWorld } from '../support/world'
import type { Checkout } from '../support/world'

/**
 * Checks out child `a`, past Commit, with `par` held by `/par` unless the parent is checked out nowhere.
 * @param isParentHeld - Whether a worktree holds `par`.
 * @returns The checkout.
 */
const childCheckout = (isParentHeld = true): Checkout => ({ branch: 'a', graph: buildParentGraph(),
  worktrees: { '/repo': { branch: 'a' }, ...(isParentHeld ? { '/par': { branch: 'par' } } : {}) } })

/**
 * Answers every copy with a result, and collects what was asked to be copied.
 * @param on - The hook registrar.
 * @param result - What the copy answers.
 * @returns The copies asked for.
 */
function answerCopies(on: On, result: { isCopied: true } | { isCopied: false; reason: 'no-clipboard' }): { text: string; surface?: string }[] {
  const copies: { text: string; surface?: string }[] = []
  on('ui.copy', (_$, e) => { copies.push({ text: e.text, surface: e.surface }); return { value: result } })
  return copies
}

test('the Merge row shows a copy button with hotkey m instead of the command', async ($, on) => {
  createWorld(on, childCheckout(), parChild())
  await readFlowStatus($)
  const ui = await mountPane($, { columns: 60 })
  const button = await ui.find({ key: 'copy' })
  expect(button?.props['hotkey']).toBe('m')
  expect(textOf(await ui.drawn())).not.toContain('--no-ff')
  await ui.unmount()
})

test('a unit with no pending merge has no copy button and no m hotkey', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: { flow: 'small-feature', issues: [1], info: { 1: { title: 'a', labels: [] } } } })
  await readFlowStatus($)
  const ui = await mountPane($, { columns: 60 })
  expect(await ui.find({ key: 'copy' })).toBeUndefined()
  expect((await ui.findAll({ type: 'Button' })).map(button => button.props['hotkey'])).not.toContain('m')
  await ui.unmount()
})

for (const [name, isParentHeld, command] of [['git -C', true, 'git -C /par merge --no-ff a'], ['git switch', false, 'git switch par && git merge --no-ff a']] as const) {
  test(`pressing copy copies the ${name} command on the surface of the press, the row reads copied and /flow status still names it`, async ($, on) => {
    createWorld(on, childCheckout(isParentHeld), parChild())
    const copies = answerCopies(on, { isCopied: true })
    await readFlowStatus($)
    const ui = await mountPane($, { columns: 60 })
    await ui.press({ key: 'copy' })
    expect(copies).toEqual([{ text: command, surface: 'terminal' }])
    expect(textOf(await ui.drawn())).toContain('copied')
    expect(await readFlowStatus($)).toContain(command)
    await ui.unmount()
  })
}

test('a refused copy shows its reason on the Merge row until the next refresh', async ($, on) => {
  createWorld(on, childCheckout(), parChild())
  answerCopies(on, { isCopied: false, reason: 'no-clipboard' })
  await readFlowStatus($)
  const ui = await mountPane($, { columns: 60 })
  await ui.press({ key: 'copy' })
  expect(textOf(await ui.drawn())).toContain('no-clipboard')
  await readFlowStatus($)
  expect(textOf(await ui.drawn())).not.toContain('no-clipboard')
  await ui.unmount()
})

test('the buttons the pane shows together never share a hotkey', async ($, on) => {
  createWorld(on, childCheckout(), { ...parChild(), session: { isLong: true } })
  await readFlowStatus($)
  const ui = await mountPane($, { columns: 60 })
  const hotkeys = (await ui.findAll({ type: 'Button' })).map(button => button.props['hotkey']).filter(Boolean)
  expect(hotkeys).toEqual(expect.arrayContaining(['m', 'c']))
  expect(new Set(hotkeys).size).toBe(hotkeys.length)
  await ui.unmount()
})

// contract: the Merge copy action records its outcome on the view current when the copy answers, and only while that view's Merge command is the one copied, so a paint that landed meanwhile stands and a newer command is never marked copied
test('a Merge copy that answers after a newer paint keeps that paint and marks no newer command copied', async ($, on) => {
  const checkout: Checkout = { branch: 'a', graph: buildParentGraph(), worktrees: { '/repo': { branch: 'a' }, '/par': { branch: 'par' } } }
  const world = createWorld(on, checkout, parChild())
  const copying = { ...createGate(), isAsked: false }
  on('ui.copy', async () => { copying.isAsked = true; await copying.promise; return { value: { isCopied: true } } })
  await readFlowStatus($)
  const ui = await mountPane($, { columns: 60 })
  const pressed = ui.press({ key: 'copy' })
  await world.clock.settle()
  const isAskedFirst = copying.isAsked
  checkout.worktrees = { '/repo': { branch: 'a' } }
  await readFlowStatus($)
  copying.open()
  await pressed
  await ui.unmount()
  const last = world.views.at(-1)
  expect({ isAskedFirst, merge: last?.notes.find(note => note.key === 'Merge')?.value, mergeCopy: last?.mergeCopy })
    .toEqual({ isAskedFirst: true, merge: 'git switch par && git merge --no-ff a', mergeCopy: undefined })
})

// contract: after a reload, while the store still holds the view an earlier load published, the pane draws this load's reread, and its open-issue and copy-merge actions still act
test('after a reload the pane draws the new load\'s state and its open and copy actions still work', async ($, on) => {
  const opened: string[][] = []
  createWorld(on, childCheckout(), { ...parChild(), gh: args => { if (args.join(' ') === 'issue view 1 --web') { opened.push(args); return { exitCode: 0 } } return undefined } })
  seedEarlierLoadView(on)
  const copies = answerCopies(on, { isCopied: true })
  await readFlowStatus($)
  const ui = await mountPane($, { columns: 60 })
  expect(await ui.find({ key: 'copy' })).toBeDefined()
  await ui.press({ key: 'open-1' })
  await ui.press({ key: 'copy' })
  expect({ opened: opened.length, copies, text: textOf(await ui.drawn()) })
    .toEqual({ opened: 1, copies: [{ text: 'git -C /par merge --no-ff a', surface: 'terminal' }], text: expect.stringContaining('copied') })
  await ui.unmount()
})
