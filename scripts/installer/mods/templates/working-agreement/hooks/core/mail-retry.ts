import { holdsIssue, listHeldIssues, parseScope } from '../domain/delegation'
import type { DelegationScope } from '../domain/delegation'
import { bodyLimit, coordinatorAddress, envelopeVersion, mailFileName, parseEnvelope, parseUnitAddress, userAddress } from '../domain/mail'
import type { Envelope } from '../domain/mail'
import { deriveReplyId, isReplyKind, withArticle } from '../domain/mail-reply'
import { stop } from '../domain/outcome'
import { parseHost } from '../domain/process-host'
import { describeReadFailure } from '../domain/read-direction'
import { isNonEmptyString, isRecord, isStringArray } from '../lib/guards'
import { moduleState } from '../lib/module-state'
import { readRecordFile } from '../lib/json'
import { isAbsent } from '../lib/files'
import { executeProcess } from '../lib/process'
import type { Read } from '../lib/read'
import { fail, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { logFailure } from './best-effort'
import { readOwnScope } from './delegation'
import type { EnginePort } from './engine-port'
import { isInsideHerdr, readField, runHerdr } from './herdr-worktrees'
import { explainSession } from './host'
import { readTranscriptTime } from './transcript'
import { findMessage, isGoneUnitBox, judgeLifetime, readDeliveryFact, readOwnAddresses } from './mailbox'
import { mailPath } from './record-paths'
import type { DeliveryFact } from './mailbox'
import { deriveNoticeId, sendNotice } from './mail-notices'
import { nudgeMailbox, nudgeText, reminderText, resolveReceiverSession } from './nudge'
import { atomicCreate } from './record-store'
import { readCommonDir, recordsPath } from './record-paths'
import { readSpawnedSessionId, resolveUnitAddress } from './spawn-record'
import { replyDeadlineMs, tickMs } from './timing'
import { readUnitHost } from './unit-host'
import { listOwedForwards, readForward, retryOwedForwards } from './user-inbox'

/**
 * A message that ran out of attempts or went stale: it ends its conversation. Created once and never rewritten, it names the receivers of
 * its notices and the address its writer sent them from; a late reply and a dropped notice are create-once siblings beside it.
 */
interface DeadLetter { v: 1; id: string; reason: string; at: string; envelope: Envelope; from: string; notices: string[] }

/** How many dead letters there are, null when they cannot be listed, and how many of them have a notice owed or unknown. */
interface DeadLetterCounts { deadLetters: number | null; untold: number }

/** A receiver's herdr pane, and the checkout its transcript is looked for under first: empty to look under every project. */
interface ReceiverPane { pane: string; cwd: string }

/** A message's latest attempt in its receiver's mailbox, with the directory it is in and the file's time: its send while in new/, its ack once in cur/. */
interface Attempt { box: 'new' | 'cur'; envelope: Envelope; mtimeMs: number }

/**
 * A receiver's turn as its host facts show it at the sender's tick: its session ended, inside a turn or on a dialog, idle with its
 * transcript's last write, or unknown with why, which is never taken for idle.
 */
type ReceiverTurn = { kind: 'gone' } | { kind: 'busy' } | { kind: 'idle'; transcriptAt: number } | { kind: 'unknown'; why: string }

/** What a notice's receiver holds of it, read afresh: a delivery fact, or dropped once its unit receiver's lifetime ended. */
type NoticeState = DeliveryFact | { kind: 'dropped' }

/** The dead letters a strict listing reads, with the records that could not be read, or the listing that failed. */
type Inventory = { kind: 'listed'; letters: DeadLetter[]; unreadable: string[] } | { kind: 'unreadable'; line: string }


/**
 * The reminders this load sent, by message id and attempt, with the receiver process each went to: one per attempt and process, kept
 * in module memory alone, so a reload may send one more.
 */
const reminded = moduleState(() => ({ processes: new Map<string, string>() }))

/** How many attempts a message gets before it is dead-lettered to the user. */
const maxAttempts = 3

/** The kinds that wait for a reply within the reply deadline of each attempt's transport ack. */
const repliedKinds: readonly string[] = ['question', 'blocked', 'cancel']

/**
 * Sends a new attempt of every message this session sent whose deadline expired, or dead-letters it after the last attempt; run by the
 * session's tick. A question, blocked or cancel must be replied to within the reply deadline of each attempt's ack; a message never acked,
 * however long its receiver's turn, waits on the receiver's liveness instead. Mail to the user and a forwarded question are never retried.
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
  const listed = await settle(port.files.list(recordsPath(common, 'mail')))
  const unread = new Set<string>()
  for (const { name: receiver } of listed.isOk ? listed.value : []) {
    // why: a question to the user never expires, and the user's mailbox holds nothing else that waits.
    if (receiver === userAddress) continue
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
  if (outcome.kind === 'refused' || outcome.kind === 'unaddressed') port.logDebug(`working-agreement: the reminder for ${key} was not queued: ${outcome.reason}`)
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
  const host = await settle(readRecordFile(port.files, recordsPath(common, 'host', `${session.value.session}.json`), 'host record', value => {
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
  await atomicCreate(port, recordsPath(common, 'deadletters'), siblingPath(common, inReplyTo, `reply-${replyId}`), JSON.stringify(record))
  return true
}

/**
 * Sets aside a message whose expects no longer holds, before it is acknowledged: its dead letter, the claim, is created first, then
 * the message leaves new/ for the dead letters; only the injection whose record wins tells the user and the sender.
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
  const created = await settle(createDeadLetter(port, common, envelope, reason, address, expectNotices(envelope)))
  if (!created.isOk) return logFailure(port, 'dead letter', created)
  await moveAside(port, common, address, name)
  if (created.value.isNew) logFailure(port, 'dead-letter notice', await tellDeadLetter(port, common, created.value.letter, address))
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
 * Reads every dead letter strictly: the listing is empty only when the directory is proven absent, and a listed record that cannot be
 * read is named by its path.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @returns The inventory.
 */
async function readInventory(port: EnginePort, common: string): Promise<Inventory> {
  const directory = recordsPath(common, 'deadletters')
  const listed = await settle(port.files.list(directory))
  if (!listed.isOk) return await isAbsent(port.files, directory) ? { kind: 'listed', letters: [], unreadable: [] } : { kind: 'unreadable', line: `dead letters unreadable: ${directory} cannot be listed` }
  const reads = await Promise.all(listed.value.filter(({ name }) => name.endsWith('.json')).map(({ name }) => readDeadLetter(port, common, name.slice(0, -'.json'.length))))
  return { kind: 'listed', letters: reads.flatMap(each => each.kind === 'found' ? [each.value] : []),
    unreadable: reads.flatMap(each => each.kind === 'unreadable' ? [describeReadFailure(each.failure)] : []) }
}

/**
 * Reads the dead letters in this repository, outside one an empty inventory.
 * @param port - The engine calls.
 * @returns The inventory and the git common directory.
 * @throws When the git common directory cannot be read: which messages were dead-lettered is then unknown.
 */
async function readOwnInventory(port: EnginePort): Promise<{ common: string; inventory: Inventory } | null> {
  const read = await readCommonDir(port)
  // read site: mail-retry.readDeadLetters
  if (read.kind === 'unreadable') throw new Error(describeReadFailure(read.failure))
  return read.kind === 'absent' ? null : { common: read.value, inventory: await readInventory(port, read.value) }
}

/**
 * Counts the dead letters about some issues, and those with a notice owed or unknown; a dropped notice is settled.
 * @param port - The engine calls.
 * @param issues - The issues, such as a coordinator's scope.
 * @returns How many, null when the listing or one of its records cannot be read, and how many are pending.
 */
export async function countDeadLetters(port: EnginePort, issues: readonly number[]): Promise<DeadLetterCounts> {
  const own = await readOwnInventory(port)
  if (!own) return { deadLetters: 0, untold: 0 }
  const { common, inventory } = own
  if (inventory.kind === 'unreadable' || inventory.unreadable.length) return { deadLetters: null, untold: 0 }
  const letters = inventory.letters.filter(letter => issues.includes(letter.envelope.issue))
  const pending = await Promise.all(letters.map(async letter => (await readNoticeStates(port, common, letter)).some(([, state]) => isPending(state))))
  return { deadLetters: letters.length, untold: pending.filter(Boolean).length }
}

/**
 * Lists, for /flow status in any session, each dead letter with a notice owed or unknown, each forward whose copy is owed or unknown,
 * and each listing or record that cannot be read.
 * @param port - The engine calls.
 * @returns One line each.
 */
export async function listOwedNotices(port: EnginePort): Promise<string[]> {
  const own = await readOwnInventory(port)
  if (!own) return []
  const { common, inventory } = own
  const forwards = await listOwedForwards(port, common)
  if (inventory.kind === 'unreadable') return [inventory.line, ...forwards]
  const letters = await Promise.all(inventory.letters.map(async letter => {
    const states = await readNoticeStates(port, common, letter)
    return states.some(([, state]) => isPending(state)) ? [`dead letter ${letter.id} about #${letter.envelope.issue} · ${states.flatMap(([receiver, state]) =>
      state.kind === 'told' ? [] : [`${receiver === userAddress ? 'the user' : receiver}: ${describeNoticeState(state)}`]).join('; ')}`] : []
  }))
  return [...letters.flat(), ...inventory.unreadable, ...forwards]
}

/**
 * Retries, at a coordinator's tick, every dead-letter notice and forward copy owed about an issue in its scope, from its own address;
 * there is no attempt cap.
 * @param port - The engine calls.
 * @returns Once each was tried.
 */
export async function retryOwedNotices(port: EnginePort): Promise<void> {
  const read = await readCommonDir(port)
  // read site: mail-retry.retryOwedNotices
  if (read.kind !== 'found') return
  const common = read.value
  const scope = await readOwnScope(port)
  if (!scope) return
  const from = coordinatorAddress(scope.sessionId)
  const inventory = await readInventory(port, common)
  if (inventory.kind === 'listed') {
    for (const letter of inventory.letters.filter(each => holdsIssue(scope, each.envelope.issue))) await attemptNotices(port, common, letter, from)
  }
  await retryOwedForwards(port, common, listHeldIssues(scope))
}

/**
 * Names where a stale message's file is set aside, its archive beside the dead letter's JSON record.
 * @param common - The git common directory.
 * @param name - The message's file name in new/.
 * @returns The archive's path.
 */
export const staleAsidePath = (common: string, name: string): string => recordsPath(common, 'deadletters', `${name.slice(0, -'.json'.length)}.mail`)

/**
 * Names a dead letter's record.
 * @param common - The git common directory.
 * @param id - The message's id.
 * @returns The path.
 */
const deadLetterPath = (common: string, id: string): string => recordsPath(common, 'deadletters', `${id}.json`)

/**
 * Names a create-once sibling of a dead letter, which no listing of dead letters counts.
 * @param common - The git common directory.
 * @param id - The message's id.
 * @param kind - What it records, such as dropped or reply-<id>.
 * @returns The path.
 */
const siblingPath = (common: string, id: string, kind: string): string => recordsPath(common, 'deadletters', `${id}.${kind}`)

/**
 * Words a dropped notice: its unit receiver's lifetime ended, which never comes back, so nothing further is sent.
 * @param address - The receiver.
 * @returns The text.
 */
const describeDropped = (address: string): string => `sender ${address}'s lifetime ended; no further notice will be sent; prior delivery not checked`

/**
 * Tells whether a notice still waits: owed or unknown; told and dropped are settled.
 * @param state - The notice's state.
 * @returns Whether it is pending.
 */
const isPending = (state: NoticeState): boolean => state.kind === 'owed' || state.kind === 'unknown'

/**
 * Words a notice's state for /flow status.
 * @param state - The notice's state.
 * @returns The words.
 */
function describeNoticeState(state: NoticeState): string {
  if (state.kind === 'owed') return 'not told yet'
  if (state.kind === 'unknown') return `unknown (${state.why})`
  return state.kind === 'dropped' ? 'dropped: lifetime ended; no further notice will be sent; prior delivery not checked' : 'told'
}

/**
 * Names the notices a dead letter's record must list: an unsent reply's caller is told by its own answer, so the user alone; any other
 * message the user, then its sender.
 * @param envelope - The dead-lettered message.
 * @returns The receivers, the user first.
 */
const expectNotices = (envelope: Envelope): string[] => isReplyKind(envelope.kind) ? [userAddress] : [userAddress, envelope.from]

/**
 * Validates a dead letter read from its record; its notices are the list its envelope's kind gives, and no other list is one.
 * @param value - The parsed record.
 * @param id - The id its name gives.
 * @returns The record, or null when it is not one.
 */
function parseDeadLetter(value: unknown, id: string): DeadLetter | null {
  if (!isRecord(value) || value.v !== 1 || value.id !== id || !isNonEmptyString(value.reason) || typeof value.at !== 'string' || !isNonEmptyString(value.from) || !isStringArray(value.notices)) return null
  const envelope = isRecord(value.envelope) && typeof value.envelope.to === 'string'
    ? parseEnvelope(mailFileName({ id, attempt: Number(value.envelope.attempt) }), JSON.stringify(value.envelope), value.envelope.to) : null
  // why: an empty or partial list owes nothing, so it would read as settled while a receiver was never told.
  const expected = envelope ? expectNotices(envelope) : []
  if (!envelope || value.notices.length !== expected.length || value.notices.some((receiver, at) => receiver !== expected[at])) return null
  return { v: 1, id, reason: value.reason, at: value.at, envelope, from: value.from, notices: value.notices }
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
 * Tells whether a message's latest attempt is past its deadline and still waits: a question, blocked or cancel acked and not replied to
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
  // why: a forwarded question is the user's to answer, and a question to the user never expires.
  if (await findMessage(port, common, envelope.from, deriveReplyId(envelope.id, envelope.to)) || await readForward(port, common, envelope.id)) return null
  // read site: mail-retry.isOverdue
  // why: an unknown turn keeps the deadline from the ack and says so in a dead letter it leads to; it is never taken for idle.
  const turn = await readReceiverTurn(port, common, envelope.to)
  // why: an ack lands inside a live turn, so a busy receiver has not had its chance yet; an idle one has once its last turn has settled for a tick. The deadline is never restarted by later turns, so a receiver that keeps taking other turns still gets the repeat.
  return turn.kind === 'busy' || turn.kind === 'idle' && now - turn.transcriptAt < tickMs ? null : turn
}

/**
 * Reads the receiver's turn from host facts only, in this order: its session ended, then a fact that cannot be read, then herdr's status
 * of its pane. A unit is found by the session its spawn record names and the agent pane of its spawn workspace, never by its agent name;
 * a coordinator by its own session and the pane its scope records.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param address - The receiver's address: a unit's issue number or a coordinator's session.
 * @returns The turn.
 */
async function readReceiverTurn(port: EnginePort, common: string, address: string): Promise<ReceiverTurn> {
  const issue = parseUnitAddress(address)?.issue ?? null
  const coordinator = address.startsWith(coordinatorAddress('')) ? address.slice(coordinatorAddress('').length) : ''
  if (!issue && !coordinator) return { kind: 'unknown', why: `${address} names neither a unit nor a coordinator` }
  const spawned = issue ? await readSpawnedSessionId(port, issue) : { kind: 'found' as const, value: coordinator }
  if (spawned.kind !== 'found') return { kind: 'unknown', why: spawned.kind === 'absent' ? `no spawn record names #${issue}'s session` : describeReadFailure(spawned.failure) }
  const session = spawned.value
  const recorded = await readRecordFile(port.files, recordsPath(common, 'host', `${session}.json`), 'host record', value => {
    const parsed = parseHost(value)
    return parsed ? succeed(parsed) : fail('it names no full process identity')
  })
  if (recorded.kind === 'unreadable') return { kind: 'unknown', why: describeReadFailure(recorded.failure) }
  const scope = coordinator ? await readScopeOf(port, common, coordinator) : null
  // why: a coordinator's scope records its process too, which stands in when its host record was pruned; a unit with no host record is judged running, as liveness judges it.
  const host = recorded.kind === 'found' ? recorded.value : scope?.kind === 'found' ? scope.value.host : undefined
  const judged = host ? await explainSession(port, session, async () => host) : null
  if (judged?.liveness === 'gone') return { kind: 'gone' }
  if (judged?.liveness === 'unknown') return { kind: 'unknown', why: `whether session ${session} runs cannot be judged: ${judged.why}` }
  if (!await isInsideHerdr(port)) return { kind: 'unknown', why: 'this session does not run inside herdr, so the receiver\'s pane cannot be read' }
  const located = issue ? await locateUnitPane(port, issue) : locateCoordinatorPane(coordinator, scope)
  if (!located.isOk) return { kind: 'unknown', why: located.error }
  const reply = await settle(runHerdr(port, ['agent', 'get', located.value.pane]))
  if (!reply.isOk) return { kind: 'unknown', why: `herdr's state of pane ${located.value.pane} cannot be read: ${reply.error}` }
  const status = readField(reply.value, 'result', 'agent', 'agent_status')
  if (status !== 'working' && status !== 'blocked' && status !== 'idle' && status !== 'done') {
    return { kind: 'unknown', why: `herdr reports the agent status of pane ${located.value.pane} as ${typeof status === 'string' ? status : 'missing'}` }
  }
  const transcript = await readTranscriptTime(port, session, located.value.cwd)
  if (!transcript.isOk) return { kind: 'unknown', why: `${session}'s transcript cannot be read: ${transcript.error}` }
  return status === 'working' || status === 'blocked' ? { kind: 'busy' } : { kind: 'idle', transcriptAt: transcript.value }
}

/**
 * Reads a coordinator's scope record.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param sessionId - The coordinator's session.
 * @returns The scope, its proven absence, or the failed read.
 */
async function readScopeOf(port: EnginePort, common: string, sessionId: string): Promise<Read<DelegationScope>> {
  return readRecordFile(port.files, recordsPath(common, 'delegation', `${sessionId}.json`), 'delegation scope', value => {
    const scope = parseScope(value)
    return scope?.sessionId === sessionId ? succeed(scope) : fail(`it is no scope of session ${sessionId}`)
  })
}

/**
 * Finds a coordinator's pane: the one its scope records, which its session start re-records.
 * @param sessionId - The coordinator's session.
 * @param scope - Its scope, as read.
 * @returns The pane, with no checkout, since a coordinator's transcript is looked for under every project; or why it cannot be found.
 */
function locateCoordinatorPane(sessionId: string, scope: Read<DelegationScope> | null): Result<ReceiverPane> {
  if (scope?.kind === 'unreadable') return fail(describeReadFailure(scope.failure))
  if (scope?.kind !== 'found') return fail(`coordinator ${sessionId} has no scope record`)
  return scope.value.paneId ? succeed({ pane: scope.value.paneId, cwd: '' }) : fail(`coordinator ${sessionId}'s scope records no herdr pane`)
}

/**
 * Finds a unit's pane: the agent pane of its spawn workspace, never its agent name, which a workspace with no agent pane would fall back to.
 * @param port - The engine calls.
 * @param issue - The unit's issue.
 * @returns The pane and the unit's checkout, or why they cannot be found.
 */
async function locateUnitPane(port: EnginePort, issue: number): Promise<Result<ReceiverPane>> {
  const found = await settle((async () => {
    const workspace = (await (await readUnitHost(port))?.list(port))?.find(each => each.issue === issue)
    if (!workspace) throw new Error(`herdr lists no workspace of #${issue}`)
    const panes = readField(await runHerdr(port, ['pane', 'list', '--workspace', workspace.workspaceId]), 'result', 'panes')
    const pane = readField(Array.isArray(panes) ? panes.find(each => typeof readField(each, 'agent') === 'string') : undefined, 'pane_id')
    if (typeof pane !== 'string') throw new Error(`no pane of herdr workspace ${workspace.workspaceId} runs an agent`)
    return { pane, cwd: workspace.path }
  })())
  return found.isOk ? found : fail(`#${issue}'s pane cannot be found: ${found.error}`)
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
    logFailure(port, 'dead-letter notice', await deadLetter(port, common, envelope, `not replied to after ${maxAttempts} attempts${unknown}`, envelope.from))
    return
  }
  // why: a unit's address carries its lifetime, so a repeat goes only to the receiver's current address; an unreadable one holds it to the next tick.
  const receiver = parseUnitAddress(envelope.to)
  const current = receiver ? await resolveUnitAddress(port, receiver.issue) : null
  if (current?.kind === 'unreadable') return
  if (current && (current.kind !== 'found' || current.value !== envelope.to)) {
    logFailure(port, 'dead-letter notice', await deadLetter(port, common, envelope, `its receiver's lifetime ended: ${envelope.to} is no longer #${envelope.issue}'s unit address`, envelope.from))
    return
  }
  const staging = mailPath(common, envelope.to, 'tmp')
  const inbox = mailPath(common, envelope.to, 'new')
  const next = { ...envelope, attempt: envelope.attempt + 1 }
  // why: a staging write or link that failed on boxes proven gone is a lifetime that ended; any other failure stays unknown, and the next tick tries again.
  const created = await atomicCreate(port, staging, `${inbox}/${mailFileName(next)}`, JSON.stringify(next)).catch(async (error: unknown) => {
    if (await isGoneUnitBox(port, common, envelope.to)) return 'gone' as const
    throw error
  })
  if (created === 'gone') {
    logFailure(port, 'dead-letter notice', await deadLetter(port, common, envelope, `its receiver's mailbox ${mailPath(common, envelope.to)} is gone, as a retirement moves a unit's boxes`, envelope.from))
    return
  }
  if (created) await nudgeMailbox(port, envelope.to, nudgeText(next, envelope.to))
}

/**
 * Dead-letters a reply to a message whose sender's unit lifetime ended, as the reply it would have sent: it never reaches the next lifetime.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param reply - The reply: its kind, id, sender, receiver, issue, the id it answers, body, references and author.
 * @param reason - Why it was not sent.
 * @returns What the caller answers, naming only what was read back.
 */
export async function deadLetterReply(port: EnginePort, common: string, reply: Pick<Envelope, 'kind' | 'id' | 'from' | 'to' | 'issue' | 'in_reply_to' | 'body' | 'refs' | 'author'>,
  reason: string): Promise<Result<string>> {
  const envelope: Envelope = { ...reply, v: envelopeVersion, seq: 1, created_at: new Date(await port.now()).toISOString(), expects: '', attempt: 1, options: [] }
  // why: its sender is the caller, told by this answer, so the user's notice is its only one.
  const { letter, isNew } = await createDeadLetter(port, common, envelope, reason, envelope.from, expectNotices(envelope))
  if (isNew) await attemptNotices(port, common, letter, envelope.from)
  const user = await readNoticeState(port, common, letter, userAddress)
  const text = `Not delivered: ${reason}, so the ${reply.kind} to message ${reply.in_reply_to} was dead-lettered. ${describeUserOutcome(common, letter, user)}`
  return user.kind === 'told' ? succeed(text) : stop(text)
}

/**
 * Dead-letters a message, then makes the first attempt at its notices: the user's, then the sender's; a message already dead-lettered is left as it is.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param envelope - The message, as its latest attempt holds it.
 * @param reason - Why it is dead-lettered.
 * @param writer - The session whose mod writes the notices, from its own address: the sender for a retry, the receiver for a stale message.
 * @returns The dead letter's notices as read back, a stop when one is pending; a message already dead-lettered succeeds with nothing to say.
 */
async function deadLetter(port: EnginePort, common: string, envelope: Envelope, reason: string, writer: string): Promise<Result<string>> {
  const { letter, isNew } = await createDeadLetter(port, common, envelope, reason, writer, expectNotices(envelope))
  return isNew ? tellDeadLetter(port, common, letter, writer) : succeed('')
}

/**
 * Creates a dead letter's record by one exclusive link, never rewritten after.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param envelope - The message.
 * @param reason - Why it is dead-lettered.
 * @param from - The address its notices are first sent from.
 * @param notices - Who its notices go to, the user first.
 * @returns The letter, the one already there when another writer won, and whether this call created it.
 */
async function createDeadLetter(port: EnginePort, common: string, envelope: Envelope, reason: string, from: string, notices: string[]): Promise<{ letter: DeadLetter; isNew: boolean }> {
  const record: DeadLetter = { v: 1, id: envelope.id, reason, at: new Date(await port.now()).toISOString(), envelope, from, notices }
  const isNew = await atomicCreate(port, recordsPath(common, 'deadletters'), deadLetterPath(common, envelope.id), JSON.stringify(record))
  const found = isNew ? null : await readDeadLetter(port, common, envelope.id)
  return { letter: found?.kind === 'found' ? found.value : record, isNew }
}

/**
 * Makes the first attempt at a dead letter's notices, then names what each receiver holds, as read back.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param letter - The dead letter.
 * @param from - The address the notices are sent from.
 * @returns The notices as read back; a stop when one is pending.
 */
async function tellDeadLetter(port: EnginePort, common: string, letter: DeadLetter, from: string): Promise<Result<string>> {
  await attemptNotices(port, common, letter, from)
  const states = await readNoticeStates(port, common, letter)
  const text = `dead-lettered ${letter.id}; ${states.map(([receiver, state]) => state.kind === 'dropped' ? describeDropped(receiver)
    : `${receiver === userAddress ? 'the user' : receiver}: ${describeNoticeState(state)}`).join('; ')}`
  return states.some(([, state]) => isPending(state)) ? stop(text) : succeed(text)
}

/**
 * Attempts each of a dead letter's notices still owed, the user's first, so the sender's text reads the user's notice afresh.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param letter - The dead letter.
 * @param from - The address the notices are sent from.
 * @returns Once each was attempted.
 */
async function attemptNotices(port: EnginePort, common: string, letter: DeadLetter, from: string): Promise<void> {
  for (const receiver of letter.notices) {
    const state = await readNoticeState(port, common, letter, receiver)
    if (state.kind === 'dropped') await createDropped(port, common, letter, receiver)
    if (state.kind !== 'owed') continue
    const compose = receiver === userAddress ? () => Promise.resolve(composeUserNotice(letter)) : () => composeSenderNotice(port, common, letter)
    const attempt = await sendNotice(port, common, { id: deriveNoticeId(letter.id, receiver), from, to: receiver, issue: letter.envelope.issue, compose })
    if (attempt.kind === 'unsent' || attempt.kind === 'unknown') port.logDebug(`working-agreement: the notice of dead letter ${letter.id} to ${receiver} was not sent by this attempt: ${attempt.why}`)
    // why: a lost lock or an unanswered link is a holder that ended, as a crash ends it, so this pass stops and a coordinator's tick goes on.
    if (attempt.kind === 'lost' || attempt.kind === 'unknown') return
  }
}

/**
 * Records a dropped notice once, as a sibling of its dead letter.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param letter - The dead letter.
 * @param receiver - The receiver whose lifetime ended.
 * @returns Once recorded, or found already recorded.
 */
async function createDropped(port: EnginePort, common: string, letter: DeadLetter, receiver: string): Promise<void> {
  const record = { v: 1, id: letter.id, receiver, reason: describeDropped(receiver), at: new Date(await port.now()).toISOString() }
  logFailure(port, 'dead-letter drop', await settle(atomicCreate(port, recordsPath(common, 'deadletters'), siblingPath(common, letter.id, 'dropped'), JSON.stringify(record))))
}

/**
 * Reads each of a dead letter's notices afresh.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param letter - The dead letter.
 * @returns Each receiver with its notice's state, in the letter's order.
 */
async function readNoticeStates(port: EnginePort, common: string, letter: DeadLetter): Promise<[string, NoticeState][]> {
  return Promise.all(letter.notices.map(async (receiver): Promise<[string, NoticeState]> => [receiver, await readNoticeState(port, common, letter, receiver)]))
}

/**
 * Reads one notice afresh: a unit receiver is judged by its issue's current address first, and one whose lifetime ended is dropped,
 * its mailbox never read; otherwise its receiver's new/ and cur/ decide.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param letter - The dead letter.
 * @param receiver - The notice's receiver.
 * @returns The state.
 */
async function readNoticeState(port: EnginePort, common: string, letter: DeadLetter, receiver: string): Promise<NoticeState> {
  const lifetime = await judgeLifetime(port, receiver)
  if (lifetime.kind === 'unreadable') return { kind: 'unknown', why: lifetime.error }
  if (lifetime.kind === 'ended') return { kind: 'dropped' }
  return readDeliveryFact(port, common, receiver, deriveNoticeId(letter.id, receiver))
}

/**
 * Composes the user's notice of a dead letter, which is the delivery itself.
 * @param letter - The dead letter.
 * @returns The text.
 */
function composeUserNotice(letter: DeadLetter): string {
  const { envelope } = letter
  return `Dead letter: ${withArticle(envelope.kind)} ${envelope.id} from ${envelope.from} to ${envelope.to} about #${envelope.issue}, ${letter.reason}. Its text:\n${envelope.body}`.slice(0, bodyLimit)
}

/**
 * Composes the sender's notice at its send, from a fresh read of the user's notice.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param letter - The dead letter.
 * @returns The text.
 */
async function composeSenderNotice(port: EnginePort, common: string, letter: DeadLetter): Promise<string> {
  const { envelope } = letter
  const user = await readNoticeState(port, common, letter, userAddress)
  return `Your ${envelope.kind} ${envelope.id} to ${envelope.to} about #${envelope.issue} was dead-lettered: ${letter.reason}. ${describeUserOutcome(common, letter, user)} `
    + 'A reply that still comes reaches this mailbox and is recorded beside the dead letter.'
}

/**
 * Words what the user holds of a dead letter's notice, as read back.
 * @param common - The git common directory.
 * @param letter - The dead letter.
 * @param user - The user's notice's state.
 * @returns The sentence.
 */
function describeUserOutcome(common: string, letter: DeadLetter, user: NoticeState): string {
  const retained = `It is retained at ${deadLetterPath(common, letter.id)}`
  if (user.kind === 'told') return 'The user was told.'
  if (user.kind === 'unknown') return `${retained}; whether the user was told is unknown (${user.why}), and the coordinator's tick checks again.`
  return `${retained}; the user is not told yet, and the coordinator's tick retries.`
}
