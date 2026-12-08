import type { Identity, RunRecord, Unit } from '../../types'
import type { ToolRunResult } from '../core/tool-run'
import type { CallFacts, CallRef } from '../core/command-calls'
import type { VerifyTurn } from '../core/verify-queue'
import type { EnginePort } from '../core/engine-port'
import { minuteMs } from '../core/timing'
import { refreshQueueView, runQueuedCommands } from '../core/queued-run'
import { readUnit } from '../core/branch-units'
import { readSession } from '../core/session-records'
import { readCommonDir } from '../core/record-paths'
import { readWorkingTree, readWorkingTreeKey } from '../core/repository'
import { describeUnreadableDelegation, judgeDelegatedUnit } from '../core/delegated-commits'
import { freshParents } from '../core/delegation-coverage'
import { finishRunView, runStatus, withRunView } from '../core/run-view'
import { locateWorktreeRoot } from '../lib/git'
import { describeMirrorFailure, describeUnrecorded, labelUnrecorded, prepareRunLog, recordToolRun } from '../core/tool-run'
import { withToolRun } from '../core/command-calls'
import { describeTail, readFailingLines } from '../core/run-command'
import { masksExitStatus, wrapperRefusal } from '../domain/run-argv'
import { describeReadFailure } from '../domain/read-direction'
import { describeStoppedWait, readWatch, watchCancels } from '../core/cancel-gate'
import { withVerifyTurn } from '../core/verify-queue'
import { describeRetainedHold } from '../core/host-lock'
import { changedPaths, defaultVerifyTimeoutMinutes } from '../core/verify-config'
import { createCallReads } from '../core/call-reads'
import type { CallReads } from '../core/call-reads'
import { findFlow, hasDiagnoseStep } from '../domain/flow-definitions'
import { retainRuns } from '../domain/records'
import { describeDiagnoseNeed } from '../domain/instruction'
import { findFixGreen, judgeDiagnose } from '../domain/step-states'
import { hasOnlyKeys, isNonEmptyString, isRecord, isStringArray } from '../lib/guards'

interface RunInput { argv: string[] }

interface RunJob { argv: string[]; isEvidence: boolean; sid: string; identity: Identity; inherited: Unit; root: string; tree: string; log: string; runId: string; minutes: number; turn: VerifyTurn; facts: CallFacts; reads: CallReads }

const cancelled = 'Run cancelled; no record written.'
const lockLost = 'Verify lock lost: the host process holding it ended while this command ran, so the command was stopped; no record written.'
const lockLostUnknown = 'Verify lock lost: the host process holding it ended before the command was seen to start, so whether it started is unknown; no record written.'
const lockLostBefore = 'Verify lock lost before the command ran: the host process holding it ended; nothing ran and no record was written.'

/**
 * Runs a Diagnose argv, or a delegated unit's test argv in any flow, recording Diagnose evidence only for completed runs on unchanged worktree content.
 * @param port - The engine calls.
 * @param input - The untrusted tool arguments.
 * @param signal - The dispatch's cancellation signal.
 * @param call - The call, which names its ledger entry.
 * @returns The outcome, output tail, log path and Diagnose progress.
 */
export async function handleRun(port: EnginePort, input: unknown, signal: AbortSignal, call: CallRef): Promise<ToolRunResult> {
  if (!isRunInput(input)) return { result: 'Expected { argv: string[] }: a non-empty array of non-empty strings.' }
  const argv = input.argv
  if (masksExitStatus(argv)) return { result: wrapperRefusal }
  return withToolRun(port, 'Run', call, (sid, facts) => run(port, argv, signal, sid, facts), signal)
}

/**
 * Identifies a non-empty Diagnose argv without extra input fields.
 * @param input - The untrusted tool arguments.
 * @returns Whether the arguments are valid.
 */
function isRunInput(input: unknown): input is RunInput {
  return isRecord(input) && hasOnlyKeys(input, ['argv']) && isStringArray(input.argv) && input.argv.length > 0 && input.argv.every(isNonEmptyString)
}

/**
 * Records Diagnose evidence only when a completed command leaves the worktree content unchanged.
 * @param port - The engine calls.
 * @param argv - The Diagnose command and arguments.
 * @param signal - The dispatch's cancellation signal.
 * @param sid - The session owning the run.
 * @param facts - The call's ledger facts.
 * @returns The refusal, cancellation or recorded run summary.
 */
async function run(port: EnginePort, argv: string[], signal: AbortSignal, sid: string, facts: CallFacts): Promise<string> {
  const session = await readSession(port)
  if (!session.unit) return 'No unit declared in this chat.'
  const flow = findFlow(session.flow)
  // why: a delegated unit's only queued targeted test run is this one, whatever its flow; outside Diagnose it is no evidence.
  const isEvidence = hasDiagnoseStep(flow)
  const delegated = isEvidence ? null : await judgeDelegatedUnit(port, freshParents(true))
  if (delegated?.kind === 'unreadable') return `Run refused: ${describeUnreadableDelegation(delegated.failure, 'nothing was run or recorded', 'run')}`
  if (delegated && delegated.kind !== 'yes') return 'The declared flow has no Diagnose step; run is unavailable.'
  const identity = session.unit
  const inherited = await readUnit(port, identity)
  const located = await locateWorktreeRoot(port.processes, identity.branch)
  if (!located.isOk) return `Run refused: the worktree list could not be read (${located.error}), so whether the unit's branch is checked out is unknown; no record written.`
  const root = located.value
  if (!root) return "The unit's branch is checked out nowhere."
  const prepared = await prepareRunLog(port, sid)
  if ('error' in prepared) return prepared.error
  const { runId, log } = prepared
  const tree = await readWorkingTreeKey(port, root)
  if (!tree) return 'The unit worktree tree is unavailable; no record written.'
  // why: the call's refreshes take this capture and this config until the command runs, then the capture after it, so none repeats a read.
  const reads = createCallReads(port, { root, tree })
  const loaded = await reads.before().readConfig(tree)
  const minutes = loaded.kind === 'valid' ? loaded.config.timeoutMinutes : defaultVerifyTimeoutMinutes
  if (signal.aborted) return cancelled
  const read = await readCommonDir(port)
  // read site: run.run
  if (read.kind === 'unreadable') return `Run refused: ${describeReadFailure(read.failure)}; no record written.`
  if (read.kind === 'absent') return 'Cannot locate the repository metadata.'
  const common = read.value
  // why: a Diagnose run waits in the Verify queue, so no two heavy runs share the machine and a red never reflects a neighbour's load.
  const onMove = () => refreshQueueView(port, reads.before())
  const onEnd = () => refreshQueueView(port, reads.after())
  // why: a cancel stops only the wait, through its own signal; the command, once it runs, keeps the dispatch's and finishes.
  const watch = watchCancels(port, signal)
  const options = { call: 'run' as const, deadline: await port.now() + minutes * minuteMs, signal: watch.signal, onMove, onEnd, onPoke: watch.check, onJoin: facts.queued, log, ...await readWatch(port) }
  const held = await withVerifyTurn(port, common, sid, turn => execute(port, { argv, isEvidence, sid, identity, inherited, root, tree, log, runId, minutes, turn, facts, reads }, signal), options)
  const stopped = watch.stopped()
  const reply = held.kind === 'done' ? held.value
    : stopped ? describeStoppedWait('the Verify queue', stopped)
      : held.kind === 'failed' ? `Run could not queue: ${held.error}; no record written.`
        : held.kind === 'cancelled' ? cancelled : `Run queued, timed out after ${minutes} min behind another session's Verify, run or merge gate; no record written.`
  return held.retained ? `${reply}\n${describeRetainedHold(held.retained)}` : reply
}

/**
 * Runs the argv under a held queue turn and records its outcome as Diagnose evidence when the flow has a Diagnose step.
 * @param port - The engine calls.
 * @param job - The run's command, unit, worktree, log and turn.
 * @param signal - The dispatch's cancellation signal.
 * @returns The cancellation, refusal or recorded run summary.
 */
async function execute(port: EnginePort, job: RunJob, signal: AbortSignal): Promise<string> {
  const { argv, isEvidence, sid, identity, inherited, root, tree, log, runId, minutes, turn, facts, reads } = job
  // why: a stop that landed while the queue granted the lock starts no command.
  if (signal.aborted) return cancelled
  return withRunView(port, sid, identity, inherited.generation, {
    runId, kind: 'Run', status: 'running', selection: '', tree, cwd: root, log, duration: 0, at: await port.now(),
    commands: [{ argv, status: 'running', duration: 0, outcome: '', output: '' }],
  }, signal, async () => {
    const queued = await runQueuedCommands(port, { sid, commands: [argv], cwd: root, tree, log, deadline: await port.now() + minutes * minuteMs, minutes, signal, turn, facts })
    if (queued.kind === 'cancelled') return cancelled
    if (queued.kind === 'lock lost') {
      await finishRunView(port, sid, { status: 'ended', label: 'not recorded · lock lost' }, signal)
      // why: a lock lost between the grant and the spawn started nothing, so no log exists to cite; one lost between the spawn and the start token leaves it unknown.
      return queued.start === 'started' ? `${lockLost} Log: ${log}` : queued.start === 'unknown' ? `${lockLostUnknown} Log, if it exists: ${log}` : lockLostBefore
    }
    const [ran] = queued.commands
    if (!ran) throw new Error('the run ended with no command')
    const { execution: { status, tail }, outcome } = ran
    const after = await readWorkingTree(port, root)
    if (after.isOk) reads.capture({ root, tree: after.value })
    if (!after.isOk) {
      await finishRunView(port, sid, { status: 'ended', label: 'not recorded · worktree unreadable' }, signal)
      return `Run stopped: the command ran (${status}), but the worktree could not be read afterwards (${after.error}), so whether it changed the tree is unknown; no record written. Log: ${log}.`
    }
    if (after.value !== tree) {
      const changed = await changedPaths(port, tree, after.value)
      await finishRunView(port, sid, { kind: outcome.kind === 'pass' ? 'green' : 'red', status: 'tree changed', changed }, signal)
      return `The command changes the tree; no record written. Changed paths: ${changed.map(path => JSON.stringify(path)).join(', ') || 'none listed'}. Log: ${log}`
    }
    const record: RunRecord = { argv, tree, outcome, runId, at: await port.now() }
    const failing = await readFailingLines(port, log)
    const failures = failing.length ? `failing test lines (first ${failing.length}):\n${failing.join('\n')}\noutput tail:\n` : ''
    const summary = `Run ${record.outcome.kind}: ${status}.\n${failures}${describeTail(tail, log)}`
    if (!isEvidence) {
      // why: the kind stays Run, so the log never calls evidence that was not recorded red or green.
      await finishRunView(port, sid, { status: runStatus(record.outcome) }, signal)
      return `${summary}\nno Diagnose evidence recorded: the declared flow has no Diagnose step`
    }
    const recorded = await recordToolRun(port, identity, inherited, signal, { runId, change: own => ({ runs: retainRuns([record, ...own.runs]) }) }, facts)
    if (recorded.kind === 'cancelled') return cancelled
    if (recorded.kind !== 'written') {
      await finishRunView(port, sid, { status: 'ended', label: labelUnrecorded(recorded) }, signal)
      return `${describeUnrecorded('Run', status, recorded, log)}\n${failures}${describeTail(tail, log)}`
    }
    await finishRunView(port, sid, { kind: record.outcome.kind === 'pass' ? 'green' : 'red', status: runStatus(record.outcome) }, signal)
    const current = await readSession(port)
    const unit = await readUnit(port, identity)
    const judgement = judgeDiagnose(unit, identity.issues, current.info, { kind: 'cache', sessionId: current.sessionId })
    const need = describeDiagnoseNeed(judgement.done ? undefined : judgement.need, identity.issues, judgement.done ? undefined : judgement.miss)
    const pinned = judgement.done ? unit.approvedRed : undefined
    const isFixGreen = judgement.done && judgement.approvedAt !== undefined && findFixGreen(unit.runs, judgement.approvedAt, pinned)?.runId === record.runId
    const progress = record.outcome.kind !== 'pass'
      ? `red recorded on tree ${tree.slice(0, 12)}; ${!judgement.done ? need : pinned ? `the fix green needs the approved red's argv ${JSON.stringify(pinned.argv)} passing on a different tree` : 'a green needs the same argv on a different tree'}`
      : isFixGreen ? 'green after red: the approved fix passes; call the verify tool'
      : !judgement.done ? `this pass does not count: ${need}`
      : pinned ? `this pass is not the fix green: that is the approved red's argv ${JSON.stringify(pinned.argv)} passing on a different tree`
      : 'this pass pairs with no earlier red of the same argv on a different tree'
    return `${summary}\n${progress}${recorded.mirrorError ? `\n${describeMirrorFailure(recorded.mirrorError)}` : ''}`
  }, null, reads)
}
