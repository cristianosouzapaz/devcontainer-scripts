import type { VerifyRecord } from '../../types'
import type { CallFacts } from './command-calls'
import type { EnginePort } from './engine-port'
import type { ViewReads } from './call-reads'
import type { CommandExecution } from './tool-run'
import type { VerifyTurn } from './verify-queue'
import { refreshView } from './pane-view'
import { maxStartFact, startFactOf } from './run-command'
import type { StartFact } from './run-command'
import { executeCommand } from './tool-run'
import { verifyOutcome } from './verify'

/** The commands a held Verify turn runs in order, where, on which tree and log, and what stops them. */
export interface QueuedRun {
  sid: string
  commands: string[][]
  cwd: string
  tree: string
  log: string
  /** When a command times out, in epoch ms. */
  deadline: number
  /** The timeout the deadline stands for, which a timed-out command's status names. */
  minutes: number
  /** The dispatch's cancellation signal. */
  signal: AbortSignal
  turn: VerifyTurn
  /** The call's ledger facts, which hear of each command's start and end. */
  facts?: Pick<CallFacts, 'command' | 'commandEnded'>
  /** Called before each command spawns, once the dispatch's signal has not stopped it. */
  onCommand?: (index: number) => void
  /** Runs every command whatever an earlier one ended with, until one reaches the deadline, as a gate's top does; left out, the run stops at the first that did not pass. */
  isFailSlow?: boolean
}

/** A command that ran to its end or its deadline, with its outcome. */
interface QueuedCommand { argv: string[]; execution: CommandExecution; outcome: VerifyRecord['outcome'] }

/** The dispatch was cancelled before or while a command ran. */
interface QueuedCancelled { kind: 'cancelled'; start: StartFact }

/** The turn's holder process ended before or while a command ran. */
interface QueuedLockLost { kind: 'lock lost'; start: StartFact }

/** Every command ran, up to and including the first that did not pass, or, fail-slow, until the deadline passed. */
interface QueuedRan { kind: 'ran'; start: StartFact; commands: QueuedCommand[] }

/** How a queued run ended; start tells whether a command started, the highest over its commands. */
export type QueuedEnd = QueuedCancelled | QueuedLockLost | QueuedRan

/**
 * Refreshes the pane's queue view, as the queue's position changes; a paint failure is logged by the refresh itself, so it never fails the wait.
 * @param port - The engine calls.
 * @param reads - What the calling tool call already read, which the refresh takes instead of reading again.
 * @returns Once the view is refreshed or its failure logged.
 */
export async function refreshQueueView(port: EnginePort, reads?: ViewReads): Promise<void> {
  await refreshView(port, { isQuiet: true, isSynced: true, ...reads ? { reads } : {} })
}

/**
 * Runs the commands in order under a held Verify turn until one does not pass (every one when fail-slow), the dispatch is cancelled or the lock is lost; a throw from
 * a command propagates unchanged.
 * @param port - The engine calls.
 * @param run - The commands, their context, the dispatch's signal and the held turn.
 * @returns Cancelled, lock lost, or ran with each command run, each with whether a command started.
 */
export async function runQueuedCommands(port: EnginePort, run: QueuedRun): Promise<QueuedEnd> {
  const { sid, cwd, tree, log, deadline, minutes, signal, turn } = run
  // why: a holder that ends mid-run frees the lock for the next in line, so the commands stop rather than share the machine.
  const stopping = AbortSignal.any([signal, turn.lost])
  const state: { start: StartFact } = { start: 'none' }
  const ran: QueuedCommand[] = []
  for (const [index, argv] of run.commands.entries()) {
    if (signal.aborted) return { kind: 'cancelled', start: state.start }
    run.onCommand?.(index)
    const execution = await executeCommand(port, sid, index, run.commands.length, { argv, cwd, tree, log, deadline, signal: stopping }, minutes, run.facts)
    state.start = maxStartFact(state.start, startFactOf(execution.run))
    // why: an Esc ends the holder process too, so a stopped call reads as cancelled before the lock reads as lost.
    if (signal.aborted) return { kind: 'cancelled', start: state.start }
    if (turn.lost.aborted) return { kind: 'lock lost', start: state.start }
    const result = execution.run
    if (result.kind === 'cancelled') return { kind: 'cancelled', start: state.start }
    const outcome = verifyOutcome(result, minutes)
    // why: past the deadline after a red, a fail-slow run starts nothing more, and that unstarted command judges nothing, so the red stands.
    if (result.start === 'unspawned' && ran.some(command => command.outcome.kind !== 'pass')) break
    ran.push({ argv, execution, outcome })
    // why: the deadline is shared by every command, so once one reaches it the rest could only time out too.
    if (outcome.kind === 'timeout' || (outcome.kind !== 'pass' && !run.isFailSlow)) break
  }
  return { kind: 'ran', start: state.start, commands: ran }
}
