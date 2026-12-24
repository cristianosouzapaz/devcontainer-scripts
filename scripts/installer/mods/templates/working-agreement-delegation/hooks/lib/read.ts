/**
 * A read that failed: the record or fact it read, whether that names more than one, why it failed, and the command or path that verifies
 * it; or a refusal whose error says all, worded as it is, since what it read was read.
 */
export interface ReadFailure { what: string; isPlural?: boolean; error: string; check: string; isVerbatim?: boolean }

/** A judgement that holds. */
interface Yes { kind: 'yes' }

/** A judgement that does not hold. */
interface No { kind: 'no' }

/** A judgement a failed read left open, which never counts as `no`. */
interface Unreadable { kind: 'unreadable'; failure: ReadFailure }

/** What a judgement from read facts established: yes, no, or unreadable with the read that failed. */
export type Judgement = Yes | No | Unreadable

/** A record or fact that was read. */
interface Found<T> { kind: 'found'; value: T }

/** A record proven not to exist, which is the caller's negative. */
interface Absent { kind: 'absent' }

/** What a read established: the value, its proven absence, or the failure that leaves it unknown and never absent. */
export type Read<T> = Found<T> | Absent | Unreadable

/** One handler per kind of a read. */
interface ReadCases<T, R> { found: (value: T) => R; absent: () => R; unreadable: (failure: ReadFailure) => R }

/** One handler per kind of a judgement. */
interface JudgementCases<R> { yes: () => R; no: () => R; unreadable: (failure: ReadFailure) => R }

/**
 * Fails on a variant a discriminated union does not have, so every switch on its kind stays exhaustive.
 * @param value - The impossible value.
 * @returns Never; it throws.
 * @throws Always, naming the value.
 */
export function assertNever(value: never): never {
  throw new Error(`impossible variant: ${JSON.stringify(value)}`)
}

/**
 * Branches on a read's kind, so every caller handles all three and none takes an unread fact for an absent one.
 * @param read - The read.
 * @param cases - One handler per kind.
 * @returns What the handler of the read's kind returns.
 */
export function matchRead<T, R>(read: Read<T>, cases: ReadCases<T, R>): R {
  switch (read.kind) {
    case 'found': return cases.found(read.value)
    case 'absent': return cases.absent()
    case 'unreadable': return cases.unreadable(read.failure)
    default: return assertNever(read)
  }
}

/**
 * Branches on a judgement's kind, so every caller handles all three and none takes an unread fact for a no.
 * @param judgement - The judgement.
 * @param cases - One handler per kind.
 * @returns What the handler of the judgement's kind returns.
 */
export function matchJudgement<R>(judgement: Judgement, cases: JudgementCases<R>): R {
  switch (judgement.kind) {
    case 'yes': return cases.yes()
    case 'no': return cases.no()
    case 'unreadable': return cases.unreadable(judgement.failure)
    default: return assertNever(judgement)
  }
}
