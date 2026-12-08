import { expect } from 'claude-code/testing'

import { test } from '../support/kit'
import { noFlow } from '../support/builders'
import { declareFlow, readPaneCurrentStep, startSkill } from '../support/helpers'
import { refreshView } from '../../hooks/core/pane-view'
import { createGate, createTestPort, createWorld, root } from '../support/world'
import type { Options } from '../support/world'

const issueReads = (runs: string[]): number => runs.filter(run => run.includes('issue(number:')).length

test('a gh call that changes the issue labels reaches the pane before the next tick', async ($, on) => {
  const options: Options = { session: noFlow, issueLabels: { 1: ['needs-triage'] } }
  const { views, clock } = createWorld(on, { branch: 'fix' }, options)
  await declareFlow($, 'fix', [1])
  expect(readPaneCurrentStep(views)).toBe('Triage')
  await clock.advance(5000)
  options.issueLabels = { 1: ['ready-for-agent'] }
  await $.tool.call({ tool: 'Bash', command: 'gh issue edit 1 --remove-label needs-triage --add-label ready-for-agent' })
  await clock.settle()
  await startSkill($, 'diagnosing-bugs')
  await clock.settle()
  expect(readPaneCurrentStep(views)).toBe('Diagnose')
})

test('a Bash call that does not invoke gh reads no issue', async ($, on) => {
  const { runs, clock } = createWorld(on, { branch: 'fix' }, { session: noFlow, issueLabels: { 1: ['needs-triage'] } })
  await declareFlow($, 'fix', [1])
  await clock.advance(5000)
  const before = issueReads(runs)
  await $.tool.call({ tool: 'Bash', command: 'ls -la' })
  await clock.settle()
  expect(issueReads(runs)).toBe(before)
})

test('a tick during a run reaches the pane while the live run keeps updating', async ($, on) => {
  const gate = createGate()
  const options: Options = { session: noFlow, issueLabels: { 1: ['needs-triage'] }, spawnGate: gate.promise }
  const { views, liveRuns, clock } = createWorld(on, { branch: 'fix', isDirty: true, tree: 'red' }, options)
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  await declareFlow($, 'fix', [1])
  const pending = $.tool.call({ tool: 'mcp__working-agreement__run', argv: ['./check'] })
  await clock.advance(3000)
  options.issueLabels = { 1: ['ready-for-agent'] }
  await clock.advance(60000)
  const painted = liveRuns.length
  await clock.advance(3000)
  const step = readPaneCurrentStep(views)
  const durations = liveRuns.slice(painted).map(run => run?.duration ?? -1)
  gate.open()
  await pending
  expect(step).toBe('Diagnose')
  expect(durations.length).toBeGreaterThan(1)
  expect(durations).toEqual([...durations].sort((a, b) => a - b))
  expect(new Set(durations).size).toBe(durations.length)
  expect(liveRuns.at(-1)).toBe(null)
})

// contract: preservation: a flowless pane refresh reads the repository root once and draws no steps and no notes, as before the warm git read went
test('a flowless pane refresh runs the repository-root read once and draws no steps or notes', async ($, on) => {
  const world = createWorld(on, { branch: 'fix' }, { session: noFlow })
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  await world.clock.settle()
  const port = createTestPort(world)
  const rootReads: string[][] = []
  const counted = { ...port, processes: { ...port.processes, run: (argv: string[], options: Parameters<typeof port.processes.run>[1]) => {
    if (argv.join(' ') === 'git --no-optional-locks rev-parse --show-toplevel') rootReads.push([...argv])
    return port.processes.run(argv, options)
  } } }
  await refreshView(counted, { isForced: true })
  expect(rootReads).toHaveLength(1)
  const view = world.views.at(-1)
  expect(view?.steps ?? []).toEqual([])
  expect(view?.notes ?? []).toEqual([])
})
