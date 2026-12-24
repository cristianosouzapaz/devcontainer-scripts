import { executeProcess } from '../lib/process'
import { formatErrorLine } from '../lib/result'
import type { ProcessSpawnResult } from 'claude-code'
import type { EnginePort } from './engine-port'

/** A completed command, or a stop owned by the mod rather than inferred from signals, with what its wrapper said of its start. */
export type CommandRun = (EndedCommand | CancelledCommand | TimedOutCommand) & { start: CommandStart }
/** Whether the wrapper's start token arrived: started, never seen, a first output that was not the token, or no spawn at all for a request already stopped. */
type CommandStart = 'started' | 'unstarted' | 'unconfirmed' | 'unspawned'
/** Whether a command started: only once the wrapper's start token was pulled, unknown once it may have, none once it provably did not. */
export type StartFact = 'started' | 'unknown' | 'none'

/** Holds a command that ended or timed out without cancellation. */
export type FinishedCommand = EndedCommand | TimedOutCommand
interface EndedCommand { kind: 'ended'; code: number | null; signal: string | null; duration: number }
type CommandStop = 'cancelled' | 'timeout'
interface CancelledCommand { kind: 'cancelled'; duration: number }
interface TimedOutCommand { kind: 'timeout'; duration: number }
/**
 * Holds a command, its immutable execution context, its cancellation signal and who hears of its start and of a failed group kill.
 */
export interface RunRequest {
  argv: string[]
  cwd: string
  tree: string
  log: string
  deadline: number
  signal: AbortSignal
  /** Called once the wrapper's start token arrives: its process group exists and its pgid file is written. */
  onStarted?: () => void
  /** Called when the first output is not the start token, so the start cannot be confirmed either way. */
  onStartUnconfirmed?: (detail: string) => void
  /** Called when the group stop threw or could not prove the command's process group gone, so whether the command still runs is unknown. */
  onKillFailed?: (error: string) => void
}
interface Cancellation { resolve?: (reason: 'cancelled') => void }
interface RunState { kind: CommandRun['kind']; status: ProcessSpawnResult }

/** The engine timer's 32-bit delay ceiling in milliseconds. */
const engineTimerMaxMs = 2147483647
/** The largest command log retained before its output is truncated. */
const logCapBytes = 10000000
/** The command output retained after the log reaches its cap. */
const outputTailBytes = 32768
/** The final command-output lines shown to the agent. */
const agentTailLines = 60
/** The UTF-8 bytes allowed in the command-output tail shown to the agent. */
const agentTailBytes = 8192
/** The failing test lines shown to the agent ahead of the tail. */
const failingLinesCap = 20
/** Bats TAP and bun test result lines that report a failed test, as a pattern both RegExp and `grep -E` read alike. */
const failingPattern = '^(not ok |\\(fail\\) )'
const failingLine = new RegExp(failingPattern)
/** The one line the wrapper prints on the engine's stream, once its pgid file is written; nothing else reaches that stream. */
const startToken = /^wa-started \d+\n$/

// why: positional args carry all user content so none is parsed as shell; the start token goes to the engine's stream only after the pgid file exists, so a start reported is a group a stop can kill, and never reaches the log; every reader inherits fd 9 to hold the engine pipe through its final write; draining after head closes prevents SIGPIPE and tee gives the rolling tail every original byte; readers ignore TERM to persist bytes already in flight; an empty overflow file is removed here since a cancelled run never reaches finishLog; and the wrapper records its process group, the run's token, the boot and the pid namespace whole, by a rename, for the group stop.
const wrapper = `log=$1; header=$2; shift 2
boot=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || sysctl -n kern.bootsessionuuid 2>/dev/null)
pidns=$(readlink /proc/self/ns/pid 2>/dev/null) || pidns=
printf "pgid %s\\ntoken %s\\nboot %s\\npidns %s\\n" "$$" "$WA_RUN" "$boot" "$pidns" >"$log.pgid.tmp" && mv -f "$log.pgid.tmp" "$log.pgid" || exit
printf "wa-started %s\\n" "$$" || exit
printf "%s\\n" "$header" >>"$log"
limit=$((${logCapBytes} - $(wc -c <"$log")))
[ "$limit" -ge 0 ] || limit=0
mkfifo "$log.fifo-in" "$log.fifo-tail" || exit
(
  trap '' TERM INT
  exec 9>&1
  (
    exec <"$log.fifo-tail"
    rm -f "$log.fifo-tail"
    : >"$log.output"
    while dd bs=${outputTailBytes} count=1 of="$log.output.chunk" 2>/dev/null; do
      [ -s "$log.output.chunk" ] || break
      cat "$log.output" "$log.output.chunk" | tail -c ${outputTailBytes} >"$log.output.next"
      mv -f "$log.output.next" "$log.output"
    done
    rm -f "$log.output.chunk" "$log.output.next"
  ) &
  (
    exec <"$log.fifo-in"
    rm -f "$log.fifo-in"
    exec tee "$log.fifo-tail"
  ) | { head -c "$limit" >>"$log"; dd bs=1 count=1 of="$log.overflow" 2>/dev/null || :; if [ -s "$log.overflow" ]; then cat >/dev/null; else rm -f "$log.overflow"; fi; }
  wait
) &
exec "$@" >"$log.fifo-in" 2>&1`
// why: the engine kills only the child it spawned (its descendant walk is a best-effort snapshot), so the wrapper first becomes a group leader, via setsid on Linux or perl's setpgrp on macOS, which ships no setsid; neither forks, since the engine's child never leads a group, so the engine still holds the leader. The run's token rides in the exec environment, so every member, the wrapper sh and its readers included, carries it from the group's creation.
const leader = `w='${wrapper.replaceAll("'", "'\\''")}'
t=$3; l=$1; h=$2; shift 3
command -v setsid >/dev/null 2>&1 && WA_RUN="$t" exec setsid sh -c "$w" "$0" "$l" "$h" "$@"
WA_RUN="$t" exec perl -e 'setpgrp(0, 0); exec @ARGV or die "cannot exec sh: $!\\n"' sh -c "$w" "$0" "$l" "$h" "$@"`
// why: the stop proves the group gone, and removes its record, before any working file goes; a record still present keeps them for the next holder's reap.
const stopGroup = `exec perl "$1/scripts/group-stop.pl" stop "$2.pgid"`
/** Removes a run's working files once its group record is gone, the log kept. */
const removeFiles = `[ -e "$log.pgid" ] || rm -f "$log.fifo-in" "$log.fifo-tail" "$log.output" "$log.output.chunk" "$log.output.next" "$log.overflow" "$log.tmp" "$log.pgid.tmp"`
const findFailing = `grep -E '${failingPattern}' "$1" | head -n ${failingLinesCap}; :`
// why: a working file may be missing, never made or removed by a next holder's reap while this session still closes the run, so only a failed write to the log itself fails the close.
const finishLog = `log=$1; footer=$2; if [ -s "$log.overflow" ]; then { head -c ${logCapBytes} "$log" >"$log.tmp" && mv -f "$log.tmp" "$log"; } 2>/dev/null; printf "\\n[output truncated]\\n" >>"$log" || exit; cat "$log.output" >>"$log" 2>/dev/null; fi; printf "\\n%s\\n" "$footer" >>"$log" || exit; cat "$log.output" 2>/dev/null; ${removeFiles}; :`
const discardFiles = `log=$1; ${removeFiles}; :`

/** The engine's "cannot start": the spawn's first pull rejected before any piece arrived, so nothing of the command ran. */
export class SpawnError extends Error {}

/**
 * Tells whether a command run started, from what its wrapper said: only an ended stream with no token proves nothing started, and a stop
 * or a timeout between the spawn and the token leaves it unknown.
 * @param run - The command run.
 * @returns The start fact.
 */
export function startFactOf(run: CommandRun): StartFact {
  if (run.start === 'started') return 'started'
  if (run.start === 'unspawned') return 'none'
  return run.start === 'unstarted' && run.kind === 'ended' ? 'none' : 'unknown'
}

/**
 * Raises a start fact to the higher of two.
 * @param left - One fact.
 * @param right - The other.
 * @returns The higher: started over unknown over none.
 */
export function maxStartFact(left: StartFact, right: StartFact): StartFact {
  const order: StartFact[] = ['none', 'unknown', 'started']
  return order[Math.max(order.indexOf(left), order.indexOf(right))] ?? 'none'
}
/**
 * Returns the command's exact exit status or the mod's cancellation or timeout stop; a stop ends the command's whole process group before the
 * stream closes, and a request already stopped or past its deadline spawns nothing.
 * @param port - Engine calls.
 * @param request - Command, immutable context, log destination, cancellation and listeners.
 * @returns Exact process status, the mod's own stop reason and whether the wrapper's start token arrived.
 */
export async function runCommand(port: EnginePort, request: RunRequest): Promise<CommandRun> {
  const started = await port.now()
  // why: a stop that landed before the spawn, such as while the queue granted the lock, must start nothing.
  if (request.signal.aborted) return { kind: 'cancelled', duration: 0, start: 'unspawned' }
  // why: a deadline already passed would time the command out before its start token, so it starts nothing and reads as a timeout.
  if (started >= request.deadline) return { kind: 'timeout', duration: 0, start: 'unspawned' }
  const control = new AbortController()
  const cancelled: Cancellation = {}
  const onAbort = () => cancelled.resolve?.('cancelled')
  const stop = new Promise<'cancelled'>(resolve => { cancelled.resolve = resolve })
  request.signal.addEventListener('abort', onAbort, { once: true })
  if (request.signal.aborted) onAbort()
  const wait = async (): Promise<CommandStop> => {
    try { await port.clock.sleep(Math.min(engineTimerMaxMs, Math.max(0, request.deadline - await port.now())), control.signal) }
    catch (error) { if (control.signal.aborted) return 'cancelled'; throw error }
    return await port.now() >= request.deadline ? 'timeout' : wait()
  }
  const timeout = wait()
  const stream = port.processes.spawn({ argv: ['sh', '-c', leader, 'verify', request.log,
    `\nargv: ${JSON.stringify(request.argv)}\ncwd: ${request.cwd}\ntree: ${request.tree}`, crypto.randomUUID(), ...request.argv], cwd: request.cwd })
  const result: RunState = { kind: 'ended', status: { code: null, signal: null } }
  const pull: { done: boolean; start: CommandStart; isPulled: boolean; isOver: boolean; isSpawnFailed: boolean } = { done: false, start: 'unstarted', isPulled: false, isOver: false, isSpawnFailed: false }
  // why: a rejection of the first pull, before any piece arrived, is the engine's documented "cannot start", so nothing of the command ran.
  const next = (): ReturnType<typeof stream.next> => stream.next().catch((error: unknown) => {
    if (pull.isPulled || pull.isOver) throw error
    pull.isSpawnFailed = true
    throw new SpawnError(formatErrorLine(error))
  })
  try {
    while (true) {
      const pulled = await Promise.race([next(), stop, timeout])
      if (pulled === 'cancelled' || pulled === 'timeout') { result.kind = pulled; break }
      pull.isPulled = true
      if (pulled.done) { pull.done = true; result.status = pulled.value; break }
      if (pull.start !== 'unstarted' || pulled.value.stream !== 'stdout') continue
      pull.start = startToken.test(pulled.value.text) ? 'started' : 'unconfirmed'
      if (pull.start === 'started') request.onStarted?.()
      else request.onStartUnconfirmed?.(`its first output was ${JSON.stringify(pulled.value.text.slice(0, 80))}, not the wrapper's start token`)
    }
  } finally {
    pull.isOver = true
    try {
      // why: a command can end and leave a member such as `sleep 600 &` in its group, so every spawned run is stopped as a group.
      if (!pull.isSpawnFailed) {
        const killed = await executeProcess(port.processes, ['sh', '-c', stopGroup, 'verify-kill', await port.readPluginRoot(), request.log])
        if (killed.exitCode !== 0) request.onKillFailed?.(describeSurvivor(killed.stderr.trim()) || `the group stop exited ${killed.exitCode}`)
      }
    } catch (error) { request.onKillFailed?.(formatErrorLine(error)) }
    finally {
      // why: an abandoned dispatch does not terminate the child unless the consumer leaves the stream.
      try { await stream.return({ code: null, signal: null }) }
      catch (error) { if (!pull.isSpawnFailed) throw error }
      finally {
        control.abort()
        request.signal.removeEventListener('abort', onAbort)
      }
    }
  }
  return { kind: request.signal.aborted ? 'cancelled' : result.kind, ...result.status, duration: (await port.now() - started) / 1000, start: pull.start }
}

/**
 * Words the group stop's report, `<pgid> <reason>`, for an answer.
 * @param report - The stop's stderr line.
 * @returns The wording, empty for an empty report.
 */
function describeSurvivor(report: string): string {
  const parsed = /^(\d+|-) (.*)$/.exec(report)
  if (!parsed) return report
  return parsed[1] === '-' ? parsed[2] ?? report : `process group ${parsed[1]} was not proven gone: ${parsed[2] ?? ''}`
}

/**
 * Removes the working files of a run whose log is never closed, such as one whose start was never seen, once its group is proven gone.
 * @param port - Engine calls.
 * @param log - Absolute log path.
 */
export async function discardCommandFiles(port: EnginePort, log: string): Promise<void> {
  await executeProcess(port.processes, ['sh', '-c', discardFiles, 'verify-discard', log])
}

/**
 * Appends the retained tail to a truncated log and returns the cleaned agent tail.
 * @param port - Engine calls.
 * @param log - Absolute log path.
 * @param footer - Exact command status and duration.
 * @returns The final sixty lines, bounded by UTF-8 bytes.
 */
export async function closeCommandLog(port: EnginePort, log: string, footer: string): Promise<string> {
  const result = await executeProcess(port.processes, ['sh', '-c', finishLog, 'verify-log', log, footer])
  if (result.exitCode !== 0) throw new Error(result.stderr || 'cannot finish run log')
  const text = cleanOutput(result.stdout).split('\n').slice(-agentTailLines).join('\n')
  const chars = [...text]
  const tail: string[] = []
  const size = { bytes: 0 }
  const encoder = new TextEncoder()
  for (const char of chars.reverse()) {
    const bytes = encoder.encode(char).length
    if (size.bytes + bytes > agentTailBytes) break
    size.bytes += bytes
    tail.push(char)
  }
  return tail.reverse().join('')
}

/**
 * Reads the log's first failing test lines, so a failure ahead of the tail needs no filter around the command.
 * @param port - Engine calls.
 * @param log - Absolute log path.
 * @returns Up to failingLinesCap Bats `not ok` or bun `(fail)` lines.
 */
export async function readFailingLines(port: EnginePort, log: string): Promise<string[]> {
  const result = await executeProcess(port.processes, ['sh', '-c', findFailing, 'verify-failing', log])
  return cleanOutput(result.stdout).split('\n').filter(line => failingLine.test(line)).slice(0, failingLinesCap)
}

/**
 * Words a failed command's output tail with where its full log is.
 * @param tail - The output tail shown to the agent.
 * @param log - Absolute log path.
 * @returns The tail, then the pointer to the log.
 */
export function describeTail(tail: string, log: string): string {
  return `${tail}\nthe first error may be earlier — see ${log}`
}

/**
 * Removes terminal escapes and normalizes output lines without interpreting them.
 * @param text - Raw command output.
 * @returns Plain output, without its final newline.
 */
export function cleanOutput(text: string): string {
  return text.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[ -/]*[0-~])/g, '').replace(/\r\n?/g, '\n').replace(/\n$/, '')
}
