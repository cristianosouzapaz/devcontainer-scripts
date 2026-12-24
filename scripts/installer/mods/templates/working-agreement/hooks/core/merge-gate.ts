import type { GateRunCommand, Identity, VerifyRecord } from '../../types'
import { isWorktreeListed, readGitOutput, runGit } from '../lib/git'
import { fail, formatErrorLine, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'
import { refreshQueueView, runQueuedCommands } from './queued-run'
import type { QueuedEnd } from './queued-run'
import { logFailure } from './best-effort'
import { planReuse } from './gate-reuse'
import type { ReusePlan } from './gate-reuse'
import { readCommonDir } from './record-paths'
import { describeReadFailure } from '../domain/read-direction'
import { readWorkingTree } from './repository'
import { describeTail, maxStartFact } from './run-command'
import type { StartFact } from './run-command'
import { minuteMs } from './timing'
import { describeSlotLoad } from './verify-slots'
import { prepareRunLog } from './tool-run'
import { composeApprovalCommand, readVerifyEvidence, writeVerifyEvidence } from './verify'
import { isVerifyApproved, readVerifyConfig, selectVerify } from './verify-config'
import { waitCiIdle, withVerifyTurn } from './verify-queue'
import { describeHoldNotes, withHostLock } from './host-lock'
import { hostLockPath } from './record-paths'
import type { HostLockOutcome } from './host-lock'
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
  /** Runs every selected command whatever an earlier one ended with, as the top of a stack does; a bisection prefix stops at its first red. */
  isFailSlow?: boolean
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
  /** Each command the gate answered, run or reused; absent when it ran none. */
  commands?: GateRunCommand[]
}

/** A tree whose commands passed, now or in a recorded gate run, named by its short id; a recorded pass wrote no evidence. */
interface GatePass extends GateFacts { kind: 'pass'; tree: string; evidence: Result<void> | null }

/**
 * A tree, named by its short id, whose commands ran on it exactly, unchanged and under the held lock, where at least one exited with a code
 * it chose other than 75; it keeps the argv of the first such command in config order, which a bisection compares.
 */
interface GateRed extends GateFacts { kind: 'red'; tree: string; evidence: Result<void>; argv: string[] }

/** Any other end of a gate: nothing about the tree is established, so it names no child; its cause says why. */
interface GateNotVerified extends GateFacts { kind: 'not verified'; cause: NotVerifiedCause }

/**
 * Why a gate judged nothing: a command exited 75, whose last lines name its cause (`timeouts` keeps the name it had when that was the
 * only cause); a command hit the gate's deadline; or any other end, such as a signal, a lost lock or a refusal.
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

/** A gate command that ran to its end or its deadline, with its outcome. */
type RanCommand = Extract<QueuedEnd, { kind: 'ran' }>['commands'][number]

/** What wording an unjudged command needs: the tree's short id, the gate's timeout and its log. */
interface UnjudgedContext { short: string; minutes: number; log: string }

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
/** EX_TEMPFAIL: a gate command exits it when it judged no tree, as a runner does for a timeout in both runs or a flaky test. */
const tempFail = 75

/**
 * Verifies the exact tree a parent branch would move to, through the repository's Verify queue, in a temporary detached worktree
 * removed afterwards while this gate still holds the lock; a gate-stage pass already recorded on that tree, config and selection counts
 * without a new run, and a selected command green in a gate record on a tree the top builds on is reused when nothing its rules match
 * changed since (see planReuse). The top runs every other command whatever an earlier one ended with; a bisection prefix stops at its
 * first red. Only a command that ran on the exact tree, read back unchanged under the held lock, and exited with a code it chose other
 * than 75 makes a red, and the outcome names every red in config order; with none, a signal, an exit of 75 or the gate's deadline is
 * not verified. Each command that ended by its own exit code is recorded on its own, so a later gate can reuse it.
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
  const plan = await planReuse(port, { target: gate.target, base: gate.base, tree, loaded, commands: selection.commands })
    .catch((error: unknown): ReusePlan => {
      logFailure(port, `gate reuse of tree ${short}`, fail(formatErrorLine(error)))
      return { run: selection.commands, reused: [] }
    })
  const reused: GateRunCommand[] = plan.reused.map(each => ({ argv: each.argv, outcome: 'pass', reused: true, tail: '', log: '' }))
  const reusedText = plan.reused.map(reused => `\n${JSON.stringify(reused.argv)} reused: green on tree ${reused.tree.slice(0, 12)} (Verify ${reused.runId})`).join('')
  const record = { tree, base: gate.base, configBlob: loaded.blob, runId, stage: 'gate' } as const
  if (!plan.run.length && plan.reused.length) {
    const evidence = await writeRecords(port, [{ ...record, commands: selection.commands, outcome: { kind: 'pass' }, at: await port.now(), reused: plan.reused }], gate.origin)
    return { kind: 'pass', text: `Verify ${runId} passed on tree ${short} with every command reused, so nothing ran. Selection: ${selection.description}${reusedText}`, ci: null,
      start: 'none', effect: { kind: 'none' }, tree: short, evidence, commands: reused }
  }
  const minutes = loaded.config.timeoutMinutes
  const queueDeadline = await port.now() + minutes * minuteMs
  const onMove = () => refreshQueueView(port)
  // why: one fixed path per parent; the queue lock serializes gating runs, and a worktree a crash left behind is removed first.
  const path = `${gate.root}.verify`
  // why: one gate call holds at most one Verify turn, so its run and its cleanup share one state.
  const state: HeldState = { isAdded: false, start: 'none', startBefore: 'none', killError: null, isCleared: false, ci: null }
  const run = async (turn: VerifyTurn): Promise<GateOutcome> => {
    const labels = loaded.config.waitForCiLabels
    // why: a gate runs on the tick's port, which has no hook budget, so its CI wait never ends at the budget's floor.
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
    const ended = await runQueuedCommands(port, { sid, commands: plan.run, cwd: path, tree, log, deadline, minutes, signal, turn, facts, isFailSlow: gate.isFailSlow })
    if (ended.kind === 'cancelled') return end(state.start === 'started' ? `Verify of the merged tree cancelled while its commands ran, so nothing counts; log: ${log}` : state.start === 'unknown' ? cancelledAtStart : cancelled)
    if (ended.kind === 'lock lost') return end(state.start === 'started' ? `${lockLost}; log: ${log}` : state.start === 'unknown' ? lockLostAtStart : lockLostBefore)
    const ran = ended.commands
    const commands = [...reused, ...ran.map(command => ({ argv: command.argv, outcome: command.execution.status, reused: false, tail: command.execution.tail, log }))]
    const reds = ran.filter(command => command.outcome.kind !== 'pass' && !isUnjudged(command))
    const unjudged = ran.find(isUnjudged)
    const after = await readWorkingTree(port, path)
    const broken = !after.isOk ? `the tree at ${path} could not be read (${after.error}); nothing counts; log: ${log}`
      : after.value !== tree ? `the Verify commands changed tree ${short}, so nothing counts; log: ${log}` : turn.lost.aborted ? `${lockLost}; log: ${log}` : null
    const at = await port.now()
    // why: each command that ended by its own exit code other than 75 is its own gate record, so a later gate reuses a green one; an unjudged end records nothing.
    const judged = ran.filter(command => !isUnjudged(command)).map(command => ({ ...record, commands: [command.argv], outcome: command.outcome, at }))
    // why: only an exit code the command chose, other than 75, judges the tree; a signal from outside, the gate's own deadline and an exit of 75 judge nothing, since a gate red names a culprit and bisects, so a verdict it cannot attribute must neither move nor block a parent.
    if (!reds.length && unjudged) {
      if (!broken) logFailure(port, `gate evidence of tree ${short}`, await writeRecords(port, judged, gate.origin))
      const [text, cause] = describeUnjudged(unjudged, { short, minutes, log })
      return { ...end(`${text}${reusedText}`, cause), commands }
    }
    if (broken) return { ...end(broken), commands }
    const whole: VerifyRecord = { ...record, commands: selection.commands, outcome: reds[0]?.outcome ?? { kind: 'pass' }, at, ...plan.reused.length ? { reused: plan.reused } : {} }
    const evidence = await writeRecords(port, [whole], gate.origin)
    // why: only the whole record answers the recall, so a per-command record that fails to land costs a later reuse, never this gate's verdict.
    logFailure(port, `gate evidence of tree ${short}`, await writeRecords(port, judged, gate.origin))
    // why: a fail-slow top stops early only at the deadline, so every command after the last one it ran was never started and judged nothing.
    const notRun = gate.isFailSlow ? plan.run.slice(ran.length).map(argv => `\n${JSON.stringify(argv)} not run: gate deadline passed`).join('') : ''
    // why: a command beside a red that judged nothing wrote no record, so it is named rather than left to read as green.
    const notJudged = ran.filter(isUnjudged).map(command => `\n${JSON.stringify(command.argv)} not judged: ${command.execution.status}`).join('')
    const failed = reds.map(red => `Verify failed on tree ${short}: ${JSON.stringify(red.argv)}, ${red.execution.status}, ${red.execution.duration}.\n${describeTail(red.execution.tail, log)}`).join('\n') + notJudged + notRun
    // why: a red ran its commands and wrote their log, so naming its culprit is a stop, never a refusal; a pass moves the parent, which is its own answer.
    return reds[0] ? { kind: 'red', text: `${failed}\nSelection: ${selection.description}${reusedText}`, ci, start: 'started', effect: { kind: 'changed' }, tree: short, evidence, argv: reds[0].argv, commands }
      : { kind: 'pass', text: `Verify ${runId} passed on tree ${short}; log: ${log}. Selection: ${selection.description}${reusedText}`, ci, start: state.start, effect: { kind: 'none' }, tree: short, evidence, commands }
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
  // why: the gate's worktree path is fixed per parent and a retained holder of a reloaded session may still use it, so two gates of one parent never run together; the parent's lock comes first, so a gate waiting for its parent holds no Verify slot. It runs the gate's kill group too, so a gate whose command group may still run keeps its parent's lock, retained as its Verify slot is.
  const parentHold = await withHostLock(port, hostLockPath(common, `gate-${encodeURIComponent(gate.root)}`), `${sid}/${await port.now()} merge gate`,
    () => withVerifyTurn(port, common, sid, held, { call: 'merge gate', deadline: queueDeadline, signal, onMove, log }), { signal, deadline: queueDeadline, killGroup: `${log}.pgid` })
  const hold: HostLockOutcome<GateOutcome> = parentHold.kind === 'done' ? parentHold.value : parentHold
  const outcome = hold.kind === 'done' ? hold.value
    : hold.kind === 'failed' ? refuse(`Verify of the merged tree could not queue: ${hold.error}`)
      : refuse(hold.kind === 'cancelled' ? 'Verify of the merged tree cancelled in the queue' : `Verify of the merged tree timed out after ${minutes} min in the queue`)
  // why: both holds run the gate's kill group, so a group neither could stop is reported by each; it is named once.
  const notes = [...new Set(`${describeHoldNotes(hold)}${parentHold.kind === 'done' ? describeHoldNotes(parentHold) : ''}`.split('\n'))].join('\n')
  return notes ? { ...outcome, text: `${outcome.text}${notes}` } : outcome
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

/**
 * Tells a gate command whose end judges nothing about the tree: ended by a signal or with no exit code, at the gate's deadline, or with 75.
 * @param command - The command as it ran.
 * @returns Whether it judged nothing.
 */
function isUnjudged(command: RanCommand): boolean {
  const { run } = command.execution
  return (run.kind === 'ended' && (run.signal !== null || run.code === null)) || command.outcome.kind === 'timeout' || (command.outcome.kind === 'fail' && command.outcome.code === tempFail)
}

/**
 * Words the first command whose end judged nothing, with why the gate is not verified.
 * @param command - The command.
 * @param context - The tree's short id, the gate's timeout and its log.
 * @returns The text and the cause.
 */
function describeUnjudged(command: RanCommand, context: UnjudgedContext): [string, NotVerifiedCause] {
  const { short, minutes, log } = context
  const argv = JSON.stringify(command.argv)
  const { run } = command.execution
  if (run.start === 'unspawned') return [`Verify of tree ${short} not verified: ${argv} not run: gate deadline passed, so nothing about the tree is judged; log: ${log}. ${describeSlotLoad()}`, 'deadline']
  if (run.kind === 'ended' && (run.signal !== null || run.code === null)) return [`Verify of tree ${short} stopped: ${argv} ended by ${command.execution.status}, so nothing counts; log: ${log}`, 'other']
  if (command.outcome.kind === 'timeout') return [`Verify of tree ${short} not verified: ${argv} hit the gate deadline after ${minutes} min, so nothing about the tree is judged; log: ${log}. ${describeSlotLoad()}`, 'deadline']
  return [`Verify of tree ${short} not verified: ${argv} exited 75; its last lines say why, so nothing about the tree is judged.\n${describeTail(command.execution.tail, log)}`, 'timeouts']
}

/**
 * Writes gate records one after another, so two records on one key never race.
 * @param port - The engine calls.
 * @param records - The records.
 * @param origin - The child unit they ran for.
 * @returns Ok, or the first write's failure.
 */
async function writeRecords(port: EnginePort, records: VerifyRecord[], origin: Identity): Promise<Result<void>> {
  for (const record of records) {
    const written = await writeVerifyEvidence(port, record, origin).then(() => succeed(undefined), (error: unknown) => fail(formatErrorLine(error)))
    if (!written.isOk) return written
  }
  return succeed(undefined)
}
