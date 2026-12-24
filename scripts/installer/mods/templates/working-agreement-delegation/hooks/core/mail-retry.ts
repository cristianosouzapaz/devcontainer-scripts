import { parseScope } from '../domain/delegation'
import type { DelegationScope } from '../domain/delegation'
import { bodyLimit, coordinatorAddress, envelopeVersion, mailFileName, parseEnvelope } from '../domain/mail'
import type { Envelope } from '../domain/mail'
import { deriveReplyId } from '../domain/mail-reply'
import { parseHost } from '../domain/process-host'
import { describeReadFailure } from '../domain/read-direction'
import { pluginName } from '../domain/plugin'
import { isNonEmptyString, isRecord } from '../lib/guards'
import { moduleState } from '../lib/module-state'
import { readRecordFile } from '../lib/json'
import { executeProcess } from '../lib/process'
import type { Read } from '../lib/read'
import { fail, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { logFailure } from './best-effort'
import type { EnginePort } from './engine-port'
import { explainSession } from './host-judge'
import { readTranscriptTime } from './transcript'
import { findMessage, judgeLifetime, mailPath, readOwnAddresses, sendModInform } from './mailbox'
import { nudgeMailbox, nudgeText, reminderText, resolveReceiverSession } from './nudge'
import { atomicCreate } from './delegation-store'
import { readCommonDir, layerPath } from './delegation-records'
import { layerHostPath } from './delegation-host'
import { replyDeadlineMs, tickMs } from './timing'
import { noUnitHost, readUnitHost } from './unit-host'

/**
 * A message that ran out of attempts or went stale: it ends its conversation. Created once and never rewritten, it holds the message; a
 * late reply is a create-once sibling beside it.
 */
interface DeadLetter { v: 1; id: string; reason: string; at: string; envelope: Envelope }


/** A receiver's host handle, and the checkout its transcript is looked for under first: empty to look under every project. */
interface Receiver { handle: string; cwd: string }

/** A message's latest attempt in its receiver's mailbox, with the directory it is in and the file's time: its send while in new/, its ack once in cur/. */
interface Attempt { box: 'new' | 'cur'; envelope: Envelope; mtimeMs: number }

/**
 * A receiver's turn as its host facts show it at the sender's tick: its session ended, inside a turn or on a dialog, idle with its
 * transcript's last write, or unknown with why, which is never taken for idle.
 */
type ReceiverTurn = { kind: 'gone' } | { kind: 'busy' } | { kind: 'idle'; transcriptAt: number } | { kind: 'unknown'; why: string }

/**
 * The reminders this load sent, by message id and attempt, with the receiver process each went to: one per attempt and process, kept
 * in module memory alone, so a reload may send one more.
 */
const reminded = moduleState(() => ({ processes: new Map<string, string>() }))

/** How many attempts a message gets before it is dead-lettered back to its sender. */
const maxAttempts = 3

/** The kinds that wait for a reply within the reply deadline of each attempt's transport ack. */
const repliedKinds: readonly string[] = ['question']

/**
 * Sends a new attempt of every message this session sent whose deadline expired, or dead-letters it after the last attempt; run by the
 * session's tick. A question must be replied to within the reply deadline of each attempt's ack; a message never acked,
 * however long its receiver's turn, waits on the receiver's liveness instead.
 * @param port - The engine calls.
 * @returns Once every expired message got its new attempt or its dead letter.
 */
export async function retryOwnMail(port: EnginePort): Promise<void> {
  const read = await readCommonDir(port)
  // read site: mail-retry.retryOwnMail
  if (read.kind !== 'found') return
  const common = read.value
  const own = await readOwnAddresses(port)
  if (!own.length) return
  const now = await port.now()
  // why: the mail directory may not exist yet, so a failed listing reads as empty, and then forgets no reminder.
  const listed = await settle(port.files.list(layerPath(common, 'mail')))
  const unread = new Set<string>()
  for (const { name: receiver } of listed.isOk ? listed.value : []) {
    for (const latest of await readLatestAttempts(port, common, receiver)) {
      if (!own.includes(latest.envelope.from)) continue
      if (latest.box === 'new') unread.add(`${latest.envelope.id}.${latest.envelope.attempt}`)
      const turn = await isOverdue(port, common, latest, now)
      if (turn) await expire(port, common, latest, turn)
      else if (latest.box === 'new' && now - latest.mtimeMs >= replyDeadlineMs && !own.includes(receiver)) await remindUnread(port, common, latest.envelope, receiver)
    }
  }
  // why: an attempt that left new/ is never reminded again, so its entry goes.
  if (listed.isOk) for (const key of [...reminded.processes.keys()]) if (!unread.has(key)) reminded.processes.delete(key)
}

/**
 * Nudges a receiver once more for an attempt still unread a reply deadline after its file reached new/: once per attempt and receiver
 * process. An unknown process counts as the one already reminded, never as a new one. The envelope and its file stay as they are.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param envelope - The unread attempt.
 * @param receiver - Its mailbox.
 * @returns Once reminded, or at once when this attempt's receiver process was reminded already.
 */
async function remindUnread(port: EnginePort, common: string, envelope: Envelope, receiver: string): Promise<void> {
  const key = `${envelope.id}.${envelope.attempt}`
  // read site: mail-retry.remindUnread
  const process = await readReceiverProcess(port, common, receiver)
  const last = reminded.processes.get(key)
  if (last !== undefined && (process === 'unknown' || last === 'unknown' || last === process)) return
  const outcome = await nudgeMailbox(port, receiver, reminderText(envelope, receiver, process))
  if (outcome.kind !== 'none') reminded.processes.set(key, process)
  if (outcome.kind === 'refused' || outcome.kind === 'unaddressed') port.logDebug(`${pluginName}: the reminder for ${key} was not queued: ${outcome.reason}`)
}

/**
 * Names the receiver's process as its host record holds it.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param receiver - The receiver's mailbox.
 * @returns Its pid and start time, or `unknown` when the session or its record cannot be read or names none.
 */
async function readReceiverProcess(port: EnginePort, common: string, receiver: string): Promise<string> {
  const session = await settle(resolveReceiverSession(port, receiver))
  if (!session.isOk || !session.value || !('session' in session.value)) return 'unknown'
  const host = await settle(readRecordFile(port.files, layerHostPath(common, session.value.session), 'host record', value => {
    const parsed = parseHost(value)
    return parsed ? succeed(parsed) : fail('it names no full process identity')
  }))
  return host.isOk && host.value.kind === 'found' ? `${host.value.value.pid}-${host.value.value.pidStart}` : 'unknown'
}

/**
 * Reads a message's dead letter, telling a letter that was never written from one that cannot be read; it never throws.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param id - The message's id.
 * @returns The letter, absent when none was written, or unreadable with why, a record of another shape included.
 */
export function readDeadLetter(port: EnginePort, common: string, id: string): Promise<Read<DeadLetter>> {
  return readRecordFile(port.files, deadLetterPath(common, id), 'dead letter', value => {
    const letter = parseDeadLetter(value, id)
    return letter ? succeed(letter) : fail(`it is not a dead letter of ${id}`)
  })
}

/**
 * Records a reply that came after its message's dead letter, as a create-once sibling of that dead letter; the reply itself is delivered as usual.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param inReplyTo - The id replied to.
 * @param replyId - The reply's id.
 * @returns Whether the message had a dead letter the reply was recorded beside.
 */
export async function recordLateReply(port: EnginePort, common: string, inReplyTo: string, replyId: string): Promise<boolean> {
  const read = await readDeadLetter(port, common, inReplyTo)
  if (read.kind === 'absent') return false
  if (read.kind === 'unreadable') throw new Error(describeReadFailure(read.failure))
  const record = { v: 1, id: inReplyTo, reply: replyId, at: new Date(await port.now()).toISOString() }
  await atomicCreate(port, layerPath(common, 'deadletters'), siblingPath(common, inReplyTo, `reply-${replyId}`), JSON.stringify(record))
  return true
}

/**
 * Sets aside a message whose expects no longer holds, before it is acknowledged: its dead letter, the claim, is created first, then
 * the message leaves new/ for the dead letters; only the injection whose record wins returns it to its sender.
 * @param port - The engine calls.
 * @param address - The mailbox it reached.
 * @param name - Its file name.
 * @param envelope - The message.
 * @param reason - The stale reason, naming the step it was written for and the step the unit was at.
 * @returns Once set aside, at once when the git common directory is absent or cannot be read, or the record could not be created.
 */
export async function setStaleAside(port: EnginePort, address: string, name: string, envelope: Envelope, reason: string): Promise<void> {
  const read = await readCommonDir(port)
  // read site: mail-retry.setStaleAside
  if (read.kind !== 'found') return
  const common = read.value
  // why: a record that could not be created claims nothing, so the message stays in new/ for the next injection.
  const created = await settle(deadLetter(port, common, envelope, reason, address))
  if (!created.isOk) return logFailure(port, 'dead letter', created)
  await moveAside(port, common, address, name)
}

/**
 * Withholds a message that has a dead letter, or whose dead letter cannot be read, from injection: a dead-lettered one is moved aside,
 * completing a set-aside that stopped after its record; an unreadable one stays in new/ for a later injection.
 * @param port - The engine calls.
 * @param address - The mailbox it reached.
 * @param name - Its file name.
 * @param id - The message's id.
 * @returns Whether it is withheld.
 */
export async function withholdDeadLettered(port: EnginePort, address: string, name: string, id: string): Promise<boolean> {
  const read = await readCommonDir(port)
  // read site: mail-retry.withholdDeadLettered
  if (read.kind !== 'found') return false
  const common = read.value
  const letter = await readDeadLetter(port, common, id)
  if (letter.kind === 'found') await moveAside(port, common, address, name)
  return letter.kind !== 'absent'
}

/**
 * Moves a dead-lettered message out of new/ beside its dead letter; one another injection moved first stays where it went.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param address - The mailbox it reached.
 * @param name - Its file name.
 */
async function moveAside(port: EnginePort, common: string, address: string, name: string): Promise<void> {
  await executeProcess(port.processes, ['mv', '-f', '--', `${mailPath(common, address, 'new')}/${name}`, staleAsidePath(common, name)])
}

/**
 * Names where a stale message's file is set aside, its archive beside the dead letter's JSON record.
 * @param common - The git common directory.
 * @param name - The message's file name in new/.
 * @returns The archive's path.
 */
export const staleAsidePath = (common: string, name: string): string => layerPath(common, 'deadletters', `${name.slice(0, -'.json'.length)}.mail`)

/**
 * Names a dead letter's record.
 * @param common - The git common directory.
 * @param id - The message's id.
 * @returns The path.
 */
const deadLetterPath = (common: string, id: string): string => layerPath(common, 'deadletters', `${id}.json`)

/**
 * Names a create-once sibling of a dead letter, which no listing of dead letters counts.
 * @param common - The git common directory.
 * @param id - The message's id.
 * @param kind - What it records, such as dropped or reply-<id>.
 * @returns The path.
 */
const siblingPath = (common: string, id: string, kind: string): string => layerPath(common, 'deadletters', `${id}.${kind}`)

/**
 * Validates a dead letter read from its record.
 * @param value - The parsed record.
 * @param id - The id its name gives.
 * @returns The record, or null when it is not one.
 */
function parseDeadLetter(value: unknown, id: string): DeadLetter | null {
  if (!isRecord(value) || value.v !== 1 || value.id !== id || !isNonEmptyString(value.reason) || typeof value.at !== 'string') return null
  const envelope = isRecord(value.envelope) && typeof value.envelope.to === 'string'
    ? parseEnvelope(mailFileName({ id, attempt: Number(value.envelope.attempt) }), JSON.stringify(value.envelope), value.envelope.to) : null
  if (!envelope) return null
  return { v: 1, id, reason: value.reason, at: value.at, envelope }
}

/**
 * Reads the latest attempt of every message in a mailbox.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param address - The receiver.
 * @returns One attempt per id: the highest.
 */
async function readLatestAttempts(port: EnginePort, common: string, address: string): Promise<Attempt[]> {
  const read = await Promise.all((['new', 'cur'] as const).map(async box => {
    // why: a mailbox directory may not exist yet, so a failed listing reads as empty.
    const entries = await port.files.list(mailPath(common, address, box)).catch(() => [])
    // why: another session may move a file meanwhile, so one that cannot be read counts as gone.
    return Promise.all(entries.map(async ({ name, mtimeMs }) => {
      const envelope = parseEnvelope(name, await port.files.read(`${mailPath(common, address, box)}/${name}`).catch(() => ''), address)
      return envelope ? [{ box, envelope, mtimeMs }] : []
    }))
  }))
  const latest = new Map<string, Attempt>()
  for (const attempt of read.flat(2)) {
    const held = latest.get(attempt.envelope.id)
    if (!held || held.envelope.attempt < attempt.envelope.attempt) latest.set(attempt.envelope.id, attempt)
  }
  return [...latest.values()]
}

/**
 * Tells whether a message's latest attempt is past its deadline and still waits: a question acked and not replied to
 * within the reply deadline of its ack, whose receiver had its chance to answer. A message never acked waits on the receiver's liveness,
 * not on a new attempt: a busy receiver's Stop delivers it, and a stalled or dead one is reported.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param attempt - The latest attempt.
 * @param now - The time, in epoch ms.
 * @returns The receiver's turn it was judged on when it needs a new attempt or its dead letter, else null.
 */
async function isOverdue(port: EnginePort, common: string, attempt: Attempt, now: number): Promise<ReceiverTurn | null> {
  const { box, envelope, mtimeMs } = attempt
  if (!repliedKinds.includes(envelope.kind) || box !== 'cur' || now - mtimeMs < replyDeadlineMs) return null
  // why: a dead letter that cannot be read may exist, so the message is neither tried again nor dead-lettered twice.
  if ((await readDeadLetter(port, common, envelope.id)).kind !== 'absent') return null
  if (await findMessage(port, common, envelope.from, deriveReplyId(envelope.id, envelope.to))) return null
  // read site: mail-retry.isOverdue
  // why: an unknown turn keeps the deadline from the ack and says so in a dead letter it leads to; it is never taken for idle.
  const turn = await readReceiverTurn(port, common, envelope.to)
  // why: an ack lands inside a live turn, so a busy receiver has not had its chance yet; an idle one has once its last turn has settled for a tick. The deadline is never restarted by later turns, so a receiver that keeps taking other turns still gets the repeat.
  return turn.kind === 'busy' || turn.kind === 'idle' && now - turn.transcriptAt < tickMs ? null : turn
}

/**
 * Reads the receiver's turn from host facts only, in this order: its session ended, then a fact that cannot be read, then the unit
 * host's state of its session. Only a unit's question is repeated, so the receiver is a coordinator, found by its own session and the
 * host handle its scope records.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param address - The receiver's address: a coordinator's.
 * @returns The turn.
 */
async function readReceiverTurn(port: EnginePort, common: string, address: string): Promise<ReceiverTurn> {
  if (!address.startsWith(coordinatorAddress(''))) return { kind: 'unknown', why: `${address} names no coordinator` }
  const session = address.slice(coordinatorAddress('').length)
  const recorded = await readRecordFile(port.files, layerHostPath(common, session), 'host record', value => {
    const parsed = parseHost(value)
    return parsed ? succeed(parsed) : fail('it names no full process identity')
  })
  if (recorded.kind === 'unreadable') return { kind: 'unknown', why: describeReadFailure(recorded.failure) }
  const scope = await readScopeOf(port, common, session)
  // why: a coordinator's scope records its process too, which stands in when its host record was pruned.
  const process = recorded.kind === 'found' ? recorded.value : scope.kind === 'found' ? scope.value.host : undefined
  const judged = process ? await explainSession(port, session, async () => process) : null
  if (judged?.liveness === 'gone') return { kind: 'gone' }
  if (judged?.liveness === 'unknown') return { kind: 'unknown', why: `whether session ${session} runs cannot be judged: ${judged.why}` }
  const host = await readUnitHost(port)
  if (!host) return { kind: 'unknown', why: `${noUnitHost}, so the receiver's state cannot be read` }
  const located = locateCoordinator(session, scope)
  if (!located.isOk) return { kind: 'unknown', why: located.error }
  const state = await settle(host.state(port, located.value.handle))
  if (!state.isOk) return { kind: 'unknown', why: `the unit host's state of ${address} cannot be read: ${state.error}` }
  if (state.value === 'none') return { kind: 'unknown', why: `the unit host shows no session of ${address}` }
  const transcript = await readTranscriptTime(port, session, located.value.cwd)
  if (!transcript.isOk) return { kind: 'unknown', why: `${session}'s transcript cannot be read: ${transcript.error}` }
  return state.value === 'working' ? { kind: 'busy' } : { kind: 'idle', transcriptAt: transcript.value }
}

/**
 * Reads a coordinator's scope record.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param sessionId - The coordinator's session.
 * @returns The scope, its proven absence, or the failed read.
 */
async function readScopeOf(port: EnginePort, common: string, sessionId: string): Promise<Read<DelegationScope>> {
  return readRecordFile(port.files, layerPath(common, 'delegation', `${sessionId}.json`), 'delegation scope', value => {
    const scope = parseScope(value)
    return scope?.sessionId === sessionId ? succeed(scope) : fail(`it is no scope of session ${sessionId}`)
  })
}

/**
 * Finds a coordinator's host handle: the one its scope records, which its session start re-records.
 * @param sessionId - The coordinator's session.
 * @param scope - Its scope, as read.
 * @returns The handle, with no checkout, since a coordinator's transcript is looked for under every project; or why it cannot be found.
 */
function locateCoordinator(sessionId: string, scope: Read<DelegationScope>): Result<Receiver> {
  if (scope.kind === 'unreadable') return fail(describeReadFailure(scope.failure))
  if (scope.kind !== 'found') return fail(`coordinator ${sessionId} has no scope record`)
  return scope.value.hostHandle ? succeed({ handle: scope.value.hostHandle, cwd: '' }) : fail(`coordinator ${sessionId}'s scope records no host handle`)
}

/**
 * Sends a message's next attempt, labelled a repeat at injection, and nudges its receiver for it, or dead-letters it after the last one; only an acked attempt expires.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param attempt - The expired attempt.
 * @param turn - The receiver's turn the attempt expired on; an unknown one is named in the dead letter's reason.
 * @returns Once sent or dead-lettered.
 */
async function expire(port: EnginePort, common: string, attempt: Attempt, turn: ReceiverTurn): Promise<void> {
  const { envelope } = attempt
  if (envelope.attempt >= maxAttempts) {
    const unknown = turn.kind === 'unknown' ? `; the receiver's turn state was unknown at attempt ${envelope.attempt} (${turn.why})` : ''
    await deadLetter(port, common, envelope, `not replied to after ${maxAttempts} attempts${unknown}`, envelope.from)
    return
  }
  const staging = mailPath(common, envelope.to, 'tmp')
  const inbox = mailPath(common, envelope.to, 'new')
  const next = { ...envelope, attempt: envelope.attempt + 1 }
  // why: only a unit's question is repeated, always to its coordinator, so a write that fails is no ended lifetime: the next tick tries again.
  const created = await atomicCreate(port, staging, `${inbox}/${mailFileName(next)}`, JSON.stringify(next))
  if (created) await nudgeMailbox(port, envelope.to, nudgeText(next, envelope.to))
}

/**
 * Dead-letters a reply to a message whose sender's unit lifetime ended, as the reply it would have sent: it never reaches the next
 * lifetime, and comes back to its own sender once.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param reply - The reply: its kind, id, sender, receiver, issue, the id it answers, body, references and author.
 * @param reason - Why it was not sent.
 * @returns What the caller answers.
 */
export async function deadLetterReply(port: EnginePort, common: string, reply: Pick<Envelope, 'kind' | 'id' | 'from' | 'to' | 'issue' | 'in_reply_to' | 'body' | 'refs' | 'author'>,
  reason: string): Promise<Result<string>> {
  const envelope: Envelope = { ...reply, v: envelopeVersion, seq: 1, created_at: new Date(await port.now()).toISOString(), expects: '', attempt: 1, options: [] }
  return succeed(`Not delivered: ${reason}, so the ${reply.kind} to message ${reply.in_reply_to} was dead-lettered. ${await deadLetter(port, common, envelope, reason, envelope.from)}`)
}

/**
 * Dead-letters a message once, by one exclusive link of its record, and returns it to its sender as an inform the mod writes: once, never
 * retried and never dead-lettered itself; a sender whose unit lifetime ended gets nothing.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param envelope - The message, as its latest attempt holds it.
 * @param reason - Why it is dead-lettered.
 * @param from - The address the return is sent from: the sender for a retry, the receiver for a stale message.
 * @returns What became of the return.
 */
async function deadLetter(port: EnginePort, common: string, envelope: Envelope, reason: string, from: string): Promise<string> {
  const record: DeadLetter = { v: 1, id: envelope.id, reason, at: new Date(await port.now()).toISOString(), envelope }
  if (!await atomicCreate(port, layerPath(common, 'deadletters'), deadLetterPath(common, envelope.id), JSON.stringify(record))) return 'It was dead-lettered before.'
  const lifetime = await judgeLifetime(port, envelope.from)
  if (lifetime.kind === 'ended') return 'Its sender\'s unit lifetime ended too, so nothing was returned.'
  const body = `Returned: your ${envelope.kind} ${envelope.id} to ${envelope.to} about #${envelope.issue} was not delivered: ${reason}. Its text:\n${envelope.body}`.slice(0, bodyLimit)
  const sent = await sendModInform(port, envelope.from, envelope.issue, body, `${envelope.id}-returned`, from)
  logFailure(port, 'dead-letter return', sent)
  return sent.isOk ? `It was returned to ${envelope.from}.` : `Returning it to ${envelope.from} failed (${sent.error}); it is retained at ${deadLetterPath(common, envelope.id)}.`
}
