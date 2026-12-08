import type { Identity, VerifyRecord } from '../../types'
import { isWorktreeListed, readGitOutput, runGit } from '../lib/git'
import { fail, formatErrorLine, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'
import { refreshQueueView, runQueuedCommands } from './queued-run'
import { readCommonDir } from './record-paths'
import { describeReadFailure } from '../domain/read-direction'
import { readWorkingTree } from './repository'
import { describeTail, maxStartFact } from './run-command'
import type { StartFact } from './run-command'
import { minuteMs } from './timing'
import { prepareRunLog } from './tool-run'
import { composeApprovalCommand, readVerifyEvidence, writeVerifyEvidence } from './verify'
import { isVerifyApproved, readVerifyConfig, selectVerify } from './verify-config'
import { describeCiWait, waitCiIdle, withVerifyTurn } from './verify-queue'
import { describeRetainedHold } from './host-lock'
import type { CiObservation, CiWait, VerifyTurn } from './verify-queue'

/** Names the commit a parent branch would move to and what it is judged against. */
interface MergeGate {
  /** The commit the parent would move to: the child's tip, or the merge commit no ref points at yet. */
  target: string
  /** The parent's tip, whose tree selects the commands as a unit's base does. */
  base: string
  /** The parent's worktree, beside which the temporary worktree is placed. */
  root: string
  /** The child unit the run's evidence is recorded for. */
  origin: Identity
}

/**
 * What a gate left changed beyond its records: nothing, an established change such as a run log or a worktree left behind,
 * or a change it cannot establish, with what to read before retrying.
 */
type GateEffect = { kind: 'none' | 'changed' } | { kind: 'unknown'; check: string }

/** What every gate outcome carries: its text, what the CI wait could not establish, whether a command started and what it left changed. */
interface GateFacts {
  text: string
  /** The CI wait's unestablished state, null when the runner was free, no wait ran or a recorded pass answered. */
  ci: CiObservation | null
  start: StartFact
  effect: GateEffect
}

/** A tree whose commands passed, now or in a recorded gate run, named by its short id; a recorded pass wrote no evidence. */
interface GatePass extends GateFacts { kind: 'pass'; tree: string; evidence: Result<void> | null }

/**
 * A tree, named by its short id, whose commands ran on it exactly, unchanged and under the held lock, until one, whose argv it keeps,
 * exited with a code it chose other than 75.
 */
interface GateRed extends GateFacts { kind: 'red'; tree: string; evidence: Result<void>; argv: string[] }

/** Any other end of a gate: nothing about the tree is established, so it names no child; its cause says why. */
interface GateNotVerified extends GateFacts { kind: 'not verified'; cause: NotVerifiedCause }

/**
 * Why a gate judged nothing: a command exited 75, as one does when it failed only on per-test timeouts; a command hit the gate's
 * deadline; or any other end, such as a signal, a lost lock or a refusal.
 */
type NotVerifiedCause = 'timeouts' | 'deadline' | 'other'

/** How a gate ended: pass, red, or not verified. */
export type GateOutcome = GatePass | GateRed | GateNotVerified

/** A gate's tree with no pass recorded on it: the full and short tree ids, its approved config and the gate's selection. */
interface UnverifiedTree {
  kind: 'unverified'; tree: string; short: string
  loaded: Pick<Extract<Awaited<ReturnType<typeof readVerifyConfig>>, { kind: 'valid' }>, 'config' | 'blob'>
  selection: Awaited<ReturnType<typeof selectVerify>>
}

/** What reading a gate's tree established: a recorded pass or a refusal, which answer the gate, or the facts its run needs. */
export type GateTree = { kind: 'answered'; outcome: GateOutcome } | UnverifiedTree

/** How removing the gate's worktree ended: removed or proven absent, left at its path, or unknown. */
type Removal = { kind: 'removed'; wasPresent: boolean } | { kind: 'left'; text: string } | { kind: 'unknown'; text: string; check: string }

/** What a held gate has done so far, read by its cleanup. */
interface HeldState {
  isAdded: boolean
  /** Whether a command started, as its start listeners heard it, never preset. */
  start: StartFact
  /** The start fact from before the command now requested. */
  startBefore: StartFact
  /** A failed group kill's error, which leaves whether the command still runs unknown. */
  killError: string | null
  /** Whether this gate removed a worktree an earlier gate left at its path. */
  isCleared: boolean
  /** What the CI wait could not establish, kept for an answer that a later throw words. */
  ci: CiObservation | null
}

/** What a gating run answers when its lock's holder process ended under it. */
const lockLost = 'Verify lock lost: the host process holding it ended while the commands ran, so they were stopped and nothing counts'
/** What a gating run answers when its lock's holder process ended before any command ran. */
const lockLostBefore = 'Verify lock lost before any command ran: the host process holding it ended, so nothing ran'
/** What a gating run answers when its call was cancelled before any command started. */
const cancelled = 'Verify of the merged tree cancelled before any command ran'
/** What a gating run answers when its lock's holder process ended between a command's spawn and its start token. */
const lockLostAtStart = 'Verify lock lost: the host process holding it ended as the first command was starting, so it was stopped and nothing counts'
/** What a gating run answers when its call was cancelled between a command's spawn and its start token. */
const cancelledAtStart = 'Verify of the merged tree cancelled as its first command was starting, so nothing counts'
/** What to read when a gate's worktree may be left behind. */
const worktreeCheck = 'git worktree list'
/** EX_TEMPFAIL: a gate command exits it when it failed only on what judges no tree, such as per-test timeouts under load. */
const tempFail = 75

/**
 * Verifies the exact tree a parent branch would move to, through the repository's Verify queue, in a temporary detached worktree
 * removed afterwards while this gate still holds the lock; a gate-stage pass already recorded on that tree, config and selection counts
 * without a new run. Only commands that ran on the exact tree, read back unchanged under the held lock, until one exited with a code it
 * chose other than 75, make a red; every other end is not verified, an exit of 75 and the gate's deadline among them.
 * @param port - The engine calls.
 * @param gate - The commit, its base, the parent's worktree and the child unit.
 * @param signal - The call's cancellation signal.
 * @returns The outcome, with its text, the CI wait's unestablished state, whether a command started and what it left changed.
 */
export async function verifyMergeTarget(port: EnginePort, gate: MergeGate, signal: AbortSignal): Promise<GateOutcome> {
  const read = await readGateTree(port, gate)
  if (read.kind !== 'unverified') return read.outcome
  const { tree, short, loaded, selection } = read
  const sid = await port.readSessionId()
  const commonDir = await readCommonDir(port)
  // read site: merge-gate.verifyMergeTarget
  if (commonDir.kind === 'absent') return refuse('cannot locate the repository metadata')
  if (commonDir.kind === 'unreadable') return refuse(describeReadFailure(commonDir.failure))
  const common = commonDir.value
  const prepared = await prepareRunLog(port, sid)
  if ('error' in prepared) return refuse(prepared.error)
  const { runId, log } = prepared
  const minutes = loaded.config.timeoutMinutes
  const queueDeadline = await port.now() + minutes * minuteMs
  const onMove = () => refreshQueueView(port)
  // why: one fixed path per parent; the queue lock serializes gating runs, and a worktree a crash left behind is removed first.
  const path = `${gate.root}.verify`
  // why: one gate call holds at most one Verify turn, so its run and its cleanup share one state.
  const state: HeldState = { isAdded: false, start: 'none', startBefore: 'none', killError: null, isCleared: false, ci: null }
  const run = async (turn: VerifyTurn): Promise<GateOutcome> => {
    const labels = loaded.config.waitForCiLabels
    const ciStart = await port.now()
    const waited: CiWait = labels.length ? await waitCiIdle(port, turn, labels, { deadline: queueDeadline, signal, onMove }) : { kind: 'idle' }
    const ci = waited.kind === 'unknown' || waited.kind === 'timeout' ? waited : null
    state.ci = ci
    // why: a worktree an earlier gate left and this one removed is gone for good, so an end after that removal is a change, never a refusal.
    const end = (text: string, cause: NotVerifiedCause = 'other'): GateNotVerified => {
      if (state.start === 'started') return { kind: 'not verified', cause, text, ci, start: 'started', effect: { kind: 'changed' } }
      const removed = state.isCleared ? `; this gate removed the worktree an earlier gate left at ${path}` : ''
      if (state.start === 'unknown') {
        return { kind: 'not verified', cause, text: `${text}; whether a command started is unknown; log, if it exists: ${log}${removed}`, ci, start: 'unknown', effect: { kind: 'unknown', check: `${worktreeCheck} and ${log}` } }
      }
      return state.isCleared ? { kind: 'not verified', cause, text: `${text}${removed}`, ci, start: 'none', effect: { kind: 'changed' } } : { ...refuse(text), ci }
    }
    if (signal.aborted) return end(cancelled)
    if (turn.lost.aborted) return end(lockLostBefore)
    if (waited.kind === 'cancelled') return end(cancelled)
    if (waited.kind === 'budget') return end(`CI still holds the runner after ${Math.round((await port.now() - ciStart) / minuteMs)} min, so nothing ran; call merge_child again`)
    const cleared = await removeWorktree(port, path)
    // why: a worktree an earlier gate left at the path is still there, so the answer names it rather than refusing as if nothing were left.
    if (cleared.kind === 'left') return { ...end(`the worktree an earlier gate left at ${path} could not be removed, so nothing ran; ${cleared.text}`), effect: { kind: 'changed' } }
    if (cleared.kind === 'unknown') return { ...end(`the worktree an earlier gate left at ${path} may not be removed (${cleared.text}), so nothing ran`), effect: { kind: 'unknown', check: cleared.check } }
    state.isCleared = cleared.wasPresent
    state.isAdded = true
    const added = await runGit(port.processes, ['worktree', 'add', '--detach', path, gate.target])
    if (added.exitCode !== 0) return end(`cannot check tree ${short} out at ${path}${added.stderr.trim() ? ` (${added.stderr.trim().split('\n')[0]})` : ''}`)
    const before = await readWorkingTree(port, path)
    if (!before.isOk) return end(`the tree at ${path} could not be read (${before.error}); nothing counts`)
    if (before.value !== tree) return end(`the worktree at ${path} does not hold tree ${short}`)
    const deadline = await port.now() + minutes * minuteMs
    // why: the gate learns whether a command started through the listeners run and verify use, never by presetting it.
    const facts = {
      command: () => {
        state.startBefore = state.start
        state.start = maxStartFact(state.start, 'unknown')
        return { onStarted: () => { state.start = 'started' }, onKillFailed: (error: string) => { state.killError = error } }
      },
      commandEnded: (isSpawned: boolean) => { if (!isSpawned) state.start = state.startBefore },
    }
    const ended = await runQueuedCommands(port, { sid, commands: selection.commands, cwd: path, tree, log, deadline, minutes, signal, turn, facts })
    if (ended.kind === 'cancelled') return end(state.start === 'started' ? `Verify of the merged tree cancelled while its commands ran, so nothing counts; log: ${log}` : state.start === 'unknown' ? cancelledAtStart : cancelled)
    if (ended.kind === 'lock lost') return end(state.start === 'started' ? `${lockLost}; log: ${log}` : state.start === 'unknown' ? lockLostAtStart : lockLostBefore)
    const last = ended.commands.at(-1)
    // why: only an exit code the command chose, other than 75, judges the tree; a signal from outside, the gate's own deadline and an exit of 75 judge nothing, since a gate red names a culprit and bisects, so a verdict it cannot attribute must neither move nor block a parent.
    if (last?.execution.run.kind === 'ended' && (last.execution.run.signal !== null || last.execution.run.code === null)) {
      return end(`Verify of tree ${short} stopped: ${JSON.stringify(last.argv)} ended by ${last.execution.status}, so nothing counts; log: ${log}`)
    }
    if (last?.outcome.kind === 'timeout') {
      return end(`Verify of tree ${short} not verified: ${JSON.stringify(last.argv)} hit the gate deadline after ${minutes} min, so nothing about the tree is judged; log: ${log}`, 'deadline')
    }
    if (last?.outcome.kind === 'fail' && last.outcome.code === tempFail) {
      return end(`Verify of tree ${short} not verified: ${JSON.stringify(last.argv)} exited 75: only per-test timeouts failed, so nothing about the tree is judged.\n${describeTail(last.execution.tail, log)}`, 'timeouts')
    }
    const red = last && last.outcome.kind !== 'pass'
      ? { value: last.outcome, argv: last.argv, text: `Verify failed on tree ${short}: ${JSON.stringify(last.argv)}, ${last.execution.status}, ${last.execution.duration}.\n${describeTail(last.execution.tail, log)}` }
      : undefined
    const after = await readWorkingTree(port, path)
    if (!after.isOk) return end(`the tree at ${path} could not be read (${after.error}); nothing counts; log: ${log}`)
    if (after.value !== tree) return end(`the Verify commands changed tree ${short}, so nothing counts; log: ${log}`)
    if (turn.lost.aborted) return end(`${lockLost}; log: ${log}`)
    const record = { tree, base: gate.base, configBlob: loaded.blob, commands: selection.commands, outcome: red?.value ?? { kind: 'pass' }, runId, at: await port.now(), stage: 'gate' } satisfies VerifyRecord
    const evidence = await writeVerifyEvidence(port, record, gate.origin).then(() => succeed(undefined), (error: unknown) => fail(formatErrorLine(error)))
    // why: a red ran its commands and wrote their log, so naming its culprit is a stop, never a refusal; a pass moves the parent, which is its own answer.
    return red ? { kind: 'red', text: `${red.text}\nSelection: ${selection.description}`, ci, start: 'started', effect: { kind: 'changed' }, tree: short, evidence, argv: red.argv }
      : { kind: 'pass', text: `Verify ${runId} passed on tree ${short}; log: ${log}. Selection: ${selection.description}`, ci, start: state.start, effect: { kind: 'none' }, tree: short, evidence }
  }
  const held = async (turn: VerifyTurn): Promise<GateOutcome> => {
    const settled = await run(turn).then(outcome => ({ outcome }), (error: unknown) => ({ error: formatErrorLine(error) }))
    const thrown = (): GateNotVerified => {
      const cited = state.start === 'started' ? `; log: ${log}` : state.start === 'unknown' ? `; whether a command started is unknown; log, if it exists: ${log}` : '; no command started'
      // why: a worktree an earlier gate left and this one removed is gone for good, so a throw after that removal discloses it as every other end does.
      const removed = state.start !== 'started' && state.isCleared ? `; this gate removed the worktree an earlier gate left at ${path}` : ''
      return { kind: 'not verified', cause: 'other', text: `the gate did not finish (${'error' in settled ? settled.error : ''})${cited}${removed}`, ci: state.ci, start: state.start,
        effect: { kind: 'unknown', check: `${worktreeCheck}${state.start === 'none' ? '' : ` and ${log}`}` } }
    }
    const answered: GateOutcome = 'outcome' in settled ? settled.outcome : thrown()
    // why: a failed group kill leaves whether the command still runs unknown, however the gate ended.
    const outcome: GateOutcome = state.killError === null ? answered
      : { ...answered, text: `${answered.text}\nthe group kill failed (${state.killError}), so whether its command still runs is unknown`, effect: { kind: 'unknown', check: `its process group and ${log}` } }
    if (!state.isAdded) return outcome
    // why: once the lock is lost the next holder may already use this path, so its worktree is never removed from here.
    const removal: Removal = turn.lost.aborted ? { kind: 'left', text: `worktree left at ${path}, since the Verify lock was lost and the next holder replaces it` } : await removeWorktree(port, path)
    return removal.kind === 'removed' ? outcome : withRemoval(outcome, removal)
  }
  const hold = await withVerifyTurn(port, common, sid, held, { call: 'merge gate', deadline: queueDeadline, signal, onMove, log })
  const outcome = hold.kind === 'done' ? hold.value
    : hold.kind === 'failed' ? refuse(`Verify of the merged tree could not queue: ${hold.error}`)
      : refuse(hold.kind === 'cancelled' ? 'Verify of the merged tree cancelled in the queue' : `Verify of the merged tree timed out after ${minutes} min in the queue`)
  return hold.retained ? { ...outcome, text: `${outcome.text}\n${describeRetainedHold(hold.retained)}` } : outcome
}

/**
 * Reads what a gate would judge, without running it: the commit's tree, its approved Verify config and the gate's selection, and a
 * gate-stage pass already recorded on exactly that tree, config and selection.
 * @param port - The engine calls.
 * @param gate - The commit, its base, the parent's worktree and the child unit.
 * @returns The recorded pass or a refusal as the gate's outcome, a failed approval or evidence read among them, or the facts a gate run
 * needs while no pass is recorded.
 */
export async function readGateTree(port: EnginePort, gate: Pick<MergeGate, 'target' | 'base'>): Promise<GateTree> {
  const [tree, baseTree] = await Promise.all([gate.target, gate.base].map(sha => readGitOutput(port.processes, ['rev-parse', `${sha}^{tree}`])))
  if (!tree || !baseTree) return { kind: 'answered', outcome: refuse('the merged tree is unreadable') }
  const short = tree.slice(0, 12)
  const loaded = await readVerifyConfig(port, tree)
  if (loaded.kind !== 'valid') return { kind: 'answered', outcome: refuse(`tree ${short} cannot be verified: ${loaded.fact}`) }
  // why: a failed approval or evidence read is a refusal the caller answers, so a gate outcome it consumed before reading is still reported.
  const approved = await settle(isVerifyApproved(port, loaded.blob))
  if (!approved.isOk) return { kind: 'answered', outcome: refuse(`the Verify approval of tree ${short} could not be read: ${approved.error}`) }
  if (!approved.value) {
    return { kind: 'answered', outcome: refuse(`the Verify config of tree ${short} is not approved; the user approves it from their own terminal with ${await composeApprovalCommand(port, loaded.blob)}`) }
  }
  const selection = await selectVerify(port, loaded.config, baseTree, tree, 'gate')
  const evidence = await settle(readVerifyEvidence(port, { tree, configBlob: loaded.blob, commands: selection.commands, stage: 'gate' }))
  if (!evidence.isOk) return { kind: 'answered', outcome: refuse(`the Verify evidence of tree ${short} could not be read: ${evidence.error}`) }
  const earlier = evidence.value
  if (earlier?.run.outcome.kind === 'pass') {
    return { kind: 'answered', outcome: { kind: 'pass', text: `Verify ${earlier.run.runId} already passed on tree ${short}. Selection: ${selection.description}`, ci: null,
      start: 'none', effect: { kind: 'none' }, tree: short, evidence: null } }
  }
  return { kind: 'unverified', tree, short, loaded: { config: loaded.config, blob: loaded.blob }, selection }
}

/**
 * Words what a gate's CI wait could not establish, as its answer leads with it.
 * @param outcome - The gate's outcome.
 * @returns The line ending with a newline, or empty when there is nothing to say.
 */
export function leadCiLine(outcome: GateOutcome): string {
  const line = outcome.ci ? describeCiWait(outcome.ci, outcome.start) : null
  return line ? `${line}.\n` : ''
}

/**
 * Builds a gate that ended before any command started and changed nothing.
 * @param text - Why.
 * @returns The outcome.
 */
function refuse(text: string): GateNotVerified {
  return { kind: 'not verified', cause: 'other', text, ci: null, start: 'none', effect: { kind: 'none' } }
}

/**
 * Removes the gate's worktree, telling a worktree proven absent from one git failed to remove or whose presence it cannot read.
 * @param port - The engine calls.
 * @param path - The worktree's path.
 * @returns Removed (or proven absent), left with the error, or unknown with what to read.
 */
async function removeWorktree(port: EnginePort, path: string): Promise<Removal> {
  const removed = await runGit(port.processes, ['worktree', 'remove', '--force', path])
    .then(run => run.exitCode === 0 ? null : run.stderr.trim().split('\n')[0] || `git worktree remove exited ${run.exitCode}`, (error: unknown) => formatErrorLine(error))
  if (removed === null) return { kind: 'removed', wasPresent: true }
  const listed = await isWorktreeListed(port.processes, path)
  if (listed.isOk && !listed.value) return { kind: 'removed', wasPresent: false }
  if (listed.isOk) return { kind: 'left', text: `worktree left at ${path} (${removed})` }
  return { kind: 'unknown', text: `worktree may be left at ${path} (${removed}; the worktree list could not be read: ${listed.error})`, check: worktreeCheck }
}

/**
 * Adds a worktree left behind to a gate's outcome: an established change, or an unknown one.
 * @param outcome - The gate's outcome.
 * @param removal - The removal that did not remove it.
 * @returns The outcome naming the worktree, never one that reads as nothing changed.
 */
function withRemoval(outcome: GateOutcome, removal: Exclude<Removal, { kind: 'removed' }>): GateOutcome {
  const effect: GateEffect = outcome.effect.kind === 'unknown' ? outcome.effect : removal.kind === 'unknown' ? { kind: 'unknown', check: removal.check } : { kind: 'changed' }
  return { ...outcome, text: `${outcome.text}\n${removal.text}`, effect }
}
