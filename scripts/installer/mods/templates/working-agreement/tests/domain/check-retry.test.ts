import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { Args, EngineInterface, EventResult, Frozen, HookFailure, On } from 'claude-code'

import { describeGuardChecks, guardCatch, measureGuard } from '../../hooks/core/check-retry'
import { stopDroppedCall } from '../../hooks/core/command-calls'
import { classifyDoubt } from '../../hooks/domain/doubt'
import type { CaughtNext } from '../../hooks/core/guard-measure'
import { register } from '../../hooks/register'
import { test } from '../support/kit'
import { readFlowStatus } from '../support/helpers'
import { common, createWorld } from '../support/world'

// why: the engine types leave out the timer globals, yet only a real-time wait outlasts a hook's budget and its catch grace.
declare function setTimeout(handler: () => void, delayMs: number): unknown
declare function clearTimeout(timer: unknown): void

/** What the fake check saw and what reached the tool. */
interface Probe { checks: number; ran: number }

/** What the probe tool answers, or the guard's deny. */
type ToolAnswer = EventResult<'tool.call'>

/** A tool call as a hook sees it. */
type ToolCall = Frozen<Args<'tool.call'>>

/** The core's guard and its .catch, as the core registers them. */
interface CoreGuard {
  guard: ($: EngineInterface, event: ToolCall, next: Pick<CaughtNext<ToolCall, ToolAnswer>, 'budget'> & (() => Promise<ToolAnswer>)) => Promise<ToolAnswer>
  answerFailure: ($: EngineInterface, event: ToolCall, next: CaughtNext<ToolCall, ToolAnswer>) => Promise<ToolAnswer>
}

/** An engine whose first file read is held: when that read began, and what lets it go. */
interface HeldEngine { $: EngineInterface; isReading: Promise<void>; release: () => void }

// why: the first run outlasts the engine's ten-second hook budget, so each test takes that long.
const slowTestMs = 30_000
const pastBudgetMs = 10_500
const tool = 'mcp__probe__write'
/** How the engine fails a call it dropped once the mod's hooks ran past their time budget. */
const dropped: HookFailure = { kind: 'timeout', budget: 10_000 }

/**
 * Waits in real time.
 * @param delayMs - How long.
 * @param signal - Ends the wait early, rejecting, once it aborts.
 * @returns Once the time passed.
 */
function waitReal(delayMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, delayMs)
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')) }, { once: true })
  })
}

/**
 * Waits in real time until the release, ending at once on it; an unslowed or released read leaves no timer pending.
 * @param delayMs - How long.
 * @param released - Ends the wait early, resolving, once it aborts.
 * @returns Once the time passed or the release came.
 */
function waitUntilReleased(delayMs: number, released: AbortSignal): Promise<void> {
  if (delayMs <= 0 || released.aborted) return Promise.resolve()
  return new Promise<void>(resolve => {
    const finish = (): void => { clearTimeout(timer); released.removeEventListener('abort', finish); resolve() }
    const timer = setTimeout(finish, delayMs)
    released.addEventListener('abort', finish, { once: true })
  })
}

/**
 * A sibling of slowClockReads whose slowed reads the test can release: each clock read takes delayMs() of real time
 * until released aborts, which answers every read in flight at once and stops slowing new ones.
 * @param on - The test's on.
 * @param delayMs - How long each read takes, read at each read.
 * @param released - Aborts to release.
 * @returns The on to build the world with.
 */
function slowClockReadsUntil(on: On, delayMs: () => number, released: AbortSignal): On {
  return ((...args: unknown[]) => {
    const handler = args.at(-1)
    if (args[0] !== 'clock.now' || typeof handler !== 'function') return (on as (...rest: unknown[]) => unknown)(...args)
    const slow = async (...call: unknown[]): Promise<unknown> => { await waitUntilReleased(delayMs(), released); return (handler as (...rest: unknown[]) => unknown)(...call) }
    return (on as (...rest: unknown[]) => unknown)(...args.slice(0, -1), slow)
  }) as On
}

/**
 * Registers a guard on the probe tool whose check outlasts the hook budget on its first run, then takes retryMs on its retry;
 * the guard's .catch is the mod's own guardCatch.
 * @param on - The test's hook registration.
 * @param retryMs - How long the retry takes before it passes the call on.
 * @returns The probe the test reads.
 */
function registerSlowGuard(on: On, retryMs: number): Probe {
  const probe: Probe = { checks: 0, ran: 0 }
  const check = guardCatchCheck(probe, retryMs)
  // why: the test's hooks are one link of the chain: once its guard times out, nothing of the test's lies beneath the catch's next, so the guard's chain is the probe tool itself, carried by a stand-in for next with the real failure and grace.
  const runTool = (): Promise<ToolAnswer> => { probe.ran += 1; return Promise.resolve({ result: 'ran' }) }
  on('tool.call', { tool }, (_$, e, next) => check(e, runTool, next.signal))
    .catch((_$, e, next) => guardCatch<typeof e, ToolAnswer>({ guard: 'probe', label: 'pre-probe', check: proceed => check(e, proceed),
      deny: reason => ({ deny: reason }), sleep: waitReal })(e, standInFor(next, runTool)))
  // why: the mod's own hooks run on every call too, so they get the world they read.
  createWorld(on, { branch: 'feature' })
  return probe
}

/**
 * Stands in for a catch's next: the probe tool as the chain beneath, with the real failure, call state and grace read live.
 * @param next - The catch's next.
 * @param runTool - The probe tool.
 * @returns The stand-in.
 */
function standInFor<E>(next: Pick<CaughtNext<E, ToolAnswer>, 'error' | 'called' | 'budget'>, runTool: () => Promise<ToolAnswer>): CaughtNext<E, ToolAnswer> {
  const budget = { get ms(): number { return next.budget.ms }, get remainingMs(): number { return next.budget.remainingMs } }
  return Object.assign((): Promise<ToolAnswer> => runTool(), { error: next.error, called: next.called, budget })
}

/**
 * Builds the fake check: slow past the budget on its first run, which the engine's abort at the budget ends without
 * passing the call on, then retryMs on any later run, then passing.
 * @param probe - Where the runs are counted.
 * @param retryMs - How long a later run takes.
 * @returns The check.
 */
function guardCatchCheck(probe: Probe, retryMs: number) {
  return async <E, R>(event: E, proceed: (event: E) => Promise<R>, signal?: AbortSignal): Promise<R> => {
    probe.checks += 1
    await waitReal(probe.checks === 1 ? pastBudgetMs * 2 : retryMs, probe.checks === 1 ? signal : undefined)
    return proceed(event)
  }
}

/**
 * Runs the core's own registration with an on that only collects, and takes the tool-call guard with its .catch: the one hook on that
 * event the core registers for every tool.
 * @returns The registered handlers.
 */
function readCoreGuard(): CoreGuard {
  const taken: Partial<CoreGuard> = {}
  const collect = (event: string, ...rest: unknown[]): unknown => {
    const isGuard = event === 'tool.call' && rest.length === 1
    if (isGuard) taken.guard = rest[0] as CoreGuard['guard']
    return { catch: (handler: unknown) => { if (isGuard) taken.answerFailure = handler as CoreGuard['answerFailure'] } }
  }
  void register(collect as unknown as On, {})
  const { guard, answerFailure } = taken
  if (!guard || !answerFailure) throw new Error('the core registers no tool-call guard with a .catch')
  return { guard, answerFailure }
}

/**
 * Builds the engine calls the guard's boundary makes for a tool of the core: git gives no answer, which leaves the session judged as
 * usual, and the live-copy marker reads live, its first read held until the release.
 * @returns The engine, and the hold on its first read.
 */
function holdFirstRead(): HeldEngine {
  const hold = { reads: 0, begin: (): void => {}, release: (): void => {} }
  const isReading = new Promise<void>(resolve => { hold.begin = resolve })
  const released = new Promise<void>(resolve => { hold.release = resolve })
  const read = async (): Promise<string> => {
    hold.reads += 1
    if (hold.reads === 1) { hold.begin(); await released }
    return '{"state":"live"}'
  }
  const $ = {
    session: { id: async () => 'sid', cwd: async () => '/repo' }, env: { get: async () => undefined }, fs: { read },
    process: { spawn: () => { throw new Error('no git here') } },
    clock: { after: () => ({ cancel: () => {} }), sleep: () => new Promise<never>(() => {}) },
  } as unknown as EngineInterface
  return { $, isReading, release: () => { hold.release() } }
}

/**
 * Calls the probe tool.
 * @param $ - The test engine.
 * @returns The call's answer.
 */
function callProbe($: Engine): ReturnType<Engine['tool']['call']> {
  return $.tool.call({ tool } as never)
}

test('a guard check that times out once and then passes allows the call, and the status counts the recovered timeout', { timeoutMs: slowTestMs }, async ($, on) => {
  const probe = registerSlowGuard(on, 0)
  const answer = await callProbe($)
  expect(answer.deny).toBeUndefined()
  expect(probe.ran).toBe(1)
  expect(describeGuardChecks()).toContain('probe 0 run, max 0 ms of the budget, 1 timed out (1 recovered by the retry)')
  // why: the status row the mod draws reads its own guards' measurements, so the probe's guard shows there.
  expect(await readFlowStatus($)).toMatch(/Checks\s+tool\.call \d+ run, max \d+ ms of the budget/)
})

// contract: a guard check that times out on both tries denies naming the guard and the timeout, never a bare failed check
test('a guard check that times out twice denies the call naming the guard and the timeout', { timeoutMs: slowTestMs }, async ($, on) => {
  const probe = registerSlowGuard(on, pastBudgetMs)
  const answer = await callProbe($)
  expect(answer.deny).toContain("The mod's pre-probe check timed out")
  expect(answer.deny).not.toContain('The check failed')
  expect(probe.ran).toBe(0)
})

// contract: a call whose check timed out on both tries and that the doubt classification refuses is denied, and its refusal is heard once, never as a pass
test('a guard check that times out twice refuses a call the doubt classification refuses, and reports the refusal', { timeoutMs: slowTestMs }, async ($, on) => {
  const probe: Probe = { checks: 0, ran: 0 }
  const heard: string[] = []
  const check = guardCatchCheck(probe, pastBudgetMs)
  const runTool = (): Promise<ToolAnswer> => { probe.ran += 1; return Promise.resolve({ result: 'ran' }) }
  on('tool.call', { tool }, (_$, e, next) => check(e, runTool, next.signal))
    .catch((_$, e, next) => guardCatch<typeof e, ToolAnswer>({ guard: 'probe', label: 'pre-probe', check: proceed => check(e, proceed),
      deny: reason => ({ deny: reason }), sleep: waitReal, passesOnDoubt: () => false,
      onDoubtPass: () => { heard.push('pass') }, onDoubtRefuse: () => { heard.push('refuse') } })(e, standInFor(next, runTool)))
  createWorld(on, { branch: 'feature' })
  const answer = await callProbe($)
  expect(answer.deny).toContain("The mod's pre-probe check timed out")
  expect(heard).toEqual(['refuse'])
  expect(probe.ran).toBe(0)
})

// contract: a user-step Skill whose check timed out on both tries is refused by the mod's own doubt classification, and the status counts the timeout as not recovered
test('a guard check that times out twice refuses a user-step Skill, counting the timeout', { timeoutMs: slowTestMs }, async ($, on) => {
  const probe: Probe = { checks: 0, ran: 0 }
  const check = guardCatchCheck(probe, pastBudgetMs)
  const runTool = (): Promise<ToolAnswer> => { probe.ran += 1; return Promise.resolve({ result: 'ran' }) }
  on('tool.call', { tool }, (_$, e, next) => check(e, runTool, next.signal))
    .catch((_$, e, next) => guardCatch<typeof e, ToolAnswer>({ guard: 'probe', label: 'pre-probe', check: proceed => check(e, proceed),
      deny: reason => ({ deny: reason }), sleep: waitReal, passesOnDoubt: () => classifyDoubt('Skill', { skill: 'to-spec' }, 'other') === 'pass' })(e, standInFor(next, runTool)))
  createWorld(on, { branch: 'feature' })
  // why: the stats are the load's own, so earlier tests' timeouts are counted too, and only the change is this call's.
  const count = (): number[] => (/probe .*?(\d+) timed out \((\d+) recovered/.exec(describeGuardChecks()) ?? ['', '0', '0']).slice(1).map(Number)
  const [timedOut = 0, recovered = 0] = count()
  const answer = await callProbe($)
  expect(answer.deny).toContain("The mod's pre-probe check timed out")
  expect(probe.ran).toBe(0)
  expect(count()).toEqual([timedOut + 1, recovered])
})

test('a retry that finishes inside the margin before the grace ends is still denied', { timeoutMs: slowTestMs }, async ($, on) => {
  const probe = registerSlowGuard(on, 700)
  const answer = await callProbe($)
  await waitReal(1_000)
  expect(answer.deny).toContain('timed out')
  expect(probe.ran).toBe(0)
})

test('a retry that passes long after the deadline denied the call never runs the tool', { timeoutMs: slowTestMs }, async ($, on) => {
  const probe = registerSlowGuard(on, 3_000)
  const answer = await callProbe($)
  await waitReal(3_500)
  expect(answer.deny).toContain('timed out')
  expect(probe.ran).toBe(0)
})

// contract: a guard check that fails for another reason than a timeout denies at once, naming its error
test('a guard check that throws denies the call at once, naming its error', async ($, on) => {
  const probe: Probe = { checks: 0, ran: 0 }
  const runTool = (): Promise<ToolAnswer> => { probe.ran += 1; return Promise.resolve({ result: 'ran' }) }
  const check = (): Promise<ToolAnswer> => { probe.checks += 1; return Promise.reject(new Error('index unreadable')) }
  on('tool.call', { tool }, () => check())
    .catch((_$, e, next) => guardCatch<typeof e, ToolAnswer>({ guard: 'probe', check, deny: reason => ({ deny: reason }), sleep: waitReal })(e, standInFor(next, runTool)))
  createWorld(on, { branch: 'feature' })
  const answer = await callProbe($)
  expect(answer.deny).toContain('The check failed')
  expect(answer.deny).toContain('index unreadable')
  expect(probe).toEqual({ checks: 1, ran: 0 })
})

// contract: a call of the core's own tool whose registered guard timed out once is denied by its registered .catch, never retried, since the retry would reach the engine past the tool's hook; the timed-out check, passing later, gets the deny and the tool never runs
test('a tool of the core whose guard timed out once is denied, and its late check runs nothing', async () => {
  const { guard, answerFailure } = readCoreGuard()
  const { $, isReading, release } = holdFirstRead()
  const event = { tool: 'mcp__working-agreement__milestone', action: 'create', title: 'x' } as unknown as ToolCall
  const ran = { tool: 0, beneath: 0 }
  const budget = { ms: 10_000, remainingMs: 1_000 }
  // why: a held read stops the hook's budget, so the timeout is given by hand; the engine runs the core's hooks on a call as one, so the check's next is the tool's hook, while the .catch's leads beneath both.
  const toolHook = Object.assign(async (): Promise<ToolAnswer> => { ran.tool += 1; return { result: 'ran' } }, { budget })
  const beneath = Object.assign(async (): Promise<ToolAnswer> => { ran.beneath += 1; return { result: 'no hook answered' } }, { error: dropped, called: false, budget })
  const lateCheck = guard($, event, toolHook)
  await isReading
  const answer = await answerFailure($, event, beneath)
  release()
  const late = await lateCheck
  const denial = expect.stringContaining("The mod's pre-call check timed out")
  expect({ denies: [answer.deny, late.deny], ran }).toEqual({ denies: [denial, denial], ran: { tool: 0, beneath: 0 } })
})

// contract: a call denied while its timed-out check still ran is forgotten once that check ends, by a throw too, so nothing of it is kept for the rest of the load
test('a denied call is forgotten once its late check throws', async () => {
  const event = { tool, tool_use_id: 'denied-then-thrown' } as unknown as ToolCall
  const next = Object.assign(async (): Promise<ToolAnswer> => ({ result: 'ran' }), { budget: { ms: 10_000, remainingMs: 1_000 } })
  const slow = { fail: (): void => {} }
  const held = new Promise<never>((_resolve, reject) => { slow.fail = () => { reject(new Error('read failed')) } })
  const lateCheck = measureGuard<ToolCall, ToolAnswer>('forget', () => held)(event, next)
  const denied = await guardCatch<ToolCall, ToolAnswer>({ guard: 'forget', check: proceed => proceed(event), deny: reason => ({ deny: reason }),
    sleep: () => new Promise<never>(() => {}), isAnsweredBeneath: () => true })(event, Object.assign(async (): Promise<ToolAnswer> => ({ result: 'ran' }), { error: dropped, called: false, budget: next.budget }))
  expect(denied.deny).toContain('timed out')
  slow.fail()
  await expect(lateCheck).rejects.toThrow('read failed')
  // why: the engine never gives an id twice; here a second call under it is what shows whether the deny was kept.
  const second = { ...event }
  expect(await measureGuard<ToolCall, ToolAnswer>('forget', proceed => proceed(second))(second, next)).toEqual({ result: 'ran' })
})

// contract: a guard that failed on a call denies it although another guard passed on a call of the same tool use id, as a spawn check does for the Agent call its agent belongs to
test('a guard that failed denies a call another guard passed on under the same id', async () => {
  const buildCall = (): ToolCall => ({ tool, tool_use_id: 'one-call' }) as unknown as ToolCall
  const ran = { beneath: 0 }
  const budget = { ms: 10_000, remainingMs: 1_000 }
  const beneath = Object.assign(async (): Promise<ToolAnswer> => { ran.beneath += 1; return { result: 'ran' } },
    { error: { kind: 'throw', message: 'role unreadable', budget: 10_000 } as const, called: false, budget })
  const call = buildCall()
  // why: the second guard fails while the call is still running beneath the first, which forgets it once it is answered.
  const answer = await measureGuard<ToolCall, ToolAnswer>('outer', proceed => proceed(call))(call, Object.assign(() =>
    guardCatch<ToolCall, ToolAnswer>({ guard: 'inner', check: proceed => proceed(call), deny: reason => ({ deny: reason }), sleep: waitReal })(buildCall(), beneath), { budget }))
  expect({ deny: answer.deny, ran }).toEqual({ deny: expect.stringContaining('role unreadable'), ran: { beneath: 0 } })
})

// contract: a guard check that ended after its budget ran out never counts as the most of the budget a check used, which every later dispatch sets aside for the guard
test('a check that used up its budget is not the most a check used', async () => {
  const event = { tool } as unknown as ToolCall
  const next = Object.assign(async (): Promise<ToolAnswer> => ({ result: 'ran' }), { budget: { ms: 10_000, remainingMs: 0 } })
  await measureGuard<ToolCall, ToolAnswer>('spent', proceed => proceed(event))(event, next)
  expect(describeGuardChecks()).toContain('spent 1 run, max 0 ms of the budget')
})

// contract: a mod tool's call the engine drops after the guard passed it on is answered with the state the mod observed, never core's missing-hook text nor the pre-call deny; the dropped call writes no record, and the next call runs fresh
test('a run dropped past its hook budget after the guard passed it on is told what is left of it', { timeoutMs: 90_000 }, async ($, on) => {
  const delay = { ms: 0, isSlowed: false }
  const release = new AbortController()
  const run = { tool: 'mcp__working-agreement__run', argv: ['./check'] } as never
  // why: the first run's first process call comes after the guard passed the call on, so from there each clock read charges three seconds to the one budget the core's hooks share on a call, until the test releases it.
  // why: the 3 s per read is a margin, not a guarantee: the drop answer needs the dispatch still in flight within the catch's real 1 s grace; a breach before the guard passed the call on fails the pre-call assertion; the fresh call runs under its own real hook budgets. No claim of independence from load.
  const world = createWorld(slowClockReadsUntil(on, () => delay.ms, release.signal), { branch: 'fix', isDirty: true, tree: 'red' },
    { session: { flow: 'fix' }, spawnCode: 7, beforeRun: argv => { if (argv[0] === 'uname' && !delay.isSlowed) Object.assign(delay, { ms: 3_000, isSlowed: true }) } })
  try {
    const answer = JSON.stringify(await $.tool.call(run))
    expect(answer).toContain("Run stopped: the engine dropped this call after the mod's hooks ran past their time budget, while ")
    expect(answer).toContain('stop requested, still withdrawing')
    expect(answer).not.toContain('nothing of it')
    expect(answer).not.toContain('no tool.call hook answered')
    expect(answer).not.toContain('pre-call check timed out')
    expect(answer).not.toContain('whether its record was written is unknown')
  } finally {
    release.abort()
  }
  await world.clock.settle()
  // why: tests/features/run-answers.test.ts owns, on the mock clock, the exact withdrawing answer and its bound ("a call withdrawing past the bound…"), cancellation without a record ("the hook failure answer names a running command…") and pruning ("the session's next call prunes a settled entry"); here a withdrawal still open would answer "still withdrawing" and fail.
  const fresh = String((await $.tool.call(run)).result)
  expect(fresh).toMatch(/^Run fail: exit 7\./)
  expect(fresh).toContain('red recorded on tree red')
  expect(world.sessions.get('sid')?.units[0]?.runs).toHaveLength(1)
  expect(world.hostLocks.queues.get(`${common}/working-agreement/locks/verify`) ?? []).toEqual([])
})

// contract: a dropped command-tool call the ledger holds no entry for is told its outcome is unknown and how to check, never that nothing of it still runs
test('a dropped run with no ledger entry is told its outcome is unknown', () => {
  const answer = stopDroppedCall('run', 'idle-session', { key: 'no-such-call', isOwnerKnown: true }, dropped)
  expect(answer).toBe('Run: the outcome of this call is unknown: the mod holds no record of it; check /flow status (Run log) before you call run again.')
  expect(answer).not.toContain('nothing of it is still running')
})

// contract: a mod tool call whose hook threw beneath the guard is told it did not finish, naming the error, that it may have done part of its work and to check its effect, never that the engine dropped it past a time budget
test('a mod tool that threw beneath the guard is told it did not finish, naming its error', () => {
  const answer = stopDroppedCall('milestone', 'sid', { key: 'mcp__working-agreement__milestone', isOwnerKnown: false }, { kind: 'throw', message: 'boom', budget: 10_000 })
  expect(answer).toBe('milestone did not finish (boom): it may have done part of its work; check its effect before retrying')
})

// contract: a dropped call of a mod tool the guard cannot stop is told it may still complete and to check before retrying, never that it stopped
test('a dropped call the mod cannot stop is told it may still be running', () => {
  const answer = stopDroppedCall('issue_create', 'sid', { key: 'mcp__working-agreement__issue_create', isOwnerKnown: false }, dropped)
  expect(answer).toBe("issue_create may still be running: the engine dropped this call after the mod's hooks ran past their time budget, and the mod cannot stop it; wait, check its effect, and only then call it again.")
  expect(answer).not.toContain('issue_create stopped')
})
