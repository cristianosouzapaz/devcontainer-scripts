import { expect } from 'claude-code/testing'
import { test } from '../support/kit'
import { buildChanged, buildParentGraph, diagnoseRuns, diagnosisComment, noFlow, verifyFile } from '../support/builders'
import { endTurn, inside, mountPane, readFlowStatus, readSurfaces, runFlowCommand, textOf } from '../support/helpers'
import { createGate, createWorld } from '../support/world'
import type { Checkout, Options } from '../support/world'
import { parChild } from '../support/parallel-worktrees'

const waiting: [string, Checkout, Options][] = [
  ['Diagnose', { branch: 'fix' }, { session: { flow: 'fix', info: { 1: { title: 'bug', labels: ['ready-for-agent'] } } },
    unit: { runs: diagnoseRuns }, comments: { 1: [diagnosisComment] }, issueLabels: { 1: ['ready-for-agent'] } }],
  ['Verify', buildChanged(), { verifyFile }],
]

test('a live Verify run leaves every step drawn in its real state', async ($, on) => {
  const gate = createGate()
  const { clock } = createWorld(on, buildChanged(),
    { verifyFile, approvedConfig: verifyFile, spawnGate: gate.promise })
  const pending = $.tool.call({ tool: 'mcp__working-agreement__verify' })
  await clock.settle()
  const pane = await mountPane($)
  const live = textOf(await pane.drawn())
  expect(live).toContain('✓ Code')
  expect(live).toContain('▸ Verify')
  expect(live).not.toContain('▸ Verify ·')
  gate.open()
  await clock.settle()
  await pending
  await pane.unmount()
})

for (const [step, checkout, options] of waiting) {
  test(`${step} waiting on a user approval reads ● on the pane, in the status and on the sidebar`, async ($, on) => {
    const world = createWorld(on, { ...checkout }, { ...options, herdrEnv: inside })
    expect(await readFlowStatus($)).toContain(`● ${step}`)
    await endTurn($)
    // why: the layer's turn-end reads run after the core's pane reread, so the label is the last report, not the last spawn.
    expect(world.runs.filter(run => run.includes('flow_step=')).at(-1)).toContain(`--token flow_step=● ${step} --token`)
    const pane = await mountPane($)
    expect(textOf(await pane.drawn())).toContain(`● ${step}`)
    await pane.unmount()
  })
}

test('Diagnose waiting on a user approval reads in progress while the turn runs and ● only once idle, alike on the pane and the sidebar', async ($, on) => {
  const [, checkout, options] = waiting[0]!
  const world = createWorld(on, { ...checkout }, { ...options, herdrEnv: inside })
  await $.turn.start({ text: 'go', turnId: 't' })
  expect(readSurfaces(world)).toEqual({ pane: '▸ Diagnose', sidebar: '▸ Diagnose' })
  await endTurn($)
  expect(readSurfaces(world)).toEqual({ pane: '● Diagnose', sidebar: '● Diagnose' })
})

test('a Verify config edited during its run reads ● with the approval fact, not the unrecorded run', async ($, on) => {
  const checkout: Checkout = buildChanged()
  const options: Options = { verifyFile, approvedConfig: verifyFile }
  options.afterSpawn = () => { checkout.tree = 'two'; options.verifyFile = JSON.stringify({ always: [['./edited.sh']] }) }
  createWorld(on, checkout, options)
  await $.tool.call({ tool: 'mcp__working-agreement__verify' })
  const pane = await mountPane($)
  const drawn = textOf(await pane.drawn())
  expect(drawn).toContain('● Verify · waiting for config approval')
  expect(drawn).not.toContain('code changed during Verify')
  await pane.unmount()
})

test('the declaration reply marks a step waiting on a user approval ●', async ($, on) => {
  createWorld(on, buildChanged(), { verifyFile, session: noFlow })
  expect((await runFlowCommand($, 'trivial')).text).toContain('● Verify')
})

test('an integrated child awaiting its parent reads ✓ Integrate on the pane, in the status and on the sidebar', async ($, on) => {
  const graph = buildParentGraph()
  const world = createWorld(on, { branch: 'a', graph: { ...graph, refs: { ...graph.refs, par: 'ma' } }, worktrees: { '/repo': { branch: 'a' }, '/par': { branch: 'par' } } },
    { ...parChild(), herdrEnv: inside })
  expect(await readFlowStatus($)).toContain("✓ Integrate · awaiting par's PR")
  await endTurn($)
  // why: the layer's turn-end reads run after the core's pane reread, so the label is the last report, not the last spawn.
  expect(world.runs.filter(run => run.includes('flow_step=')).at(-1)).toContain('--token flow_step=✓ Integrate --token')
  const pane = await mountPane($)
  expect(textOf(await pane.drawn())).toContain('✓ Integrate')
  await pane.unmount()
})
