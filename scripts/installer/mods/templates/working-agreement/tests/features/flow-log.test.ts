import { expect } from 'claude-code/testing'

import { test } from '../support/kit'
import { buildChangedCheckout, noFlow, verifyFile } from '../support/builders'
import { approveVerify, declareFlow, endTurn, readFlowStatus, runFlowCommand, startSkill } from '../support/helpers'
import { reportDoubt, reportGuardTimeout } from '../../hooks/core/guard-log'
import { outputCapUnits } from '../../hooks/lib/process'
import { createGate, createTestPort, createWorld, records } from '../support/world'
import type { Checkout, Graph, Options } from '../support/world'

interface LogLine { at: number; session: string; generation?: string; branch: string; issues: number[]; event: string; [field: string]: unknown }

const logs = `${records}/log/`
// why: gh's own words when the TCP dial to api.github.com times out: the request was never sent, so the read is retried.
const dialTimeout = { exitCode: 1, stderr: 'Post "https://api.github.com/graphql": dial tcp 140.82.121.6:443: i/o timeout' }

/**
 * Builds the options of a session with no flow on a repository whose issue 1 awaits triage, fresh for each test since tests change them.
 * @returns The world options.
 */
const untriaged = (): Options => ({ session: noFlow, issueLabels: { 1: ['needs-triage'] } })

/**
 * Reads every logged line, grouped by log file.
 * @param files - The world's files.
 * @returns Each log file's parsed lines.
 */
function readLogs(files: Map<string, string>): LogLine[][] {
  return [...files.entries()].filter(([path]) => path.startsWith(logs))
    .map(([, text]) => text.trimEnd().split('\n').map(line => JSON.parse(line) as LogLine))
}

/**
 * Reads the single log file's lines.
 * @param files - The world's files.
 * @returns Its parsed lines, or none when no log exists.
 */
function readLog(files: Map<string, string>): LogLine[] {
  const all = readLogs(files)
  expect(all.length).toBeLessThanOrEqual(1)
  return all[0] ?? []
}

test('a declaration logs a snapshot, then only the steps that changed with their cause', async ($, on) => {
  const options: Options = untriaged()
  const { files, clock } = createWorld(on, { branch: 'feat' }, options)
  await declareFlow($, 'small-feature', [1])
  await clock.settle()
  const [snapshot] = readLog(files)
  expect(snapshot).toMatchObject({ session: 'sid', branch: 'feat', issues: [1], event: 'snapshot', steps: { grill: 'current', spec: 'pending' } })
  expect(snapshot?.generation).toBeTruthy()
  await endTurn($)
  await clock.settle()
  expect(readLog(files)).toHaveLength(1)
  options.issueLabels = { 1: ['ready-for-agent'] }
  await startSkill($, 'grilling')
  await startSkill($, 'to-spec')
  await clock.advance(61000)
  await endTurn($)
  await clock.settle()
  const steps = readLog(files).filter(line => line.event === 'step')
  expect(steps).toContainEqual(expect.objectContaining({ step: 'grill', from: 'current', to: 'done', cause: ['skill grilling'] }))
  expect(steps).toContainEqual(expect.objectContaining({ step: 'spec', to: 'done', cause: ['turn end'] }))
  expect(steps).toContainEqual(expect.objectContaining({ step: 'code', from: 'pending', to: 'current' }))
  expect(steps.some(line => line.step === 'verify')).toBe(false)
})

test('a re-declaration on another identity starts a new log', async ($, on) => {
  const checkout: Checkout = { branch: 'feat', ahead: 0 }
  const { files, clock } = createWorld(on, checkout, { session: noFlow, issueLabels: { 1: ['ready-for-agent'], 2: ['ready-for-agent'] } })
  await declareFlow($, 'small-feature', [1])
  checkout.ahead = 1
  await declareFlow($, 'small-feature', [2])
  await clock.settle()
  expect(readLogs(files).map(lines => lines.find(line => line.event === 'snapshot')?.issues).sort()).toEqual([[1], [2]])
})

test('a deny is logged with its reason, and a skip only as the step it changed', async ($, on) => {
  const { files, clock } = createWorld(on, { branch: 'feature' })
  await endTurn($)
  const denied = await $.tool.call({ tool: 'Write', file_path: 'src/a.ts', content: '' })
  await runFlowCommand($, 'skip verify covered separately')
  await clock.settle()
  const lines = readLog(files)
  expect(lines).toContainEqual(expect.objectContaining({ event: 'deny', tool: 'Write', reason: denied.deny }))
  expect(lines).toContainEqual(expect.objectContaining({ event: 'step', step: 'verify', to: 'skipped' }))
})

test('only step transitions, denies, violations, guard timeouts and GitHub retries are logged', async ($, on) => {
  const checkout: Checkout = { branch: 'feat', ahead: 0 }
  const { files, clock } = createWorld(on, checkout, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] } })
  await declareFlow($, 'small-feature')
  await declareFlow($, 'small-feature', [1])
  await $.tool.call({ tool: 'Write', file_path: 'src/a.ts', content: '' })
  await runFlowCommand($, 'skip verify covered separately')
  await runFlowCommand($, 'handoff')
  await endTurn($)
  await clock.settle()
  const kept = new Set(['snapshot', 'step', 'deny', 'violation', 'guard-timeout', 'github-retry'])
  expect(readLogs(files).flat().map(line => line.event).filter(event => !kept.has(event))).toEqual([])
})

test('a GitHub call retried after a transient failure is logged with its command and error', async ($, on) => {
  const drops = { left: 0 }
  const { files, clock } = createWorld(on, { branch: 'feat' }, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] },
    gh: args => args.join(' ').includes('issue(number:') && drops.left-- > 0 ? dialTimeout : undefined })
  await declareFlow($, 'small-feature', [1])
  await clock.settle()
  drops.left = 1
  await readFlowStatus($)
  await clock.settle()
  expect(readLog(files)).toContainEqual(expect.objectContaining({ event: 'github-retry', attempt: 1, error: expect.stringContaining('i/o timeout') }))
})

// contract: a guard timeout and a call passed or refused on doubt each land in the unit's transition log as guard-timeout, with whether the retry recovered the check, or the tool and whether it passed
test('a guard timeout and a pass and a refusal on doubt are logged as guard-timeout', async (_$, on) => {
  const world = createWorld(on, { branch: 'feature' })
  // why: a real overrun cannot reach the log in the test world, whose own hooks are skipped past the budget, so the logger is called at its port seam.
  const port = createTestPort(world)
  reportGuardTimeout(port, { guard: 'tool.call', isRecovered: true })
  reportDoubt(port, 'tool.call', 'Bash', true)
  reportDoubt(port, 'tool.call', 'Bash', false)
  await world.clock.settle()
  expect(readLog(world.files).filter(line => line.event === 'guard-timeout')).toEqual([
    expect.objectContaining({ guard: 'tool.call', isRecovered: true }),
    expect.objectContaining({ guard: 'tool.call', tool: 'Bash', isPassed: true }),
    expect.objectContaining({ guard: 'tool.call', tool: 'Bash', isPassed: false }),
  ])
})

test('two chats on one unit append to the same log, each line naming its chat', async ($, on) => {
  const { files, clock, chat } = createWorld(on, { branch: 'feat' }, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] } })
  await declareFlow($, 'small-feature', [1])
  chat.id = 'second'
  await declareFlow($, 'small-feature', [1])
  await clock.settle()
  const lines = readLog(files)
  expect(new Set(lines.map(line => line.session))).toEqual(new Set(['sid', 'second']))
  expect(lines.filter(line => line.event === 'snapshot')).toHaveLength(2)
})

test('a failing append never fails the call and shows in /flow status until an append succeeds', async ($, on) => {
  const options: Options = { ...untriaged(), appendExitCode: 1 }
  const { files, clock } = createWorld(on, { branch: 'feat' }, options)
  expect((await declareFlow($, 'small-feature', [1])).deny).toBeUndefined()
  await clock.settle()
  expect(readLogs(files)).toEqual([])
  const status = await readFlowStatus($)
  expect(status).toContain('Log')
  expect(status).toContain('log append')
  expect(status).toContain('append failed')
  options.appendExitCode = undefined
  await runFlowCommand($, 'skip verify covered separately')
  await clock.settle()
  expect(await readFlowStatus($)).not.toContain('log append')
})

// contract: tee reads only its exit code, so an append whose echo passes the output cap still appends and answers done
test('an append whose echo passes the cap still appends', async ($, on) => {
  const options: Options = { ...untriaged(), teeOutput: 'x'.repeat(outputCapUnits + 1) }
  const { files, clock } = createWorld(on, { branch: 'feat' }, options)
  expect((await declareFlow($, 'small-feature', [1])).deny).toBeUndefined()
  await clock.settle()
  expect(readLog(files)[0]).toMatchObject({ event: 'snapshot' })
  expect(await readFlowStatus($)).not.toContain('log append')
})

test('/flow status names the unit log', async ($, on) => {
  const { files, clock } = createWorld(on, { branch: 'feat' }, untriaged())
  await declareFlow($, 'small-feature', [1])
  await clock.settle()
  const path = [...files.keys()].find(file => file.startsWith(logs))
  expect(await readFlowStatus($)).toContain(`Log         ${path}`)
})

test('the declaration sweep removes a log whose declaration is gone', async ($, on) => {
  const { files, clock } = createWorld(on, { branch: 'feat' }, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] } })
  const orphan = `${logs}0123abcd.jsonl`
  files.set(orphan, '{}\n')
  await declareFlow($, 'small-feature', [1])
  await clock.settle()
  expect(files.has(orphan)).toBe(false)
  expect(readLogs(files)).toHaveLength(1)
})

test('an issue attached to an issue-less unit carries its log under the new identity', async ($, on) => {
  const { files, clock } = createWorld(on, { branch: 'feat' }, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] } })
  await declareFlow($, 'small-feature')
  await clock.settle()
  await declareFlow($, 'small-feature', [1])
  await clock.settle()
  expect(readLog(files).filter(line => line.event === 'snapshot').map(line => line.issues)).toEqual([[], [1]])
})

test('a recorded violation is logged, and a started handoff is not', async ($, on) => {
  const graph: Graph = { commits: { a: { parents: [], files: {} } }, refs: { main: 'a', feature: 'a', 'origin/main': 'a' } }
  const checkout: Checkout = { branch: 'feature', graph }
  on('tool.call', { tool: 'Bash' }, () => {
    checkout.graph = { ...graph, commits: { ...graph.commits, b: { parents: ['a'], files: { file: 'changed' } } }, refs: { ...graph.refs, main: 'b' } }
    return { result: 'written' }
  })
  const { files, clock } = createWorld(on, checkout, { verifyFile })
  await $.turn.start({ text: 'go', turnId: 't' })
  await $.tool.call({ tool: 'Bash', command: './release.sh' })
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 't' })
  await runFlowCommand($, 'handoff')
  await clock.settle()
  const lines = readLog(files)
  expect(lines).toContainEqual(expect.objectContaining({ event: 'violation', action: 'recorded', kind: 'default-tree' }))
  expect(lines.filter(line => line.event === 'handoff')).toEqual([])
})

test('a deny whose record write loses every compare-and-set logs no line', async ($, on) => {
  const { files, clock } = createWorld(on, { branch: 'feature' }, { casMisses: 5 })
  const lost = await $.tool.call({ tool: 'Write', file_path: 'src/a.ts', content: '' })
  await clock.settle()
  expect(lost.deny).toBeTruthy()
  expect(readLogs(files).flat().filter(line => line.event === 'deny')).toEqual([])
  await $.tool.call({ tool: 'Write', file_path: 'src/b.ts', content: '' })
  await clock.settle()
  expect(readLog(files).filter(line => line.event === 'deny')).toHaveLength(1)
})

test('an older observation overtaken by a newer painted one logs no step', async ($, on) => {
  const gate = createGate()
  const options: Options = untriaged()
  const { files, clock } = createWorld(on, { branch: 'feat' }, options)
  await declareFlow($, 'small-feature', [1])
  await clock.settle()
  options.statusGate = gate.promise
  // why: the turn-end read takes the session before the skip, then waits on git status while the skip paints.
  const older = endTurn($)
  await clock.settle()
  await runFlowCommand($, 'skip verify covered separately')
  await clock.settle()
  gate.open()
  await older
  await clock.settle()
  const verify = readLog(files).filter(line => line.event === 'step' && line.step === 'verify')
  expect(verify).toEqual([expect.objectContaining({ from: 'pending', to: 'skipped' })])
})

test('a Verify done → current logs the fact it shows and the slice it was judged on', async ($, on) => {
  const world = createWorld(on, buildChangedCheckout(), { verifyFile })
  const { files, clock } = world
  approveVerify(world)
  await $.tool.call({ tool: 'mcp__working-agreement__verify' })
  await clock.settle()
  for (const path of [...files.keys()].filter(file => file.startsWith(`${records}/ok/`))) files.delete(path)
  await endTurn($)
  await clock.settle()
  const verifyLines = readLog(files).filter(line => line.event === 'step' && line.step === 'verify')
  const done = verifyLines.find(line => line.to === 'done')
  const current = verifyLines.find(line => line.from === 'done' && line.to === 'current')
  expect(done).toMatchObject({ from: 'current', to: 'done', base: 'c0', tree: expect.any(String) })
  expect(done?.fact).toBeUndefined()
  expect(current).toMatchObject({ from: 'done', to: 'current', fact: 'waiting for config approval', base: 'c0', tree: done?.tree, cause: ['turn end'] })
})

test('steps judged on an unreadable slice log no base and no tree', async ($, on) => {
  const options: Options = untriaged()
  const { files, clock } = createWorld(on, { branch: 'feat' }, options)
  await declareFlow($, 'small-feature', [1])
  await clock.settle()
  // why: a declaration refuses an unreadable slice, so the slice's worktree list fails only once the unit is declared, for the steps judged after it.
  options.failing = 'git worktree list --porcelain'
  options.issueLabels = { 1: ['ready-for-agent'] }
  await startSkill($, 'grilling')
  await startSkill($, 'to-spec')
  await clock.advance(61000)
  await endTurn($)
  await clock.settle()
  const steps = readLog(files).filter(line => line.event === 'step')
  expect(steps.length).toBeGreaterThan(0)
  for (const step of steps) {
    expect(step).not.toHaveProperty('base')
    expect(step).not.toHaveProperty('tree')
  }
})

test('a step that shows no fact, such as a skipped one, logs no fact', async ($, on) => {
  const { files, clock } = createWorld(on, { branch: 'feat' }, untriaged())
  await declareFlow($, 'small-feature', [1])
  await runFlowCommand($, 'skip verify covered separately')
  await clock.settle()
  const skipped = readLog(files).find(line => line.event === 'step' && line.step === 'verify')
  expect(skipped).toMatchObject({ from: 'pending', to: 'skipped', base: 'c0' })
  expect(skipped).not.toHaveProperty('fact')
})

test('a log keeps a line another writer appended unchanged and appends after it', async ($, on) => {
  const { files, clock } = createWorld(on, { branch: 'feat' }, untriaged())
  await declareFlow($, 'small-feature', [1])
  await clock.settle()
  const [path] = [...files.keys()].filter(file => file.startsWith(logs))
  const earlier = { at: 0, session: 'earlier', branch: 'feat', issues: [1], event: 'step', step: 'verify', from: 'done', to: 'current', cause: ['turn end'] }
  files.set(path!, `${JSON.stringify(earlier)}\n${files.get(path!)}`)
  await runFlowCommand($, 'skip verify covered separately')
  await clock.settle()
  const lines = readLog(files)
  expect(lines[0]).toEqual(earlier)
  expect(lines.at(-1)).toMatchObject({ event: 'step', step: 'verify', to: 'skipped' })
})

test('a line past the write cap keeps its event and drops its detail', async ($, on) => {
  const branch = `feat-${'x'.repeat(5000)}`
  const { files, clock } = createWorld(on, { branch }, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] } })
  await declareFlow($, 'small-feature', [1])
  await clock.settle()
  const snapshot = readLog(files).find(line => line.event === 'snapshot')
  expect(snapshot).toMatchObject({ session: 'sid', isTruncated: true })
  expect(snapshot?.branch).toBeUndefined()
  expect(snapshot?.steps).toBeUndefined()
})
