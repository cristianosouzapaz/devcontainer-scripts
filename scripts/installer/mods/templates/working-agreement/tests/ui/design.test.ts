import { expect } from 'claude-code/testing'
import { test } from '../support/kit'
import type { ThemeKey } from 'claude-code'
import type { FlowView, IssueComment, ReadFailure } from '../../types'
import { flowDefinitions, resolveUnitFlow } from '../../hooks/domain/flow-definitions'
import { createEmptySession, createEmptyUnit } from '../../hooks/domain/records'
import type { Session, Unit } from '../../hooks/domain/records'
import { withStates } from '../../hooks/domain/step-states'
import type { Position } from '../../hooks/domain/step-states'
import { toFlowRow } from '../../hooks/domain/rows'
import { keyWidth } from '../../hooks/ui/theme'
import { buildView } from '../../hooks/ui/view-model'
import { handoffRunningRefusal } from '../../hooks/features/handoff'
import { renderStatusText } from '../../hooks/ui/status-text'
import { pushedCloseOut, diagnoseRuns, diagnosisComment } from '../support/builders'
import { checkTheme, expectText, mountPane, readFlowStatus, readPromptContext, runFlowCommand, serveDisplayed, startSession, textOf } from '../support/helpers'
import type { DrawnNode } from '../support/helpers'
import { createWorld } from '../support/world'

interface DiagnoseComments { comments: IssueComment[] | ReadFailure }
interface Displayed { value: FlowView }

const themeKeys: ThemeKey[] = ['text', 'inverseText', 'inactive', 'subtle', 'suggestion', 'remember', 'success', 'error', 'warning', 'merged', 'claude', 'permission', 'planMode', 'autoAccept', 'promptBorder', 'bashBorder', 'ide', 'diffAdded', 'diffRemoved', 'diffAddedDimmed', 'diffRemovedDimmed', 'diffAddedWord', 'diffRemovedWord']
const declared: Session = { ...createEmptySession('sid'), flow: 'fix', unit: { branch: 'feature/a-long-branch-name', issues: [1] }, issues: [1], info: { 1: { title: 'A long issue title', labels: ['ready-for-agent', 'needs-triage', 'needs-info'] } } }

function position(current = 'diagnose', overrides: Partial<Position> = {}): Position {
  const flow = flowDefinitions.flows['fix']!
  const index = flow.steps.findIndex(step => step.id === current)
  const states = flow.steps.map((step, i) => ({ step, isError: false, isWaitingApproval: false, state: i < index ? 'done' as const : i === index ? 'current' as const : 'pending' as const, fact: 'a fact to act on' }))
  return { flow, unit: createEmptyUnit(), git: { kind: 'absent' }, slice: null, states, current: states[index] ?? null, verify: { fact: 'no pass', isVerified: false, isReached: false }, checks: 'off', isConcluded: false, ...overrides }
}

for (const columns of [30, 60]) {
  test(`Flow redraw at ${columns} columns preserves fixed parts and yields context`, async ($, on) => {
    createWorld(on, { branch: 'feat' })
    const slice = { base: 'a', end: 'b', tree: 'tree', baseTree: 'base', commits: 1, isClean: true, isFrozen: true, isRewritten: false, isShared: false }
    const session: Session = { ...declared, blocked: { edits: 2 }, handoff: { state: 'failed', reason: 'unavailable' } }
    const base = buildView(session, withStates(position('diagnose', { slice, unit: { ...createEmptyUnit(), runs: diagnoseRuns } }), session), { reason: 'unreachable', readAt: null }, false)
    const displayed: Displayed = { value: { ...base, hasRunLog: true, footer: { action: 'continue', isRunning: false },
      notes: [...base.notes, toFlowRow({ kind: 'checkout', value: "other, not this unit's branch" })],
      violations: [{ ...toFlowRow({ kind: 'violation', value: 'a commit appeared' }), factId: 'v' }, { ...toFlowRow({ kind: 'unchecked', value: 'could not check' }), factId: 'u' }],
      steps: [...base.steps, { isError: false, isMerged: false, isRewritten: false, id: 'tickets', symbol: '↷', label: 'Tickets', state: 'skipped', detail: 'optional for this unit' }] } }
    serveDisplayed(on, displayed)
    const ui = await mountPane($, { columns: 60 })
    await ui.redraw({ title: 'Flow', isFocused: true, bodyColumns: columns, placement: 'dock', scroll: { offset: 0, bodyRows: 50 }, view: {} })
    checkTheme(await ui.drawn(), themeKeys)
    expect((await ui.find({ type: 'Box' }))?.props['backgroundColor']).toBeUndefined()
    await expectText(ui, '✓ ', { color: 'success' })
    await expectText(ui, '▸ ', { color: 'suggestion' })
    await expectText(ui, '○ ', { color: 'inactive' })
    await expectText(ui, '↷ ', { color: 'inactive' })
    // why: at 30 columns a fact is cut at a word boundary, so its first words survive; with a red and no comments read, Diagnose is off the normal path.
    await expectText(ui, columns === 30 ? 'issue…' : 'issue comments unavailable', { color: 'text', wrap: 'truncate-end' })
    await expectText(ui, columns === 30 ? 'optional for…' : 'optional for this unit', { color: 'inactive', wrap: 'truncate-end' })
    await expectText(ui, 'feature/a-long-branch-name', { color: 'text', wrap: 'truncate-middle' })
    // why: a keyed row is coloured as a note is: the key carries the severity, the value and its suffix stay plain; a frozen branch is info.
    await expectText(ui, 'frozen', { color: 'text' })
    await expectText(ui, 'Branch', { color: 'text' })
    await expectText(ui, 'GitHub', { color: 'warning' })
    // why: the GitHub row wraps under the value column, so its first line starts the failure.
    expect((await ui.findAll({ type: 'Text' })).find(node => node.text.startsWith('read failed') && node.props['color'] === 'text' && node.props['wrap'] === 'wrap')).toBeDefined()
    await expectText(ui, columns === 30 ? ' ready-for-a… ' : ' ready-for-agent ', { color: 'text', backgroundColor: 'subtle', wrap: 'truncate-end' })
    for (const [key, color] of [['Checkout', 'warning'], ['Violation', 'error'], ['Unchecked', 'warning'], ['Blocked', 'text'], ['Handoff', 'error']]) await expectText(ui, key!, { color, weight: 'semibold' })
    // why: an error row names its act on a line of its own under the value column.
    await expectText(ui, columns === 30 ? '→ start the' : '→ start the handoff again: /flow handoff', { color: 'text', wrap: 'wrap' })
    await expectText(ui, columns === 30 ? 'a commit' : 'a commit appeared', { color: 'text', wrap: 'wrap' })
    await expectText(ui, columns === 30 ? 'could not' : 'could not check', { color: 'text', wrap: 'wrap' })
    const boxes = await ui.findAll({ type: 'Box' })
    for (const text of ['✓ ', 'Diagnose', ' · ', 'Branch', base.progress, ' · frozen']) {
      expect(boxes.find(box => box.props['flexShrink'] === 0 && textOf(box) === text)).toBeDefined()
    }
    const pillRows = boxes.filter(box => box.props['gap'] === 2 && box.children.some(child => (child as DrawnNode).props?.['backgroundColor'] === 'subtle'))
    expect(pillRows).toHaveLength(columns === 30 ? 3 : 2)
    expect(renderStatusText(displayed.value)).toContain('↷ Tickets · optional for this unit')
    expect(boxes.find(box => textOf(box).includes('dismiss') && box.props['marginTop'] === 1 && box.props['paddingLeft'] === keyWidth)).toBeDefined()
    expect(boxes.find(box => textOf(box).includes('Run log') && box.props['alignItems'] === 'flex-end')?.props['flexDirection']).toBe(columns < 44 ? 'column' : 'row')
    expect(textOf(await ui.drawn())).not.toContain('History')
    expect(textOf(await ui.drawn())).not.toContain('run /')
    displayed.value = buildView(declared, withStates(position('diagnose', { slice: { ...slice, isRewritten: true } }), declared), { reason: 'not authenticated — run gh auth login', readAt: null }, false)
    await ui.redraw()
    await expectText(ui, 'rewritten', { color: 'text' })
    await expectText(ui, 'Branch', { color: 'error' })
    await expectText(ui, '? ', { color: 'inactive' })
    expect(displayed.value.progress).toMatch(/^\d+\/\d+$/)
    expect(textOf(await ui.drawn())).not.toContain('History')
    expect(renderStatusText(displayed.value)).not.toContain('History')
    await expectText(ui, columns === 30 ? 'read failed' : 'read failed (not authenticated — run gh auth', { color: 'text', wrap: 'wrap' })
    checkTheme(await ui.drawn(), themeKeys)
    await ui.unmount()
  })
}

test('merged PR and failing CI draw their own symbols, facts and theme keys', async ($, on) => {
  createWorld(on, { branch: 'feat' })
  const concluded = position('pr', { isConcluded: true, pullRequest: { number: 318, state: 'MERGED' } })
  const displayed = { value: buildView(declared, concluded, null, false) }
  serveDisplayed(on, displayed)
  const ui = await mountPane($, { columns: 60 })
  expect(textOf(await ui.drawn())).toContain('✓ PR #318 · merged')
  expect(renderStatusText(displayed.value)).toContain('✓ PR #318 · merged')
  await expectText(ui, '✓ ', { color: 'merged' })
  await expectText(ui, 'PR #318', { color: 'text' })
  await expectText(ui, 'merged', { color: 'merged' })
  checkTheme(await ui.drawn(), themeKeys)
  const failing = position('pr')
  displayed.value = buildView(declared, { ...failing, states: failing.states.map(entry => ({ ...entry, isError: true, fact: 'CI failing: mods' })) }, null, false)
  await ui.redraw()
  await expectText(ui, '✗ ', { color: 'error' })
  await expectText(ui, 'CI failing: mods', { color: 'error', wrap: 'truncate-end' })
  expect(textOf(await ui.drawn())).not.toContain('waiting for CI')
  expect(renderStatusText(displayed.value)).toContain('✗ PR · CI failing: mods')
  checkTheme(await ui.drawn(), themeKeys)
  await ui.unmount()
})

for (const [name, unit, info, fact, full = fact] of [
  ['approval', { runs: diagnoseRuns }, { comments: [diagnosisComment] }, 'waiting for /flow approve'],
  ['approval not in cache', { runs: diagnoseRuns, approval: diagnosisComment.url }, { comments: [] }, 'approval not in cached comments',
    `approval not in cached comments: the approved comment ${diagnosisComment.url} is not among the comments session`],
  ['comments unavailable', { runs: diagnoseRuns }, { comments: { error: 'comments unreadable' } }, 'issue comments unavailable', 'comments unreadable'],
] as [string, Partial<Unit>, DiagnoseComments, string, string?][]) {
  test(`Diagnose pane and status wording: ${name}`, async ($, on) => {
    createWorld(on, { branch: 'feat' })
    const session: Session = { ...declared, issues: [1], info: { 1: { title: 'bug', labels: [], ...info } } }
    const located = position('diagnose', { unit: { ...createEmptyUnit(), skips: [{ step: 'triage', reason: 'the fixture starts at Diagnose' }], ...unit } })
    const view = buildView(session, withStates(located, session), null, false)
    serveDisplayed(on, { value: view })
    const ui = await mountPane($, { columns: 60 })
    await expectText(ui, fact, { color: 'text', wrap: 'truncate-end' })
    expect(renderStatusText(view)).toContain(`${name === 'approval' ? '●' : '▸'} Diagnose · ${full}`)
    await ui.unmount()
  })
}

test('dismiss hotkey clears the displayed violation and its button', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: { violations: [{ factId: 'v', kind: 'default-tree', fact: { root: '/repo', before: 't1', after: 't2' }, sessionId: 'sid', toolUseIds: ['turn t1'], start: 1, end: 2 }] } })
  await readFlowStatus($)
  const ui = await mountPane($, { columns: 60 })
  expect(await ui.findAll({ type: 'Text', text: 'Violation' })).toHaveLength(1)
  expect((await ui.find({ type: 'Button', text: 'dismiss' }))?.props['hotkey']).toBe('d')
  await ui.press({ key: 'dismiss' })
  await ui.redraw()
  expect(await ui.findAll({ type: 'Text', text: 'Violation' })).toHaveLength(0)
  expect(await ui.findAll({ type: 'Button', text: 'dismiss' })).toHaveLength(0)
  await ui.unmount()
})

test('removing pane hints leaves the human step instruction intact', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: { flow: 'large-feature', issues: [], info: {} } })
  const status = await readFlowStatus($)
  expect(status).not.toContain('run /wayfinder')
  expect(await readPromptContext($)).toContain('/wayfinder')
})

for (const current of ['triage', 'diagnose']) {
  test(`${current} keeps its current symbol even with an error judgement`, async ($, on) => {
    createWorld(on, { branch: 'feat' })
    const state = position(current)
    const view = buildView(declared, { ...state, states: state.states.map(entry => ({ ...entry, isError: true })) }, null, false)
    serveDisplayed(on, { value: view })
    const ui = await mountPane($, { columns: 60 })
    await expectText(ui, '▸ ', { color: 'suggestion' })
    expect(await ui.findAll({ type: 'Text', text: '✗ ' })).toHaveLength(0)
    await ui.unmount()
  })
}

for (const action of ['start', 'continue'] as const) {
  test(`the ${action} footer button dispatches its session action`, async ($, on) => {
    on('command.run', { command: 'clear' }, (_$, event, next) => { chat.id = 'next'; return next(event) })
    const { chat, commands, prompts, sessions, views, clock } = createWorld(on, { branch: 'feat', ahead: 1 }, action === 'start'
      ? { ...pushedCloseOut, session: { ...pushedCloseOut.session, isLong: true } }
      : { session: { isLong: true } })
    // why: only the start action asserts that no prompt follows; a session start's length check would redraw the continue footer.
    if (action === 'start') await startSession($)
    await readFlowStatus($)
    const ui = await mountPane($, { columns: 60 })
    const key = action === 'start' ? 'n' : 'c'
    const label = action === 'start' ? 'Start new session' : 'Continue in new session'
    const button = await ui.find({ key })
    expect(button?.props['label']).toBe(label)
    expect(button?.props['hotkey']).toBe(key)
    expect(button?.props['dimColor']).toBe(false)
    expect((await ui.findAll({ type: 'Box' })).some(box => box.props['flexShrink'] === 0 && textOf(box) === label)).toBe(true)
    checkTheme(await ui.drawn(), themeKeys)
    await ui.press({ key })
    await clock.settle()
    expect(commands).toEqual(action === 'start' ? ['clear'] : ['handoff'])
    if (action === 'start') {
      expect(sessions.get('next')?.unit ?? null).toBeNull()
      expect(prompts).toEqual([])
      expect(views.at(-1)).toBeNull()
      expect(await readFlowStatus($)).toContain('No flow declared')
    }
    await ui.unmount()
  })
}

test('a running handoff keeps Continue dimmed even for a finished unit and ignores presses', async ($, on) => {
  const { commands, clock, logs } = createWorld(on, { branch: 'feat', ahead: 1 }, { ...pushedCloseOut, session: { ...pushedCloseOut.session, handoff: { state: 'running', key: 'sid:1', isAutomatic: false, startedAt: 1, document: '/tmp/handoff-sid-1.md' } } })
  await readFlowStatus($)
  const ui = await mountPane($, { columns: 60 })
  const button = await ui.find({ key: 'c' })
  expect(button?.props['label']).toBe('Continue in new session')
  expect(button?.props['hotkey']).toBe('c')
  expect(button?.props['dimColor']).toBe(true)
  expect(await ui.find({ key: 'n' })).toBeUndefined()
  await ui.press({ key: 'c' })
  await clock.settle()
  expect(commands).toEqual([])
  expect(logs.filter(entry => entry.text.includes('Continue in new session is ignored: a handoff is already running'))).toHaveLength(1)
  await ui.unmount()
})

// contract: a Start new session press while this load holds a handoff its record does not show starts nothing and toasts the refusal /flow handoff gives
test('Start new session pressed while a handoff runs off the record clears nothing and toasts the running refusal', async ($, on) => {
  const fault = { isArmed: false }
  // why: a throwing write hook is skipped by the engine, which then writes anyway; a missed compare-and-set really fails the write.
  const world = createWorld(on, { branch: 'feat', ahead: 1 }, { ...pushedCloseOut, missSessionWrite: value => fault.isArmed && value.handoff?.state === 'running' })
  await startSession($)
  await readFlowStatus($)
  const ui = await mountPane($, { columns: 60 })
  fault.isArmed = true
  // why: the start's record write throws, so the command may fail; this load still holds the run it started.
  await runFlowCommand($, 'handoff').catch(() => undefined)
  await world.clock.settle()
  await ui.press({ key: 'n' })
  await world.clock.settle()
  expect({ clears: world.commands.filter(command => command === 'clear'), toasts: world.toasts }).toEqual({ clears: [], toasts: [handoffRunningRefusal] })
  await ui.unmount()
})

// contract: the pane draws the key of a deleted Branch in the error colour and the key of an idle unit's Merge in the warning colour
test('the pane draws a deleted Branch key in error and an idle Merge key in warning', async ($, on) => {
  createWorld(on, { branch: 'feat' })
  const childFlow = resolveUnitFlow(flowDefinitions.flows['fix']!, true)
  const states = childFlow.steps.map((step, index) => ({ step, isError: false, isWaitingApproval: false, state: index < childFlow.steps.length - 1 ? 'done' as const : 'current' as const }))
  const child = { ...position(), flow: childFlow, states, current: states.at(-1)! }
  const git = { kind: 'found' as const, value: { root: '/r', branch: 'a', head: 'c9', base: 'par', isUpToDate: true } }
  const deleted = { parent: 'par', state: 'deleted-unmerged' as const, branch: 'a', end: 'c9', command: 'git branch a c9' }
  const displayed: Displayed = { value: buildView(declared, { ...child, git, integration: deleted }, null, false) }
  serveDisplayed(on, displayed)
  const ui = await mountPane($, { columns: 60 })
  await expectText(ui, 'Branch', { color: 'error' })
  displayed.value = buildView(declared, { ...child, integration: { parent: 'par', state: 'pending', command: 'git -C /par merge --no-ff a' } }, null, false)
  await ui.redraw()
  await expectText(ui, 'Merge', { color: 'warning' })
  await ui.unmount()
})
