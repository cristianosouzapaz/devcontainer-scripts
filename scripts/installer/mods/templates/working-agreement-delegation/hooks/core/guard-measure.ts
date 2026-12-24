import type { HookFailure } from 'claude-code'

import { describeHookError, markForAgent } from '../domain/messages'

/** One guard's checks this session: how many ran, the most of the hook budget one that ended within it used, and how many timed out or were recovered by the retry. */
export interface GuardStat { runs: number; maxUsedMs: number; timeouts: number; recovered: number }

/** The state one guard measure keeps: each guard's measurements, and the calls its guards passed on, by event and by guard and tool use id. */
export interface GuardState { guards: Map<string, GuardStat>; passed: { events: WeakSet<object>; ids: Set<string> } }

/** A guard measure: the hook wrapper, the `.catch` builder and the Checks row's description, over one state. */
export interface GuardMeasure {
  measureGuard: <E, R>(guard: string, check: GuardCheck<E, R>) => GuardHook<E, R>
  guardCatch: <E, R>(spec: GuardCatchSpec<E, R>) => GuardCatch<E, R>
  describeGuardChecks: () => string
}

/** A hook's budget as `next.budget` reads it, live. */
interface Budget { readonly ms: number; readonly remainingMs: number }

/** A guard's `next`: the chain beneath, and the budget the guard runs under. */
interface GuardNext<E, R> {
  (event: E): Promise<R>
  readonly budget: Budget
}

/** A guard's `next` as its `.catch` reads it: also why the guard failed, and whether it had passed the call on. */
export interface CaughtNext<E, R> extends GuardNext<E, R> {
  readonly error: HookFailure
  readonly called: boolean
}

/**
 * A guard's check of one call: it judges the call and runs the chain beneath through `proceed` once the call passes. It is
 * built over the hook's `$` in the hook itself, since the engine lets `$` be spelled only at its call site, never passed on.
 */
type GuardCheck<E, R> = (proceed: (event: E) => Promise<R>) => Promise<R>

/** A guard hook, past its `$`. */
type GuardHook<E, R> = (event: E, next: GuardNext<E, R>) => Promise<R>

/** A guard's `.catch` handler, past its `$`. */
type GuardCatch<E, R> = (event: E, next: CaughtNext<E, R>) => Promise<R>

/** A check that ran past the hook budget, and whether its retry recovered it. */
export interface GuardTimeout { guard: string; isRecovered: boolean }

/** What a guard's `.catch` is built from. */
interface GuardCatchSpec<E, R> {
  /** Names the guard in its measurements. */
  guard: string
  /** Names the guard to the agent in a timed-out deny, when its measurement name is engine jargon; the guard's name otherwise. */
  label?: string
  check: GuardCheck<E, R>
  /** The guard's deny in its event's shape. */
  deny: (reason: string) => R
  /** The handler's `$.clock.sleep`, which the deadline waits on. */
  sleep: (delayMs: number, signal: AbortSignal) => Promise<void>
  /** Hears each timeout once the answer is known; it must not wait, since it runs inside the grace. */
  onTimeout?: (timeout: GuardTimeout) => void
  /**
   * Answers a call the guard had passed on before the engine dropped it, when the call's tool is answered by a hook beneath rather
   * than by core: replayed, it would reach core, which answers that no hook did; it is given how the hooks failed. Undefined replays the call.
   */
  answerDropped?: (event: E, error: HookFailure) => Promise<R | undefined>
  /**
   * Tells whether a hook of this plugin answers the call beneath the guard. The engine runs every hook of a plugin on one event as one, so
   * the handler's `next` leads beneath that hook too: such a call is denied at once, neither retried nor passed on doubt.
   */
  isAnsweredBeneath?: (event: E) => boolean
  /** Tells whether a call whose check could not answer passes on doubt; undefined, or false, denies it. */
  passesOnDoubt?: (event: E) => boolean
  /** Hears each call passed on doubt, before it runs; it must not wait. */
  onDoubtPass?: (event: E) => void
  /** Hears each call the doubt classification refused, once its check could not answer; it must not wait. */
  onDoubtRefuse?: (event: E) => void
}

/** The race between a retried check and its deadline: neither has won yet, the check passed the call on, or the deadline expired. */
interface Race { state: 'pending' | 'passed' | 'expired' }

/** The error a failed guard check denies with. */
const checkFailed = markForAgent('The check failed, so the call is denied — retry; if it keeps failing, stop and tell the user.')

/**
 * Words a guard's deny after its check failed: a timeout names the guard and the busy host, since it carries no error of its own
 * and a bare `timeout` reads as a failing check; any other failure names its error.
 * @param guard - The guard's name as the agent reads it.
 * @param error - Why the check failed.
 * @returns The deny reason.
 */
function describeCheckFailure(guard: string, error: HookFailure): string {
  if (error.kind !== 'timeout') return `${checkFailed} ${describeHookError(error)}`
  return markForAgent(`The mod's ${guard} check timed out (the host may be busy), so this call is denied: retry it; if it keeps timing out, stop and tell the user.`)
}

/**
 * Keys a call by its guard and its tool use id, which the engine sets on a model's call.
 * @param guard - The guard's name.
 * @param event - The call.
 * @returns The key, or undefined for a call with no id.
 */
function keyCall(guard: string, event: unknown): string | undefined {
  const id: unknown = typeof event === 'object' && event !== null ? (event as Record<string, unknown>).tool_use_id : undefined
  // why: a call, its permission check and the agent it spawns carry one id, so by the id alone one guard's pass would answer for another guard that failed.
  return typeof id === 'string' && id ? `${guard} ${id}` : undefined
}

/**
 * Runs the check once more, raced against a deadline of half the grace left.
 * @param event - The call.
 * @param next - The handler's chain and grace.
 * @param spec - The guard's check and the clock its deadline waits on.
 * @param denial - The deny when the retry does not answer in time.
 * @returns The answer, and whether the retry's own verdict stands.
 */
async function retryCheck<E, R>(event: E, next: CaughtNext<E, R>, spec: GuardCatchSpec<E, R>, denial: R): Promise<{ answer: R; isRecovered: boolean }> {
  const control = new AbortController()
  const race: Race = { state: 'pending' }
  const proceed = (passed: E): Promise<R> => {
    if (race.state === 'expired') return Promise.resolve(denial)
    race.state = 'passed'
    control.abort()
    return next(passed)
  }
  const expire = (): boolean => {
    if (race.state === 'pending') race.state = 'expired'
    return race.state === 'expired'
  }
  // why: only the pass disarms the deadline: a wait that fails for any other reason expires it, so the call is still denied in time.
  const deadline = spec.sleep(next.budget.remainingMs / 2, control.signal).then(expire, expire)
  const retried = spec.check(proceed).then(answer => ({ answer }), () => null)
  const first = await Promise.race([retried, deadline.then(expired => expired ? 'expired' as const : 'disarmed' as const)])
  if (first === 'expired') return { answer: denial, isRecovered: false }
  const settled = first === 'disarmed' ? await retried : first
  control.abort()
  if (settled) return { answer: settled.answer, isRecovered: true }
  // why: a retry that failed after it passed the call on already ran the chain, so its settled result is replayed.
  return race.state === 'passed' ? { answer: await next(event), isRecovered: true } : { answer: denial, isRecovered: false }
}

/**
 * Builds a guard measure over the state its owner keeps, so the core and the delegation layer each measure their own guards and remember
 * the calls their own guards passed on.
 * @param read - Reads the owner's state, at each use, so a reload that renews it is seen.
 * @returns The measure.
 */
export function createGuardMeasure(read: () => GuardState): GuardMeasure {
  /** What each call denied while its timed-out check still ran was answered, by event and by guard and tool use id, which that check gets if it passes the call later. */
  const denied = { events: new WeakMap<object, unknown>(), ids: new Map<string, unknown>() }

  /**
   * Reads a guard's measurements, created empty on first use.
   * @param guard - The guard's name.
   * @returns Its measurements, live.
   */
  function readStat(guard: string): GuardStat {
    const known = read().guards.get(guard)
    if (known) return known
    const created: GuardStat = { runs: 0, maxUsedMs: 0, timeouts: 0, recovered: 0 }
    read().guards.set(guard, created)
    return created
  }

  /**
   * Wraps a guard's check so each run records how much of the hook budget the check used before it passed the call on or answered. A check
   * that passes on a call already denied gets that denial, and nothing beneath runs.
   * @param guard - The guard's name.
   * @param check - The guard's check.
   * @returns The guard hook.
   */
  function measureGuard<E, R>(guard: string, check: GuardCheck<E, R>): GuardHook<E, R> {
    return async (_event, next) => {
      const run = { isMeasured: false }
      const measure = (): void => {
        if (run.isMeasured) return
        run.isMeasured = true
        const stat = readStat(guard)
        const { ms, remainingMs } = next.budget
        stat.runs += 1
        // why: a run that used its budget up is counted as timed out; kept as the most a check used, it would leave every later dispatch no time.
        if (remainingMs > 0) stat.maxUsedMs = Math.max(stat.maxUsedMs, ms - remainingMs)
      }
      try {
        const answer = await check(passed => {
          const denial = readDenial(guard, _event)
          if (denial !== undefined) return Promise.resolve(denial as R)
          measure()
          markPassed(guard, _event)
          markPassed(guard, passed)
          return next(passed)
        })
        measure()
        forgetPassed(guard, _event)
        return answer
      } finally {
        // why: only this check can pass the denied call on, so its end, a throw included, ends the need for the deny; the passed mark stays after a throw, for the .catch.
        const key = keyCall(guard, _event)
        if (key) denied.ids.delete(key)
      }
    }
  }

  /**
   * Remembers that the guard passed a call on.
   * @param guard - The guard's name.
   * @param event - The call.
   */
  function markPassed(guard: string, event: unknown): void {
    if (typeof event === 'object' && event !== null) read().passed.events.add(event)
    const key = keyCall(guard, event)
    if (key) read().passed.ids.add(key)
  }

  /**
   * Forgets a call once it was answered.
   * @param guard - The guard's name.
   * @param event - The call.
   */
  function forgetPassed(guard: string, event: unknown): void {
    const key = keyCall(guard, event)
    if (key) read().passed.ids.delete(key)
  }

  /**
   * Remembers what a call was denied with while its timed-out check may still pass it on.
   * @param guard - The guard's name.
   * @param event - The call.
   * @param denial - The deny.
   */
  function markDenied(guard: string, event: unknown, denial: unknown): void {
    if (typeof event === 'object' && event !== null) denied.events.set(event, denial)
    const key = keyCall(guard, event)
    if (key) denied.ids.set(key, denial)
  }

  /**
   * Reads what a call was denied with while its check still ran.
   * @param guard - The guard's name.
   * @param event - The call as the check's hook sees it.
   * @returns The deny, or undefined for a call not denied so.
   */
  function readDenial(guard: string, event: unknown): unknown {
    const key = keyCall(guard, event)
    return (typeof event === 'object' && event !== null ? denied.events.get(event) : undefined) ?? (key ? denied.ids.get(key) : undefined)
  }

  /**
   * Tells whether the guard passed a call on before it failed.
   * @param guard - The guard's name.
   * @param event - The call as the `.catch` sees it.
   * @returns Whether it was passed on.
   */
  function wasPassed(guard: string, event: unknown): boolean {
    const key = keyCall(guard, event)
    return typeof event === 'object' && event !== null && read().passed.events.has(event) || !!key && read().passed.ids.has(key)
  }

  /**
   * Builds a guard's `.catch` handler. A call already passed on is answered by answerDropped when it knows the tool, and replayed
   * otherwise; a failure other than a timeout is denied, unless the call passes on doubt, which then runs. A timeout
   * runs the check once more against a deadline of half the grace left: the deny lands before the engine drops the handler,
   * which would let the call run unchecked. A retry that passed the call on before the deadline stands; anything else is denied, or runs
   * when the call passes on doubt, and a pass arriving after the deadline gets that answer instead of the chain, so the call never runs twice.
   * A call a hook of this plugin answers beneath the guard is denied at once instead, and its timed-out check, if it passes later, gets the deny.
   * @param spec - The guard, its check, its deny, and who hears a timeout.
   * @returns The handler.
   */
  function guardCatch<E, R>(spec: GuardCatchSpec<E, R>): GuardCatch<E, R> {
    return async (event, next) => {
      if (next.called || wasPassed(spec.guard, event)) {
        forgetPassed(spec.guard, event)
        return await spec.answerDropped?.(event, next.error) ?? next(event)
      }
      const denial = spec.deny(describeCheckFailure(spec.label ?? spec.guard, next.error))
      const isAnsweredBeneath = spec.isAnsweredBeneath?.(event) === true
      const passOnDoubt = (): Promise<R> => {
        spec.onDoubtPass?.(event)
        return next(event)
      }
      /**
       * Answers a call the check could not answer by its doubt classification, telling who hears a refusal on doubt.
       * @param refusal - The answer when the classification refuses it.
       * @returns The call's run, or the refusal.
       */
      const decideOnDoubt = (refusal: R): R | Promise<R> => {
        if (spec.passesOnDoubt === undefined) return refusal
        if (!isAnsweredBeneath && spec.passesOnDoubt(event)) return passOnDoubt()
        spec.onDoubtRefuse?.(event)
        return refusal
      }
      if (next.error.kind !== 'timeout') return decideOnDoubt(denial)
      if (isAnsweredBeneath) markDenied(spec.guard, event, denial)
      const outcome = isAnsweredBeneath ? { answer: denial, isRecovered: false } : await retryCheck(event, next, spec, denial)
      const stat = readStat(spec.guard)
      stat.timeouts += 1
      if (outcome.isRecovered) stat.recovered += 1
      spec.onTimeout?.({ guard: spec.guard, isRecovered: outcome.isRecovered })
      return outcome.isRecovered ? outcome.answer : decideOnDoubt(outcome.answer)
    }
  }

  /**
   * Describes this session's guard checks for its owner's Checks row: per guard, how many ran, the most of the hook budget one that ended within it used,
   * and how many timed out and were recovered by the retry.
   * @returns The row's text.
   */
  function describeGuardChecks(): string {
    const guards = [...read().guards.entries()]
    if (!guards.length) return 'none measured yet'
    return guards.map(([guard, stat]) => `${guard} ${stat.runs} run, max ${Math.round(stat.maxUsedMs)} ms of the budget`
      + (stat.timeouts ? `, ${stat.timeouts} timed out (${stat.recovered} recovered by the retry)` : ', none timed out')).join(' · ')
  }
  return { measureGuard, guardCatch, describeGuardChecks }
}
