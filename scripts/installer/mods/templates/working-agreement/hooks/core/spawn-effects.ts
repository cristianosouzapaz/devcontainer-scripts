import { stop, unknown } from '../domain/outcome'
import { UnansweredLinkError, UnansweredRenameError } from './host-lock'
import type { HeldLock } from './host-lock'
import { fail } from '../lib/result'
import type { Result } from '../lib/result'

/**
 * What kind of change a call made, so a failure's own text can name it and the escalation can read how its session stands; `held` is
 * any change the spawn lock's hold recorded in its ledger.
 */
export type EffectKind = 'cut' | 'close' | 'record' | 'start' | 'opened' | 'checkout' | 'message' | 'name' | 'assign' | 'ack'
  | 'workspace' | 'escalation' | 'level' | 'held'

/**
 * A change one call established: its kind, how its answer words it after the call's subject, what to read to check it, what to do next
 * while it is the last change named, and whether the caller's own answer names it already, as an escalation's notice names its close.
 */
export interface Effect { kind: EffectKind; clause: string; check?: string; next?: string; isNamed?: boolean }

/** A change one call began without an established result: its kind, what was under way, and what to read before retrying. */
interface Pending { kind: EffectKind; what: string; check: string }

/**
 * Why a step failed, and how its answer words it: the step's own next move, a clause that follows the changes named, the changes its
 * own text already names, and its wording as a refusal.
 */
export interface Failure { error: string; next?: string; after?: string; covers?: EffectKind[]; refusal?: string }

/** One ledger entry, opened just before its effect is dispatched: settled done with the clause the answer names it by, or not done; never settled, it stays unresolved. */
export interface LedgerEntry { done: (clause: string) => void; notDone: () => void }

/**
 * One call's effect state, or one spawn-lock hold's ledger: the changes it established, in order, and those it began whose result is not
 * established; one classifier turns a failure into a refusal, a stop or a call that did not finish from it alone.
 */
export interface SpawnEffects {
  /** Records a change whose result came back. */
  establish: (effect: Effect) => void
  /** Replaces the established change of a kind, as a cut recorded in its spawn record takes the place of the bare cut. */
  supersede: (kind: EffectKind, effect: Effect) => void
  /** Opens a change; the returned call closes it once its result is established, recording the change when one is given. */
  begin: (pending: Pending) => (effect?: Effect) => void
  /** Opens a held change, what was under way and what to check, as a ledger entry its caller settles from the effect's own proof. */
  open: (what: string, check: string) => LedgerEntry
  /** Tells whether a change of this kind is still unresolved. */
  isPending: (kind: EffectKind) => boolean
  /** Tells whether a change of this kind is established. */
  has: (kind: EffectKind) => boolean
  /** Words a failure from the effect state: did not finish while a change is unresolved, stopped after an established one, else refused. */
  classify: (failure: Failure) => Result<never>
}

/** A host effect run between two holder round trips: not attempted, as the first went unanswered, or its own result with its ledger entry to settle. */
export type Bracketed<T> = { kind: 'lost' } | { kind: 'ran'; value: T; entry: LedgerEntry }

/** The entry of an effect no ledger records, which settles nothing. */
const unrecorded: LedgerEntry = { done: () => undefined, notDone: () => undefined }

/** A host effect run while the lock was held whose closing round trip went unanswered: it may have landed after the lock was lost. */
export class UnprovenEffectError extends Error {
  /**
   * Names the effect left unproven.
   * @param what - The effect, such as `herdr workspace close w1`.
   * @param outcome - What its own call returned, or how it failed.
   */
  constructor(what: string, outcome: string) {
    super(`this process lost the spawn lock while ${what} ran (${outcome}), so whether it took effect is unknown`)
  }
}

/**
 * Runs a host effect between two round trips to the spawn lock's holder. A round trip never establishes the effect: an unanswered first
 * one means it was not attempted; an unanswered second one leaves it unproven whatever its call returned; with both answered, its own
 * result and its existing proof decide. Its ledger entry opens just before the effect and stays unresolved on a throw; the bracket hands
 * back the raw value, and its caller settles the entry from it. Outside a hold it just runs.
 * @param held - The held spawn lock, if any.
 * @param what - The effect, as its unproven failure names it.
 * @param run - The effect.
 * @param check - What to read to check the effect, as the hold's answer names it while the effect is unresolved.
 * @returns Its result with its entry, or that it was not attempted.
 * @throws An UnprovenEffectError when the second round trip went unanswered; else the effect's own failure.
 */
export async function bracketEffect<T>(held: HeldLock | null | undefined, what: string, run: () => Promise<T>, check = 'plan and unit_read'): Promise<Bracketed<T>> {
  if (!held) return { kind: 'ran', value: await run(), entry: unrecorded }
  if (held.lost.aborted || !await held.ping()) return { kind: 'lost' }
  const entry = held.ledger?.open(`${what} was under way`, check) ?? unrecorded
  const ran = await run().then(value => ({ isOk: true as const, value }), (error: unknown) => ({ isOk: false as const, error }))
  if (!await held.ping()) throw new UnprovenEffectError(what, ran.isOk ? 'its call returned' : `its call failed: ${ran.error instanceof Error ? ran.error.message : String(ran.error)}`)
  if (!ran.isOk) throw ran.error
  return { kind: 'ran', value: ran.value, entry }
}

/**
 * Runs a host effect as bracketEffect does, for a caller with no effect state: an unproven effect is returned, never thrown.
 * @param held - The held spawn lock, if any.
 * @param what - The effect.
 * @param run - The effect.
 * @param check - What to read to check the effect.
 * @returns Its result, that it was not attempted, or why it is unproven.
 * @throws The effect's own failure.
 */
export async function bracketOutcome<T>(held: HeldLock | null | undefined, what: string, run: () => Promise<T>, check?: string): Promise<Bracketed<T> | { kind: 'unproven'; error: string }> {
  return bracketEffect(held, what, run, check).catch((error: unknown) => {
    if (error instanceof UnprovenEffectError) return { kind: 'unproven' as const, error: error.message }
    throw error
  })
}

/**
 * Runs a write the holder does not fence, such as a gh write, as an entry of the hold's ledger: opened just before it, left unresolved
 * when it throws, and settled from its own result otherwise. Outside a hold it just runs.
 * @param held - The held spawn lock, if any.
 * @param what - What was under way, as an unresolved entry names it.
 * @param check - What to read to check it.
 * @param run - The write.
 * @param judge - Settles the entry from the write's result: the clause naming it when done, null when proven not done, undefined while unknown.
 * @returns The write's result.
 * @throws The write's own failure, its entry left unresolved.
 */
export async function trackEffect<T>(held: HeldLock | undefined, what: string, check: string, run: () => Promise<T>,
  judge: (value: T) => string | null | undefined): Promise<T> {
  const entry = held?.ledger?.open(what, check) ?? unrecorded
  const value = await run()
  const clause = judge(value)
  if (clause === null) entry.notDone()
  else if (clause !== undefined) entry.done(clause)
  return value
}

/**
 * Runs a read-back of an effect whose own end proved nothing, under the ownership rule: what it shows settles the effect only when the
 * holder answered a round trip before it and one after it, as a competing writer may have made the state it read once the lock was lost.
 * @param held - The held spawn lock, if any.
 * @param read - The read-back.
 * @returns What it read, or null when the hold was not proven around it.
 */
export async function readOwned<T>(held: HeldLock | null | undefined, read: () => Promise<T>): Promise<T | null> {
  if (!held) return read()
  if (held.lost.aborted || !await held.ping()) return null
  const seen = await read()
  return await held.ping() ? seen : null
}

/**
 * Wraps the spawn lock's held lock so its hold's ledger records every fenced rename and link: an entry opened just before the request,
 * done once the holder answered it, not done when the holder answered a failure or the lock was lost first, and unresolved while the
 * request went unanswered.
 * @param lock - The held lock.
 * @param ledger - The hold's ledger.
 * @returns The recording lock.
 */
export function recordHold(lock: HeldLock, ledger: SpawnEffects): HeldLock {
  const record = async <T>(what: string, check: string, done: string, request: () => Promise<T>, isDone: (value: T) => boolean): Promise<T> => {
    const entry = ledger.open(what, check)
    const answer = await request().then(value => ({ isOk: true as const, value }), (error: unknown) => ({ isOk: false as const, error }))
    if (!answer.isOk) {
      // why: an unanswered request may have landed, so only an answered failure or a lost lock settles it as not done.
      if (!(answer.error instanceof UnansweredRenameError || answer.error instanceof UnansweredLinkError)) entry.notDone()
      throw answer.error
    }
    if (isDone(answer.value)) entry.done(done)
    else entry.notDone()
    return answer.value
  }
  return {
    lost: lock.lost,
    ping: lock.ping,
    ledger,
    rename: (from, to, label) => {
      // why: a removal renames its path aside to a fresh .tmp- name, which no reader lists.
      const isRemoval = to.slice(to.lastIndexOf('/') + 1).startsWith('.tmp-')
      const path = isRemoval ? from : to
      const name = label ?? path
      return record(`the ${isRemoval ? 'removal' : 'write'} of ${name} was under way`, path, `${isRemoval ? 'removed' : 'wrote'} ${name}`,
        () => lock.rename(from, to), () => true)
    },
    link: (from, to, label) => {
      const name = label ?? to
      return record(`the creation of ${name} was under way`, to, `created ${name}`, () => lock.link(from, to), isCreated => isCreated)
    },
  }
}

/**
 * Creates the effect state of one spawn call, or of an escalation's resume.
 * @param issue - The unit's issue, named by the default next move.
 * @returns The empty state.
 */
export function createSpawnEffects(issue: number): SpawnEffects {
  return createEffects('this spawn', () => `check unit_read ${issue} and plan before spawning again`)
}

/**
 * Creates the ledger of one spawn-lock hold, whose answer names what this call did and what to check.
 * @returns The empty ledger.
 */
export function createHoldLedger(): SpawnEffects {
  return createEffects('this call', named => `check ${[...new Set(named.flatMap(effect => effect.check ? [effect.check] : []))].join(', and ') || 'plan and unit_read'} before retrying`)
}

/**
 * Creates an effect state, with the one classifier every caller shares.
 * @param subject - What the answer calls the caller, such as `this spawn`.
 * @param next - The next move a stop names when no change names its own, from the changes named.
 * @returns The empty state.
 */
function createEffects(subject: string, next: (named: Effect[]) => string): SpawnEffects {
  const state: { established: Effect[]; pending: { id: number; value: Pending }[]; next: number } = { established: [], pending: [], next: 0 }
  const establish = (effect: Effect): void => { state.established = [...state.established, effect] }
  const begin = (pending: Pending): (effect?: Effect) => void => {
    const id = state.next
    state.next += 1
    state.pending = [...state.pending, { id, value: pending }]
    return effect => {
      state.pending = state.pending.filter(each => each.id !== id)
      if (effect) establish(effect)
    }
  }
  return {
    establish,
    supersede: (kind, effect) => {
      const index = state.established.findIndex(each => each.kind === kind)
      state.established = index < 0 ? [...state.established, effect] : state.established.map((each, at) => at === index ? effect : each)
    },
    begin,
    open: (what, check) => {
      const close = begin({ kind: 'held', what, check })
      return { done: clause => close({ kind: 'held', clause, check }), notDone: () => close() }
    },
    isPending: kind => state.pending.some(each => each.value.kind === kind),
    has: kind => state.established.some(each => each.kind === kind),
    classify: failure => {
      const covers = failure.covers ?? []
      const named = state.established.filter(effect => !effect.isNamed && !covers.includes(effect.kind))
      const clauses = named.map(effect => effect.clause).join(', then ')
      const latest = state.pending.at(-1)?.value
      if (latest) {
        const checks = [...state.pending.map(each => each.value.check), ...named.flatMap(effect => effect.check ? [effect.check] : [])]
        return unknown(`${latest.what} when it failed: ${failure.error}${clauses ? `; ${subject} already ${clauses}` : ''}`, [...new Set(checks)].join(', and '))
      }
      if (!state.established.length) return fail(failure.refusal ?? failure.error)
      if (!named.length) return stop(failure.error)
      const move = failure.next ?? named.findLast(effect => effect.next)?.next ?? next(named)
      return stop(`${failure.error}; before that, ${subject} ${clauses}${failure.after ?? ''}; ${move}`)
    },
  }
}
