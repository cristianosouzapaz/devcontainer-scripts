import type { ProcessSpawnChunk, ProcessSpawnResult } from 'claude-code'
import type { MockClock } from 'claude-code/testing'

/** A place in a fake host lock's queue: the holder while it is first and locked. */
interface FakeTicket { id: string; isLocked: boolean; isKilled: boolean }

/**
 * How one fake holder behaves, each control independent of the others; a test sets them through `next` before the holder starts, or on
 * the holder itself once it runs.
 */
export interface HolderControls {
  /** Whether it unlinks a request at all: false models a stalled holder. */
  isTaking: boolean
  /** Whether it performs the rename or link it took. */
  isPerforming: boolean
  /** When it answers a request it took: at once (undefined), never (null), or once the clock reaches this time. */
  answerAt: number | null | undefined
  /** When it announces its pid: at once (undefined), never (null), or once the clock reaches this time. */
  pidAt: number | null | undefined
  /** Whether `kill -TERM <pid>` ends it. */
  isTermIgnored: boolean
  /** Whether `kill -KILL <pid>` ends it. */
  isKillIgnored: boolean
  /** Whether the stream's close ends it: ignored, it models a stopped holder. */
  isCloseIgnored: boolean
  /** A `--kill-group` holder whose SIGTERM cleanup has not finished: SIGTERM never ends it. */
  isGroupPending: boolean
  /** A reap the holder cannot prove gone, as `<pgid> <reason>`: at the head of the queue it prints `group-unknown` and ends without the lock. */
  groupUnknown: string | undefined
  /** A cleanup that could not prove its group gone, as `<pgid> <reason>`: ended by SIGTERM, it prints `group-survived` before it exits. */
  groupSurvived: string | undefined
  /** Slots the holder refuses on its way, as `<pgid> <reason>` each: at the head of the queue it prints a `group-unknown` line per slot, then takes another. */
  refusedSlots: string[]
}

/** A running fake holder: its pid, its lock, its controls, and what happened to its process and its stream. */
export interface FakeHolder {
  pid: number
  lock: string
  /** The argv it was started with. */
  argv: readonly string[]
  controls: HolderControls
  /** Whether the stream's close reached it, heeded or not. */
  wasClosed: () => boolean
  /** Whether its process ended, by any path; a failed stream leaves it running. */
  isEnded: () => boolean
  /** How its process ended, null while it runs. */
  result: () => ProcessSpawnResult | null
  /** Resolves once its process ended. */
  exited: Promise<void>
  /**
   * Ends its process with a terminal result, which its stream then returns: a confirmed exit. It frees its place in the queue.
   * @param result - How it ended.
   */
  exit: (result: ProcessSpawnResult) => void
  /**
   * Rejects its stream's next pull; the process lives on, its pid and its place in the queue kept.
   * @param error - The pull's error.
   */
  failStream: (error: Error) => void
}

/** A fake holder's process state: its ticket, how its process ended, its stream's failure and whether its close came. */
interface HolderLife { ticket: FakeTicket; result: ProcessSpawnResult | null; failure: Error | null; isClosed: boolean }

/** The world's host locks, standing in for `host-lock.pl`: each lock file's queue in arrival order. */
export interface HostLocks {
  queues: Map<string, FakeTicket[]>
  /**
   * Puts a ticket no process of the test owns at the front of a lock's queue, as another session's would be: a holder by default.
   * @param lock - The lock file.
   * @param id - The ticket's id.
   * @param isLocked - Whether it holds the lock; false seeds a waiter that sorts before every other ticket, as one re-created under a lower arrival number does.
   * @returns The ticket.
   */
  seed: (lock: string, id: string, isLocked?: boolean) => FakeTicket
  /**
   * Removes a ticket, as its process ending would, and wakes the queue.
   * @param lock - The lock file.
   * @param ticket - The ticket.
   */
  end: (lock: string, ticket: FakeTicket) => void
  /**
   * Ends the process behind the first ticket whose id starts with the prefix, as a kill would: its stream ends.
   * @param lock - The lock file.
   * @param prefix - The id's start, such as a session id and a slash.
   * @returns Whether a ticket was found.
   */
  kill: (lock: string, prefix: string) => boolean
  /**
   * Answers `perl host-lock.pl wait …` as the script does: its event lines, until the signal aborts, the stream is left or a kill.
   * @param argv - The spawn's argv.
   * @param signal - The dispatch's signal.
   * @returns The stream's pieces, then how it ended.
   */
  hold: (argv: readonly string[], signal: AbortSignal) => AsyncGenerator<ProcessSpawnChunk, ProcessSpawnResult>
  /**
   * Answers `perl host-lock.pl list <lock>`.
   * @param argv - The run's argv.
   * @returns Its stdout.
   */
  list: (argv: readonly string[]) => string
  /** Wakes every fake holder, as a request file written for one does. */
  wake: () => void
  /**
   * Wakes the fake holders that watch a directory above a path, as the script's watch sees a file written or removed there.
   * @param path - The path written or removed.
   */
  touch: (path: string) => void
  /**
   * Resolves once a holder the test started waits in a lock's queue without holding it.
   * @param lock - The lock file.
   * @returns Once it waits.
   */
  queued: (lock: string) => Promise<void>
  /** The controls the next holder starts with; each holder takes a copy. */
  next: Partial<HolderControls>
  /** The controls a holder of a lock whose file name is a key starts with, over next: one lock's holders are held while others run. */
  nextFor: Record<string, Partial<HolderControls>>
  /** Every holder started, in start order. */
  holders: FakeHolder[]
  /**
   * Answers `kill -<SIG> <pid>` as the kernel does for the fake holder that owns the pid.
   * @param argv - The run's argv.
   * @returns Its exit code and stderr.
   */
  signal: (argv: readonly string[]) => { exitCode: number; stderr: string }
  /**
   * Leaves a holder's stream as the engine's close does: a holder that ignores the close keeps its process, so the close waits until
   * that process ends, as a close waits behind a child that never ends.
   * @param stream - The holder's stream.
   * @param value - The close's value.
   * @returns The close.
   */
  close: (stream: AsyncGenerator<ProcessSpawnChunk, ProcessSpawnResult>, value: ProcessSpawnResult) => Promise<IteratorResult<ProcessSpawnChunk, ProcessSpawnResult>>
}

/**
 * The files a fake holder renames and links in: its request, taken as it is read, and the rename or the link it asks, answering why it
 * failed, or null.
 */
export interface FakeRenames { take: (path: string) => string | undefined; rename: (from: string, to: string) => string | null; link: (from: string, to: string) => string | null }

/** The first pid a fake holder announces; each holder takes the next, so a kill reaches only the holder that owns its pid. */
const firstPid = 40000

/** How long a waiting holder that watches a directory goes without a poke, as the script's heartbeat. */
const heartbeatMs = 1000

/** How long a waiting holder that watches nothing goes without starting a piece, on the test's clock: rare enough that a test's small advances start none. */
const budgetBeatMs = 5000

/** The controls of a holder no test changed: it serves, answers and ends as the script does. */
const healthy: HolderControls = { isTaking: true, isPerforming: true, answerAt: undefined, pidAt: undefined, isTermIgnored: false, isKillIgnored: false,
  isCloseIgnored: false, isGroupPending: false, groupUnknown: undefined, groupSurvived: undefined, refusedSlots: [] }

/**
 * Tells whether an argv runs the mod's host-lock script.
 * @param argv - The argv.
 * @returns Whether it does.
 */
export const isHostLockArgv = (argv: readonly string[]): boolean => argv[0] === 'perl' && (argv[1]?.endsWith('/host-lock.pl') ?? false)

/**
 * Reads an option's value from a host-lock argv.
 * @param argv - The argv.
 * @param name - The option, such as --wait.
 * @returns Its value, or undefined.
 */
function readOption(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name)
  return index < 0 ? undefined : argv[index + 1]
}

/**
 * Builds one event line as the script prints it.
 * @param text - The line.
 * @returns The stdout piece.
 */
const line = (text: string): ProcessSpawnChunk => ({ stream: 'stdout', text: `${text}\n` })

/**
 * Creates the world's host locks.
 * @param clock - The test's clock: a wait's deadline and a watch's checks move with it.
 * @param listDir - Names a directory's entries, for the watch.
 * @returns The host locks.
 */
export function createHostLocks(clock: MockClock, listDir: (dir: string) => string, files: FakeRenames): HostLocks {
  const queues = new Map<string, FakeTicket[]>()
  const sequence = { value: 0 }
  // why: each sleeping holder's waker, keyed to the directory it watches, so a file change wakes only the holders that watch above it.
  const wakers = new Map<() => void, string | undefined>()
  const waits = new Set<() => boolean>()
  const wake = (): void => {
    for (const waker of [...wakers.keys()]) waker()
    for (const check of [...waits]) if (check()) waits.delete(check)
  }
  const touch = (path: string): void => {
    for (const [waker, watch] of [...wakers]) if (watch !== undefined && path.startsWith(`${watch}/`)) waker()
  }
  const queueOf = (lock: string): FakeTicket[] => {
    const known = queues.get(lock)
    if (known) return known
    const created: FakeTicket[] = []
    queues.set(lock, created)
    return created
  }
  const end = (lock: string, ticket: FakeTicket): void => {
    const queue = queueOf(lock)
    const index = queue.indexOf(ticket)
    if (index >= 0) queue.splice(index, 1)
    wake()
  }
  // why: a wait wakes only on an event: a queue change, its signal, its deadline or heartbeat on the test's clock, or a file change under the directory it watches; no real timer, so no test waits in real time on the fake.
  const sleep = (signal: AbortSignal, expiry: Promise<void>, watch?: string): Promise<void> => new Promise(resolve => {
    const done = (): void => { wakers.delete(done); resolve() }
    wakers.set(done, watch)
    signal.addEventListener('abort', done, { once: true })
    void expiry.then(done)
  })
  const holders: FakeHolder[] = []
  const streams = new WeakMap<object, FakeHolder>()
  const owners = new Map<FakeTicket, FakeHolder>()
  const never = new Promise<void>(() => {})
  /**
   * Runs one fake holder's process: its stream is the generator, its life is the holder's own, so a stream that fails or is closed
   * unheeded leaves the process, its ticket and its pid in place until an exit or a signal it heeds ends it.
   * @param holder - The holder.
   * @param life - Its process state.
   * @param argv - The spawn's argv.
   * @param signal - The stream's close.
   * @yields Its event lines.
   * @returns How it ended.
   */
  async function* serve(holder: FakeHolder, life: HolderLife, argv: readonly string[], signal: AbortSignal): AsyncGenerator<ProcessSpawnChunk, ProcessSpawnResult> {
    const { lock, controls } = holder
    const ticket = life.ticket
    const queue = queueOf(lock)
    const wait = readOption(argv, '--wait')
    const watch = readOption(argv, '--watch')
    const renames = argv.includes('--renames')
    const slots = Number(readOption(argv, '--slots') ?? 1)
    const path = `${lock}.q/${String(++sequence.value).padStart(12, '0')}`
    const state: { shown: string; watched: string; pokedAt: number; spins: number; at: number; answer: { text: string; due: Promise<void> } | null } =
      { shown: '', watched: watch === undefined ? '' : listDir(watch), pokedAt: clock.now(), spins: 0, at: clock.now(), answer: null }
    const isStreamDone = (): boolean => life.result !== null || life.failure !== null
    // why: only the head, the first ticket holding no slot, takes one, and only while fewer than its own count hold, as the script does.
    const canTake = (): boolean => queue.find(each => !each.isLocked) === ticket && queue.filter(each => each.isLocked).length < slots
    // why: a wake that never waits would hang the test file with no message, so a loop spinning on a still clock fails it instead.
    const guard = (): void => {
      state.spins = state.at === clock.now() ? state.spins + 1 : 0
      state.at = clock.now()
      if (state.spins > 10000) throw new Error(`fake host lock ${ticket.id} spins on ${lock} without the clock moving`)
    }
    const dueAt = (at: number | null | undefined): Promise<void> => at === null ? never : clock.sleep(Math.max(0, (at ?? 0) - clock.now()))
    const isDue = (at: number | null | undefined): boolean => at === undefined || at !== null && clock.now() >= at
    const finish = (): ProcessSpawnResult => {
      if (life.failure) throw life.failure
      return life.result ?? { code: null, signal: 'SIGTERM' }
    }
    try { return yield* run() }
    finally {
      // why: a stream the engine left without a close the holder ignored ends its process, as the engine's close kills the child.
      if (life.result === null && life.failure === null && !(life.isClosed && controls.isCloseIgnored)) holder.exit({ code: null, signal: 'SIGTERM' })
    }
    async function* run(): AsyncGenerator<ProcessSpawnChunk, ProcessSpawnResult> {
      // why: the script prints its pid before it opens the lock file or takes a ticket.
      const announce = dueAt(controls.pidAt)
      while (!isDue(controls.pidAt) && !isStreamDone()) {
        guard()
        await sleep(signal, announce)
      }
      if (isStreamDone()) return finish()
      yield line(`pid ${holder.pid}`)
      queue.push(ticket)
      wake()
      const deadline = wait === undefined ? Infinity : clock.now() + Number(wait) * 1000
      // why: armed once, so a test that moves the clock past the deadline in one step meets it within that step.
      const expiry = Number.isFinite(deadline) ? clock.sleep(deadline - clock.now()) : never
      if (renames) yield line(`ticket ${path}`)
      while (!isStreamDone()) {
        if (state.answer && isDue(controls.answerAt)) {
          const text = state.answer.text
          state.answer = null
          yield line(text)
          continue
        }
        // why: the script renames for its caller only while it holds the lock, as the request asks, and answers each one.
        const serving = !state.answer && renames && ticket.isLocked && controls.isTaking
        const request = serving ? files.take(`${path}.mv`)?.split('\n') : undefined
        const linking = serving && request === undefined ? files.take(`${path}.ln`)?.split('\n') : undefined
        const taken = request?.[2] === 'end' ? { kind: 'renamed', parts: request } : linking?.[2] === 'end' ? { kind: 'linked', parts: linking } : null
        if (taken) {
          const [from = '', to = ''] = taken.parts
          // why: the script renames its own ticket onto itself, which changes nothing: a ping.
          const failure = !controls.isPerforming || from === path && to === path ? null : taken.kind === 'renamed' ? files.rename(from, to) : files.link(from, to)
          // why: a holder that ends right after its rename never answers it, as the script's process may.
          if (isStreamDone()) break
          state.answer = { text: failure === null ? taken.kind : `${taken.kind === 'renamed' ? 'rename' : 'link'}-failed ${failure}`, due: dueAt(controls.answerAt) }
          continue
        }
        guard()
        if (watch !== undefined) {
          const now = listDir(watch)
          // why: the script pokes a waiter at least once a second, so a watched state rewritten in place is read again.
          const isQuiet = !ticket.isLocked && clock.now() - state.pokedAt >= heartbeatMs
          if (now !== state.watched || isQuiet) { state.watched = now; state.pokedAt = clock.now(); yield line('poke') }
        }
        if (!ticket.isLocked) {
          const index = queue.indexOf(ticket)
          const position = `pos ${index + 1} ${queue.length}`
          // why: judged on the queue its position line shows, as the script does.
          const isHead = canTake()
          if (position !== state.shown) { state.shown = position; yield line(position) }
          if (isHead && controls.groupUnknown !== undefined) {
            yield line(`group-unknown ${controls.groupUnknown}`)
            holder.exit({ code: 0, signal: null })
            break
          }
          if (isHead) {
            for (const refused of controls.refusedSlots) yield line(`group-unknown ${refused}`)
            ticket.isLocked = true
            // why: with more than one slot, a slot taken makes the next waiter the head, which may take another.
            wake()
            yield line('locked')
            continue
          }
          if (clock.now() >= deadline) {
            yield line('timeout')
            // why: a kill-group holder whose cleanup has not finished never ends on its own, whatever it printed.
            while (controls.isGroupPending && !isStreamDone()) await sleep(signal, never)
            holder.exit({ code: 0, signal: null })
            break
          }
        }
        // why: a release or a watched write that landed while a yield above was pulled woke no sleeper, so the queue and the directory are read again before the sleep, never missed until a heartbeat.
        if (!ticket.isLocked && (`pos ${queue.indexOf(ticket) + 1} ${queue.length}` !== state.shown || canTake())) continue
        if (watch !== undefined && listDir(watch) !== state.watched) continue
        // why: the script's wait deadline bounds only the wait for the lock, so a holder past it sleeps on, as a held lock does.
        // why: a waiter that watches nothing still wakes on the test's clock, now and then, so a wait the clock carries past a hook's budget starts a piece within it.
        const heartbeat = clock.sleep(watch === undefined ? budgetBeatMs : Math.max(0, state.pokedAt + heartbeatMs - clock.now()))
        await sleep(signal, state.answer ? state.answer.due : ticket.isLocked ? never : Promise.race([expiry, heartbeat]), watch)
        // why: the kit charges a spawn hook per piece, anew at each pull, where a host process's wait costs no hook time at all; a blank line, which the mod reads past, starts the next piece.
        if (!isStreamDone()) yield line('')
      }
      if (controls.groupSurvived !== undefined && ticket.isLocked && life.result?.signal === 'SIGTERM') yield line(`group-survived ${controls.groupSurvived}`)
      return finish()
    }
  }
  /**
   * Starts a fake holder with a copy of the next holder's controls.
   * @param argv - The spawn's argv.
   * @param signal - The stream's close: heeded, it ends the process; ignored, it only marks the close.
   * @returns Its stream.
   */
  const hold = (argv: readonly string[], signal: AbortSignal): AsyncGenerator<ProcessSpawnChunk, ProcessSpawnResult> => {
    const lock = argv[3] ?? ''
    const life: HolderLife = { ticket: { id: argv[4] ?? '', isLocked: false, isKilled: false }, result: null, failure: null, isClosed: false }
    const ended: { resolve?: () => void } = {}
    const exited = new Promise<void>(resolve => { ended.resolve = resolve })
    const holder: FakeHolder = { pid: firstPid + holders.length, lock, argv, controls: { ...healthy, ...locks.next, ...locks.nextFor[lock.slice(lock.lastIndexOf('/') + 1)] }, wasClosed: () => life.isClosed,
      isEnded: () => life.result !== null, result: () => life.result, exited,
      exit: result => {
        if (life.result !== null) return
        life.result = result
        end(lock, life.ticket)
        ended.resolve?.()
      },
      failStream: error => { life.failure = error; wake() } }
    holders.push(holder)
    owners.set(life.ticket, holder)
    const close = (): void => {
      life.isClosed = true
      if (!holder.controls.isCloseIgnored) holder.exit({ code: null, signal: 'SIGTERM' })
      wake()
    }
    if (signal.aborted) close()
    else signal.addEventListener('abort', close, { once: true })
    const stream = serve(holder, life, argv, signal)
    streams.set(stream, holder)
    return stream
  }
  /**
   * Answers a kill for the fake holder that owns its pid.
   * @param argv - The run's argv: kill, -<SIG>, the pid.
   * @returns Its exit code and stderr.
   */
  const sendSignal = (argv: readonly string[]): { exitCode: number; stderr: string } => {
    const pid = Number(argv[2])
    const target = holders.find(each => each.pid === pid && !each.isEnded())
    if (!target) return { exitCode: 1, stderr: `kill: (${argv[2] ?? ''}) - No such process` }
    if (argv[1] === '-KILL' && !target.controls.isKillIgnored) target.exit({ code: null, signal: 'SIGKILL' })
    if (argv[1] === '-TERM' && !target.controls.isTermIgnored && !target.controls.isGroupPending) target.exit({ code: null, signal: 'SIGTERM' })
    return { exitCode: 0, stderr: '' }
  }
  const locks: HostLocks = {
    queues,
    seed: (lock, id, isLocked = true) => {
      const ticket: FakeTicket = { id, isLocked, isKilled: false }
      queueOf(lock).unshift(ticket)
      wake()
      return ticket
    },
    end,
    kill: (lock, prefix) => {
      const ticket = queueOf(lock).find(entry => entry.id.startsWith(prefix))
      if (!ticket) return false
      ticket.isKilled = true
      const owner = owners.get(ticket)
      if (owner) owner.exit({ code: null, signal: 'SIGKILL' })
      else wake()
      return true
    },
    hold,
    wake,
    touch,
    queued: lock => new Promise(resolve => {
      const check = (): boolean => {
        const isWaiting = queueOf(lock).some((ticket, index) => index > 0 && !ticket.isLocked && owners.has(ticket))
        if (isWaiting) resolve()
        return isWaiting
      }
      if (!check()) waits.add(check)
    }),
    next: {},
    nextFor: {},
    holders,
    signal: sendSignal,
    close: (stream, value) => {
      const holder = streams.get(stream)
      return holder && !holder.isEnded() ? holder.exited.then(() => stream.return(value)) : stream.return(value)
    },
    // why: the script names each holder by the mark on its ticket, never by arrival order, so the locked tickets are listed first wherever they stand.
    list: argv => {
      const queue = queueOf(argv[3] ?? '')
      return [...queue.filter(ticket => ticket.isLocked).map(ticket => `held ${ticket.id}`), ...queue.filter(ticket => !ticket.isLocked).map(ticket => `wait ${ticket.id}`)]
        .map(row => `${row}\n`).join('')
    },
  }
  return locks
}
