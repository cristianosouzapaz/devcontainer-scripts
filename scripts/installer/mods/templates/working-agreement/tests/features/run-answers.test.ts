import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { HookFailure } from 'claude-code'
import type { EnginePort } from '../../hooks/core/engine-port'
import type { CallRef } from '../../hooks/core/command-calls'
import { answerCommandHook, answerFailedCommandCall, countLedgerEntries, stopDroppedCall, withdrawBoundMs } from '../../hooks/core/command-calls'
import { withHostLock } from '../../hooks/core/host-lock'
import { hostLockPath } from '../../hooks/core/record-paths'
import { withStoppableDispatch } from '../../hooks/core/tool-run'
import { handleRun } from '../../hooks/handlers/run'
import { handleVerify } from '../../hooks/handlers/verify'
import { test } from '../support/kit'
import { createModuleHarness, reloadModule } from '../support/reload'
import { mountPane, readFlowStatus, releaseVerifyHolder, seedVerifyHolder, textOf } from '../support/helpers'
import { common, createGate, createWorld } from '../support/world'
import type { Checkout, Gate, Options, World } from '../support/world'

/** The Verify command the config names. */
const argv = ['./check']
/** A Verify config that always runs the one command. */
const verifyFile = '{"always":[["./check"]]}'
/** Why an answer says the engine dropped its call. */
const dropCause = "the engine dropped this call after the mod's hooks ran past their time budget"
/** How the engine fails a call it dropped once the mod's hooks ran past their time budget. */
const dropped: HookFailure = { kind: 'timeout', budget: 10_000 }
/** The path of a command log an answer names. */
const logPattern = /\/repo\.git\/working-agreement\/runs\/sid-\S+\.log/
/** The host's Verify lock. */
const verifyLock = hostLockPath(common, 'verify')

/**
 * Fails the closing of every command log, as a full disk does once the command has run.
 * @param args - The process call.
 * @returns The failure, or undefined for any other call.
 */
const failLogClose = (args: string[]): { exitCode: number; stderr: string } | undefined => args[3] === 'verify-log' ? { exitCode: 1, stderr: 'disk full' } : undefined

/**
 * Fails the worktree listing, as a git whose index is locked does.
 * @param args - The process call.
 * @returns The failure, or undefined for any other call.
 */
const failWorktreeList = (args: string[]): { exitCode: number; stderr: string } | undefined => args.includes('worktree') && args.includes('list') ? { exitCode: 128, stderr: 'index locked' } : undefined

/**
 * Names a direct call by its own tool use id.
 * @param key - The id.
 * @returns The call.
 */
const ownCall = (key: string): CallRef => ({ key, isOwnerKnown: true })

/**
 * Starts a run dispatch the way the run hook does, stoppable under its call key, without the engine's budget.
 * @param port - The dispatch's port.
 * @param call - The call.
 * @returns Its answer.
 */
async function dispatchRun(port: EnginePort, call: CallRef): Promise<string> {
  return (await withStoppableDispatch(call.key, new AbortController().signal, signal => handleRun(port, { argv }, signal, call))).result
}

/**
 * Starts a Verify dispatch the way the verify hook does, stoppable under its call key, without the engine's budget.
 * @param port - The dispatch's port.
 * @param call - The call.
 * @returns Its answer.
 */
async function dispatchVerify(port: EnginePort, call: CallRef): Promise<string> {
  return (await withStoppableDispatch(call.key, new AbortController().signal, signal => handleVerify(port, signal, call))).result
}

/**
 * Calls a command tool through the engine.
 * @param $ - The test's engine.
 * @param tool - The tool.
 * @returns Its answer's text.
 */
async function callTool($: Engine, tool: 'run' | 'verify'): Promise<string> {
  return String((await $.tool.call({ tool: `mcp__working-agreement__${tool}`, ...(tool === 'run' ? { argv } : {}) })).result)
}

/**
 * Builds the options of a fix unit whose Verify config is approved.
 * @param extra - Further options.
 * @returns The options.
 */
const fixOptions = (extra: Options = {}): Options => ({ session: { flow: 'fix' }, verifyFile, approvedConfig: verifyFile, ...extra })

/**
 * Builds a dirty checkout of the fix branch.
 * @param tree - Its content tree.
 * @returns The checkout.
 */
const dirtyFix = (tree = 'changed'): Checkout => ({ branch: 'fix', isDirty: true, tree })

/**
 * Counts the commands the world spawned, which it logs among its process calls by their argv.
 * @param world - The test world.
 * @returns How many times the run's argv was spawned.
 */
const countSpawns = (world: World): number => world.runs.filter(run => run === JSON.stringify(argv)).length

/**
 * Waits for a direct dispatch, moving the clock as the engine would, since a direct port's waits end only when the clock moves.
 * @param world - The test world.
 * @param call - The dispatch.
 * @returns Its answer.
 */
async function finish<T>(world: World, call: Promise<T>): Promise<T> {
  const state = { isSettled: false }
  void call.then(() => { state.isSettled = true }, () => { state.isSettled = true })
  await advanceUntil(world, () => state.isSettled, 100, 600)
  return call
}

/**
 * Moves the clock a step at a time until the condition holds, or the steps run out.
 * @param world - The test world.
 * @param isDone - The condition.
 * @param stepMs - How far each step moves the clock.
 * @param left - The steps left.
 */
async function advanceUntil(world: World, isDone: () => boolean, stepMs: number, left = 50): Promise<void> {
  if (isDone() || left <= 0) return
  await world.clock.advance(stepMs)
  await advanceUntil(world, isDone, stepMs, left - 1)
}

/**
 * Starts the dispatch of a command tool the way its hook does.
 * @param tool - The tool.
 * @param port - The dispatch's port.
 * @param key - The call's key.
 * @returns Its answer.
 */
const dispatchTool = (tool: 'run' | 'verify', port: EnginePort, key: string): Promise<string> => tool === 'run' ? dispatchRun(port, ownCall(key)) : dispatchVerify(port, ownCall(key))

/**
 * Builds a port whose Run view writes wait for a gate once the test arms it, so a call can be held after its command ended or failed to start.
 * @param world - The test world.
 * @param state - Whether the writes are held, and whether they fail.
 * @param gate - What a held write waits for.
 * @returns The port.
 */
function holdViewWrites(world: World, state: { isHeld: boolean; isBroken?: boolean }, gate: Gate): EnginePort {
  const base = createModuleHarness(world).port
  return createModuleHarness(world, { writeLiveRun: async run => {
    if (state.isBroken) throw new Error('run view unwritable')
    if (state.isHeld) await gate.promise
    return base.writeLiveRun(run)
  } }).port
}

for (const tool of ['run', 'verify'] as const) {
  const label = tool === 'run' ? 'Run' : 'Verify'
  // contract: a command that ran but whose log could not be closed is answered as stopped after it started, with its log and no record, never that it could not run
  test(`${tool} whose log cannot be closed after its command ran says it stopped, with its log`, async ($, on) => {
    createWorld(on, dirtyFix(), fixOptions({ spawnCode: 7, failRun: failLogClose }))
    const answer = await callTool($, tool)
    expect(answer).not.toContain('could not run')
    expect(answer).toContain(`${label} stopped: its dispatch failed, after the command${tool === 'run' ? '' : 's'} started; no record written. did not finish: disk full. Log: `)
    expect(answer).toMatch(logPattern)
  })

  // contract: a worktree listing that fails is a refusal naming the failed read, never that the unit's branch is checked out nowhere
  test(`${tool} with an unreadable worktree list says the read failed, never checked out nowhere`, async ($, on) => {
    createWorld(on, dirtyFix(), fixOptions({ failRun: failWorktreeList }))
    const answer = await callTool($, tool)
    expect(answer).not.toContain('checked out nowhere')
    // why: Verify reads the unit's slice first, which lists the worktrees itself and names that read.
    expect(answer).toContain(tool === 'verify' ? `${label} refused: the worktree list is unreadable: index locked; check git worktree list --porcelain; no record written.`
      : `${label} refused: the worktree list could not be read (index locked), so whether the unit's branch is checked out is unknown; no record written.`)
  })

  // contract: a worktree that cannot be read after the command ran is a stop naming what ran, that nothing was recorded and that whether the tree changed is unknown, never that it changed
  test(`${tool} whose worktree cannot be read after its command ran says whether it changed the tree is unknown`, async ($, on) => {
    const after = { isArmed: false }
    createWorld(on, dirtyFix(), fixOptions({ spawnCode: 7, afterSpawn: () => { after.isArmed = true },
      failRun: args => after.isArmed && args.includes('write-tree') ? { exitCode: 128, stderr: 'index unreadable' } : undefined }))
    const answer = await callTool($, tool)
    expect(answer).not.toContain('change the tree')
    expect(answer).not.toContain('changes the tree')
    expect(answer).toContain(`${label} stopped: ${tool === 'run' ? 'the command' : 'the commands'} ran (`)
    expect(answer).toContain('so whether it changed the tree is unknown; no record written. Log: ')
  })
}

for (const tool of ['run', 'verify'] as const) {
  // contract: an exit of 75 judges no tree: run answers not verified and records no evidence, and Verify answers not verified and records the run as a failure with code 75, never a pass
  test(`${tool} reads an exit of 75 as not verified`, async ($, on) => {
    const world = createWorld(on, dirtyFix(), fixOptions({ spawnCode: 75 }))
    const answer = await callTool($, tool)
    expect(answer).toContain(tool === 'run' ? 'Run fail: exit 75.' : 'Verify not verified')
    expect(answer).toContain('not verified')
    const unit = world.sessions.get('sid')?.units[0]
    if (tool === 'run') expect(unit?.runs ?? []).toEqual([])
    else expect(unit?.verifyRuns.at(-1)?.outcome).toEqual({ kind: 'fail', code: 75, signal: null })
  })
}

// contract: a second command-tool call while one is in flight is refused naming the live call's tool, start time, stage and log, never a bare "already in flight"; the wrapper's start token that marked the command running reaches neither an answer nor the run view
test('a second call while a run is in flight names the live call', async ($, on) => {
  const world = createWorld(on, dirtyFix(), fixOptions({ verifyFile: '{"always":[["./check"]],"timeoutMinutes":0.01}', approvedConfig: '{"always":[["./check"]],"timeoutMinutes":0.01}', spawnGate: new Promise(() => {}) }))
  const pending = callTool($, 'run')
  await world.clock.settle()
  const answer = await callTool($, 'verify')
  expect(answer).not.toBe('a run is already in flight')
  expect(answer).toMatch(/^verify refused: this session's run call started at \S+ is still in flight \(running its command \(log: \/repo\.git\/working-agreement\/runs\/sid-\S+\.log\)\); its result goes to that call\. Wait for it to answer, then call verify again; \/flow status shows it\.$/)
  await world.clock.advance(600)
  const settled = await pending
  expect(settled).toContain('timed out after 0.01 min')
  expect(JSON.stringify([answer, settled, [...world.files.values()], world.liveRuns])).not.toContain('wa-started')
})

// contract: a record written before the dispatch failed is answered as recorded, never as could not run nor as no record written
test('a run whose session read fails after its record was written says it stopped and was recorded', async (_$, on) => {
  const world = createWorld(on, dirtyFix('red'), fixOptions({ spawnCode: 7 }))
  const base = createModuleHarness(world).port
  // why: the engine skips a hook that throws, so the session store's failed read is modelled on the port.
  const harness = createModuleHarness(world, { readSessionState: async () => {
    const read = await base.readSessionState()
    if ((read.value as { units?: { runs?: unknown[] }[] } | undefined)?.units?.some(unit => unit.runs?.length)) throw new Error('session store unreadable')
    return read
  } })
  const answer = await finish(world, dispatchRun(harness.port, ownCall('read-after-record')))
  expect(answer).not.toContain('could not run')
  expect(answer).not.toContain('no record written')
  expect(answer).toContain('Run stopped: its dispatch failed, after the command started; recorded')
  expect(answer).toContain('did not finish: session store unreadable. Log: ')
  expect(world.sessions.get('sid')?.units[0]?.runs).toHaveLength(1)
})

for (const tool of ['run', 'verify'] as const) {
  for (const [fault, cause] of [['throws synchronously', 'session store unreadable'], ['holds a malformed value', 'malformed value'], ['holds a run record with no fields', 'malformed value'],
    ['holds a run record with only its run id', 'malformed value'], ['was never written', 'the session state holds no value']] as const) {
    // contract: a record write that rejects, followed by a read-back that throws synchronously, reads a malformed value or a malformed record, or finds none ever written, is answered as unknown naming that cause, never as recorded nor as not recorded, and leaves the session free for its next call
    test(`a ${tool} whose record write rejects and whose read-back ${fault} says whether its record was written is unknown and frees the session`, async (_$, on) => {
      const world = createWorld(on, dirtyFix('red'), fixOptions({ spawnCode: 7 }))
      const base = createModuleHarness(world).port
      const state: { isWriteRejected: boolean; runId?: string } = { isWriteRejected: false }
      // why: the engine skips a hook that throws, so the store's failed write and read are modelled on the port; the read throws before it returns a promise, as a synchronous failure does.
      const harness = createModuleHarness(world, {
        writeSessionState: async (value, version) => {
          const units = (value as { units?: { runs?: { runId: string }[]; verifyRuns?: { runId: string }[] }[] })?.units
          const written = units?.flatMap(unit => [...unit.runs ?? [], ...unit.verifyRuns ?? []])[0]
          if (written) { state.isWriteRejected = true; state.runId = written.runId; throw new Error('write rejected') }
          return base.writeSessionState(value, version)
        },
        readSessionState: () => {
          if (!state.isWriteRejected) return base.readSessionState()
          // why: only the read-back of the rejected write meets the fault; every later read sees the store as it is.
          state.isWriteRejected = false
          if (fault === 'throws synchronously') throw new Error(cause)
          return base.readSessionState().then(read => {
            if (fault === 'was never written') return { ...read, value: undefined, version: 0 }
            const [unit] = read.value?.units ?? []
            if (fault === 'holds a malformed value' || !unit || !read.value) return { ...read, value: { units: [{}] } as never }
            const record = fault === 'holds a run record with no fields' ? {} : { runId: state.runId }
            return { ...read, value: { ...read.value, units: [{ ...unit, [tool === 'run' ? 'runs' : 'verifyRuns']: [record] }] } as never }
          })
        },
      })
      const answer = await finish(world, dispatchTool(tool, harness.port, 'readback'))
      expect(answer).toContain('whether its record was written is unknown')
      expect(answer).toContain(cause)
      expect(answer).not.toContain('no record written:')
      expect(answer).not.toContain('recorded;')
      expect(await finish(world, dispatchTool(tool, harness.port, 'after-readback'))).not.toContain('still in flight')
    })
  }
}

// contract: a changed tree whose changed-paths diff fails is answered as stopped after the command started, with its log
test('a run whose tree changed and whose diff then fails says it stopped, with its log', async ($, on) => {
  const checkout = dirtyFix('before')
  createWorld(on, checkout, fixOptions({ afterSpawn: () => { checkout.tree = 'after' }, failRun: args => args.includes('--name-only') ? { exitCode: 128, stderr: 'bad object' } : undefined }))
  const answer = await callTool($, 'run')
  expect(answer).not.toContain('could not run')
  expect(answer).toContain('Run stopped: its dispatch failed, after the command started; no record written. did not finish: bad object. Log: ')
})

// contract: a command whose fork fails before its wrapper's start token is answered as not run, with no log cited, never as started
test('a run whose fork fails before any stream event says nothing of it ran and cites no log', async (_$, on) => {
  const world = createWorld(on, dirtyFix(), fixOptions({ spawnStart: 'fork-fails' }))
  // why: the engine skips a spawn hook that throws, so the failed fork is modelled on the port's stream.
  const answer = await finish(world, dispatchRun(createModuleHarness(world).port, ownCall('fork')))
  expect(answer).not.toContain('started')
  expect(answer).not.toContain('Log:')
  expect(answer).toBe('Run could not run: fork failed: resource temporarily unavailable; nothing of it ran; it left the Verify queue; no record written.')
  expect(answer).not.toContain('whether its command still runs is unknown')
  expect(world.sessions.get('sid')?.units[0]?.runs).toEqual([])
})

// contract: a first output that is not the wrapper's start token makes the outcome unknown, never started nor not started
test('a command whose first output is not the start token has an unknown outcome', async ($, on) => {
  createWorld(on, dirtyFix(), fixOptions({ spawnStart: 'garbage\n' }))
  const answer = await callTool($, 'run')
  expect(answer).toContain("Run: the outcome of this call is unknown: the command's start could not be confirmed (")
  expect(answer).toContain('check /flow status (Run log) before you call run again.')
  expect(answer).not.toContain('nothing of it ran')
  expect(answer).not.toContain('after the command started')
})

// contract: a Verify that selects no command, records, and then fails is answered as recorded, never that nothing of it ran and nothing was recorded
test('a Verify with no selected command that recorded and then failed says recorded', async (_$, on) => {
  const world = createWorld(on, dirtyFix(), fixOptions({ verifyFile: '{"always":[]}', approvedConfig: '{"always":[]}' }))
  const fault = { isFired: false }
  // why: the first clock read after the record and the shared evidence are written is the run view's finish, which fails once.
  const harness = createModuleHarness(world, {
    now: async () => {
      const isWritten = Boolean(world.sessions.get('sid')?.units[0]?.verifyRuns.length) && [...world.files.keys()].some(path => path.includes('/working-agreement/v/'))
      if (isWritten && !fault.isFired) {
        fault.isFired = true
        throw new Error('clock unreadable')
      }
      return world.clock.now()
    },
  })
  const answer = (await finish(world, handleVerify(harness.port, new AbortController().signal, ownCall('zero')))).result
  expect(answer).not.toContain('nothing of it ran')
  expect(answer).toContain('Verify stopped: its dispatch failed, after it ran no command; recorded. did not finish: clock unreadable.')
  expect(answer).not.toContain('Log:')
})

// contract: a record write still pending when the call is dropped is answered as unknown, never as recorded nor as not recorded
test('a record write pending across a drop says whether it was written is unknown', async (_$, on) => {
  const world = createWorld(on, dirtyFix('red'), fixOptions({ spawnCode: 7 }))
  const gate = createGate()
  const writing = { isHeld: false }
  const base = createModuleHarness(world).port
  const harness = createModuleHarness(world, {
    writeSessionState: async (value, version) => {
      if ((value as { units?: { runs?: unknown[] }[] })?.units?.some(unit => unit.runs?.length)) { writing.isHeld = true; await gate.promise }
      return base.writeSessionState(value, version)
    },
  })
  const pending = dispatchRun(harness.port, ownCall('pending-write'))
  await advanceUntil(world, () => writing.isHeld, 100)
  expect(writing.isHeld).toBe(true)
  const answer = stopDroppedCall('run', 'sid', ownCall('pending-write'), dropped)
  expect(answer).toContain(`Run stopped: ${dropCause}, while recording its result; stop requested, still withdrawing; whether its record was written is unknown; call run again once it has withdrawn.`)
  expect(answer).not.toContain('recorded;')
  expect(answer).not.toContain('no record written')
  gate.open()
  await finish(world, pending)
  expect(countLedgerEntries()).toBe(0)
})

// contract: a stop that lands while the call waits in the queue, racing the lock grant, starts no command, is answered as withdrawing from the queue, and a retry once it withdrew runs once
test('a queued run stopped as the lock is granted spawns nothing, and a retry runs once', async (_$, on) => {
  const world = createWorld(on, dirtyFix('red'), fixOptions({ spawnCode: 7 }))
  const harness = createModuleHarness(world)
  seedVerifyHolder(world)
  const pending = dispatchRun(harness.port, ownCall('queued'))
  await world.clock.settle()
  releaseVerifyHolder(world)
  const answer = answerFailedCommandCall('run', 'sid', ownCall('queued'), { kind: 'timeout', cause: 'its hook ran past its time budget' })
  expect(answer).toBe('Run stopped: its hook ran past its time budget, while waiting in the Verify queue or for CI; stop requested, still withdrawing; call run again once it has withdrawn.')
  expect(answer).not.toContain('nothing')
  await finish(world, pending)
  expect(countSpawns(world)).toBe(0)
  expect(await finish(world, dispatchRun(harness.port, ownCall('retry')))).toContain('red recorded')
  expect(countSpawns(world)).toBe(1)
})

// contract: a dropped call whose dispatch had already settled gets that answer once, prefixed with the drop; with no entry it is told the outcome is unknown, never that nothing of it still runs
test('a dropped call whose dispatch already answered gets that answer, once', async (_$, on) => {
  const world = createWorld(on, dirtyFix('red'), fixOptions({ spawnCode: 7 }))
  const harness = createModuleHarness(world)
  await finish(world, dispatchRun(harness.port, ownCall('late')))
  const answer = stopDroppedCall('run', 'sid', ownCall('late'), dropped)
  expect(answer).toContain(`Run: ${dropCause}; its dispatch had already finished, and answered:\nRun fail: exit 7.`)
  expect(answer).toContain('red recorded')
  const again = stopDroppedCall('run', 'sid', ownCall('late'), dropped)
  expect(again).toBe('Run: the outcome of this call is unknown: the mod holds no record of it; check /flow status (Run log) before you call run again.')
  expect(again).not.toContain('nothing of it is still running')
  expect(countLedgerEntries()).toBe(0)
})

// contract: a run call whose hook threw beneath the guard after its dispatch settled gets that answer, prefixed with the thrown error, never with the time-budget drop
test('a run call that threw after its dispatch answered gets that answer, naming the error', async (_$, on) => {
  const world = createWorld(on, dirtyFix('red'), fixOptions({ spawnCode: 7 }))
  const harness = createModuleHarness(world)
  await finish(world, dispatchRun(harness.port, ownCall('late')))
  const answer = stopDroppedCall('run', 'sid', ownCall('late'), { kind: 'throw', message: 'boom', budget: 10_000 })
  expect(answer).toContain('Run: boom; its dispatch had already finished, and answered:\nRun fail: exit 7.')
  expect(answer).not.toContain(dropCause)
})

// contract: a dropped call whose key fell back to the tool name is told its outcome is unknown, and the call in flight it cannot be matched to is not stopped
test('a dropped call with no tool use id gets the owner-unknown answer and stops no other call', async (_$, on) => {
  const gate = createGate()
  const world = createWorld(on, dirtyFix('red'), fixOptions({ spawnCode: 7, spawnGate: gate.promise }))
  const harness = createModuleHarness(world)
  const pending = dispatchRun(harness.port, ownCall('owned'))
  await world.clock.settle()
  const answer = stopDroppedCall('run', 'sid', { key: 'mcp__working-agreement__run', isOwnerKnown: false }, dropped)
  expect(answer).toBe('Run: the outcome of this call is unknown: the run in flight could not be matched to this call; check /flow status (Run log) before you call run again.')
  gate.open()
  expect(await finish(world, pending)).toContain('red recorded')
})

// contract: the run and verify hooks' failure answer reads this call's ledger entry: a timeout of a running command is a stop naming its log, any other failure failed before its dispatch started
test('the hook failure answer names a running command on a timeout and a failure before the dispatch otherwise', async (_$, on) => {
  const world = createWorld(on, dirtyFix('red'), fixOptions({ spawnCode: 7, spawnGate: new Promise(() => {}) }))
  const harness = createModuleHarness(world)
  const pending = dispatchRun(harness.port, ownCall('hooked'))
  await world.clock.settle()
  const thrown = await answerCommandHook('run', async () => 'sid', ownCall('hooked'), { kind: 'throw', message: 'boom', budget: 10_000 })
  expect(thrown).toEqual({ result: '[working-agreement] Run could not run: boom; it failed before its dispatch started, so nothing of it ran.', isError: true })
  const timedOut = await answerCommandHook('run', async () => 'sid', ownCall('hooked'), { kind: 'timeout', budget: 10_000 })
  expect(timedOut.result).toMatch(/^\[working-agreement\] Run stopped: its hook ran past its time budget, while running its command \(log: \/repo\.git\/working-agreement\/runs\/sid-\S+\.log\); stop requested, still withdrawing; call run again once it has withdrawn\.$/)
  expect(await finish(world, pending)).toBe('Run cancelled; no record written.')
  expect(countLedgerEntries()).toBe(0)
})

for (const fault of ['exits non-zero', 'throws'] as const) {
  // contract: a group kill that exits non-zero, or throws, makes the answer say whether the command still runs is unknown, not the debug log alone
  test(`a group kill that ${fault} says whether the command still runs is unknown`, async (_$, on) => {
    const file = '{"always":[["./check"]],"timeoutMinutes":0.01}'
    const world = createWorld(on, dirtyFix('red'), fixOptions({ verifyFile: file, approvedConfig: file, spawnGate: new Promise(() => {}),
      failRun: args => fault === 'exits non-zero' && args[3] === 'verify-kill' ? { exitCode: 1, stderr: 'kill: operation not permitted' } : undefined }))
    const base = createModuleHarness(world).port
    const harness = createModuleHarness(world, fault === 'throws' ? { processes: { ...base.processes, run: async (args, init) => {
      if (args[3] === 'verify-kill') throw new Error('process table full')
      return base.processes.run(args, init)
    } } } : {})
    const answer = await finish(world, dispatchRun(harness.port, ownCall(`kill-${fault}`)))
    expect(answer).toContain('timed out after 0.01 min')
    expect(answer).toContain(`whether its command still runs is unknown: ${fault === 'throws' ? 'process table full' : 'kill: operation not permitted'}; check its process group and its log `)
  })
}

for (const clock of ['read', 'never read'] as const) {
  // contract: a stopped call still withdrawing past the bound is answered that whether any of it still runs is unknown, with how to check, never "call it again in a few seconds"; a stop whose time was never read is measured from the first retry that saw it
  test(`a call withdrawing past the bound, its stop time ${clock}, is answered unknown`, async (_$, on) => {
    const kill = createGate()
    const world = createWorld(on, dirtyFix('red'), fixOptions({ spawnCode: 7, spawnGate: new Promise(() => {}) }))
    const stopped = { isArmed: false }
    const base = createModuleHarness(world).port
    // why: the kill is held above the process runner, whose own deadline would otherwise end it long before the bound.
    const run: typeof base.processes.run = async (args, init) => {
      if (args[3] === 'verify-kill') await kill.promise
      return base.processes.run(args, init)
    }
    const harness = createModuleHarness(world, { processes: { ...base.processes, run }, ...clock === 'never read' ? { now: async () => {
      if (stopped.isArmed) throw new Error('clock unreadable')
      return world.clock.now()
    } } : {} })
    const retry = createModuleHarness(world).port
    const pending = dispatchRun(harness.port, ownCall('withdrawing'))
    await world.clock.settle()
    stopped.isArmed = true
    expect(stopDroppedCall('run', 'sid', ownCall('withdrawing'), dropped)).toContain('stop requested, still withdrawing')
    await world.clock.settle()
    const atLeast = clock === 'read' ? '' : 'at least '
    expect(await finish(world, dispatchRun(retry, ownCall('soon')))).toBe(`the previous run call was stopped ${atLeast}0 s ago and is still withdrawing; call it again in a few seconds`)
    await world.clock.advance(withdrawBoundMs + 1000)
    const late = await finish(world, dispatchRun(retry, ownCall('late')))
    expect(late).not.toContain('call it again in a few seconds')
    expect(late).toMatch(new RegExp(`^the previous run call was stopped ${atLeast}31 s ago and has not finished withdrawing, so whether any of it still runs is unknown; check its run in /flow status \\(Run log\\), its log /repo\\.git/working-agreement/runs/sid-\\S+\\.log, before you call run again\\.$`))
    stopped.isArmed = false
    kill.open()
    await finish(world, pending.catch(() => ''))
    expect(countLedgerEntries()).toBe(0)
  })
}

// contract: a failed write of the shared Verify evidence is named in Verify's answer, never left to the debug log
test("a failed shared evidence write is named in Verify's answer", async ($, on) => {
  createWorld(on, dirtyFix(), fixOptions({ renameFails: target => target.includes('/working-agreement/v/') }))
  const answer = await callTool($, 'verify')
  expect(answer).toContain('Verify passed')
  expect(answer).toContain('recorded for this unit; the shared evidence other sessions on this tree reuse was not written (')
  expect(answer).toContain('so they will not see this pass')
})

// contract: a settled call keeps its one ledger entry and never blocks: a recorded run, a Verify, a failure and a refusal each run, and each leaves one entry
test('a settled call keeps one ledger entry and never blocks the next call', async (_$, on) => {
  const options = fixOptions({ spawnCode: 7 })
  const world = createWorld(on, dirtyFix('red'), options)
  const harness = createModuleHarness(world)
  expect(await finish(world, dispatchRun(harness.port, ownCall('recorded')))).toContain('red recorded')
  expect(countLedgerEntries()).toBe(1)
  expect(await finish(world, dispatchVerify(harness.port, ownCall('verify')))).toContain('Verify failed')
  expect(countLedgerEntries()).toBe(1)
  options.failRun = failLogClose
  expect(await finish(world, dispatchRun(harness.port, ownCall('failed')))).toContain('Run stopped:')
  expect(countLedgerEntries()).toBe(1)
  options.failRun = failWorktreeList
  expect(await finish(world, dispatchRun(harness.port, ownCall('refused')))).toContain('Run refused:')
  expect(countLedgerEntries()).toBe(1)
})

// contract: the session's next command-tool call prunes a settled call's entry, so a drop of it afterwards is answered unknown, while a drop of the call that pruned it gets that call's answer
test("the session's next call prunes a settled entry", async (_$, on) => {
  const world = createWorld(on, dirtyFix('red'), fixOptions({ spawnCode: 7 }))
  const harness = createModuleHarness(world)
  expect(await finish(world, dispatchRun(harness.port, ownCall('first')))).toContain('red recorded')
  expect(await finish(world, dispatchRun(harness.port, ownCall('second')))).toContain('red recorded')
  expect(countLedgerEntries()).toBe(1)
  expect(stopDroppedCall('run', 'sid', ownCall('first'), dropped)).toBe('Run: the outcome of this call is unknown: the mod holds no record of it; check /flow status (Run log) before you call run again.')
  expect(stopDroppedCall('run', 'sid', ownCall('second'), dropped)).toContain(`Run: ${dropCause}; its dispatch had already finished, and answered:\nRun fail: exit 7.`)
  expect(countLedgerEntries()).toBe(0)
})

// contract: the ledger keeps at most one settled call per session, whatever the number of calls
test('the ledger keeps at most one settled call per session', async (_$, on) => {
  const world = createWorld(on, dirtyFix('red'), fixOptions({ spawnCode: 7 }))
  const own = createModuleHarness(world).port
  const other = createModuleHarness(world, { readSessionId: async () => 'other' }).port
  for (const [index, port] of [own, other, own, other, own].entries()) await finish(world, dispatchRun(port, ownCall(`call-${index}`)))
  expect(countLedgerEntries()).toBe(2)
  expect(stopDroppedCall('run', 'other', ownCall('call-3'), dropped)).toContain('its dispatch had already finished')
  expect(stopDroppedCall('run', 'sid', ownCall('call-4'), dropped)).toContain('its dispatch had already finished')
  expect(countLedgerEntries()).toBe(0)
})

for (const tool of ['run', 'verify'] as const) {
  // contract: a Verify lock lost after the grant and before the first spawn is answered that nothing ran and nothing was recorded, citing no log, never that the command was stopped while it ran
  test(`a ${tool} whose lock is lost before its spawn says nothing ran and cites no log`, async (_$, on) => {
    const world = createWorld(on, dirtyFix('red'), fixOptions({ spawnCode: 7 }))
    const base = createModuleHarness(world).port
    const kill = { isFired: false }
    // why: the run view's first write comes after the grant and before the spawn, so the holder dies in that window.
    const harness = createModuleHarness(world, { writeLiveRun: async run => {
      if (run && !kill.isFired) {
        kill.isFired = true
        world.hostLocks.kill(verifyLock, 'sid/')
        await world.clock.settle()
      }
      return base.writeLiveRun(run)
    } })
    const answer = await finish(world, tool === 'run' ? dispatchRun(harness.port, ownCall('lost')) : dispatchVerify(harness.port, ownCall('lost')))
    expect(kill.isFired).toBe(true)
    expect(answer).not.toContain('Log:')
    expect(answer).not.toContain('ran anyway')
    expect(answer).toBe(`Verify lock lost before ${tool === 'run' ? 'the command' : 'any command'} ran: the host process holding it ended; nothing ran and no record was written.`)
    expect(countSpawns(world)).toBe(0)
  })
}

for (const tool of ['run', 'verify'] as const) {
  const label = tool === 'run' ? 'Run' : 'Verify'
  // contract: a lock lost between the spawn and the start token is answered that whether the command started is unknown, citing its log only if it exists, never as stopped while it ran
  test(`a ${tool} whose lock is lost between its spawn and its start token says whether it started is unknown`, async (_$, on) => {
    const world = createWorld(on, dirtyFix('red'), fixOptions({ spawnCode: 7, holdStart: new Promise(() => {}) }))
    const harness = createModuleHarness(world)
    const pending = dispatchTool(tool, harness.port, 'lost-at-start')
    await world.clock.settle()
    world.hostLocks.kill(verifyLock, 'sid/')
    const answer = await finish(world, pending)
    expect(answer).toContain('whether it started is unknown')
    expect(answer).toMatch(/Log, if it exists: \/repo\.git\/working-agreement\/runs\/sid-\S+\.log/)
    expect(answer).not.toContain('while this command ran')
    expect(answer).not.toContain('while these commands ran')
    expect(answer).not.toContain('ran anyway')
  })

  // contract: a dispatch that throws after a lock lost between the spawn and the start token is answered that whether it started is unknown, with its log if it exists, never that nothing of it ran
  test(`a ${tool} that throws after its lock is lost between its spawn and its start token says whether it started is unknown`, async (_$, on) => {
    const world = createWorld(on, dirtyFix('red'), fixOptions({ spawnCode: 7, holdStart: new Promise(() => {}) }))
    const state = { isHeld: false, isBroken: false }
    const pending = dispatchTool(tool, holdViewWrites(world, state, createGate()), 'throws-at-start')
    await world.clock.settle()
    state.isBroken = true
    world.hostLocks.kill(verifyLock, 'sid/')
    const answer = await finish(world, pending)
    expect(answer).toContain('whether it started is unknown')
    expect(answer).toMatch(/Log, if it exists: \/repo\.git\/working-agreement\/runs\/sid-\S+\.log/)
    expect(answer).not.toContain('nothing of it ran')
  })

  // contract: a deadline that passes between the spawn and the start token is answered that whether the command started is unknown, citing its log only if it exists, never that it did not start
  test(`a ${tool} whose deadline passes before its start token says whether it started is unknown`, async (_$, on) => {
    const file = '{"always":[["./check"]],"timeoutMinutes":0.01}'
    const world = createWorld(on, dirtyFix('red'), fixOptions({ verifyFile: file, approvedConfig: file, holdStart: new Promise(() => {}) }))
    const answer = await finish(world, dispatchTool(tool, createModuleHarness(world).port, 'deadline-at-start'))
    expect(answer).toContain('whether it started is unknown')
    expect(answer).toMatch(/Log, if it exists: \/repo\.git\/working-agreement\/runs\/sid-\S+\.log/)
    expect(answer).not.toContain('did not start')
    expect(answer).not.toContain('nothing of it ran')
  })

  // contract: a spawn that rejects its first pull, dropped before its call settles, is shown as its command not started, never as queued nor as ended
  test(`a ${tool} whose spawn cannot start, dropped before it settles, shows that its command did not start`, async (_$, on) => {
    const world = createWorld(on, dirtyFix('red'), fixOptions({ spawnStart: 'fork-fails' }))
    const state = { isHeld: false }
    const gate = createGate()
    const base = createModuleHarness(world).port
    // why: the run view's clear is the last write before the call settles, so it comes after the spawn failed and is held.
    const harness = createModuleHarness(world, { writeLiveRun: async run => {
      if (run === null) { state.isHeld = true; await gate.promise }
      return base.writeLiveRun(run)
    } })
    const pending = dispatchTool(tool, harness.port, 'cannot-start')
    try {
      await advanceUntil(world, () => state.isHeld, 100)
      expect(state.isHeld).toBe(true)
      const answer = stopDroppedCall(tool, 'sid', ownCall('cannot-start'), dropped)
      expect(answer).toContain('while its command did not start')
      expect(answer).not.toContain('Verify queue')
      expect(answer).not.toContain('ended')
    } finally {
      gate.open()
      await finish(world, pending)
    }
  })

  // contract: a lock lost after the grant and before the first spawn, dropped before its call settles, is shown as its command not started, never as waiting in the queue
  test(`a ${tool} whose lock is lost before its spawn, dropped before it settles, shows that its command did not start`, async (_$, on) => {
    const world = createWorld(on, dirtyFix('red'), fixOptions({ spawnCode: 7 }))
    const gate = createGate()
    const base = createModuleHarness(world).port
    const writes = { isKilled: false, isHeld: false }
    // why: the run view's first write comes after the grant and before the spawn, so the holder dies there; its clear is the last write before the call settles, and is held.
    const harness = createModuleHarness(world, { writeLiveRun: async run => {
      if (run && !writes.isKilled) {
        writes.isKilled = true
        world.hostLocks.kill(verifyLock, 'sid/')
        await world.clock.settle()
      }
      if (run === null) { writes.isHeld = true; await gate.promise }
      return base.writeLiveRun(run)
    } })
    const pending = dispatchTool(tool, harness.port, 'lost-before')
    try {
      await advanceUntil(world, () => writes.isHeld, 100)
      expect(writes.isHeld).toBe(true)
      const answer = stopDroppedCall(tool, 'sid', ownCall('lost-before'), dropped)
      expect(answer).toContain('while its command did not start')
      expect(answer).not.toContain('waiting in the Verify queue')
    } finally {
      gate.open()
      await finish(world, pending)
    }
  })

  // contract: a dispatch that throws inside the queue turn before its holder's first queue line is answered that nothing of it ran and no record was written, with no queue clause
  test(`a ${tool} that throws before it joined the Verify queue says nothing of it ran, with no queue clause`, async (_$, on) => {
    const world = createWorld(on, dirtyFix('red'), fixOptions())
    const base = createModuleHarness(world).port
    const harness = createModuleHarness(world, { processes: { ...base.processes, run: async (args, init) => {
      if (args[0] === 'mkdir' && args.at(-1)?.endsWith('/working-agreement/locks')) throw new Error('mkdir: input/output error')
      return base.processes.run(args, init)
    } } })
    const answer = await finish(world, dispatchTool(tool, harness.port, 'before-join'))
    expect(answer).toBe(`${label} could not run: mkdir: input/output error; nothing of it ran; no record written.`)
    expect(answer).not.toContain('Verify queue')
  })

  // contract: a call dropped while it waits behind another holder is still told it waits in the Verify queue
  test(`a ${tool} dropped while it waits behind another holder is told it waits in the Verify queue`, async (_$, on) => {
    const world = createWorld(on, dirtyFix('red'), fixOptions())
    seedVerifyHolder(world)
    const pending = dispatchTool(tool, createModuleHarness(world).port, 'queued')
    await world.clock.settle()
    expect(stopDroppedCall(tool, 'sid', ownCall('queued'), dropped)).toContain('while waiting in the Verify queue or for CI')
    releaseVerifyHolder(world)
    await finish(world, pending)
  })

  // contract: a spawn that rejects its first pull, whose stream then also rejects on return, still ends as the spawn's own failure with no group kill run
  test(`a ${tool} whose spawn cannot start and whose stream return rejects still says nothing of it ran, with no group kill`, async (_$, on) => {
    const world = createWorld(on, dirtyFix('red'), fixOptions({ spawnStart: 'fork-fails' }))
    const base = createModuleHarness(world).port
    const harness = createModuleHarness(world, { processes: { ...base.processes, spawn: init => {
      const stream = base.processes.spawn(init)
      if (init.argv[0] === 'perl') return stream
      return Object.assign(Object.create(stream) as typeof stream, { return: async (value: never) => { await stream.return(value); throw new Error('return rejected') } })
    } } })
    const answer = await finish(world, dispatchTool(tool, harness.port, 'return-rejects'))
    expect(answer).toContain('fork failed: resource temporarily unavailable; nothing of it ran')
    expect(answer).not.toContain('return rejected')
    expect(world.runs.some(run => run.includes('verify-kill'))).toBe(false)
  })
}

// contract: a holder that is called before its first queue line has not joined the queue: a throw from its poke callback rejects the hold and its join callback never ran
test('a hold whose poke callback throws before the holder prints a line never joined the queue', async (_$, on) => {
  const world = createWorld(on, dirtyFix('red'), fixOptions())
  const joined = { count: 0 }
  const outcome = await withHostLock(createModuleHarness(world).port, verifyLock, 'sid/poke', async () => 'worked', {
    onPoke: async () => { throw new Error('cancel watch failed') }, onJoin: () => { joined.count += 1 },
  }).then(value => value, (error: unknown) => error)
  expect(outcome).toEqual(new Error('cancel watch failed'))
  expect(joined.count).toBe(0)
})

// contract: a two-command Verify whose lock is lost as the first command's log closes, before the second spawns, dropped before it settles, names the command that ended and its log, never the queue
test('a verify whose lock is lost before its second command spawns names the command that ended', async (_$, on) => {
  const file = '{"always":[["./lint"],["./check"]]}'
  const state = { isFired: false, isHeld: false }
  const gate = createGate()
  const world: World = createWorld(on, dirtyFix('red'), fixOptions({ verifyFile: file, approvedConfig: file, spawnCode: 0,
    // why: the holder dies as the first command's log closes, and the world delivers the loss a few turns later, between that command's end and the second one's request.
    beforeRun: argv => {
      if (argv[3] !== 'verify-log' || state.isFired) return
      state.isFired = true
      world.hostLocks.kill(verifyLock, 'sid/')
    } }))
  const base = createModuleHarness(world).port
  const harness = createModuleHarness(world, { writeLiveRun: async run => {
    if (run === null) { state.isHeld = true; await gate.promise }
    return base.writeLiveRun(run)
  } })
  const pending = dispatchVerify(harness.port, ownCall('second'))
  try {
    await advanceUntil(world, () => state.isHeld, 100)
    expect(state.isFired).toBe(true)
    const answer = stopDroppedCall('verify', 'sid', ownCall('second'), dropped)
    expect(answer).toMatch(/while command 1 of 2 ended; checking its result \(log: \/repo\.git\/working-agreement\/runs\/sid-\S+\.log\)/)
    expect(answer).not.toContain('Verify queue')
  } finally {
    gate.open()
    await finish(world, pending)
  }
})

for (const [fault, label, unread] of [['rev-list', 'slice unreadable', "the unit's slice could not be read afterwards"], ['write-tree', 'worktree unreadable', 'the worktree could not be read afterwards']] as const) {
  // contract: a Verify whose unit slice, or whose worktree, cannot be read after its commands ran is labelled in the Run log with what could not be read: the slice, or the worktree
  test(`a verify whose ${fault === 'rev-list' ? 'slice' : 'worktree'} cannot be read afterwards is labelled ${label} in the Run log`, async ($, on) => {
    const after = { isArmed: false }
    createWorld(on, dirtyFix(), fixOptions({ spawnCode: 0, afterSpawn: () => { after.isArmed = true },
      // why: the slice's commit count is the read only the slice makes; the upstream count of the git state ends at HEAD.
      failRun: args => after.isArmed && (fault === 'write-tree' ? args.includes(fault) : args.includes('--count') && !args.at(-1)?.endsWith('..HEAD'))
        ? { exitCode: 128, stderr: 'fatal: unreadable' } : undefined }))
    expect(await callTool($, 'verify')).toContain(unread)
    await readFlowStatus($)
    const pane = await mountPane($)
    await pane.press({ key: 'l' })
    const text = textOf(await pane.drawn())
    expect(text).toContain(`not recorded · ${label}`)
    expect(text).not.toContain(`not recorded · ${label === 'slice unreadable' ? 'worktree' : 'slice'} unreadable`)
    await pane.unmount()
  })
}

// contract: a call dropped once its record was written, while it finishes, is answered with that record, never as waiting in the queue; a second call meanwhile is refused naming the same stage
test('a Verify dropped while finishing after its record names the record, never the queue', async (_$, on) => {
  const gate = createGate()
  const rename = { isHeld: false }
  const world = createWorld(on, dirtyFix(), fixOptions({ verifyFile: '{"always":[]}', approvedConfig: '{"always":[]}',
    beforeRun: args => {
      if (args[0] !== 'mv' || !args.some(arg => arg.includes('/working-agreement/v/'))) return undefined
      rename.isHeld = true
      return gate.promise
    } }))
  const harness = createModuleHarness(world)
  const pending = dispatchVerify(harness.port, ownCall('finishing'))
  await advanceUntil(world, () => rename.isHeld, 100)
  expect(rename.isHeld).toBe(true)
  const busy = await finish(world, dispatchRun(harness.port, ownCall('parallel')))
  expect(busy).not.toContain('Verify queue')
  expect(busy).toContain('is still in flight (finishing, recorded)')
  const answer = stopDroppedCall('verify', 'sid', ownCall('finishing'), dropped)
  expect(answer).not.toContain('Verify queue')
  expect(answer).toBe(`Verify stopped: ${dropCause}, while finishing, recorded; stop requested, still withdrawing; call verify again once it has withdrawn.`)
  gate.open()
  expect(await finish(world, pending)).toContain('Verify passed on tree changed: no command run.')
  expect(countLedgerEntries()).toBe(0)
})

// contract: a call that crosses a reload is answered unknown from the new module's empty ledger, never that nothing of it is still running
test('a dropped call that crossed a reload is answered unknown', async (_$, on) => {
  const gate = createGate()
  const world = createWorld(on, dirtyFix('red'), fixOptions({ spawnCode: 7, spawnGate: gate.promise }))
  const harness = createModuleHarness(world)
  const pending = dispatchRun(harness.port, ownCall('crossing'))
  await world.clock.settle()
  await reloadModule(harness)
  const answer = stopDroppedCall('run', 'sid', ownCall('crossing'), dropped)
  expect(answer).toBe('Run: the outcome of this call is unknown: the mod holds no record of it; check /flow status (Run log) before you call run again.')
  expect(answer).not.toContain('nothing of it is still running')
  gate.open()
  await harness.asOldModule(() => finish(world, pending))
})
