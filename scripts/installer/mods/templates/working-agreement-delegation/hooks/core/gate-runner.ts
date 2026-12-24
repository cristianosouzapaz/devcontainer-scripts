import type { GateChild, GateEnd, GateOutcomePart, GateRunSettled, MergeGateRecord } from '../../types'
import { coordinatorAddress, bodyLimit } from '../domain/mail'
import { describeNotLive } from '../domain/messages'
import { describeReadFailure } from '../domain/read-direction'
import { fail, formatErrorLine } from '../lib/result'
import { logFailure } from './best-effort'
import type { EnginePort } from './engine-port'
import { claimGate, listGates, readClaim, readGate, writeGate } from './gate-record'
import type { GateOutcomeRecord } from './gate-record'
import { readMailState, sendMail } from './mailbox'
import { withLayerLock } from './delegation-memory'

/** A settled gate's end and its outcome text, in parts. */
interface Settled { end: GateEnd; parts: GateOutcomePart[] }

/** What judging a stack's outcomes so far gives: the child index whose prefix runs next, or the stack's outcome. */
type StackStep = { kind: 'run'; index: number } | { kind: 'settled'; settled: Settled }

/** What the outcome message says when the outcome is longer than a message carries. */
const cutNote = '\n… (cut to the message limit; plan shows the whole outcome)'

/**
 * Names a gate's children as the coordinator gives them to merge_child.
 * @param children - The children, in stacking order.
 * @returns Each as `<branch>@<tip>`, comma-separated.
 */
export const nameChildren = (children: Pick<GateChild, 'branch' | 'tip'>[]): string => children.map(child => `${child.branch}@${child.tip}`).join(', ')

/**
 * Keeps a request to call merge_child with the branches it asks for.
 * @param children - The children it asks to merge.
 * @param request - The request, as the outcome's text words it.
 * @returns The part.
 */
const ask = (children: GateChild[], request: string): GateOutcomePart => ({ request, branches: children.map(child => child.branch) })

/**
 * Joins an outcome's parts to its text, without the requests already done.
 * @param parts - The parts.
 * @param merged - The branches reported merged; a request that asks for these alone is left out.
 * @returns The text.
 */
export const joinOutcome = (parts: GateOutcomePart[], merged: string[] = []): string =>
  parts.map(part => typeof part === 'string' ? part : part.branches.every(branch => merged.includes(branch)) ? '' : part.request).join('')

/**
 * Names the child whose merge commit a gate step verifies: the top first, then the prefixes bottom up.
 * @param record - The gate.
 * @param step - The step.
 * @returns The child's index.
 */
const indexOf = (record: MergeGateRecord, step: number): number => step === 0 ? record.children.length - 1 : step - 1

/**
 * Words what a run's CI wait could not establish, as an answer leads with it.
 * @param run - The settled run.
 * @returns The line ending with a newline, or empty when there is nothing to say.
 */
const leadCi = (run: GateRunSettled): string => run.ci ? `${run.ci}.\n` : ''

/**
 * Runs a coordinator tick's work on every merge gate: sends each owed outcome again, completes a claimed gate, and moves each pending
 * gate one step: enqueues its next run through the core, waits while the run is pending, or appends its settled outcome and judges the stack.
 * @param port - The engine calls of the tick.
 * @returns Once every record was looked at.
 */
export async function tickMergeGates(port: EnginePort): Promise<void> {
  const gates = await listGates(port).then(listed => listed, (error: unknown) => {
    logFailure(port, 'merge gate listing', fail(formatErrorLine(error)))
    return []
  })
  for (const { read } of gates) {
    if (read.kind !== 'found') continue
    // why: one gate's failed step never stops the others; the claim, the compare-and-set and the next tick take it up again.
    try { await tickGate(port, read.value) } catch (error) { logFailure(port, `merge gate of ${read.value.parent}`, fail(formatErrorLine(error))) }
  }
}

/**
 * Runs one tick's step for one gate.
 * @param port - The engine calls of the tick.
 * @param record - The gate as the tick listed it.
 * @returns Once the step is done.
 */
async function tickGate(port: EnginePort, record: MergeGateRecord): Promise<void> {
  if (record.state === 'delivered') return
  if (record.state === 'finished') return deliverGate(port, record)
  // why: a claim whose record write failed holds the settled outcome; completing it is the only way its record leaves pending.
  const claim = await readClaim(port, record)
  if (claim.kind === 'found') return finishGate(port, record, claim.value)
  // why: an unreadable claim may hold the settled outcome, so the gate is never judged over it; plan shows it.
  if (claim.kind === 'unreadable') return logFailure(port, `merge gate claim of ${record.parent}`, fail(describeReadFailure(claim.failure)))
  if (record.runId === null) return enqueueStep(port, record)
  const run = await port.readGateRun(record.runId)
  if (run.kind === 'pending') return
  if (run.kind === 'unreadable') return logFailure(port, `merge gate run ${record.runId} of ${record.parent}`, fail(run.why))
  if (run.kind === 'absent') return settleOrphan(port, record, 'its outcome record is gone')
  const outcomes = [...record.outcomes, run.run]
  const next = judgeStack(record, outcomes)
  if (next.kind === 'settled') return settleGate(port, record, next.settled)
  const advanced = await advance(port, record, { step: record.step + 1, runId: null, outcomes, enqueueUnknown: undefined })
  if (advanced) await enqueueStep(port, advanced)
}

/**
 * Writes a gate's next step by a compare-and-set on its step, so of two ticks that read the same step only one moves it.
 * @param port - The engine calls.
 * @param record - The gate as the tick read it.
 * @param change - The step, its run, the outcomes so far and why its enqueue is unknown, if it is.
 * @returns The gate as written, or null when another writer moved it.
 */
async function advance(port: EnginePort, record: MergeGateRecord, change: Pick<MergeGateRecord, 'step' | 'runId' | 'outcomes' | 'enqueueUnknown'>): Promise<MergeGateRecord | null> {
  return withLayerLock(async () => {
    const current = await readGate(port, record.parent)
    if (current.kind !== 'found' || current.value.gateId !== record.gateId || current.value.step !== record.step || current.value.state !== 'queued') return null
    const next: MergeGateRecord = { ...current.value, ...change }
    return await writeGate(port, next) ? next : null
  })
}

/**
 * Enqueues a gate step's run through the core and records its run id; the key is the step's, so a tick that crashed between the enqueue
 * and the write gets the same run again.
 * @param port - The engine calls.
 * @param record - The gate, its step's run not yet recorded.
 * @returns Once recorded, once a refused enqueue was appended as the step's outcome, or once why it is unknown whether it was enqueued is kept.
 */
async function enqueueStep(port: EnginePort, record: MergeGateRecord): Promise<void> {
  const index = indexOf(record, record.step)
  const child = record.children[index]!
  const enqueued = await port.enqueueGateRun({ key: `${record.gateId}:${record.step}`, target: child.target, base: record.parentTip, root: record.root, origin: child.unit,
    isFailSlow: index === record.children.length - 1 })
  if (enqueued.kind === 'enqueued') {
    await advance(port, record, { step: record.step, runId: enqueued.runId, outcomes: record.outcomes, enqueueUnknown: undefined })
    return
  }
  // why: the run may have been enqueued, so the step keeps no run id and the next tick asks for the same key, which answers the same run.
  if (enqueued.kind === 'unknown') {
    logFailure(port, `merge gate enqueue of ${record.parent}`, fail(`the run may have been enqueued (${enqueued.why}); the next tick asks again`))
    if (record.enqueueUnknown !== enqueued.why) await advance(port, record, { step: record.step, runId: null, outcomes: record.outcomes, enqueueUnknown: enqueued.why })
    return
  }
  const refused: GateRunSettled = { end: { kind: 'refused', why: enqueued.why }, effect: { kind: 'none' }, evidenceUnwritten: [], commands: [], ci: null, slot: null, start: 'none',
    text: `the gate run could not be enqueued: ${enqueued.why}` }
  const next = judgeStack(record, [...record.outcomes, refused])
  if (next.kind === 'settled') return settleGate(port, record, next.settled)
  const advanced = await advance(port, record, { step: record.step + 1, runId: null, outcomes: [...record.outcomes, refused], enqueueUnknown: undefined })
  if (advanced) await enqueueStep(port, advanced)
}

/**
 * Judges a stack from the outcomes of its steps so far: the top, then on a red the prefixes bottom up, and words the outcome with what
 * the coordinator calls next; a step whose run did not finish settles the stack "did not finish".
 * @param record - The gate.
 * @param outcomes - Each step's settled run, the top's first.
 * @returns The next prefix to run, or the stack's outcome.
 */
function judgeStack(record: MergeGateRecord, outcomes: GateRunSettled[]): StackStep {
  const { children, parent } = record
  const settled = (value: Settled): StackStep => ({ kind: 'settled', settled: settleGates(value, outcomes) })
  const lost = outcomes.find(run => run.end.kind === 'did-not-finish')
  if (lost?.end.kind === 'did-not-finish') return { kind: 'settled', settled: describeOrphan(record, lost.end.reason) }
  const all = nameChildren(children)
  const unmoved = [`this gate did not move ${parent}`, ask(children, `; call merge_child again with ${all}`), '.']
  // why: the mod never runs a gate again by itself, so a load that times out on every run would loop; one more call, then the user, bounds it.
  const once = (judged: string): GateOutcomePart[] => [`this gate did not move ${parent}; ${judged}`,
    ask(children, `, so you may call merge_child again once with ${all}, and a second not-verified outcome goes to the user`), '.']
  // why: a prefix that judged nothing leaves the top's red standing, so only a top that judged nothing judged none of the children's code.
  const recall = (run: GateRunSettled, judged: string): GateOutcomePart[] => run.end.kind === 'not-verified' && run.end.cause !== 'other' ? once(judged) : unmoved
  const top = outcomes[0]!
  if (top.end.kind === 'pass') return settled({ end: 'pass', parts: [`${leadCi(top)}${top.text}\nGate passed on tree ${children.at(-1)!.tree.slice(0, 12)}`, ask(children, `: call merge_child with ${all} to merge`), '.'] })
  // why: only a red names a child; a gate that ended any other way says nothing about the children's trees.
  if (top.end.kind !== 'red') return settled({ end: 'not verified', parts: [`${leadCi(top)}${top.text}\nNothing was merged: `, ...recall(top, 'it judged none of the children\'s code')] })
  const topArgv = top.end.redArgv
  // why: prefixes are tried bottom up, so the first red one names the child that broke the stack; a prefix whose tree a gate already passed is answered from that record without a run.
  const passed: GateRunSettled[] = []
  const found: { red: GateRunSettled } = { red: top }
  for (const index of children.keys()) {
    if (index === children.length - 1) break
    const gate = outcomes[index + 1]
    if (!gate) return { kind: 'run', index }
    if (gate.end.kind === 'pass') {
      passed.push(gate)
      continue
    }
    if (gate.end.kind !== 'red') {
      const verdict = gate.end.kind === 'not-verified' && gate.end.cause !== 'other' ? 'No culprit: the prefix judged nothing' : 'Bisected: no culprit could be named'
      return settled({ end: 'not verified', parts: [`${leadCi(top)}${top.text}\n${leadCi(gate)}${gate.text}\n${verdict}; `, ...recall(gate, 'the bisection judged nothing and the top\'s failure stands')] })
    }
    // why: a prefix stops at its first red and the top names its first red in config order, so a prefix red on another command than that is no evidence about the top's failure.
    if (JSON.stringify(gate.end.redArgv) !== JSON.stringify(topArgv)) {
      const prefix = nameChildren(children.slice(0, index + 1))
      return settled({ end: 'not verified', parts: [`${leadCi(top)}${top.text}\n${leadCi(gate)}${gate.text}\n`
        + `No culprit: the prefix ${prefix} failed on another command than the top, so neither failure is evidence about the other; this gate did not move ${parent}: the top's failure stands`,
      ask(children, ', so gate the children one at a time, each with its own merge_child call, to find the culprit'), '.'] })
    }
    found.red = gate
    break
  }
  const red = passed.length
  const culprit = children[red]!.branch
  const failure = found.red === top ? top.text : `${leadCi(found.red)}${found.red.text}`
  const blame = `${leadCi(top)}${failure}\n${children.length > 1 ? `Bisected: Verify ${red ? 'passed with the children before' : 'failed with only'} ${culprit}${red ? ' and failed once it was added' : ''}. ` : ''}`
  const resend = `Send this to ${culprit}'s unit: bring the tip in with merge_parent, fix, and Verify again.`
  const rest = children.slice(red + 1)
  const retry = rest.length ? [ask(rest, ` ${nameChildren(rest)} ${rest.length > 1 ? 'were' : 'was'} not merged: call merge_child for ${rest.length > 1 ? 'them' : 'it'} again.`)] : []
  if (red === 0) return settled({ end: 'red', parts: [`${blame}Nothing was merged: this gate did not move ${parent}. ${resend}`, ...retry] })
  const prefix = children.slice(0, red)
  return settled({ end: 'red', parts: [`${blame}${passed.at(-1)!.text}\nGate passed on the green prefix`, ask(prefix, `: call merge_child with ${nameChildren(prefix)} to merge it`),
    `. ${culprit} was not merged. ${resend}`, ...retry] })
}

/**
 * Adds to an outcome what its runs left: each failed evidence write, and what to check when a run cannot establish its change, which
 * makes the outcome unknown.
 * @param settled - The outcome as the stack worded it.
 * @param outcomes - Every run of the stack.
 * @returns The outcome with those lines.
 */
function settleGates(settled: Settled, outcomes: GateRunSettled[]): Settled {
  const unwritten = outcomes.flatMap(run => run.evidenceUnwritten.map(({ tree, error }) => `\nThe gate evidence of tree ${tree} was not written (${error}), so a later merge_child verifies that tree again.`))
  const uncertain = [...new Set(outcomes.flatMap(run => run.effect.kind === 'unknown' ? [run.effect.check] : []))]
  const check = uncertain.length ? `\nWhat the gate left is unknown: check ${uncertain.join(' and ')}.` : ''
  // why: a gate that cannot establish what it left did not finish, whatever its commands said.
  return { end: uncertain.length ? 'unknown' : settled.end, parts: [...settled.parts, ...unwritten, check] }
}

/**
 * Words the outcome of a gate whose run did not finish.
 * @param record - The gate.
 * @param reason - Why.
 * @returns The outcome.
 */
function describeOrphan(record: MergeGateRecord, reason: string): Settled {
  return { end: 'orphaned', parts: [`The gate for ${record.parent} did not finish (${reason}); nothing was merged and no ref moved`,
    ask(record.children, `; call merge_child again with ${nameChildren(record.children)}, and a gate pass already recorded counts`), '.'] }
}

/**
 * Settles a gate no runner finished, with the reason judged from its owner stamp.
 * @param port - The engine calls.
 * @param record - The gate.
 * @param reason - Why it did not finish.
 * @returns Once settled, or at once when another writer settled it.
 */
async function settleOrphan(port: EnginePort, record: MergeGateRecord, reason: string): Promise<void> {
  await settleGate(port, record, describeOrphan(record, reason))
}

/**
 * Settles a gate once: claims it, writes its outcome addressed to this coordinator's own mailbox, then sends it.
 * @param port - The engine calls.
 * @param record - The gate.
 * @param settled - Its outcome.
 * @returns Once sent, or once the send is owed; at once when another writer claimed the gate or its record is gone.
 */
async function settleGate(port: EnginePort, record: MergeGateRecord, settled: Settled): Promise<void> {
  const outcome: GateOutcomeRecord = { ...settled, text: joinOutcome(settled.parts), to: coordinatorAddress(await port.readSessionId()) }
  if (await withLayerLock(() => claimGate(port, record, outcome))) await finishGate(port, record, outcome)
}

/**
 * Writes a claimed gate's outcome into its record, once, while the record still carries the gate and is pending, then sends it.
 * @param port - The engine calls.
 * @param record - The gate.
 * @param outcome - The outcome its claim keeps.
 * @returns Once sent or owed; at once when the record no longer carries the pending gate.
 */
async function finishGate(port: EnginePort, record: MergeGateRecord, outcome: GateOutcomeRecord): Promise<void> {
  const finished = await withLayerLock(async () => {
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
  await withLayerLock(async () => {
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
  const live = (await port.readFlow({ form: 'session', fields: ['liveCopy'] })).liveCopy
  const lines = await Promise.all(gates.map(async ({ path, read }) => {
    if (read.kind !== 'found') return `- ${path}: ${read.kind === 'absent' ? 'gone' : `unreadable (${read.failure.error})`}`
    const record = read.value
    const head = `- ${record.parent}: ${nameChildren(record.children)}, tree ${record.children.at(-1)!.tree.slice(0, 12)}, started ${new Date(record.startedAt).toISOString()}`
    if (record.state === 'finished' || record.state === 'delivered') {
      const sent = record.state === 'delivered' ? 'its message was delivered' : `its message is owed${record.sendError ? ` (${record.sendError})` : ''}`
      return `${head} · finished (${record.outcome?.end ?? 'unknown'}), ${sent}; the next merge_child on ${record.parent} answers it:\n  ${(record.outcome?.text ?? '').replaceAll('\n', '\n  ')}`
    }
    const held = live?.kind === 'found' && live.value.kind === 'live' ? ''
      : ` · ${live?.kind === 'found' && live.value.kind === 'not-live' ? describeNotLive(live.value.state, 'starting or running it at the tick') : `whether this copy is live is unknown (${live?.kind === 'unreadable' ? live.why : 'the core gave no answer'})`}`
    return `${head} · ${record.state}, ${await describeStep(port, record)}${held}`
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
 * Words what lifts a run of unknown liveness.
 * @param path - The run's record.
 * @returns The words.
 */
export const describeStuck = (path: string): string => `only the user may remove ${path}, once they know the process that owns it has ended; the next tick then settles the gate did not finish`

/**
 * Words where a pending gate stands: its settled claim, or its step and the state of its run as the core answers it.
 * @param port - The engine calls.
 * @param record - The pending gate.
 * @returns The words.
 */
async function describeStep(port: EnginePort, record: MergeGateRecord): Promise<string> {
  const claimed = await describeClaim(port, record)
  if (claimed) return claimed
  const step = record.step === 0 ? 'the top' : `prefix ${record.step} of the bisection`
  if (record.runId === null) {
    return record.enqueueUnknown === undefined ? `${step}, its run not yet enqueued; the next tick enqueues it`
      : `${step}, whose run may have been enqueued (${record.enqueueUnknown}); the next tick asks for the same run again`
  }
  const run = await port.readGateRun(record.runId)
  if (run.kind === 'unreadable') return `${step}, run ${record.runId}, whose state cannot be read (${run.why}); the tick waits until it reads`
  if (run.kind === 'pending' && run.stuck) return `${step}, run ${record.runId} of unknown liveness (${run.stuck.why}); ${describeStuck(run.stuck.path)}`
  return `${step}, run ${record.runId} ${run.kind === 'pending' ? 'pending' : run.kind === 'absent' ? 'gone; the next tick settles the gate did not finish' : 'settled; the next tick judges it'}`
}
