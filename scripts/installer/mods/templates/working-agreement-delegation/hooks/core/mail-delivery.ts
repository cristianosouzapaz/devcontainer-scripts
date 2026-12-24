import { composeMailBlock, parseUnitAddress } from '../domain/mail'
import type { Envelope, MailKind, StepTerms } from '../domain/mail'
import { markForAgent } from '../domain/messages'
import { formatErrorLine } from '../lib/result'
import { applyStepMail } from './delegated-step'
import { checkPendingMarks } from './pending-marks'
import type { PendingCheck } from './pending-marks'
import type { EnginePort } from './engine-port'
import { AddressReadError, readClaimedSteps, takeEnvelopes } from './mailbox'
import { listOwedSteps } from './owed-done'
import { delegationMemory } from './delegation-memory'
import { noteMailTaken } from './turn-evidence'
import { takeKeptNotices } from './sweep-notices'

/** One claimed step's try: what the model is shown with its terms, its kind of state, and the decision whose pending mark it wrote. */
interface StepTry { body: string; terms: StepTerms | null; marked: string | null; state: 'closed' | 'threw' }

/** The mail a turn takes: its block for the model, or null, and the kinds it held. */
interface TakenMail { block: string | null; kinds: MailKind[] }

/** Whether the session's handoff holds its mail, which /handoff turn runs, and whether the hold could not be read. */
export interface HandoffHold { isMailFrozen: boolean; turnId: string | null; isUnknown: boolean }

// why: two injection points that meet one step, or two steps about one decision, never run it twice; the later one leaves it to the next point.
const inFlight = new Set<string>()
// why: a repeated note would block every Stop, deny or compaction again, so those see it once per message and kind, never keyed on an error text that changes.
const shownStates = new Map<string, string>()
// why: a handoff the noun cannot read may hold the mail, so it holds it, with no turn known, until a read answers.
export const unknownHold: HandoffHold = { isMailFrozen: true, turnId: null, isUnknown: true }

/**
 * Tells whether a note is new to its reader and records it: always at a prompt, and at a blocking injection point only when its kind changed.
 * @param key - What the note is about, such as a step's id.
 * @param state - The note's kind of state, such as `threw`, never its error text.
 * @param isOnce - Whether the reader blocks, so a repeat is left out.
 * @returns Whether to show it.
 */
function isNewState(key: string, state: string, isOnce: boolean): boolean {
  const isNew = !isOnce || shownStates.get(key) !== state
  shownStates.set(key, state)
  return isNew
}

/**
 * Applies one claimed step, or says why it did not finish here; it stays claimed in cur/ and owed, so the next injection point tries it again.
 * @param port - The engine calls.
 * @param envelope - The step.
 * @returns What the model is shown in place of its body with its terms and kind of state, or null when another injection point is applying it.
 */
async function tryStep(port: EnginePort, envelope: Envelope): Promise<StepTry | null> {
  const keys = [`step:${envelope.id}`, `decision:${envelope.refs[0] ?? ''}`]
  if (keys.some(key => inFlight.has(key))) return null
  for (const key of keys) inFlight.add(key)
  try {
    return { ...await applyStepMail(port, envelope), state: 'closed' }
  } catch (error) {
    return { body: markForAgent(`Step ${envelope.id} did not finish at this point (${formatErrorLine(error)}): it stays read and claimed, and this session's mod `
      + 'tries it again at the next prompt or Stop; nothing to do.'), terms: null, marked: null, state: 'threw' }
  } finally {
    for (const key of keys) inFlight.delete(key)
  }
}

/**
 * Settles the pending marks at an injection point, a failure of which is named rather than thrown.
 * @param port - The engine calls.
 * @param skipped - The steps this injection point shows or replays itself.
 * @returns What the check found.
 */
async function settleMarks(port: EnginePort, skipped: ReadonlySet<string>): Promise<PendingCheck> {
  return checkPendingMarks(port, skipped).then(check => {
    delegationMemory.pendingNotes.delete('check')
    return check
  }, (error: unknown) => {
    const isNew = !delegationMemory.pendingNotes.has('check')
    delegationMemory.pendingNotes.set('check', 'failed')
    return { recovered: [], notes: isNew ? [markForAgent(`The mod could not check this session's pending step outcomes `
      + `(${formatErrorLine(error)}), so whether one waits to be shown again is unknown; it tries again at the next prompt or Stop; nothing to do.`)] : [] }
  })
}

/**
 * Reads, through the core's noun, whether the session's handoff holds its mail and which /handoff turn runs.
 * @param port - The engine calls.
 * @returns The freeze and the turn; a handoff the noun could not read holds the mail as unknown, with no turn.
 */
export async function readHandoffHold(port: EnginePort): Promise<HandoffHold> {
  const read = (await port.readFlow({ form: 'session', fields: ['handoff'] })).handoff
  return read?.kind === 'found' ? { isMailFrozen: read.value.mailFrozen, turnId: read.value.handoffTurnId, isUnknown: false } : unknownHold
}

/**
 * Takes and acknowledges all unread mail, then applies the steps this unit claimed and still owes a done, the ones just taken and any a
 * throw or a kill left before: the model is shown each step's outcome in place of its body, then its decision's Choice. A step is
 * exactly-once: it stays claimed until its done. An outcome shown with its Choice stays marked until a later injection point, so a process
 * that ends before its block is injected leaves it for the next process to show again. Any other message is at most once: a kill
 * between its claim and the block's injection loses it.
 * @param port - The engine calls.
 * @param isOnce - Whether a recovery or a failed read already shown in the same state is left out, as a blocking injection point needs.
 * @param hold - The handoff hold the injection point already read, so one point never acts on two reads; read here when absent.
 * @returns The block, or null when there was none, and the kinds of the messages this call acknowledged or recovered.
 */
export async function takeMail(port: EnginePort, isOnce = false, hold?: HandoffHold): Promise<TakenMail> {
  // why: mail a handoff's /handoff turn took would leave with its discarded context, and mail taken before the continuation would be acted on with no document read.
  if ((hold ?? await readHandoffHold(port)).isMailFrozen) return { block: null, kinds: [] }
  // why: an address read fails on the records that say whose mailbox this session speaks for, not on a mailbox, so the hint names those.
  const checks: string[] = []
  const describeRead = (error: unknown): string => {
    checks.push(error instanceof AddressReadError ? 'read the spawn/ records under working-agreement/ and this session\'s own record' : 'list the new/, cur/ and bad/ directories under working-agreement/mail/')
    return formatErrorLine(error)
  }
  const taken = await takeEnvelopes(port).catch(describeRead)
  // why: a step whose done is kept for a resend is closed by that resend, never recovered beside it.
  const claimed = await Promise.all([readClaimedSteps(port), listOwedSteps(port)]).then(([steps, owed]) => steps.filter(step => !owed.includes(step.id)), describeRead)
  const unread = typeof taken === 'string' || typeof claimed === 'string'
    ? markForAgent(`The mod could not read this session's mail (${typeof taken === 'string' ? taken : claimed}), so whether mail waits is unknown; `
      + `it tries again at the next prompt; to check now, ${checks[0] ?? ''} in \`git rev-parse --git-common-dir\`.`)
    : null
  const fresh = typeof taken === 'string' ? [] : taken.envelopes
  const acks = typeof taken === 'string' ? [] : taken.notes
  const withheld = typeof taken === 'string' ? [] : taken.withheld
  const steps = typeof claimed === 'string' ? [] : claimed
  // why: only a unit's own mailbox takes steps; one reaching any other address is shown, never applied.
  const isClaimed = (envelope: Envelope): boolean => envelope.kind === 'step' && parseUnitAddress(envelope.to) !== null
  // why: a step the acknowledgement just said was not applied stays unapplied until the next injection, even when its box lists again or a late rename lands meanwhile.
  const recovered = steps.filter(step => !fresh.some(envelope => envelope.id === step.id) && !withheld.includes(step.id))
  // why: a claimed step that could not be listed may still be replayed, so marks are left for an injection point that knows which steps it replays.
  const marks = typeof claimed === 'string' ? null : await settleMarks(port, new Set([...fresh, ...steps].map(envelope => envelope.id)))
  const shown: Envelope[] = []
  const terms = new Map<string, StepTerms>()
  const marked = new Map<string, string>()
  /**
   * Adds a step's terms to the block when their kind is new for that step, at prompts too, so a Choice or its note is shown once per state.
   * @param id - The step's id.
   * @param each - Its terms.
   */
  const showTerms = (id: string, each: StepTerms): void => {
    if (delegationMemory.shownTerms.get(id) === each.kind) return
    delegationMemory.shownTerms.set(id, each.kind)
    terms.set(id, each)
  }
  for (const { envelope, terms: each, url } of marks?.recovered ?? []) {
    marked.set(url, envelope.id)
    if (delegationMemory.shownTerms.get(envelope.id) === each.kind) continue
    shown.push(envelope)
    showTerms(envelope.id, each)
  }
  for (const envelope of [...fresh, ...recovered]) {
    if (!isClaimed(envelope)) {
      shown.push(envelope)
      continue
    }
    const tried = await tryStep(port, envelope)
    if (tried?.marked) marked.set(tried.marked, envelope.id)
    // why: the terms' kind is part of the state, so a Choice that becomes readable after a failed read reaches a blocking injection point too.
    if (!tried || !isNewState(`step:${envelope.id}`, `${tried.state}:${tried.terms?.kind ?? 'none'}`, isOnce)) continue
    shown.push({ ...envelope, body: tried.body, author: 'mod' })
    if (tried.terms) showTerms(envelope.id, tried.terms)
  }
  // why: the hook returns this block once this call ends, so the next injection point of this module clears the marks whose Choice it showed; any other is read again until it is shown.
  for (const [url, step] of marked) {
    const isShown = delegationMemory.shownTerms.get(step) === 'shown'
    if (isShown) delegationMemory.shownMarks.set(url, step)
    else delegationMemory.unshownMarks.set(url, step)
    if (isShown) delegationMemory.unshownMarks.delete(url)
  }
  const notes = [
    ...marks?.notes ?? [],
    ...acks.filter(each => isNewState(`ack:${each.id}`, each.text, isOnce)).map(each => markForAgent(`Mail: ${each.text}.`)),
    ...unread !== null && isNewState('unread', 'unknown', isOnce) ? [unread] : [],
    // why: a coordinator woken only by mail never runs its prompt hook, so the close sweep notices its ticks kept are shown wherever mail is injected.
    ...takeKeptNotices().map(markForAgent),
  ]
  if (unread === null) shownStates.delete('unread')
  // why: A10 counts only a message sent after the last mail the turn took, so a report sent before this mail no longer covers the turn.
  if (shown.length) noteMailTaken(shown.map(envelope => envelope.kind))
  const blocks = [...shown.length ? [composeMailBlock(shown, terms)] : [], ...notes]
  return { block: blocks.length ? blocks.join('\n\n') : null, kinds: shown.map(envelope => envelope.kind) }
}

/**
 * Takes and acknowledges all unread mail, for an injection point that adds its block after the rest of its chain answered.
 * @param port - The engine calls.
 * @param hold - The handoff hold the injection point already read; read here when absent.
 * @returns The block of the messages this call acknowledged, or null when there were none.
 */
export async function takeMailBlock(port: EnginePort, hold?: HandoffHold): Promise<string | null> {
  return (await takeMail(port, true, hold)).block
}
