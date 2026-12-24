import type { HookStream, ProcessSpawnChunk, ProcessSpawnResult } from 'claude-code'

import { executeProcess } from '../lib/process'
import { fail, formatError, formatErrorLine, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'

/** How a wait for a host lock is bounded, watched and reported. */
export interface HostLockOptions {
  /** Ends the wait when it aborts; absent, only the deadline ends it. */
  signal?: AbortSignal
  /** When the wait gives up, in epoch ms; absent, it waits as long as the signal allows. */
  deadline?: number
  /** A directory whose entries changing calls onPoke, such as the session's mailbox. */
  watch?: string
  /** A file naming the process group the work runs its command in: a holder that ends while it holds the lock stops that group first. */
  killGroup?: string
  /** Hears the session's one-based place in the queue and the queue's length, whenever either changes. */
  onPosition?: (position: number, length: number) => Promise<void>
  /** Called once, at the holder's first `pos` or `locked` line, the first point where the holder proves its ticket: the session has joined the queue. */
  onJoin?: () => void
  /** Runs as the wait starts, whenever the holder pokes, during the wait and the work, and once more as the lock is taken, before the work starts. */
  onPoke?: () => Promise<void>
  /** Whether the holder renames for the work, which the work's rename then asks of it. */
  renames?: boolean
  /** How many holders the lock admits at once; absent, one. */
  slots?: number
}

/**
 * The held lock as the work sees it: lost aborts if the process holding the flock ends before the work does, or once a request went
 * unanswered past its deadline. With the holder started to rename, rename and link have that process rename or hard-link a file while it
 * holds the flock, so neither lands after the lock was lost, and ping is a round trip to it, true once it answered while it held the
 * flock, false otherwise. One request is live at a time: the requests of a hold run in the order they were made, each bounded from its
 * own turn.
 */
export interface HeldLock {
  lost: AbortSignal
  /** Renames a file into place; the label, when given, is how the hold's ledger names the write once it is done. */
  rename: (from: string, to: string, label?: string) => Promise<void>
  /** Links a file into place, never over an existing one; resolves false when the target exists. */
  link: (from: string, to: string, label?: string) => Promise<boolean>
  ping: () => Promise<boolean>
  /** The spawn lock's effect ledger, which records every fenced write and bracketed host effect of its hold; other locks keep none. */
  ledger?: { open: (what: string, check: string) => LedgerEntry }
}

/** One ledger entry, opened just before its effect is dispatched: settled done with the clause the answer names it by, or not done; never settled, it stays unresolved. */
export interface LedgerEntry { done: (clause: string) => void; notDone: () => void }

/**
 * A holder the teardown left running: a kill-group holder SIGTERM did not end within its wait, never SIGKILLed or closed, since either
 * would skip the cleanup that stops its command group. Its lock may still be held; group is the id its kill-group file named, or
 * `unreadable`.
 */
export interface RetainedHold { lock: string; pid: number; group: string }

/**
 * How a hold ended: the work's value, the deadline, the signal, or a holder that could not start or ended before it held the lock; any
 * of them with the holder retained.
 */
export type HostLockOutcome<T> = ({ kind: 'done'; value: T } | { kind: 'timeout' } | { kind: 'cancelled' } | { kind: 'failed'; error: string }) & { retained?: RetainedHold
  /** What the holder's cleanup reported of a command group it could not prove gone, worded for a result. */
  survived?: string
  /** The slots the holder refused before it took another, each for a dead run's group not proven gone, worded for a result. */
  refused?: string }

/**
 * Why a fenced request went unanswered, as observed: its answer deadline passed, the wait for that deadline failed before it, the
 * holder's output could not be read, the holder's exit was confirmed, or the request write could not be confirmed, so it may have landed.
 */
export type Unanswered = { kind: 'timeout' } | { kind: 'wait'; error: string } | { kind: 'stream'; error: string } | { kind: 'ended' } | { kind: 'write'; error: string }

/**
 * The queue as a reader sees it: whether any slot is held, the holders' ids, one per held slot in slot order, and the ids, the holders'
 * first, then the waiters in arrival order. A holder is the ticket marked with its slot, never the first to arrive; a held slot with no
 * marked live ticket lists an empty id.
 */
export interface HostLockQueue { isHeld: boolean; holders: string[]; ids: string[] }

/**
 * How the holder's stream completed: a terminal result, which confirms the holder exited, or a pull that rejected, which proves nothing
 * of the process.
 */
type StreamEnd = { kind: 'exit' } | { kind: 'failed'; error: string }

/**
 * A fenced request's reply: the holder's answer line, nothing changed, never submitted since an earlier request write of the hold could
 * not be confirmed, or unknown with what was observed.
 */
type Reply = { kind: 'answer'; line: string } | { kind: 'lost' } | { kind: 'unsent' } | { kind: 'unknown'; why: Unanswered }

/** How an armed deadline wait ended: it ran its length, or it failed first, which ends the deadline early. */
type Expiry = { expiry: 'elapsed' } | { expiry: 'failed'; error: string }

/** The holder's output, split into lines, read by one pump that keeps a pull in flight until the stream ends. */
interface LineFeed {
  take: () => Promise<string | null>
  stderr: () => string
  /** Resolves with the holder's pid once it printed it, or with null once the stream ended without it. */
  pid: Promise<number | null>
  /** The holder's ticket file, once it printed it. */
  ticket: () => string | null
  /** How the stream completed, null while it runs. */
  end: () => StreamEnd | null
  /** The `group-survived` reports the holder's cleanup printed. */
  survived: () => string[]
  /** Resolves once the stream completed, either way. */
  ended: Promise<StreamEnd>
}

/** The pump's mutable state. */
interface FeedState { lines: (string | null)[]; waiters: ((line: string | null) => void)[]; rest: string; stderr: string; end: StreamEnd | null; ticket: string | null; survived: string[] }

/**
 * A hold's state its requests and its teardown share: whether the work ended, whether no later request may be submitted, whether a request
 * SIGKILLed the holder, the live request's reply slot and the request chain.
 */
interface HoldState { isDone: boolean; isBroken: boolean; isKilled: boolean; answer: ((line: string | null) => void) | null; chain: Promise<unknown> }

/** The script every holder and reader runs, shipped with the mod. */
const scriptName = 'host-lock.pl'

// why: the holder polls its request file every 10 ms, so 1000 polls unanswered is a holder that stopped serving. SIGTERM ends a holder well inside termWaitMs, its kill group's 40 × 50 ms grace included, yet a kill-group holder still alive past it is never SIGKILLed: SIGKILL skips the cleanup that stops its command group, which would then run on once the lock that keeps the next holder out is gone.
/** How long a fenced request waits for its answer, from its turn in the hold's request chain. */
const answerWaitMs = 10000
/** How long a teardown waits for SIGTERM to end the holder. */
const termWaitMs = 5000
/** How long a SIGKILL's end is waited for, after a request's answer deadline or a teardown's term wait. */
const killWaitMs = 5000

/**
 * Words what a hold leaves to report after its result: a retained holder, and a command group its cleanup could not prove gone.
 * @param outcome - The hold's outcome.
 * @returns One line per note, each after a newline; empty with none.
 */
export function describeHoldNotes(outcome: { retained?: RetainedHold; survived?: string; refused?: string }): string {
  return [outcome.refused, outcome.retained ? describeRetainedHold(outcome.retained) : undefined, outcome.survived].filter(Boolean).map(note => `\n${note}`).join('')
}

/**
 * Words a retained holder for a result: what may still be held, and where its recovery is documented.
 * @param retained - The retained hold.
 * @returns The line.
 */
export function describeRetainedHold(retained: RetainedHold): string {
  return `holder ${retained.pid} was not confirmed ended; ${retained.lock} may still be held; group ${retained.group}. Recover it as known-limits/runtime.md describes under "A retained kill-group holder".`
}

/**
 * Words a group stop's report of a group it could not prove gone.
 * @param pgid - The group's id, `-` when its record could not be read.
 * @param reason - What the stop observed.
 * @returns The wording.
 */
function describeGroupReport(pgid: string, reason: string): string {
  return pgid === '-' ? reason : `process group ${pgid} was not proven gone: ${reason}`
}

/**
 * Words a lock its holder refused, since a dead run's group it names was not proven gone: no command runs until it is.
 * @param reports - The holder's worded reports.
 * @returns The refusal, with its recovery.
 */
function describeRefusedLock(reports: string[]): string {
  return `the lock was refused, so no command ran: a run that ended without its cleanup left a group behind (${reports.join('; ')}). Recover it as known-limits/runtime.md describes under "A lock refused for a dead run's group".`
}

/**
 * Words the slots a holder refused before it took another, for a result: each stays refused to every holder until recovered.
 * @param reports - The holder's worded reports.
 * @returns The line.
 */
function describeRefusedSlots(reports: string[]): string {
  return `refused ${reports.length === 1 ? 'a slot' : `${reports.length} slots`} of the lock, each left by a run that ended without its cleanup (${reports.join('; ')}). Recover each as known-limits/runtime.md describes under "A lock refused for a dead run's group".`
}

/**
 * Words a group the holder's cleanup could not prove gone, for a result.
 * @param reports - The holder's worded reports.
 * @returns The line.
 */
function describeSurvivedGroup(reports: string): string {
  return `whether its command still runs is unknown: ${reports}. Recover it as known-limits/runtime.md describes under "A lock refused for a dead run's group".`
}

/**
 * Feeds the stream's stdout lines to one reader: the pump pulls the next piece as soon as the last arrived, so a pull stays in
 * flight the whole time, which stops the hook's budget clock while the holder waits or holds.
 * @param stream - The holder's stream.
 * @returns The feed: take resolves null once the stream completed, however.
 */
function feedLines(stream: HookStream<ProcessSpawnChunk, ProcessSpawnResult>): LineFeed {
  const state: FeedState = { lines: [], waiters: [], rest: '', stderr: '', end: null, ticket: null, survived: [] }
  const known: { resolve?: (pid: number | null) => void; finish?: (end: StreamEnd) => void } = {}
  const pid = new Promise<number | null>(resolve => { known.resolve = resolve })
  const ended = new Promise<StreamEnd>(resolve => { known.finish = resolve })
  const push = (line: string | null): void => {
    const announced = line === null ? null : /^pid (\d+)$/.exec(line)
    if (announced) { known.resolve?.(Number(announced[1])); return }
    const ticket = line === null ? null : /^ticket (.+)$/.exec(line)
    if (ticket) { state.ticket = ticket[1] ?? null; return }
    const survived = line === null ? null : /^group-survived (\S+) (.*)$/.exec(line)
    if (survived) { state.survived.push(describeGroupReport(survived[1] ?? '-', survived[2] ?? '')); return }
    const waiter = state.waiters.shift()
    if (waiter) waiter(line)
    else state.lines.push(line)
  }
  void (async () => {
    const end: { value: StreamEnd } = { value: { kind: 'exit' } }
    try {
      for (;;) {
        const piece = await stream.next()
        if (piece.done) return
        if (piece.value.stream === 'stderr') { state.stderr += piece.value.text; continue }
        const parts = (state.rest + piece.value.text).split('\n')
        state.rest = parts.pop() ?? ''
        for (const part of parts) push(part)
      }
    } catch (error) {
      end.value = { kind: 'failed', error: formatErrorLine(error) }
      state.stderr += end.value.error
    } finally {
      state.end = end.value
      known.resolve?.(null)
      push(null)
      known.finish?.(end.value)
    }
  })()
  return {
    take: () => state.lines.length ? Promise.resolve(state.lines.shift() ?? null) : new Promise(resolve => { state.waiters.push(resolve) }),
    stderr: () => state.stderr.trim(),
    pid,
    ticket: () => state.ticket,
    end: () => state.end,
    survived: () => [...state.survived],
    ended,
  }
}

/**
 * Resolves once the signal aborts.
 * @param signal - The signal.
 * @returns The abort, as a value the races below tell from a line.
 */
function onceAborted(signal: AbortSignal): Promise<'aborted'> {
  return new Promise(resolve => {
    if (signal.aborted) resolve('aborted')
    else signal.addEventListener('abort', () => { resolve('aborted') }, { once: true })
  })
}

/**
 * Resolves once an engine-clock wait armed now has run its length, which fixes a deadline with no clock read: a read that never
 * settles or rejects would leave the deadline unarmed. A wait that fails ends the deadline early rather than holding it open, and says
 * so, since its length never passed; once the signal aborts, the wait is no longer needed and never resolves.
 * @param port - The engine calls.
 * @param delayMs - The wait's length.
 * @param signal - Cancels the wait.
 * @returns The expiry, elapsed or failed, as a value the races below tell from the rest.
 */
function after(port: EnginePort, delayMs: number, signal: AbortSignal): Promise<Expiry> {
  return port.clock.sleep(delayMs, signal).then((): Expiry => ({ expiry: 'elapsed' }),
    (error: unknown) => signal.aborted ? new Promise<never>(() => {}) : { expiry: 'failed', error: formatErrorLine(error) })
}

/**
 * Resolves once the holder's exit is confirmed by a terminal result, never after a stream failure.
 * @param feed - The holder's feed.
 * @returns The exit.
 */
function confirmExit(feed: LineFeed): Promise<'exited'> {
  return feed.ended.then(end => end.kind === 'exit' ? 'exited' : new Promise<never>(() => {}))
}

/**
 * Sends a signal to the holder by its pid without waiting on it: what decides an outcome is the confirmed exit, never the kill's
 * answer, so the kill's run is bounded by its window alone.
 * @param port - The engine calls.
 * @param name - The signal.
 * @param pid - The holder's pid.
 * @param windowMs - The kill's window.
 */
function sendSignal(port: EnginePort, name: 'TERM' | 'KILL', pid: number, windowMs: number): void {
  void settle(executeProcess(port.processes, ['kill', `-${name}`, String(pid)], { timeoutMs: windowMs }))
}

/**
 * Closes the holder's stream without waiting on it: a close waits behind the pull in flight, which a holder past ending never answers.
 * @param stream - The holder's stream.
 */
function closeUnawaited(stream: HookStream<ProcessSpawnChunk, ProcessSpawnResult>): void {
  void settle(Promise.resolve(stream.return({ code: null, signal: null })))
}

/**
 * Judges an unanswered request once the holder's exit is confirmed: the holder removes a request before it acts on it, so one read as
 * present was never acted on; one read as absent, unreadable or not read by the deadline may have been served. The removal of an
 * unserved request is bounded by the kill window and never waited on: a removal that fails leaves it to the next waiter's sweep.
 * @param port - The engine calls.
 * @param path - The request file.
 * @param deadline - Resolves at the request deadline.
 * @param otherwise - What was observed, for an unknown outcome.
 * @returns Nothing changed, or unknown.
 */
async function judgeUnserved(port: EnginePort, path: string, deadline: Promise<Expiry>, otherwise: Unanswered): Promise<Reply> {
  const remains = await Promise.race([settle(port.files.exists(path)), deadline])
  if ('expiry' in remains || !remains.isOk || !remains.value) return { kind: 'unknown', why: otherwise }
  void settle(executeProcess(port.processes, ['rm', '-f', '--', path], { timeoutMs: killWaitMs }))
  return { kind: 'lost' }
}

/**
 * Builds the holder's argv.
 * @param port - The engine calls.
 * @param lock - The lock file.
 * @param id - Who waits, as readers list it.
 * @param options - The deadline, the watched directory and the kill group.
 * @returns The argv.
 */
async function holderArgv(port: EnginePort, lock: string, id: string, options: HostLockOptions): Promise<string[]> {
  const wait = options.deadline === undefined ? [] : ['--wait', String(Math.max(0, Math.ceil((options.deadline - await port.now()) / 1000)))]
  const watch = options.watch === undefined ? [] : ['--watch', options.watch]
  const killGroup = options.killGroup === undefined ? [] : ['--kill-group', options.killGroup]
  const slots = options.slots === undefined ? [] : ['--slots', String(options.slots)]
  return ['perl', `${await port.readPluginRoot()}/scripts/${scriptName}`, 'wait', lock, id, ...slots, ...wait, ...watch, ...killGroup, ...options.renames ? ['--renames'] : []]
}

/**
 * Waits for the lock through the holder's lines.
 * @param feed - The holder's feed.
 * @param options - The signal and the listeners.
 * @param refused - Collects the worded reports of the slots the holder refused on its way, which a held lock still carries.
 * @returns Null once the lock is held, or how the wait ended without it.
 */
async function waitForLock(feed: LineFeed, options: HostLockOptions, refused: string[]): Promise<HostLockOutcome<never> | null> {
  const signal = options.signal ?? new AbortController().signal
  const aborted = onceAborted(signal)
  const join = { isDone: false }
  const joined = (): void => {
    if (join.isDone) return
    join.isDone = true
    options.onJoin?.()
  }
  await options.onPoke?.()
  for (;;) {
    if (signal.aborted) return { kind: 'cancelled' }
    const line = await Promise.race([aborted, feed.take()])
    if (line === 'aborted') return { kind: 'cancelled' }
    if (line === null && refused.length) return { kind: 'failed', error: describeRefusedLock(refused) }
    if (line === null) return { kind: 'failed', error: feed.stderr() || 'the host lock process ended before it held the lock' }
    const unknown = /^group-unknown (\S+) (.*)$/.exec(line)
    if (unknown) { refused.push(describeGroupReport(unknown[1] ?? '-', unknown[2] ?? '')); continue }
    if (line === 'locked') {
      joined()
      // why: what the watch reads can change between two pokes, so it is read once more before the work may start; an abort it raises cancels the hold.
      await options.onPoke?.()
      break
    }
    if (line === 'timeout') return { kind: 'timeout' }
    if (line === 'poke') await options.onPoke?.()
    const position = /^pos (\d+) (\d+)$/.exec(line)
    if (position) {
      joined()
      await options.onPosition?.(Number(position[1]), Number(position[2]))
    }
  }
  return signal.aborted ? { kind: 'cancelled' } : null
}

/**
 * Opens a hold on a holder, whose runner, once the holder holds the lock, hands the work the held lock, whose fenced requests run one at a time in the order they
 * were made. Each request is bounded by two absolute deadlines fixed at its own turn's start: its answer by the answer deadline, and
 * its whole outcome, the kill and the reads included, by the request deadline. At the answer deadline the hold is broken for good,
 * the holder is SIGKILLed unless its exit is confirmed or it runs a kill group, and the request is judged once its exit is confirmed:
 * an answer that comes later settles nothing.
 * @param port - The engine calls.
 * @param feed - The holder's feed.
 * @param options - How the holder was started and the poke listener.
 * @returns The work's runner, and whether a request SIGKILLed the holder, which the teardown reads.
 */
function openHold(port: EnginePort, feed: LineFeed, options: HostLockOptions): { run: <T>(work: (held: HeldLock) => Promise<T>) => Promise<T>; isKilled: () => boolean } {
  const hold: HoldState = { isDone: false, isBroken: false, isKilled: false, answer: null, chain: Promise.resolve() }
  const lost = new AbortController()
  const askHolder = async (suffix: 'mv' | 'ln', from: string, to: string): Promise<Reply> => {
    const ticket = feed.ticket()
    if (!options.renames || !ticket) throw new Error('this hold renames nothing: its holder was not started to rename')
    // why: a request queued behind another is never asked once the lock is lost, so it changed nothing.
    if (lost.signal.aborted) return { kind: 'lost' }
    // why: a request whose write failed may have reached the holder, whose answer would then go to the next request, so no later request is submitted.
    if (hold.isBroken) return { kind: 'unsent' }
    const timers = new AbortController()
    try {
      // why: both deadlines are armed as waits at the turn's start, never computed from a clock read, so no read can hold a request open.
      const expiry = after(port, answerWaitMs, timers.signal)
      const requestReached = after(port, answerWaitMs + killWaitMs, timers.signal)
      const answer = new Promise<string | null>(resolve => { hold.answer = resolve })
      const heard = answer.then(line => ({ line }))
      // why: the request file is the hold's own channel to its holder, which acts on it only while it holds the lock, so it is the fence and never fenced.
      const path = `${ticket}.${suffix}`
      const written = settle(port.files.write(path, `${from}\n${to}\nend\n`)).then(result => ({ result }))
      const first = await Promise.race([written, heard, expiry])
      if ('result' in first && !first.result.isOk) {
        hold.isBroken = true
        hold.answer = null
        return { kind: 'unknown', why: { kind: 'write', error: first.result.error } }
      }
      const event = 'result' in first ? await Promise.race([heard, expiry]) : first
      if ('line' in event) {
        hold.answer = null
        if (event.line !== null) return { kind: 'answer', line: event.line }
        const end = feed.end()
        // why: a stream that failed says nothing of the holder, which may still serve the request, so its outcome is unknown at once.
        if (end?.kind === 'failed') return { kind: 'unknown', why: { kind: 'stream', error: end.error } }
        return await judgeUnserved(port, path, requestReached, { kind: 'ended' })
      }
      // why: a failed wait ends the answer deadline as early as an elapsed one, yet its 10 s never passed, so it is worded as what failed.
      const missed: Unanswered = event.expiry === 'elapsed' ? { kind: 'timeout' } : { kind: 'wait', error: event.error }
      lost.abort()
      hold.answer = null
      hold.isBroken = true
      const pid = await Promise.race([feed.pid, Promise.resolve(null)])
      // why: a kill-group holder's SIGKILL would skip the cleanup that stops its command group, so it is only ever waited on.
      if (feed.end()?.kind !== 'exit' && options.killGroup === undefined && pid !== null) {
        hold.isKilled = true
        sendSignal(port, 'KILL', pid, killWaitMs)
      }
      const exit = await Promise.race([confirmExit(feed), requestReached])
      if (exit !== 'exited') return { kind: 'unknown', why: missed }
      return await judgeUnserved(port, path, requestReached, missed)
    } finally {
      timers.abort()
    }
  }
  // why: the holder serves one request file and answers on one stream, so a second request in flight would take the first one's answer.
  const ask = (suffix: 'mv' | 'ln', from: string, to: string): Promise<Reply> => {
    const asked = hold.chain.then(() => askHolder(suffix, from, to))
    hold.chain = settle(asked)
    return asked
  }
  const rename = async (from: string, to: string): Promise<void> => {
    if (lost.signal.aborted) throw new LostLockError(to)
    const reply = await ask('mv', from, to)
    if (reply.kind === 'lost') throw new LostLockError(to)
    if (reply.kind === 'unsent') throw new Error(describeUnsent(`the rename of ${to}`))
    if (reply.kind === 'unknown') throw new UnansweredRenameError(to, reply.why)
    if (reply.line !== 'renamed') throw new Error(reply.line.slice('rename-failed'.length).trim() || 'atomic record replacement failed')
  }
  const link = async (from: string, to: string): Promise<boolean> => {
    if (lost.signal.aborted) throw new LostLockError(to)
    const reply = await ask('ln', from, to)
    if (reply.kind === 'lost') throw new LostLockError(to)
    if (reply.kind === 'unsent') throw new Error(describeUnsent(`the creation of ${to}`))
    if (reply.kind === 'unknown') throw new UnansweredLinkError(to, reply.why)
    if (reply.line === 'linked') return true
    const reason = reply.line.slice('link-failed'.length).trim()
    if (/exists/i.test(reason)) return false
    throw new Error(reason || 'atomic record creation failed')
  }
  const ping = async (): Promise<boolean> => {
    const ticket = feed.ticket()
    if (lost.signal.aborted || !ticket) return false
    const answered = await settle(ask('mv', ticket, ticket))
    return answered.isOk && answered.value.kind === 'answer'
  }
  const run = async <T>(work: (held: HeldLock) => Promise<T>): Promise<T> => {
    // why: the feed's pull stays in flight during the work, so the stream's end, the holder gone or its output unreadable, reads as the lock lost.
    void (async () => {
      for (;;) {
        const line = await feed.take()
        if (hold.isDone) return
        if (line === null) { lost.abort(); hold.answer?.(null); return }
        if (line === 'poke') await options.onPoke?.()
        if (/^(?:renamed|linked)$|^(?:rename|link)-failed/.test(line)) hold.answer?.(line)
      }
    })()
    try { return await work({ lost: lost.signal, rename, link, ping }) }
    finally { hold.isDone = true }
  }
  return { run, isKilled: () => hold.isKilled }
}

/**
 * Ends the hold's holder within two absolute deadlines from the teardown's start: SIGTERM and its wait by the term deadline, then, for
 * a holder with no kill group, SIGKILL and its wait by the kill deadline. No signal goes to a holder whose exit is confirmed, nor any
 * further signal to one a request already SIGKILLed. A kill-group holder still alive at the term deadline is retained: no SIGKILL, no
 * close, since the engine's close kills the child as SIGKILL would, and its pull is left in flight while it keeps the lock.
 * @param port - The engine calls.
 * @param stream - The holder's stream.
 * @param feed - The holder's feed.
 * @param isKilled - Whether a request already SIGKILLed the holder.
 * @param lock - The lock file.
 * @param killGroup - The kill-group file, when the holder runs one.
 * @returns The retained hold, or null once the holder ended or its stream was closed.
 */
async function tearDown(port: EnginePort, stream: HookStream<ProcessSpawnChunk, ProcessSpawnResult>, feed: LineFeed, isKilled: boolean, lock: string,
  killGroup: string | undefined): Promise<RetainedHold | null> {
  const isExited = (): boolean => feed.end()?.kind === 'exit'
  const leave = async (): Promise<null> => {
    if (isExited()) await settle(Promise.resolve(stream.return({ code: null, signal: null })))
    else closeUnawaited(stream)
    return null
  }
  if (isExited() || isKilled && killGroup === undefined) return await leave()
  const timers = new AbortController()
  try {
    // why: the deadlines are armed as waits at the start, never computed from a clock read, so no read can hold a teardown open.
    const termReached = after(port, termWaitMs, timers.signal)
    const killReached = after(port, termWaitMs + killWaitMs, timers.signal)
    // why: read while the term wait runs and bounded by it, so a retained hold is reported by the term deadline.
    const group = killGroup === undefined ? null : Promise.race([settle(port.files.read(killGroup)), termReached])
    // why: the script prints its pid before it opens the lock file, so a holder that never announced one holds no lock and no command group.
    const pid = await Promise.race([feed.pid, confirmExit(feed).then(() => null), termReached.then(() => null)])
    if (pid === null) return await leave()
    if (!isExited()) sendSignal(port, 'TERM', pid, termWaitMs)
    if (await Promise.race([confirmExit(feed), termReached]) === 'exited') return await leave()
    if (group) {
      const read = await group
      const text = !('expiry' in read) && read.isOk ? /^pgid (\d+)$/m.exec(read.value)?.[1] ?? '' : ''
      // why: the holder's cleanup signals only a group id above 1, as -0 addresses the signaller's own group and -1 every process it may signal, so only such an id is offered for a recovery to signal.
      return { lock, pid, group: /^\d+$/.test(text) && Number(text) > 1 ? String(Number(text)) : 'unreadable' }
    }
    if (!isExited()) sendSignal(port, 'KILL', pid, killWaitMs)
    await Promise.race([confirmExit(feed), killReached])
    return await leave()
  } finally {
    timers.abort()
  }
}

/**
 * Runs work while this session holds a host lock: a flock taken first come, first served and held by one host process for exactly as
 * long as the work runs. Each wait and the work keep a stream pull in flight, raced with the signal, so neither runs the hook's budget
 * down; leaving, by any path, ends the holder within the teardown's deadlines, which frees the lock and its ticket, or retains a
 * kill-group holder it could not prove ended. A holder that ends during the work aborts `lost`, and the work then stops what it started
 * before the lock is given back.
 * @param port - The engine calls.
 * @param lock - The lock file, from hostLockPath.
 * @param id - Who waits, as readers list it: the session id.
 * @param work - What runs under the lock.
 * @param options - The signal, deadline, watch, kill group and listeners.
 * @returns The work's value, or how the hold ended without it, with the holder when it was retained.
 * @throws The work's rejection; with the holder retained, a RetainedHoldError carrying both.
 */
export async function withHostLock<T>(port: EnginePort, lock: string, id: string, work: (held: HeldLock) => Promise<T>, options: HostLockOptions): Promise<HostLockOutcome<T>> {
  const directory = lock.slice(0, lock.lastIndexOf('/'))
  const made = await executeProcess(port.processes, ['mkdir', '-p', '--', directory])
  if (made.exitCode !== 0) return { kind: 'failed', error: made.stderr.trim() || `cannot create ${directory}` }
  if (options.signal?.aborted) return { kind: 'cancelled' }
  const stream = port.processes.spawn({ argv: await holderArgv(port, lock, id, options) })
  const feed = feedLines(stream)
  const hold = openHold(port, feed, options)
  const refused: string[] = []
  const holding = async (): Promise<HostLockOutcome<T>> => await waitForLock(feed, options, refused) ?? { kind: 'done', value: await hold.run(work) }
  const settled = await holding().then(outcome => ({ outcome }), (error: unknown) => ({ error }))
  const retained = await tearDown(port, stream, feed, hold.isKilled(), lock, options.killGroup)
  if ('error' in settled) throw retained ? new RetainedHoldError(retained, settled.error) : settled.error
  const survived = feed.survived()
  const held = settled.outcome.kind === 'failed' || !refused.length ? {} : { refused: describeRefusedSlots(refused) }
  return { ...settled.outcome, ...retained ? { retained } : {}, ...survived.length ? { survived: describeSurvivedGroup(survived.join('; ')) } : {}, ...held }
}

/**
 * Reads a host lock's queue, judged by the kernel lock alone: a ticket counts only while its owner lives.
 * @param port - The engine calls.
 * @param lock - The lock file.
 * @returns The queue, or why it could not be read: an unread lock is never free.
 */
export async function readHostLock(port: EnginePort, lock: string): Promise<Result<HostLockQueue>> {
  const run = await executeProcess(port.processes, ['perl', `${await port.readPluginRoot()}/scripts/${scriptName}`, 'list', lock])
    .catch((error: unknown) => formatErrorLine(error))
  if (typeof run === 'string') return fail(`the lock ${lock} could not be read: ${run}`)
  if (run.exitCode !== 0) return fail(`the lock ${lock} could not be read: ${run.stderr.trim() || `exit ${run.exitCode}`}`)
  const rows = run.stdout.split('\n').filter(Boolean).map(row => /^(held|wait) (.*)$/.exec(row)).filter(row => row !== null)
  const holders = rows.filter(row => row[1] === 'held').map(row => row[2] ?? '')
  return succeed({ isHeld: holders.length > 0, holders, ids: rows.map(row => row[2] ?? '') })
}

/**
 * Words what was observed of an unanswered request, as exactly one of its observations: the answer deadline past or its wait failed
 * first, then a stream failure, then a confirmed exit, then a request write that could not be confirmed.
 * @param request - The request, such as `the rename of <path>`.
 * @param why - What was observed.
 * @returns The observation.
 */
function describeUnanswered(request: string, why: Unanswered): string {
  if (why.kind === 'timeout') return `the lock holder did not answer ${request} within ${answerWaitMs / 1000} s`
  if (why.kind === 'wait') return `the wait for the lock holder's answer to ${request} failed before its ${answerWaitMs / 1000} s deadline (${why.error})`
  if (why.kind === 'stream') return `the lock holder's output could not be read before it answered ${request} (${why.error})`
  if (why.kind === 'ended') return `the lock holder ended before it answered ${request}`
  return `the request write for ${request} could not be confirmed (${why.error})`
}

/**
 * Words a request the hold never submitted, since an earlier request write of it could not be confirmed: the request changed nothing.
 * @param request - The request, such as `the rename of <path>`.
 * @returns The refusal.
 */
function describeUnsent(request: string): string {
  return `${request} was never submitted to the lock holder, since an earlier request write of this hold could not be confirmed, so it changed nothing`
}

/** A rename the holder was asked for that went unanswered: the rename may have landed or not, so the record's state is unknown. */
export class UnansweredRenameError extends Error {
  readonly path: string
  /**
   * Names the record whose rename went unanswered, and what was observed.
   * @param path - The record.
   * @param why - What was observed.
   */
  constructor(path: string, why: Unanswered) {
    super(`${describeUnanswered(`the rename of ${path}`, why)}, so whether it was written is unknown`)
    this.path = path
  }
}

/** A link the holder was asked for that went unanswered: the file may have been created or not, so its state is unknown. */
export class UnansweredLinkError extends Error {
  readonly path: string
  /**
   * Names the file whose link went unanswered, and what was observed.
   * @param path - The file.
   * @param why - What was observed.
   */
  constructor(path: string, why: Unanswered) {
    super(`${describeUnanswered(`the creation of ${path}`, why)}, so whether it was written is unknown`)
    this.path = path
  }
}

/** A fenced request made once the lock was already lost, or whose holder was confirmed ended with the request unserved: nothing changed. */
export class LostLockError extends Error {
  readonly path: string
  /**
   * Names the file the request was for.
   * @param path - The file.
   */
  constructor(path: string) {
    super(`this process lost the lock before ${path} was changed, so it was not`)
    this.path = path
  }
}

/** A work that rejected while its holder was retained: the work's own error, with the retained hold named after it. */
export class RetainedHoldError extends Error {
  readonly retained: RetainedHold
  /**
   * Carries the work's rejection and the retained hold.
   * @param retained - The retained hold.
   * @param cause - The work's rejection.
   */
  constructor(retained: RetainedHold, cause: unknown) {
    super(`${formatError(cause)}\n${describeRetainedHold(retained)}`, { cause })
    this.retained = retained
  }
}
