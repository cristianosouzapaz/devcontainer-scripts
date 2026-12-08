import type { GateChild, GateEnd, MergeGateRecord } from '../../types'
import { coordinatorAddress, bodyLimit } from '../domain/mail'
import { describeUnknown } from '../domain/outcome'
import { describeReadFailure } from '../domain/read-direction'
import { readTextFile } from '../lib/json'
import { fail, formatErrorLine } from '../lib/result'
import { logFailure } from './best-effort'
import type { EnginePort } from './engine-port'
import { claimGate, gateLoad, listGates, readClaim, readGate, writeGate } from './gate-record'
import type { GateOutcomeRecord } from './gate-record'
import { stampHost } from './host'
import { readMailState, sendMail } from './mailbox'
import { leadCiLine, verifyMergeTarget } from './merge-gate'
import type { GateOutcome } from './merge-gate'
import { withRecordLock } from './session-memory'
import { tickMs } from './timing'

/** Whose a gate record is, judged from its owner stamp: this load's, another load's of this process, another process's, or unknown with why. */
export type OwnerJudgement = { kind: 'this load' } | { kind: 'other load'; isStale: boolean } | { kind: 'unstamped'; isStale: boolean } | { kind: 'live' } | { kind: 'ended' } | { kind: 'unknown'; why: string }

/** A settled gate's end and the outcome text its message carries. */
interface Settled { end: GateEnd; text: string }

/** How many heartbeats a gate's owner may miss before another load judges its runner gone: a live load's tick writes one each period. */
const missedBeats = 3
/** What the outcome message says when the outcome is longer than a message carries. */
const cutNote = '\n… (cut to the message limit; plan shows the whole outcome)'
/** What to read when a gate's worktree or log may be left behind. */
const gateCheck = 'plan and git worktree list'

/**
 * Names a gate's children as the coordinator gives them to merge_child.
 * @param children - The children, in stacking order.
 * @returns Each as `<branch>@<tip>`, comma-separated.
 */
export const nameChildren = (children: Pick<GateChild, 'branch' | 'tip'>[]): string => children.map(child => `${child.branch}@${child.tip}`).join(', ')

/**
 * Judges whose a gate record is, from the load token and process stamp it holds, never from the session records: another boot or a
 * gone or reused pid has ended; the same process under another load is a reload, stale once its heartbeat is older than three periods,
 * and so is a record that names no process, judged by its heartbeat alone; another pid namespace on this boot, or a stat that cannot be
 * read, stays unknown.
 * @param port - The engine calls.
 * @param record - The gate.
 * @returns The judgement.
 */
export async function judgeOwner(port: EnginePort, record: MergeGateRecord): Promise<OwnerJudgement> {
  if (record.owner.load === gateLoad.token) return { kind: 'this load' }
  const recorded = record.owner.host
  const isStale = await port.now() - record.beat > missedBeats * tickMs
  // why: a failed /proc read at the start leaves no stamp, and a live owner's tick still beats, so the heartbeat alone decides.
  if (!recorded) return { kind: 'unstamped', isStale }
  const own = await stampHost(port)
  if (!own) return { kind: 'unknown', why: 'this process cannot read its own identity' }
  if (recorded.bootId !== own.bootId) return { kind: 'ended' }
  if (recorded.pidns !== own.pidns) return { kind: 'unknown', why: 'its process runs in another pid namespace on this boot' }
  if (recorded.pid === own.pid && recorded.pidStart === own.pidStart) return { kind: 'other load', isStale }
  const path = `/proc/${recorded.pid}/stat`
  const stat = await readTextFile(port.files, path)
  if (stat.kind === 'absent') return { kind: 'ended' }
  if (stat.kind === 'unreadable') return { kind: 'unknown', why: `${path} cannot be read and is not proven absent` }
  return stat.value.slice(stat.value.lastIndexOf(')') + 2).split(' ')[19] === recorded.pidStart ? { kind: 'live' } : { kind: 'ended' }
}

/**
 * Runs a coordinator tick's work on every merge gate: starts this load's queued gates detached, writes the heartbeat of the ones it
 * runs, settles once a gate no runner holds any more, and sends each owed outcome again; a record of a live process, of a load whose
 * heartbeat is fresh, or of unknown liveness is left alone.
 * @param port - The engine calls of the tick, whose environment outlives any dispatch.
 * @returns Once every record was looked at.
 */
export async function tickMergeGates(port: EnginePort): Promise<void> {
  const gates = await listGates(port).then(listed => listed, (error: unknown) => {
    logFailure(port, 'merge gate listing', fail(formatErrorLine(error)))
    return []
  })
  for (const { read } of gates) {
    if (read.kind !== 'found') continue
    // why: one gate's failed step never stops the others; the claim, the fenced writes and the next tick take it up again.
    try { await tickGate(port, read.value) } catch (error) { logFailure(port, `merge gate of ${read.value.parent}`, fail(formatErrorLine(error))) }
  }
}

/**
 * Runs one tick's step for one gate: sends a finished gate's owed outcome, completes a claimed one, starts or beats one of this load,
 * and settles an orphan.
 * @param port - The engine calls of the tick.
 * @param record - The gate as the tick listed it.
 * @returns Once the step is done.
 */
async function tickGate(port: EnginePort, record: MergeGateRecord): Promise<void> {
  if (record.state === 'delivered') return
  if (record.state === 'finished') return deliverGate(port, record)
  // why: a claim whose record write failed holds the settled outcome; completing it is the only way its record leaves running.
  const claim = await readClaim(port, record)
  if (claim.kind === 'found') return finishGate(port, record, claim.value)
  // why: an unreadable claim may hold the settled outcome, so the gate is never judged over it; plan shows it.
  if (claim.kind === 'unreadable') return logFailure(port, `merge gate claim of ${record.parent}`, fail(describeReadFailure(claim.failure)))
  const owner = await judgeOwner(port, record)
  if (owner.kind === 'this load') {
    if (gateLoad.running.has(record.gateId)) return beat(port, record)
    if (record.state === 'queued') return startGate(port, record)
    if (await port.now() - record.beat > missedBeats * tickMs) return settleOrphan(port, record, 'its runner stopped')
    return
  }
  if (owner.kind === 'ended' || (owner.kind === 'other load' || owner.kind === 'unstamped') && owner.isStale) {
    const reason = owner.kind === 'ended' ? 'its process ended' : owner.kind === 'other load' ? 'a plugin reload' : 'its record names no process and its heartbeat stopped'
    await settleOrphan(port, record, reason)
  }
}

/**
 * Writes the heartbeat of a gate this load runs, on the record as it stands now, so a state the runner wrote meanwhile is kept.
 * @param port - The engine calls.
 * @param record - The gate as the tick listed it.
 * @returns Once written, or at once when the gate is no longer running here.
 */
async function beat(port: EnginePort, record: MergeGateRecord): Promise<void> {
  await withRecordLock(async () => {
    const current = await readGate(port, record.parent)
    if (current.kind !== 'found' || current.value.gateId !== record.gateId || current.value.state !== 'running') return
    await writeGate(port, { ...current.value, beat: await port.now() })
  })
}

/**
 * Starts a queued gate of this load: stamps it running with this load and process, enters it in this load's runs and runs it detached,
 * never awaited, so the tick's other work goes on.
 * @param port - The engine calls of the tick.
 * @param record - The gate as the tick listed it.
 * @returns Once the gate is started, or at once when it is no longer queued.
 */
async function startGate(port: EnginePort, record: MergeGateRecord): Promise<void> {
  const started = await withRecordLock(async () => {
    const current = await readGate(port, record.parent)
    if (current.kind !== 'found' || current.value.gateId !== record.gateId || current.value.state !== 'queued') return null
    const running: MergeGateRecord = { ...current.value, state: 'running', owner: { load: gateLoad.token, host: await stampHost(port) }, beat: await port.now() }
    if (!await writeGate(port, running)) return null
    gateLoad.running.add(running.gateId)
    return running
  })
  if (started) void runGate(port, started)
}

/**
 * Runs a gate to its outcome and settles it, unless this load no longer runs it; a throw settles an unknown outcome.
 * @param port - The engine calls of the tick.
 * @param record - The running gate.
 * @returns Once settled.
 */
async function runGate(port: EnginePort, record: MergeGateRecord): Promise<void> {
  // why: this check stops only the harness's continuations, which resume on the new load's memory; in the engine the claim and the fenced writes do it.
  const load = gateLoad.token
  const settled = await judgeStack(port, record, gateLoad.control.signal)
    .catch((error: unknown): Settled => ({ end: 'unknown', text: describeUnknown('merge_child', formatErrorLine(error), gateCheck) }))
  try {
    if (gateLoad.token === load && gateLoad.running.has(record.gateId)) await settleGate(port, record, settled)
  } catch (error) {
    // why: a settle that failed after its claim is completed from the claim by the next tick, so its failure is only logged here.
    logFailure(port, `merge gate outcome of ${record.parent}`, fail(formatErrorLine(error)))
  } finally {
    if (gateLoad.token === load) gateLoad.running.delete(record.gateId)
  }
}

/**
 * Runs the top gate of a stack and, when it is red, the prefix bisection, and words the outcome with what the coordinator calls next.
 * @param port - The engine calls.
 * @param record - The gate.
 * @param signal - The runner's own signal.
 * @returns The outcome.
 */
async function judgeStack(port: EnginePort, record: MergeGateRecord, signal: AbortSignal): Promise<Settled> {
  const { children, parent, parentTip, root } = record
  const gates: GateOutcome[] = []
  const verify = async (index: number): Promise<GateOutcome> => {
    const child = children[index]!
    const gate = await verifyMergeTarget(port, { target: child.target, base: parentTip, root, origin: child.unit }, signal)
    gates.push(gate)
    return gate
  }
  const all = nameChildren(children)
  const unmoved = `this gate did not move ${parent}; call merge_child again with ${all}.`
  // why: the mod never runs a gate again by itself, so a load that times out on every run would loop; one more call, then the user, bounds it.
  const once = (judged: string): string => `this gate did not move ${parent}; ${judged}, so you may call merge_child again once with ${all}, and a second not-verified outcome goes to the user.`
  // why: a prefix that judged nothing leaves the top's red standing, so only a top that judged nothing judged none of the children's code.
  const recall = (gate: GateOutcome, judged: string): string => gate.kind === 'not verified' && gate.cause !== 'other' ? once(judged) : unmoved
  const top = await verify(children.length - 1)
  if (top.kind === 'pass') return settleGates({ end: 'pass', text: `${leadCiLine(top)}${top.text}\nGate passed on tree ${top.tree}: call merge_child with ${all} to merge.` }, gates)
  // why: only a red names a child; a gate that ended any other way says nothing about the children's trees.
  if (top.kind === 'not verified') return settleGates({ end: 'not verified', text: `${leadCiLine(top)}${top.text}\nNothing was merged: ${recall(top, 'it judged none of the children\'s code')}` }, gates)
  // why: prefixes are tried bottom up, so the first red one names the child that broke the stack; a prefix whose tree a gate already passed is answered from that record without a run.
  const passed: GateOutcome[] = []
  const found: { red: GateOutcome } = { red: top }
  for (const index of children.keys()) {
    if (index === children.length - 1) break
    const gate = await verify(index)
    if (gate.kind === 'pass') {
      passed.push(gate)
      continue
    }
    if (gate.kind === 'not verified') {
      const verdict = gate.cause === 'other' ? 'Bisected: no culprit could be named' : 'No culprit: the prefix judged nothing'
      return settleGates({ end: 'not verified', text: `${leadCiLine(top)}${top.text}\n${leadCiLine(gate)}${gate.text}\n${verdict}; ${recall(gate, 'the bisection judged nothing and the top\'s failure stands')}` }, gates)
    }
    // why: commands stop at the first failure, so a prefix red on another command than the top's is no evidence about the top's failure.
    if (JSON.stringify(gate.argv) !== JSON.stringify(top.argv)) {
      const prefix = nameChildren(children.slice(0, index + 1))
      return settleGates({ end: 'not verified', text: `${leadCiLine(top)}${top.text}\n${leadCiLine(gate)}${gate.text}\n`
        + `No culprit: the prefix ${prefix} failed on another command than the top, so neither failure is evidence about the other; this gate did not move ${parent}: the top's failure stands, so gate the children one at a time, each with its own merge_child call, to find the culprit.` }, gates)
    }
    found.red = gate
    break
  }
  const red = passed.length
  const culprit = children[red]!.branch
  const failure = found.red === top ? top.text : `${leadCiLine(found.red)}${found.red.text}`
  const blame = `${leadCiLine(top)}${failure}\n${children.length > 1 ? `Bisected: Verify ${red ? 'passed with the children before' : 'failed with only'} ${culprit}${red ? ' and failed once it was added' : ''}. ` : ''}`
  const resend = `Send this to ${culprit}'s unit: bring the tip in with merge_parent, fix, and Verify again.`
  const rest = children.slice(red + 1)
  const retry = rest.length ? ` ${nameChildren(rest)} ${rest.length > 1 ? 'were' : 'was'} not merged: call merge_child for ${rest.length > 1 ? 'them' : 'it'} again.` : ''
  if (red === 0) return settleGates({ end: 'red', text: `${blame}Nothing was merged: this gate did not move ${parent}. ${resend}${retry}` }, gates)
  const prefix = nameChildren(children.slice(0, red))
  return settleGates({ end: 'red', text: `${blame}${passed.at(-1)!.text}\nGate passed on the green prefix: call merge_child with ${prefix} to merge it. ${culprit} was not merged. ${resend}${retry}` }, gates)
}

/**
 * Adds to an outcome what its gates left: each failed evidence write, and what to check when a gate cannot establish its change, which
 * makes the outcome unknown.
 * @param settled - The outcome as the stack worded it.
 * @param gates - Every gate the runner ran.
 * @returns The outcome with those lines.
 */
function settleGates(settled: Settled, gates: GateOutcome[]): Settled {
  const unwritten = gates.flatMap(gate => gate.kind !== 'not verified' && gate.evidence && !gate.evidence.isOk
    ? [`\nThe gate evidence of tree ${gate.tree} was not written (${gate.evidence.error}), so a later merge_child verifies that tree again.`] : [])
  const uncertain = [...new Set(gates.flatMap(gate => gate.effect.kind === 'unknown' ? [gate.effect.check] : []))]
  const check = uncertain.length ? `\nWhat the gate left is unknown: check ${uncertain.join(' and ')}.` : ''
  // why: a gate that cannot establish what it left did not finish, whatever its commands said.
  return { end: uncertain.length ? 'unknown' : settled.end, text: `${settled.text}${unwritten.join('')}${check}` }
}

/**
 * Settles a gate no runner finished, with the reason judged from its owner stamp.
 * @param port - The engine calls.
 * @param record - The gate.
 * @param reason - Why it did not finish.
 * @returns Once settled, or at once when another writer settled it.
 */
async function settleOrphan(port: EnginePort, record: MergeGateRecord, reason: string): Promise<void> {
  await settleGate(port, record, { end: 'orphaned', text: `The gate for ${record.parent} did not finish (${reason}); nothing was merged and no ref moved; `
    + `call merge_child again with ${nameChildren(record.children)}, and a gate pass already recorded counts.` })
}

/**
 * Settles a gate once: claims it, writes its outcome addressed to this coordinator's own mailbox, then sends it.
 * @param port - The engine calls.
 * @param record - The gate.
 * @param settled - Its outcome.
 * @returns Once sent, or once the send is owed; at once when another writer claimed the gate or its record is gone.
 */
async function settleGate(port: EnginePort, record: MergeGateRecord, settled: Settled): Promise<void> {
  const outcome: GateOutcomeRecord = { ...settled, to: coordinatorAddress(await port.readSessionId()) }
  if (await withRecordLock(() => claimGate(port, record, outcome))) await finishGate(port, record, outcome)
}

/**
 * Writes a claimed gate's outcome into its record, once, while the record still carries the gate and is pending, then sends it.
 * @param port - The engine calls.
 * @param record - The gate.
 * @param outcome - The outcome its claim keeps.
 * @returns Once sent or owed; at once when the record no longer carries the pending gate.
 */
async function finishGate(port: EnginePort, record: MergeGateRecord, outcome: GateOutcomeRecord): Promise<void> {
  const finished = await withRecordLock(async () => {
    const current = await readGate(port, record.parent)
    if (current.kind !== 'found' || current.value.gateId !== record.gateId || current.value.state === 'finished' || current.value.state === 'delivered') return null
    const next: MergeGateRecord = { ...current.value, state: 'finished', outcome }
    return await writeGate(port, next) ? next : null
  })
  if (finished) await deliverGate(port, finished)
}

/**
 * Sends a finished gate's outcome to the mailbox it names, under the message id the record keeps, then marks it delivered; a message
 * already in that mailbox is never sent again, and a send whose outcome is not established stays owed with its error for plan.
 * @param port - The engine calls.
 * @param record - The finished gate.
 * @returns Once delivered or owed.
 */
async function deliverGate(port: EnginePort, record: MergeGateRecord): Promise<void> {
  const outcome = record.outcome
  if (!outcome) return
  // why: a call may consume the outcome meanwhile and answer it itself, so the send asks, under the lock it writes under, whether the record still owes it.
  const isOwed = async (): Promise<boolean> => {
    const current = await readGate(port, record.parent)
    return current.kind === 'found' && current.value.gateId === record.gateId && current.value.state === 'finished'
  }
  const state = await readMailState(port, outcome.to, record.mailId)
  const sent = state === 'unknown' ? { isOk: false as const, error: `${outcome.to}'s mailbox could not be read` }
    : state === 'none' ? await sendMail(port, { kind: 'inform', to: outcome.to, from: outcome.to, issue: record.issue, author: 'mod', id: record.mailId, body: clipOutcome(outcome.text), isOwed })
      : { isOk: true as const }
  await withRecordLock(async () => {
    const current = await readGate(port, record.parent)
    if (current.kind !== 'found' || current.value.gateId !== record.gateId || current.value.state !== 'finished') return
    const delivered: MergeGateRecord = { ...current.value, state: 'delivered' }
    delete delivered.sendError
    await writeGate(port, sent.isOk ? delivered : { ...current.value, sendError: sent.error })
  })
}

/**
 * Cuts an outcome to the message limit, saying where the whole outcome is.
 * @param text - The outcome.
 * @returns The text a message carries.
 */
function clipOutcome(text: string): string {
  return text.length <= bodyLimit ? text : `${text.slice(0, bodyLimit - cutNote.length)}${cutNote}`
}

/**
 * Words every merge gate for plan: a pending one with whose it is, a finished one with its outcome and whether its message is owed and
 * why, and a record that cannot be read with its path; one of unknown liveness names the record the user alone may remove.
 * @param port - The engine calls.
 * @returns The section, empty when no gate is recorded.
 */
export async function describeGates(port: EnginePort): Promise<string> {
  const gates = await listGates(port).catch((error: unknown) => formatErrorLine(error))
  if (typeof gates === 'string') return `Merge gates: unreadable (${gates})`
  if (!gates.length) return ''
  const lines = await Promise.all(gates.map(async ({ path, read }) => {
    if (read.kind !== 'found') return `- ${path}: ${read.kind === 'absent' ? 'gone' : `unreadable (${read.failure.error})`}`
    const record = read.value
    const head = `- ${record.parent}: ${nameChildren(record.children)}, tree ${record.children.at(-1)!.tree.slice(0, 12)}, started ${new Date(record.startedAt).toISOString()}`
    if (record.state === 'finished' || record.state === 'delivered') {
      const sent = record.state === 'delivered' ? 'its message was delivered' : `its message is owed${record.sendError ? ` (${record.sendError})` : ''}`
      return `${head} · finished (${record.outcome?.end ?? 'unknown'}), ${sent}; the next merge_child on ${record.parent} answers it:\n  ${(record.outcome?.text ?? '').replaceAll('\n', '\n  ')}`
    }
    return `${head} · ${record.state}, ${await describeOwner(port, record, path)}`
  }))
  return ['Merge gates:', ...lines].join('\n')
}

/**
 * Words a pending gate whose claim already exists: settled with its outcome, its record write left to the next tick, or a claim that
 * cannot be read.
 * @param port - The engine calls.
 * @param record - The pending gate.
 * @returns The words, or null while no writer claimed the gate.
 */
export async function describeClaim(port: EnginePort, record: MergeGateRecord): Promise<string | null> {
  const claim = await readClaim(port, record)
  if (claim.kind === 'absent') return null
  if (claim.kind === 'unreadable') return `claimed; the claim is unreadable (${describeReadFailure(claim.failure)}), so the tick leaves the gate as it is`
  return `settled (${claim.value.text.split('\n')[0]}); its record write completes at the next tick`
}

/**
 * Words whose a pending gate is, as the tick judges it.
 * @param port - The engine calls.
 * @param record - The pending gate.
 * @param path - Its record's path.
 * @returns The owner's words.
 */
async function describeOwner(port: EnginePort, record: MergeGateRecord, path: string): Promise<string> {
  const claimed = await describeClaim(port, record)
  if (claimed) return claimed
  const owner = await judgeOwner(port, record)
  if (owner.kind === 'this load') return gateLoad.running.has(record.gateId) || record.state === 'queued' ? 'run by this session' : 'its runner stopped; settled once its heartbeat is stale'
  if (owner.kind === 'other load') return owner.isStale ? 'orphaned (a plugin reload); the next tick settles it' : 'running (another load)'
  if (owner.kind === 'unstamped') return owner.isStale ? 'orphaned (its record names no process and its heartbeat stopped); the next tick settles it' : 'run by a process its record does not name; settled once its heartbeat is stale'
  if (owner.kind === 'ended') return 'orphaned (its process ended); the next tick settles it'
  if (owner.kind === 'live') return `run by session ${record.session}`
  return `liveness unknown (${owner.why}); only the user may remove ${path}, once they know the process that owns it has ended`
}
