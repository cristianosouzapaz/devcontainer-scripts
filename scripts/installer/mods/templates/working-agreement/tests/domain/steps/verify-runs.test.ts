import { expect } from 'claude-code/testing'
import { test } from '../../support/kit'
import { approvalCommand, buildVerifyRun, diagnosisComment, fixed, noFlow, verifyFile } from '../../support/builders'
import { approveVerify, declareFlow, peerPrompt, readCurrentStep, readFlowStatus, readFoundGit, readPromptContext } from '../../support/helpers'
import { configBlob, createGate, createTestPort, createWorld, linearGraph, records, seedDelegation } from '../../support/world'
import type { Checkout, Options } from '../../support/world'
import { changed, config } from '../../support/verify-step'
import type { VerifyRecord } from '../../../types'
import { readUnitSlice } from '../../../hooks/core/unit-slice'
import { readVerifyState, writeVerifyEvidence } from '../../../hooks/core/verify'

test('commands changing the unit tree produce changed paths and no record', async ($, on) => {
  const checkout = { ...changed }
  const world = createWorld(on, checkout, { verifyFile, afterSpawn: () => { checkout.tree = 'mutated' } })
  approveVerify(world)
  const result = await $.tool.call({ tool: 'mcp__working-agreement__verify' })
  expect(result.result).toContain('commands change the tree; no record written')
  expect(result.result).toContain('src/a.ts')
  expect(world.sessions.get('sid')?.units[0]?.verifyRuns).toEqual([])
})

test('an empty Code change or a branch checked out nowhere refuses without recording', async ($, on) => {
  const checkout: Checkout = { branch: 'feat' }
  const world = createWorld(on, checkout, { verifyFile })
  expect((await $.tool.call({ tool: 'mcp__working-agreement__verify' })).result).toContain('Code is not done')
  checkout.worktrees = {}
  expect((await $.tool.call({ tool: 'mcp__working-agreement__verify' })).result).toContain('checked out nowhere')
  expect(world.sessions.get('sid')?.units[0]?.verifyRuns).toEqual([])
})

test('passes are bound to tree, base, config and recomputed command set; records stay bounded', async ($, on) => {
  const checkout: Checkout = { ...changed }
  const options: Options = { verifyFile }
  const world = createWorld(on, checkout, options)
  approveVerify(world)
  await $.tool.call({ tool: 'mcp__working-agreement__verify' })
  await $.tool.call({ tool: 'mcp__working-agreement__verify' })
  expect(world.sessions.get('sid')?.units[0]?.verifyRuns).toHaveLength(1)
  checkout.tree = 'two'
  expect(await readCurrentStep($)).toBe('Code')
  expect(await readFlowStatus($)).toContain('▸ Code · changed after Verify')
  checkout.tree = 'one'
  options.verifyFile = JSON.stringify({ always: [['different']] })
  expect(await readFlowStatus($)).toContain(approvalCommand(options.verifyFile))
})

for (const [scenario, run, unit, step] of [
  ['the recomputed command set on its base', {}, {}, 'Commit'],
  ['another command set', { commands: [['partial']] }, {}, 'Verify'],
  ['another config', { configBlob: 'other' }, {}, 'Verify'],
  ['another unit base unless it covers the selection', { commands: [['partial']] }, { base: 'c1' }, 'Code'],
  ['the selection it covers on another unit base', {}, { base: 'c1' }, 'Commit'],
] as const) {
  test(`a recorded pass counts only for ${scenario}`, async ($, on) => {
    const pass = { ...buildVerifyRun(), ...run }
    createWorld(on, { ...changed }, { approvedConfig: verifyFile, verifyFile, unit: { verifyRuns: [pass], ...unit } })
    expect(await readCurrentStep($)).toBe(step)
  })
}

test('the latest matching run decides: a failure after a pass on the same keys is not verified', async ($, on) => {
  const pass = buildVerifyRun({ runId: 'r1' })
  const failed = { ...pass, outcome: { kind: 'fail', code: 1, signal: null }, runId: 'r2', at: 2 }
  createWorld(on, { ...changed }, { approvedConfig: verifyFile, verifyFile, unit: { verifyRuns: [pass, failed] } })
  expect(await readCurrentStep($)).toBe('Verify')
})

test('the Verify check lets the latest of several matching runs decide', async (_$, on) => {
  const pass = { tree: 'one', base: 'c0', configBlob: configBlob(verifyFile), commands: [['./scripts/check.sh']], outcome: { kind: 'pass' as const }, runId: 'r1', at: 1, stage: 'unit' as const }
  const failed = { ...pass, outcome: { kind: 'fail' as const, code: 1, signal: null }, runId: 'r2', at: 2 }
  const world = createWorld(on, { ...changed }, { approvedConfig: verifyFile, verifyFile, unit: { verifyRuns: [pass] } })
  const port = createTestPort(world)
  const unit = world.sessions.get('sid')!.units[0]!
  const read = await readUnitSlice(port, unit.identity, unit, await readFoundGit(port))
  expect((await readVerifyState(port, read.isOk ? read.value : null, { ...unit, verifyRuns: [failed, pass] })).isVerified).toBe(false)
})

for (const [scenario, run, step] of [
  ['the same tree, config and selection', {}, 'Commit'],
  ['another config', { configBlob: 'other' }, 'Code'],
  ['another command set', { commands: [['partial']] }, 'Code'],
  ['another stage: a gate pass never counts as a unit pass', { stage: 'gate' }, 'Code'],
] as const satisfies [string, Partial<VerifyRecord>, string][]) {
  test(`a pass in another unit counts only for ${scenario}`, async ($, on) => {
    const world = createWorld(on, { ...changed }, { approvedConfig: verifyFile, verifyFile })
    const pass = { tree: 'one', base: 'c9', configBlob: configBlob(verifyFile), commands: [['./scripts/check.sh']], outcome: { kind: 'pass' as const }, runId: 'r460', at: 1, stage: 'unit' as const, ...run }
    await writeVerifyEvidence(createTestPort(world), pass, { branch: 'other', issues: [460] })
    expect(await readCurrentStep($)).toBe(step)
  })
}

test('the step fact and /flow status name the unit a borrowed pass ran in', async ($, on) => {
  const file = JSON.stringify(config)
  const world = createWorld(on, { ...changed, changed: ['docs/a.md'] }, { approvedConfig: file, verifyFile: file })
  const pass = { tree: 'one', base: 'c9', configBlob: configBlob(file), commands: [['lint'], ['docs'], ['second']], outcome: { kind: 'pass' as const }, runId: 'r460', at: 1, stage: 'unit' as const }
  const port = createTestPort(world)
  await writeVerifyEvidence(port, pass, { branch: 'other', issues: [460] })
  const unit = world.sessions.get('sid')!.units[0]!
  const read = await readUnitSlice(port, unit.identity, unit, await readFoundGit(port))
  expect((await readVerifyState(port, read.isOk ? read.value : null, unit)).fact).toBe('passed in #460')
  expect(await readFlowStatus($)).toContain('Run         r460 in #460')
})

test('the latest matching run decides across units: a later failure elsewhere undoes an own pass', async ($, on) => {
  const pass = { tree: 'one', base: 'c0', configBlob: configBlob(verifyFile), commands: [['./scripts/check.sh']], outcome: { kind: 'pass' as const }, runId: 'r1', at: 1, stage: 'unit' as const }
  const world = createWorld(on, { ...changed }, { approvedConfig: verifyFile, verifyFile, unit: { verifyRuns: [pass] } })
  await writeVerifyEvidence(createTestPort(world), { ...pass, outcome: { kind: 'fail', code: 1, signal: null }, runId: 'r2', at: 2 }, { branch: 'other', issues: [460] })
  expect(await readCurrentStep($)).toBe('Verify')
})

test('a Verify run records its evidence repository-wide with the unit it ran in', async ($, on) => {
  const world = createWorld(on, { ...changed }, { verifyFile })
  approveVerify(world)
  await $.tool.call({ tool: 'mcp__working-agreement__verify' })
  const stored = [...world.files].filter(([path]) => path.startsWith(`${records}/v/`)).map(([, text]) => JSON.parse(text) as { origin: unknown; run: { runId: unknown } })
  expect(stored).toHaveLength(1)
  expect(stored[0]!.origin).toEqual(world.sessions.get('sid')?.units[0]?.identity)
  expect(stored[0]!.run.runId).toBe(world.sessions.get('sid')?.units[0]?.verifyRuns[0]?.runId)
  expect(await readFlowStatus($)).toContain('in this unit')
})

test('a Verify on a new tree replaces the previous tree record in the session', async ($, on) => {
  const checkout = { ...changed }
  const world = createWorld(on, checkout, { verifyFile })
  approveVerify(world)
  await $.tool.call({ tool: 'mcp__working-agreement__verify' })
  checkout.tree = 'two'
  await world.clock.advance(1)
  await $.tool.call({ tool: 'mcp__working-agreement__verify' })
  expect(world.sessions.get('sid')?.units[0]?.verifyRuns.map(run => run.tree)).toEqual(['two'])
  expect(await readCurrentStep($)).toBe('Commit')
  // why: the session keeps only the new tree's record; the repository-wide evidence still verifies the earlier tree.
  checkout.tree = 'one'
  expect(await readCurrentStep($)).toBe('Commit')
})

for (const [code, signal, fact] of [[7, null, 'failed, exit 7'], [null, 'SIGTERM', 'failed, signal SIGTERM']] as const) {
  test(`failed runs expose ${fact} and fail fast`, async ($, on) => {
    const file = JSON.stringify(config)
    const world = createWorld(on, { ...changed }, { verifyFile: file, spawnCode: code, spawnSignal: signal, spawnOutput: 'bad\routput\u001b[31m' })
    approveVerify(world, file)
    const result = await $.tool.call({ tool: 'mcp__working-agreement__verify' })
    expect(result.result).toContain('the first error may be earlier — see')
    expect(result.result).toContain('Not run: ["docs"], ["second"]')
    expect(result.result).not.toContain('\u001b')
    expect(await readFlowStatus($)).toContain(fact)
    expect(world.sessions.get('sid')?.units[0]?.verifyRuns[0]?.outcome.kind).toBe('fail')
  })
}

test('timeout is a recorded failure and concurrent runs are refused', async ($, on) => {
  const options: Options = { verifyFile: JSON.stringify({ always: [['slow']], timeoutMinutes: 0.01 }), spawnGate: new Promise(() => {}) }
  const world = createWorld(on, { ...changed }, options)
  approveVerify(world, options.verifyFile!)
  const run = $.tool.call({ tool: 'mcp__working-agreement__verify' })
  await world.clock.settle()
  expect((await $.tool.call({ tool: 'mcp__working-agreement__verify' })).result).toMatch(/^verify refused: this session's verify call started at \S+ is still in flight \(running its command \(log: \/repo\.git\/working-agreement\/runs\/sid-\S+\.log\)\); its result goes to that call\. Wait for it to answer, then call verify again; \/flow status shows it\.$/)
  await world.clock.advance(600)
  expect((await run).result).toContain('timed out after 0.01 min')
  expect(await readFlowStatus($)).toContain('timed out after 0.01 min')
})

test('no unit refuses normally without an ignored config prompt notice', async ($, on) => {
  createWorld(on, { ...changed }, { session: noFlow, verifyFile: '{' })
  expect((await $.tool.call({ tool: 'mcp__working-agreement__verify' })).result).toContain('No unit declared')
  expect(await readPromptContext($)).not.toContain('ignored')
})

test('a stop on a passing Verify the tree has moved past is blocked once, and the unit stays off Integrate', async ($, on) => {
  const checkout: Checkout = { ...changed }
  const world = createWorld(on, checkout, { verifyFile })
  approveVerify(world)
  await $.tool.call({ tool: 'mcp__working-agreement__verify' })
  expect((await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never)).block).toBeUndefined()
  checkout.tree = 'two'
  expect(await readCurrentStep($)).toBe('Code')
  await $.turn.start({ text: 'edit', turnId: 't' })
  await $.tool.call({ tool: 'Read', file_path: '/repo/src/a.ts' } as never)
  expect((await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never)).block).toContain('Verify is stale: the tree changed after it')
  expect((await $.classic.Stop({ stop_hook_active: true, background_tasks: [] } as never)).block).toBeUndefined()
})

// contract: a turn that called no tool, as one a peer's message woke for nothing, is not held at its Stop for a stale Verify, while the next turn, which calls a tool outside the mod's own, is
test('a turn that called no tool is not held for a stale Verify, and the next turn\'s Stop, after a tool call, is', async ($, on) => {
  const checkout: Checkout = { ...changed }
  const world = createWorld(on, checkout, { verifyFile })
  approveVerify(world)
  await $.tool.call({ tool: 'mcp__working-agreement__verify' })
  checkout.tree = 'two'
  await $.classic.UserPromptSubmit({ prompt: peerPrompt('mail 0e1.1 for 1'), permission_mode: 'default' } as never)
  await $.turn.start({ text: 'nudge', turnId: 't' })
  expect((await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never)).block).toBeUndefined()
  await $.classic.UserPromptSubmit({ prompt: 'go on', permission_mode: 'default' } as never)
  await $.turn.start({ text: 'go on', turnId: 't2' })
  await $.tool.call({ tool: 'Read', file_path: '/repo/src/a.ts' } as never)
  expect((await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never)).block).toContain('Verify is stale: the tree changed after it')
})

// contract: the Stop of a turn that called a tool is not held while the unit has no passing Verify that could be stale
test('a stop with no passing Verify is never blocked', async ($, on) => {
  createWorld(on, { ...changed }, { verifyFile })
  await $.turn.start({ text: 'edit', turnId: 't' })
  await $.tool.call({ tool: 'Read', file_path: '/repo/src/a.ts' } as never)
  expect((await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never)).block).toBeUndefined()
})

for (const isDelegated of [true, false]) {
  // contract: a commit made outside the tools moves the tree past the unit's passing Verify, so Code is current again; the core reads no delegation, so a unit a running coordinator's scope covers reads the same
  test(`a commit made outside the tools after Verify reopens Code in ${isDelegated ? 'a delegated' : 'an ordinary'} unit`, async ($, on) => {
    const graph = linearGraph({ feat: 1 }, verifyFile, 1)
    const outside = { ...graph, commits: { ...graph.commits, c2: { parents: ['c1'], files: { ...graph.commits.c1!.files, 'src/a.ts': 'two' } } } }
    const git: Checkout = { branch: 'feat', graph }
    const world = createWorld(on, git, { session: noFlow, verifyFile, unit: { ...fixed }, issueLabels: { 1: ['ready-for-agent'] }, comments: { 1: [diagnosisComment] } })
    if (isDelegated) seedDelegation(world, 'coord', [1])
    await declareFlow($, 'fix', [1])
    approveVerify(world)
    expect((await $.tool.call({ tool: 'mcp__working-agreement__verify' })).result).toContain('Verify passed')
    git.graph = { ...outside, refs: { ...outside.refs, feat: 'c2' } }
    expect(await readFlowStatus($)).toContain('▸ Code · changed after Verify')
  })
}

// contract: a running Verify whose queue turn cannot be read keeps Verify current with the failed read, verifies nothing, and its Stop raises no stale-Verify block
test('an unreadable queue turn during a running Verify keeps Verify current and raises no stale block at the Stop', async ($, on) => {
  const gate = createGate()
  const state = { isFailing: false }
  const lock = `${records}/locks/verify`
  const world = createWorld(on, { ...changed }, { verifyFile, approvedConfig: verifyFile, unit: { verifyRuns: [buildVerifyRun({ tree: 'zero' })] },
    spawnGate: gate.promise,
    beforeRun: argv => { if (state.isFailing && argv[1]?.endsWith('/host-lock.pl') && argv[2] === 'list') throw new Error('EIO: list failed') } })
  // why: only a turn that called a tool outside the mod's own is judged for a stale Verify at its Stop.
  await $.turn.start({ text: 'verify', turnId: 't' })
  await $.tool.call({ tool: 'Read', file_path: '/repo/src/a.ts' } as never)
  const run = $.tool.call({ tool: 'mcp__working-agreement__verify' })
  await world.clock.settle()
  state.isFailing = true
  expect(await readCurrentStep($)).toBe('Verify')
  const status = await readFlowStatus($) ?? ''
  // why: the engine words the thrown failure and the plugin root its own way, so the fact is matched on the read, the cause's place and the check.
  const fact = `the Verify queue turn is unreadable: the lock ${lock} could not be read: .+; check perl \\S+/scripts/host-lock\\.pl list ${lock}`
  expect(status).toMatch(new RegExp(`\\n▸ Verify · ${fact}\\n`))
  expect(status).not.toContain('✓ Verify')
  expect(world.views.at(-1)?.steps.find(step => step.label === 'Verify')?.detail).toMatch(new RegExp(`^${fact}$`))
  expect((await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never)).block ?? '').not.toContain('Verify is stale')
  state.isFailing = false
  gate.open()
  expect((await run).result).toContain('Verify passed')
})
