import { isCoordinatorSession } from '../domain/coordinator'
import { bodyLimit, coordinatorAddress, envelopeVersion, mailBoxes, mailFileName, orderMail, parseEnvelope, parseUnitAddress, unitAddress, userAddress } from '../domain/mail'
import type { Envelope, MailAuthor, MailKind } from '../domain/mail'
import { isAbsent, removeFile } from '../lib/files'
import { readJson } from '../lib/json'
import { executeProcess, isExitProven, isUncertainEnd } from '../lib/process'
import { fail, formatErrorLine, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { readStaleness } from './mail-expects'
import { setStaleAside, staleAsidePath, withholdDeadLettered } from './mail-retry'
import type { EnginePort } from './engine-port'
import type { HeldLock } from './host-lock'
import { clearFault, raiseFault } from './fault-registry'
import { atomicCreate, atomicReplace, isConfirmedAbsent, listRecordNames } from './record-store'
import { readSeededState } from './session-records'
import { LostFenceError, readCommonDir, recordsPath, mailPath } from './record-paths'
import { describeReadFailure } from '../domain/read-direction'
import type { SessionRecord } from '../domain/records'
import type { Read, ReadFailure } from '../lib/read'
import { sessionMemory, withRecordLock } from './session-memory'
import { progressPath, readProgressFile, readSpawnRecord, resolveUnitAddress } from './spawn-record'
import { nudgeMailbox, nudgeText } from './nudge'
import type { NudgeOutcome } from './nudge'

/** A message read from one of this session's mailboxes, with the file it came from. */
interface Delivery { address: string; name: string; envelope: Envelope }

/** What an injection says about a message whose acknowledgement did not finish: its id and the note. */
interface AckNote { id: string; text: string }

/** What an acknowledgement did: the messages to show, its notes, and the steps a note said were not applied. */
interface Acknowledged { moved: Delivery[]; notes: AckNote[]; withheld: string[] }

/** What a message's acknowledgement left: taken, nothing to say, a note only, or its body shown with a note. */
type AckOutcome = { kind: 'moved' } | { kind: 'none' } | { kind: 'note'; text: string } | { kind: 'shown'; text: string }

/** Whether a mailbox file is in its box, proven gone, or unknown because the box could not be listed. */
type Presence = 'present' | 'absent' | 'unreadable'

/** What a sender gives `send`; the mod fills in every other field. A reply carries the id it answers, the id derived from it, and the address it was sent to;
 * `from` names a sender that is no session's own address, the user's inbox. */
export interface Outgoing {
  kind: MailKind; to: string; issue: number; body: string; refs?: string[]; author?: MailAuthor; options?: string[]; from?: string; expects?: string
  reply?: { inReplyTo: string; id: string; from: string }
  /** The id the sender recorded before the send, sent only while the receiver's mailbox holds no attempt of it. */
  id?: string
  /** Whether the receiver's session is left un-nudged, as one about to start whose initial prompt names the message. */
  isNudgeSkipped?: boolean
  /**
   * The held lock the message is created under, linked by its holder so it never lands once the lock is lost; only a sender whose
   * message is part of that lock's work passes it, so no other send shares the hold's requests.
   */
  fence?: HeldLock
  /** Whether the message is still owed, asked under the record lock just before it is written, so no writer that took it back meanwhile sees it sent. */
  isOwed?: () => Promise<boolean>
}

/** Whether a message is in its receiver's new/ or cur/: told, proven absent from both and so owed, or unknown with why. */
export type DeliveryFact = { kind: 'told' } | { kind: 'owed' } | { kind: 'unknown'; why: string }

/** A message written into its receiver's mailbox, and what became of the nudge that wakes the receiver's session for it. */
interface Sent { id: string; nudge: NudgeOutcome }

/**
 * A send that wrote nothing: gone when the receiver is a unit whose boxes are proven gone, as a retirement moves them, so the mail is
 * for a lifetime that ended; present when a caller-chosen id is already in the receiver's mailbox, so the receiver was already told;
 * unchecked when the receiver's mailbox could not be read to tell whether a caller-chosen id is there.
 */
export interface Unsent { isOk: false; error: string; reason?: 'gone' | 'present' | 'unchecked' }

/** An unread message, the file it waits in, and when that file reached new/, which a retry's redelivery moves, or why that cannot be read. */
export interface UnreadEntry { envelope: Envelope; file: string; delivered: Result<number> }

/**
 * Why a strict mailbox read knows nothing: a directory that could not be listed, a listed message file that could not be read, one whose
 * envelope does not parse, one quarantined in bad/, which may be a message still owed, or a stale set-aside lookup that failed.
 */
export type MailFault = { kind: 'list'; directory: string } | { kind: 'read' | 'parse' | 'quarantined'; directory: string; file: string } | { kind: 'lookup'; path: string }

/**
 * How a mailbox read takes what it cannot read: a lenient one as missing; a strict one, the receiver's own, as a fault; a sender's, read
 * for its replies, as a fault but for a message file that fails validation, which it leaves out.
 */
type MailReading = 'lenient' | 'strict' | 'sender'

/** A mailbox directory a read lists. */
type MailBox = 'new' | 'cur' | 'bad'

/** A mailbox directory's file names, null when a lenient read could not list it. */
interface ListedBox { box: MailBox; directory: string; names: string[] | null }

/** A listed mail file and the message it holds, null when it fails validation or waits in bad/. */
interface MailFile { directory: string; name: string; envelope: Envelope | null }

/** Whether mail may still go to an address: current, a unit address whose lifetime ended, or unknown when its spawn record cannot be read. */
export type Lifetime = { kind: 'current' } | { kind: 'ended' } | { kind: 'unreadable'; error: string }

/** A message of a mailbox, with the box it waits in. */
interface BoxedEnvelope { box: 'new' | 'cur'; envelope: Envelope }
/** What a take of this session's mail returned: the messages, the notes on them and the ids withheld. */
interface TakenEnvelopes { envelopes: Envelope[]; notes: AckNote[]; withheld: string[] }
/** A mail fault's wording: what failed and what to check. */
interface MailFaultText { failure: string; check: string }

/** The fault a failed read of this session's own mailbox addresses raises, until one succeeds again. */
const addressFault = 'mail-addresses'

/** The key prefix of a mail file's validation fault, followed by the file's path. */
const corruptFault = 'mail-corrupt:'

/** A failed read of this session's own mailbox addresses, which raised the Mail fault, so a caller may go on without them. */
export class AddressReadError extends Error {}

/** A git common directory that could not be read, which leaves every mailbox unknown: never taken for an address read the caller may go on without. */
class CommonDirReadError extends Error {}

/**
 * Names the mailboxes this session receives in: a coordinator's own, and a unit's for each issue whose spawn record names this session.
 * A failed read raises the mailbox fault the pane shows until a read succeeds again, so a disk fault never passes for no mail.
 * @param port - The engine calls.
 * @returns The addresses, empty for a session nobody can write to.
 * @throws {AddressReadError} When the spawn bucket cannot be listed or one of its records cannot be read: whether this session has a
 * mailbox is then unknown. A git common directory that cannot be read rejects with a plain error naming that read instead.
 */
export async function readOwnAddresses(port: EnginePort): Promise<string[]> {
  try {
    const addresses = await listOwnAddresses(port)
    clearFault(addressFault)
    return addresses
  } catch (error) {
    const cause = formatErrorLine(error)
    raiseFault(addressFault, { kind: 'mail-fault', cause, text: `could not read this session's mail (${cause}), so whether mail waits is unknown; it tries again at the `
      + 'next prompt or tick; to check now, read the spawn/ records and list the new/ directories under working-agreement/mail/ in `git rev-parse --git-common-dir`' })
    throw error instanceof CommonDirReadError ? error : new AddressReadError(cause)
  }
}

/**
 * Lists this session's mailbox addresses, reading every spawn record strictly.
 * @param port - The engine calls.
 * @returns The addresses, none outside a repository.
 * @throws When the spawn bucket cannot be listed, a record cannot be read, or the git common directory cannot be read.
 */
async function listOwnAddresses(port: EnginePort): Promise<string[]> {
  const sessionId = await port.readSessionId()
  // why: the engine's raw value, since reading the session through the record store seeds a fresh session's record.
  if (isCoordinatorSession((await port.readSessionState()).value ?? {})) return [coordinatorAddress(sessionId)]
  const read = await readCommonDir(port)
  // read site: mailbox.listOwnAddresses
  if (read.kind === 'unreadable') throw new CommonDirReadError(describeReadFailure(read.failure))
  if (read.kind === 'absent') return []
  const common = read.value
  const names = await listRecordNames(port, recordsPath(common, 'spawn'))
  const issues = await Promise.all(names.map(async name => {
    const issue = Number(/^(\d+)\.json$/.exec(name)?.[1])
    if (!issue) return []
    const progress = await readProgressFile(port, common, issue)
    // why: a unit has an address only once spawn recorded its epoch, and none while a retirement marks it, so it opens no mailbox and sends nothing.
    if (!progress.mailEpoch || progress.retiring) return []
    return (progress.sessionId ?? null) === sessionId ? [unitAddress(issue, progress.mailEpoch)] : []
  }))
  return issues.flat()
}

/**
 * Judges whether mail may still go to an address: a coordinator's or the user's always, a unit's only while it is its issue's current address.
 * @param port - The engine calls.
 * @param address - The receiver.
 * @returns Current, ended, or unreadable with why.
 */
export async function judgeLifetime(port: EnginePort, address: string): Promise<Lifetime> {
  const unit = parseUnitAddress(address)
  if (!unit) return { kind: 'current' }
  const read = await resolveUnitAddress(port, unit.issue)
  if (read.kind === 'unreadable') return { kind: 'unreadable', error: `${read.failure.what} is unreadable (${read.failure.error}); check ${read.failure.check}` }
  return read.kind === 'found' && read.value === address ? { kind: 'current' } : { kind: 'ended' }
}

/**
 * Sends a message, as sendNudged does, for a sender whose answer does not say what became of the nudge.
 * @param port - The engine calls.
 * @param message - What to send.
 * @returns The message's id, or why it was not sent.
 */
export async function sendMail(port: EnginePort, message: Outgoing): Promise<Result<string>> {
  const sent = await sendNudged(port, message)
  return sent.isOk ? succeed(sent.value.id) : sent
}

/**
 * Sends a message under the spawn lock, as sendNudged does: its link is fenced by the hold, so it never lands once the lock is lost, and
 * recorded in the hold's ledger, so a later throw under the hold names it.
 * @param held - The held spawn lock.
 * @param port - The engine calls.
 * @param message - What to send.
 * @returns The message's id and its nudge's outcome, or why it was not sent.
 * @throws An UnansweredLinkError when the holder never answered the link: whether it was written is unknown.
 */
export function sendNudgedHeld(held: HeldLock, port: EnginePort, message: Omit<Outgoing, 'fence'>): Promise<Result<Sent> | Unsent> {
  return sendNudged(port, { ...message, fence: held })
}

/**
 * Sends a message, as sendNudged does, for a sender whose answer does not say what became of the nudge, under the spawn lock.
 * @param held - The held spawn lock.
 * @param port - The engine calls.
 * @param message - What to send.
 * @returns The message's id, or why it was not sent.
 */
export async function sendMailHeld(held: HeldLock, port: EnginePort, message: Omit<Outgoing, 'fence'>): Promise<Result<string>> {
  const sent = await sendNudgedHeld(held, port, message)
  return sent.isOk ? succeed(sent.value.id) : sent
}

/**
 * Sends a mod-written inform to a mailbox, taking a send that throws, as a failed link of its file does, for a failed send, so a caller
 * that reports several units goes on to the next and retries this one later. An inform sent under an id its caller recorded first is
 * delivered once: an attempt of that id already in the mailbox counts as sent, so a retry after a lost record never repeats it.
 * @param port - The engine calls.
 * @param to - The mailbox.
 * @param issue - The issue it is about.
 * @param body - The inform.
 * @param id - The id the caller recorded before the send, if any.
 * @param from - The sender's address, when not this session's own.
 * @returns The message's id, or why it was not sent.
 */
export async function sendModInform(port: EnginePort, to: string, issue: number, body: string, id?: string, from?: string): Promise<Result<string>> {
  const send = (recorded?: string): Promise<Result<Sent> | Unsent> =>
    sendNudged(port, { kind: 'inform', author: 'mod', to, issue, body, ...recorded ? { id: recorded } : {}, ...from ? { from } : {} }).catch((error: unknown) => fail(formatErrorLine(error)))
  const sent = await send(id)
  if (sent.isOk) return succeed(sent.value.id)
  if ('reason' in sent && sent.reason === 'present' && id) return succeed(id)
  // why: a mailbox that cannot be read to rule the id out would hold the inform back for good, so it goes out under a fresh id, a repeat being the lesser fault.
  if ('reason' in sent && sent.reason === 'unchecked') {
    const resent = await send()
    return resent.isOk ? succeed(resent.value.id) : fail(resent.error)
  }
  return fail(sent.error)
}

/**
 * Sends a message: takes the sender's address from its own records and its next sequence number under the record lock, then
 * writes the file in the receiver's tmp/ and links it into new/, never over another; once written, nudges the receiver's session.
 * @param port - The engine calls.
 * @param message - What to send.
 * @returns The message's id and its nudge's outcome, or why it was not sent, a fenced message whose lock was lost before its link included.
 * @throws An UnansweredLinkError when a fenced message's holder ended before it answered the link: whether it was written is unknown.
 */
export async function sendNudged(port: EnginePort, message: Outgoing): Promise<Result<Sent> | Unsent> {
  if (message.body.length > bodyLimit) return fail(`the text is ${message.body.length} characters, over the ${bodyLimit} a message carries: put the rest in an issue comment and send its URL`)
  const read = await readCommonDir(port)
  // read site: mailbox.sendNudged
  if (read.kind === 'absent') return fail('this session is not inside a git repository, which holds the mailboxes')
  if (read.kind === 'unreadable') return fail(`${describeReadFailure(read.failure)}; nothing was sent`)
  const common = read.value
  const own = message.from ?? message.reply?.from ?? await readOwnAddresses(port).then(addresses => addresses[0], (error: unknown) => fail(formatErrorLine(error)))
  if (typeof own === 'object') return fail(`this session's mailbox addresses could not be read (${own.error}), so nothing was sent; retry the send`)
  const from = own
  if (!from) return fail('this session has no mailbox to send from: only a coordinator session and a unit session spawn started have one')
  // why: a unit's boxes are spawn's alone, so a send to an address whose boxes a retirement moved writes nothing anywhere.
  for (const address of new Set([from, message.to])) if (!parseUnitAddress(address)) await makeMailbox(port, common, address)
  const written = await withRecordLock(async (): Promise<Result<string> | Unsent> => {
    if (message.isOwed && !await message.isOwed()) return fail('it is no longer owed, so it was not sent')
    const id = message.reply?.id ?? message.id ?? crypto.randomUUID()
    if (message.id) {
      const state = await readMailState(port, message.to, message.id)
      // why: a recorded id is sent once; a mailbox that cannot be read may already hold it.
      if (state === 'unknown') return { isOk: false, error: `message ${message.id} may be in ${message.to}'s mailbox, which could not be read, so it was not sent`, reason: 'unchecked' }
      if (state !== 'none') return { isOk: false, error: `message ${message.id} is already in ${message.to}'s mailbox, so it was not sent again`, reason: 'present' }
    }
    // why: a reply's id is derived, so a second reply to one message collides here even after the first one was read and left new/.
    if (message.reply && await hasMessage(port, common, message.to, id)) return fail(`message ${message.reply.inReplyTo} already has this session's reply, and a message is replied to once`)
    const seq = await takeSequence(port, common, from)
    const envelope: Envelope = { v: envelopeVersion, id, kind: message.kind, from, to: message.to, issue: message.issue, in_reply_to: message.reply?.inReplyTo ?? '', seq,
      created_at: new Date(await port.now()).toISOString(), expects: message.expects ?? '', attempt: 1, body: message.body, refs: message.refs ?? [],
      author: message.author ?? 'agent', options: message.options ?? [] }
    const name = mailFileName(envelope)
    const created = await atomicCreate(port, mailPath(common, message.to, 'tmp'), `${mailPath(common, message.to, 'new')}/${name}`, JSON.stringify(envelope), message.fence,
      `message ${id} in ${message.to}'s mailbox ${mailPath(common, message.to)}`)
      .catch(async (error: unknown) => {
        if (error instanceof LostFenceError) return error
        if (await isGoneUnitBox(port, common, message.to)) return 'gone' as const
        throw error
      })
    if (created instanceof LostFenceError) return fail(`this process lost the spawn lock before message ${id} was written, so it was not sent`)
    if (created === 'gone') return { isOk: false, error: `${message.to}'s mailbox is gone, as a retirement moves a unit's boxes, so nothing was sent`, reason: 'gone' }
    return created ? succeed(id) : { isOk: false, error: `message ${id} is already in ${message.to}'s mailbox, so it was not sent again`, reason: 'present' }
  })
  // why: the nudge waits on the receiver's socket, so it is sent once the record lock is free, and it writes no record, so a hold never fences it.
  if (!written.isOk) return written
  return succeed({ id: written.value, nudge: message.isNudgeSkipped ? { kind: 'none' } : await nudgeMailbox(port, message.to, nudgeText({ id: written.value, attempt: 1 }, message.to)) })
}

/**
 * Delivers a copy of a message to another mailbox, unchanged but for its receiver, so its sender, author, id and sequence stay its own,
 * and nudges the new receiver's session, unless the copy is fenced.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param envelope - The message.
 * @param to - The new receiver.
 * @param fence - The held lock whose holder links the copy, so it never lands once the lock is lost; its caller nudges after the lock is freed.
 * @returns Whether the copy was delivered; false when that mailbox already holds it.
 */
export async function redirectMail(port: EnginePort, common: string, envelope: Envelope, to: string, fence?: HeldLock): Promise<boolean> {
  await makeMailbox(port, common, to)
  const isCreated = await atomicCreate(port, mailPath(common, to, 'tmp'), `${mailPath(common, to, 'new')}/${mailFileName(envelope)}`, JSON.stringify({ ...envelope, to }), fence)
  // why: a fenced copy is linked under a host lock, which is freed before any nudge, so its holder nudges once it let go.
  if (isCreated && !fence) await nudgeMailbox(port, to, nudgeText(envelope, to))
  return isCreated
}

/**
 * Reads every message a mailbox holds, delivered or already read.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param address - The mailbox.
 * @returns The valid messages, each with the directory it is in.
 */
export async function readMailbox(port: EnginePort, common: string, address: string): Promise<BoxedEnvelope[]> {
  const read = await Promise.all((['new', 'cur'] as const).map(async box => {
    // why: a mailbox, or one of its directories, may not exist yet.
    const names = await port.files.list(mailPath(common, address, box)).catch(() => [])
    // why: a file another session moved meanwhile reads as gone.
    const parsed = await Promise.all(names.map(async ({ name }) => parseEnvelope(name, await port.files.read(`${mailPath(common, address, box)}/${name}`).catch(() => ''), address)))
    return parsed.flatMap(envelope => envelope ? [{ box, envelope }] : [])
  }))
  return read.flat()
}

/**
 * Reads a mailbox's unread messages strictly, each with when its file reached new/: a directory that may exist but cannot be listed, or
 * a listed file that cannot be read and is not proven gone, as one the receiver acknowledged meanwhile is, knows nothing, never no mail.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param address - The mailbox.
 * @returns The valid unread messages, or why they cannot be known.
 */
export async function readUnreadStrictly(port: EnginePort, common: string, address: string): Promise<Result<UnreadEntry[]>> {
  const directory = mailPath(common, address, 'new')
  const listed = await listBoxEntries(port, common, address, 'new')
  if (listed === null) return fail(`${directory} cannot be listed`)
  const entries = await Promise.all(listed.map(async ({ name, mtimeMs }): Promise<Result<UnreadEntry[]>> => {
    const file = `${directory}/${name}`
    const text = await settle(port.files.read(file))
    if (!text.isOk) return await isAbsent(port.files, file) ? succeed([]) : fail(`${file} cannot be read: ${text.error}`)
    const envelope = parseEnvelope(name, text.value, address)
    return succeed(envelope ? [{ envelope, file, delivered: readDeliveryTime(mtimeMs) }] : [])
  }))
  const failed = entries.find(entry => !entry.isOk)
  return failed ?? succeed(entries.flatMap(entry => entry.isOk ? entry.value : []))
}

/**
 * Reads when a message reached new/: its file's time there, as new/'s listing gives it, since a retry re-creates the file while the
 * envelope keeps its first time.
 * @param mtimeMs - The file's time in the listing.
 * @returns The time, or why it cannot be read, which no caller takes for fresh.
 */
function readDeliveryTime(mtimeMs: number): Result<number> {
  return Number.isFinite(mtimeMs) ? succeed(mtimeMs) : fail(`its listing names no time (${String(mtimeMs)})`)
}

/**
 * Moves messages a person was shown from new/ to cur/, the transport ack of a mailbox no model reads.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param address - The mailbox.
 * @param mail - The messages shown.
 * @returns Once moved; one another session moved first is left as it is.
 */
export async function markShown(port: EnginePort, common: string, address: string, mail: readonly Envelope[]): Promise<void> {
  for (const envelope of mail) {
    await executeProcess(port.processes, ['mv', '-f', '--', `${mailPath(common, address, 'new')}/${mailFileName(envelope)}`, `${mailPath(common, address, 'cur')}/${mailFileName(envelope)}`])
  }
}

/**
 * Finds a message in a mailbox, delivered or already read, by its id, whatever its attempt.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param address - The mailbox.
 * @param id - The message's id.
 * @returns The message as its first valid file holds it, or null when the mailbox holds none.
 */
export async function findMessage(port: EnginePort, common: string, address: string, id: string): Promise<Envelope | null> {
  for (const box of ['new', 'cur'] as const) {
    // why: a mailbox, or one of its directories, may not exist yet.
    for (const { name } of await port.files.list(mailPath(common, address, box)).catch(() => [])) {
      if (!name.startsWith(`${id}.`)) continue
      // why: a file another injection moved meanwhile reads as gone.
      const envelope = parseEnvelope(name, await port.files.read(`${mailPath(common, address, box)}/${name}`).catch(() => ''), address)
      if (envelope?.id === id) return envelope
    }
  }
  return null
}

/**
 * Tells whether a mailbox holds a message, delivered or already read.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param address - The mailbox.
 * @param id - The message's id.
 * @returns Whether a file of it is in new/ or cur/.
 */
export async function hasMessage(port: EnginePort, common: string, address: string, id: string): Promise<boolean> {
  const names = await Promise.all((['new', 'cur'] as const).map(box => port.files.list(mailPath(common, address, box)).catch(() => [])))
  return names.flat().some(({ name }) => name.startsWith(`${id}.`))
}

/**
 * Reads the unread mail of this session's mailboxes in injection order; a file that fails validation is moved to bad/.
 * @param port - The engine calls.
 * @returns The messages, still unread; none when the git common directory is absent or cannot be read, so nothing is delivered on doubt.
 */
async function readUnreadMail(port: EnginePort): Promise<Delivery[]> {
  const commonRead = await readCommonDir(port)
  // read site: mailbox.readUnreadMail
  if (commonRead.kind !== 'found') return []
  const common = commonRead.value
  const read = await Promise.all((await readOwnAddresses(port)).map(async address => {
    // why: the mailbox exists only once something was sent to it or its session watched it.
    const names = await port.files.list(mailPath(common, address, 'new')).catch(() => [])
    const mail = await Promise.all(names.map(async ({ name }): Promise<Delivery[]> => {
      const path = `${mailPath(common, address, 'new')}/${name}`
      // why: a file another injection already moved reads as gone.
      const text = await port.files.read(path).catch(() => null)
      if (text === null) return []
      const envelope = parseEnvelope(name, text, address)
      if (envelope) return [{ address, name, envelope }]
      if (!parseUnitAddress(address)) await makeMailbox(port, common, address)
      const quarantined = `${mailPath(common, address, 'bad')}/${name}`
      const moved = await executeProcess(port.processes, ['mv', '-f', '--', path, quarantined])
      // why: a quarantined file keeps its receiver's owed mail unknown, so its row names it until the user removes or restores it.
      if (moved.exitCode === 0) raiseCorruptFault(quarantined)
      return []
    }))
    return mail.flat()
  }))
  return orderMail(read.flat())
}

/**
 * Writes the transport ack of messages the model was given: each moves from new/ to cur/, so it is never delivered as new again. A move
 * that did not finish is judged by both boxes as read now, never by its exit alone.
 * @param port - The engine calls.
 * @param mail - The messages injected.
 * @returns The messages to show, a note for each whose acknowledgement did not finish, and the ids of the steps a note said were not
 * applied. Nothing is acknowledged when the git common directory is absent or cannot be read.
 */
async function acknowledgeMail(port: EnginePort, mail: readonly Delivery[]): Promise<Acknowledged> {
  const commonRead = await readCommonDir(port)
  // read site: mailbox.acknowledgeMail
  if (commonRead.kind !== 'found') return { moved: [], notes: [], withheld: [] }
  const common = commonRead.value
  const results = await Promise.all(mail.map(async (delivery): Promise<{ delivery: Delivery; outcome: AckOutcome }> => {
    const unread = `${mailPath(common, delivery.address, 'new')}/${delivery.name}`
    const read = `${mailPath(common, delivery.address, 'cur')}/${delivery.name}`
    // why: one rejected move never takes the others' delivery with it.
    const run = await executeProcess(port.processes, ['mv', '-f', '--', unread, read]).then(output => ({ output }), (error: unknown) => ({ error }))
    if ('output' in run && run.output.exitCode === 0) {
      // why: a reply deadline runs from the ack, so the file takes the ack's time; a failed touch still delivers, the deadline then running from the send.
      await executeProcess(port.processes, ['touch', '-c', '--', read]).catch(() => null)
      return { delivery, outcome: { kind: 'moved' } }
    }
    const why = 'error' in run ? formatErrorLine(run.error) : run.output.stderr.trim().split('\n')[0] || `mv exited ${run.output.exitCode}`
    const end = 'output' in run || !isUncertainEnd(run.error) ? 'definite' : isExitProven(run.error) ? 'exited' : 'unproven'
    return { delivery, outcome: await judgeAck(port, common, delivery, why, end) }
  }))
  return {
    moved: results.filter(each => each.outcome.kind === 'moved' || each.outcome.kind === 'shown').map(each => each.delivery),
    notes: results.flatMap(({ delivery, outcome }) => outcome.kind === 'note' || outcome.kind === 'shown' ? [{ id: delivery.envelope.id, text: outcome.text }] : []),
    withheld: results.filter(({ delivery, outcome }) => outcome.kind === 'note' && delivery.envelope.kind === 'step').map(each => each.delivery.envelope.id),
  }
}

/**
 * Judges a message whose acknowledging `mv` failed by both boxes as read now, by the first row that matches: a definite end with the file
 * gone was another injection's claim; a box that cannot be read leaves its state unknown; a definite end, or an uncertain one whose child
 * provably exited, with the file still in new/ leaves it unread; an uncertain end that cannot prove the exit may still rename it, so its
 * body is shown now, a step left unapplied; a file in cur/ is shown, possibly twice; a file in neither box was set aside.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param delivery - The message.
 * @param why - How the move ended.
 * @param end - Whether the move ended definitely, uncertainly with its exit proven, or uncertainly without proof.
 * @returns The outcome.
 */
async function judgeAck(port: EnginePort, common: string, delivery: Delivery, why: string, end: 'definite' | 'exited' | 'unproven'): Promise<AckOutcome> {
  const presence = async (box: 'new' | 'cur'): Promise<Presence> => {
    const names = await listBox(port, common, delivery.address, box)
    return names === null ? 'unreadable' : names.includes(delivery.name) ? 'present' : 'absent'
  }
  const [source, target] = await Promise.all([presence('new'), presence('cur')])
  const id = delivery.envelope.id
  const lead = `the acknowledgement of ${id} did not finish (${why})`
  const paths = `${mailPath(common, delivery.address, 'new')}/${delivery.name} and ${mailPath(common, delivery.address, 'cur')}/${delivery.name}`
  const isStep = delivery.envelope.kind === 'step'
  if (end === 'definite' && source === 'absent') return { kind: 'none' }
  if (source === 'unreadable' || target === 'unreadable') {
    return { kind: 'note', text: `${lead}, and new/ or cur/ cannot be read: whether it is unread or acknowledged is unknown${isStep ? '; its claim is uncertain, so it was not applied' : ''}; check ${paths}` }
  }
  if (source === 'present' && end !== 'unproven') return { kind: 'note', text: `${lead}; it is still unread; the next prompt, Stop or denied call takes it again` }
  if (source === 'present') {
    const again = `${lead}; it is still in new/, a killed mv may yet move it, and a later injection may show it again: act on ${id} once`
    // why: a step is applied only once it is claimed in cur/, where recovery finds it, so an unproven move leaves it to the next injection.
    return isStep ? { kind: 'note', text: `${again}; its claim is uncertain, so it was not applied now` } : { kind: 'shown', text: again }
  }
  if (target === 'present') return { kind: 'shown', text: `${lead}; it is now in cur/, and another injection of this session may also have shown it: act on ${id} once` }
  return { kind: 'note', text: `${id} is not in new/ or cur/: it may have been set aside as stale or archived${isStep ? '; its claim is uncertain, so it was not applied' : ''}; check ${paths}` }
}

/**
 * Reads the unread mail an injection would deliver, in injection order, setting aside each message whose expects no longer holds.
 * @param port - The engine calls.
 * @returns The deliverable messages.
 */
async function readDeliverableMail(port: EnginePort): Promise<Delivery[]> {
  const listed = await readUnreadMail(port)
  // why: a message whose dead letter exists was claimed before it left new/, so it is never delivered, and the move aside is completed.
  const withheld = await Promise.all(listed.map(delivery => withholdDeadLettered(port, delivery.address, delivery.name, delivery.envelope.id)))
  const unread = listed.filter((_, index) => !withheld[index])
  const stale = await Promise.all(unread.map(delivery => readStaleness(port, delivery.envelope.expects)))
  // why: a message whose expects no longer holds was written for a state that is gone, so it is never acknowledged, injected or rung for.
  for (const [index, delivery] of unread.entries()) {
    const reason = stale[index]
    if (reason) await setStaleAside(port, delivery.address, delivery.name, delivery.envelope, reason)
  }
  return unread.filter((_, index) => !stale[index])
}

/**
 * Takes and acknowledges all unread mail of this session's mailboxes, in injection order.
 * @param port - The engine calls.
 * @returns The messages to show, a note for each whose acknowledgement did not finish, and the ids of the steps a note said were not
 * applied, which the same injection's recovery must leave to the next one.
 */
export async function takeEnvelopes(port: EnginePort): Promise<TakenEnvelopes> {
  const { moved, notes, withheld } = await acknowledgeMail(port, await readDeliverableMail(port))
  return { envelopes: moved.map(delivery => delivery.envelope), notes, withheld }
}

/**
 * Reads the step messages this unit session claimed and still owes a done: in cur/ of its own unit mailbox, with no reply in their
 * sender's mailbox. A step stays there from its claim until its done, so a throw or a kill between the two leaves it here to recover.
 * @param port - The engine calls.
 * @returns The claimed steps, none outside a unit session or a repository; rejects when a mailbox it reads could not be listed, or the git
 * common directory could not be read, since claimed is then unknown.
 */
export async function readClaimedSteps(port: EnginePort): Promise<Envelope[]> {
  const read = await readCommonDir(port)
  // read site: mailbox.readClaimedSteps
  if (read.kind === 'unreadable') throw new Error(describeReadFailure(read.failure))
  if (read.kind === 'absent') return []
  const common = read.value
  const unit = (await readOwnAddresses(port)).find(address => parseUnitAddress(address) !== null)
  if (!unit) return []
  const owed = await readOwedMailStrictly(port, common, unit)
  if (!isMail(owed)) throw new Error(`the mailbox of ${unit}, or of a sender it owes a reply, could not be read: ${describeMailFault(owed).failure}`)
  const steps = owed.filter(envelope => envelope.kind === 'step')
  const claimed = await Promise.all(steps.map(envelope => isInBox(port, common, unit, 'cur', envelope.id)))
  if (claimed.includes(null)) throw new Error(`${mailPath(common, unit, 'cur')} could not be listed`)
  return steps.filter((_, index) => claimed[index])
}

/**
 * Creates this session's mailboxes and the user's, and names the directory the user-mail notice watches: the user's new/, watched by
 * every session so whichever becomes the coordinator later already notifies.
 * @param port - The engine calls.
 * @returns The directories to watch, none when the git common directory is absent or cannot be read.
 */
export async function openOwnMailboxes(port: EnginePort): Promise<string[]> {
  const read = await readCommonDir(port)
  // read site: mailbox.openOwnMailboxes
  if (read.kind !== 'found') return []
  const common = read.value
  // why: a unit's boxes are spawn's alone, so a session's mailbox opening never creates one a retirement moved away.
  for (const address of [...(await readOwnAddresses(port)).filter(address => !parseUnitAddress(address)), userAddress]) await makeMailbox(port, common, address)
  return [mailPath(common, userAddress, 'new')]
}

/**
 * Reads the cancels this unit session holds and owes a done, from arrival, read or not. Who can owe one comes from the declared issues
 * of one raw engine snapshot, and each declared issue's spawn record is read once, that one snapshot giving both the session it names
 * and the address its epoch makes; a record of an issue this session did not declare never touches it.
 * @param port - The engine calls.
 * @param state - The raw engine snapshot the caller already holds, read here when not given.
 * @returns The cancels; absent outside a unit session or a repository; unreadable when the engine state, the git common directory, an
 * own spawn record or the owed mail cannot be read, or a retirement marks the unit, so a cancel may be owed.
 */
export async function readOwedCancels(port: EnginePort, state?: SessionRecord): Promise<Read<Envelope[]>> {
  const held = state ? { kind: 'found' as const, value: state } : await readSeededState(port)
  if (held.kind !== 'found') return held
  const issues = held.value.unit?.issues ?? []
  if (isCoordinatorSession(held.value) || !issues.length) return { kind: 'absent' }
  const read = await readCommonDir(port)
  // read site: mailbox.readOwedCancels
  if (read.kind !== 'found') return read
  const common = read.value
  const sessionId = await port.readSessionId()
  const addresses: string[] = []
  for (const issue of issues) {
    const snapshot = await readSpawnRecord(port, common, issue)
    if (snapshot.kind === 'unreadable') return snapshot
    if (snapshot.kind === 'absent' || (snapshot.value.sessionId ?? null) !== sessionId) continue
    const { retiring, mailEpoch } = snapshot.value
    if (retiring) return { kind: 'unreadable', failure: { what: `#${issue}'s unit`, error: `it is being retired (retirement ${retiring} is unfinished)`, check: progressPath(common, issue) } }
    if (mailEpoch) addresses.push(unitAddress(issue, mailEpoch))
  }
  if (!addresses.length) return { kind: 'absent' }
  const cancels: Envelope[] = []
  for (const address of addresses) {
    const owed = await readOwedMailStrictly(port, common, address)
    if (!isMail(owed)) return { kind: 'unreadable', failure: toMailReadFailure(owed) }
    cancels.push(...owed.filter(envelope => envelope.kind === 'cancel'))
  }
  return { kind: 'found', value: cancels }
}

/**
 * Names the directory a cancel for this unit arrives in, which a long wait watches so a cancel reaches it within a second.
 * @param port - The engine calls.
 * @returns The unit mailbox's new/ directory, or undefined outside a delegated unit or a repository, which no cancel reaches.
 * @throws When the git common directory cannot be read: whether a cancel can reach this session is then unknown.
 */
export async function readCancelMailbox(port: EnginePort): Promise<string | undefined> {
  const read = await readCommonDir(port)
  // read site: mailbox.readCancelMailbox
  if (read.kind === 'unreadable') throw new Error(describeReadFailure(read.failure))
  if (read.kind === 'absent') return undefined
  const unit = (await readOwnAddresses(port)).find(address => parseUnitAddress(address) !== null)
  return unit ? mailPath(read.value, unit, 'new') : undefined
}

/**
 * Removes a mailbox's staged files a crashed send left behind.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param expiry - Files older than this, in epoch ms, are removed.
 * @returns Once every mailbox's tmp/ was swept.
 */
export async function sweepMailStaging(port: EnginePort, common: string, expiry: number): Promise<void> {
  // why: the mail directory may not exist yet.
  for (const { name: address } of await port.files.list(recordsPath(common, 'mail')).catch(() => [])) {
    const staging = `${recordsPath(common, 'mail')}/${address}/tmp`
    for (const { name, mtimeMs } of await port.files.list(staging).catch(() => [])) {
      if (name.startsWith('.tmp-') && mtimeMs < expiry) await removeFile(port.processes, `${staging}/${name}`)
    }
  }
}

/**
 * Creates a unit's boxes, which spawn alone does, once its record holds the epoch the address carries.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param address - The unit's address.
 * @returns Once they exist.
 * @throws When they cannot be created.
 */
export async function createUnitMailbox(port: EnginePort, common: string, address: string): Promise<void> {
  await makeMailbox(port, common, address)
}

/**
 * Tells whether a send failed on a unit's boxes that are proven gone: only an ancestor's listing proves new/ absent.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param address - The receiver.
 * @returns Whether the receiver is a unit whose new/ is proven absent; false when that cannot be read.
 */
export async function isGoneUnitBox(port: EnginePort, common: string, address: string): Promise<boolean> {
  return !!parseUnitAddress(address) && await isConfirmedAbsent(port, mailPath(common, address, 'new'))
}

/**
 * Creates a mailbox's directories.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param address - The participant.
 * @returns Once they exist.
 */
async function makeMailbox(port: EnginePort, common: string, address: string): Promise<void> {
  // why: left unfenced under a hold, since empty boxes a lost lock leaves behind hold no message and the next send creates them anyway.
  const run = await executeProcess(port.processes, ['mkdir', '-p', '--', ...mailBoxes.map(box => mailPath(common, address, box))])
  if (run.exitCode !== 0) throw new Error(run.stderr || `the mailbox of ${address} could not be created`)
}

/**
 * Takes a sender's next sequence number; the caller holds the record lock.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param from - The sender.
 * @returns The number, from 1.
 */
async function takeSequence(port: EnginePort, common: string, from: string): Promise<number> {
  const path = `${mailPath(common, from)}/seq.json`
  const last: unknown = await readJson(port.files, path)
  const next = (typeof last === 'number' && Number.isSafeInteger(last) && last > 0 ? last : 0) + 1
  // why: left unfenced under a hold, since a number a lost lock burns only leaves a gap, and a sequence only orders one sender's mail.
  await atomicReplace(port, path, JSON.stringify(next))
  return next
}

/**
 * Reads where a message stands in its receiver's mailbox, whatever its attempt: the transport ack is the move of any attempt from new/ to cur/.
 * @param port - The engine calls.
 * @param to - The receiver's address.
 * @param id - The message's id.
 * @returns `unread` in new/, `acknowledged` in cur/, `none` when neither holds it, and `unknown` when a directory of the mailbox could not be read.
 */
export async function readMailState(port: EnginePort, to: string, id: string): Promise<'unread' | 'acknowledged' | 'none' | 'unknown'> {
  const read = await readCommonDir(port)
  // read site: mailbox.readMailState
  if (read.kind !== 'found') return 'unknown'
  const common = read.value
  // why: an ack only moves a file from new/ to cur/, so new/ listed first never misses a message the receiver takes between the two listings.
  const isUnread = await isInBox(port, common, to, 'new', id)
  if (isUnread) return 'unread'
  const isRead = await isInBox(port, common, to, 'cur', id)
  if (isRead) return 'acknowledged'
  return isRead === null || isUnread === null ? 'unknown' : 'none'
}

/**
 * Reads whether a message reached a mailbox, as a delivery fact: told once any attempt of it is in new/ or cur/, owed once both are
 * proven to hold none, unknown with why otherwise; new/ is listed first, so an ack between the two listings is never missed.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param to - The mailbox.
 * @param id - The message's id.
 * @returns The fact.
 */
export async function readDeliveryFact(port: EnginePort, common: string, to: string, id: string): Promise<DeliveryFact> {
  for (const box of ['new', 'cur'] as const) {
    const isThere = await isInBox(port, common, to, box, id)
    if (isThere === null) return { kind: 'unknown', why: `${mailPath(common, to, box)} cannot be listed` }
    if (isThere) return { kind: 'told' }
  }
  return { kind: 'owed' }
}

/**
 * Tells whether a mailbox directory holds any attempt of a message.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param address - The mailbox.
 * @param box - The directory.
 * @param id - The message's id.
 * @returns Whether a file of it is there, null when the directory exists but could not be listed.
 */
async function isInBox(port: EnginePort, common: string, address: string, box: 'new' | 'cur', id: string): Promise<boolean | null> {
  const names = await listBox(port, common, address, box)
  return names && names.some(name => /^(.+)\.\d+\.json$/.exec(name)?.[1] === id)
}

/**
 * Lists a mailbox directory's file names, telling a directory not created yet from one that could not be listed.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param address - The mailbox.
 * @param box - The directory.
 * @returns The names, none for a directory confirmed missing, or null when the directory may exist but could not be listed.
 */
async function listBox(port: EnginePort, common: string, address: string, box: MailBox): Promise<string[] | null> {
  return (await listBoxEntries(port, common, address, box))?.map(entry => entry.name) ?? null
}

/**
 * Lists a mailbox directory's files with their times, telling a directory not created yet from one that could not be listed.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param address - The mailbox.
 * @param box - The directory.
 * @returns The entries, none for a directory confirmed missing, or null when the directory may exist but could not be listed.
 */
async function listBoxEntries(port: EnginePort, common: string, address: string, box: MailBox): Promise<{ name: string; mtimeMs: number }[] | null> {
  const directory = mailPath(common, address, box)
  const listed = await port.files.list(directory).then(entries => entries.map(({ name, mtimeMs }) => ({ name, mtimeMs })), () => null)
  if (listed) return listed
  const isPresent = !await isAbsent(port.files, directory)
  return isPresent ? null : []
}

/**
 * Tells whether an acknowledged message is closed: replied to, or an assign a later cancel's done closed.
 * @param port - The engine calls.
 * @param to - The address the message was sent to.
 * @param id - The message's id.
 * @returns Whether it is closed; false when no attempt of the message is in cur/; null when a mailbox it needs could not be read.
 */
export async function isMailAnswered(port: EnginePort, to: string, id: string): Promise<boolean | null> {
  const read = await readCommonDir(port)
  // read site: mailbox.isMailAnswered
  if (read.kind !== 'found') return null
  const common = read.value
  const isRead = await isInBox(port, common, to, 'cur', id)
  if (!isRead) return isRead
  const owed = await readOwedMailStrictly(port, common, to)
  return isMail(owed) ? !owed.some(envelope => envelope.id === id) : null
}

/**
 * Reads every message a mailbox holds, delivered or already read, one per id.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param address - The mailbox.
 * @returns The valid messages.
 */
export async function readAllMail(port: EnginePort, common: string, address: string): Promise<Envelope[]> {
  // why: a mailbox, or one of its directories, may not exist yet.
  const mail = await readMailOrFault(port, common, address, 'lenient')
  return isMail(mail) ? mail : []
}

/**
 * Lists mailbox directories one at a time, in the order given, so a message an ack moves from new/ to cur/ between two listings is still in one of them.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param address - The mailbox.
 * @param boxes - The directories, new/ first.
 * @param isLenient - Whether a directory that could not be listed reads as empty.
 * @returns Each directory's names, null for one a lenient read could not list, or the first directory a strict read could not list.
 */
async function listBoxesInOrder(port: EnginePort, common: string, address: string, boxes: readonly MailBox[], isLenient: boolean): Promise<ListedBox[] | MailFault> {
  const [box, ...rest] = boxes
  if (!box) return []
  const directory = mailPath(common, address, box)
  const names = await listBox(port, common, address, box)
  if (!isLenient && names === null) return { kind: 'list', directory }
  const later = await listBoxesInOrder(port, common, address, rest, isLenient)
  return Array.isArray(later) ? [{ box, directory, names }, ...later] : later
}

/**
 * Reads every message a mailbox holds, one per id. A strict or sender read lists new/, then cur/, then bad/: a new/ file gone before
 * its read is looked up in cur/, then in the stale set-aside archive, and only a proven set-aside clears it. An unlisted directory, an
 * unread file or a failed lookup is a fault. A message file whose envelope does not parse, or any message file in bad/, is one too for
 * the receiver's strict read, but for a corrupt attempt whose id has a valid live attempt; a sender's read, for its replies, leaves it
 * out instead, raising the Mail fault that names it, since a dropped reply only adds to what is owed. Only a file named as a message is one.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param address - The mailbox.
 * @param reading - Strict, sender, or lenient: new/ and cur/ only, skipping whatever cannot be listed or read.
 * @returns The valid messages, or the first fault of a strict or sender read.
 */
async function readMailOrFault(port: EnginePort, common: string, address: string, reading: MailReading): Promise<Envelope[] | MailFault> {
  const isLenient = reading === 'lenient'
  const listing = await listBoxesInOrder(port, common, address, isLenient ? ['new', 'cur'] : ['new', 'cur', 'bad'], isLenient)
  if (!Array.isArray(listing)) return listing
  const read = await Promise.all(listing.flatMap(({ box, names }) => (names ?? []).filter(name => !name.startsWith('.tmp-'))
    .map(name => readMailFile(port, common, address, box, name, isLenient))))
  const fault = read.find((each): each is MailFault => 'kind' in each)
  if (fault) return fault
  const files = read.filter((each): each is MailFile | MailFile[] => !('kind' in each)).flat()
  const valid = files.flatMap(file => file.envelope ? [file.envelope] : [])
  const ids = new Set(valid.map(envelope => envelope.id))
  // why: a retry's corrupt attempt next to a valid live one of the same id never hides or unknowns that message.
  const corrupt = files.filter(file => !file.envelope && /^.+\.\d+\.json$/.test(file.name) && !ids.has(/^(.+)\.\d+\.json$/.exec(file.name)?.[1] ?? ''))
  if (!isLenient) syncCorruptFaults(mailPath(common, address), corrupt)
  const counted = reading === 'strict' ? corrupt[0] : undefined
  if (counted) return toMailFault(`${counted.directory}/${counted.name}`)
  return valid.filter((envelope, index) => valid.findIndex(other => other.id === envelope.id) === index)
}

/**
 * Reads one listed mail file. A new/ file gone before its read was acknowledged to cur/, where it is read, or set aside as stale, which
 * no longer owes it; a bad/ file is never read, since it never counts as a valid message.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param address - The mailbox.
 * @param box - The directory it was listed in.
 * @param name - The file's name.
 * @param isLenient - Whether a file that cannot be read is skipped.
 * @returns The file, none when it was set aside or a lenient read could not read it, or the fault of a strict read.
 */
async function readMailFile(port: EnginePort, common: string, address: string, box: MailBox, name: string, isLenient: boolean): Promise<MailFile | MailFile[] | MailFault> {
  const directory = mailPath(common, address, box)
  if (box === 'bad') return { directory, name, envelope: null }
  const text = await settle(port.files.read(`${directory}/${name}`))
  if (text.isOk) return { directory, name, envelope: parseEnvelope(name, text.value, address) }
  if (isLenient) return []
  const fault: MailFault = { kind: 'read', directory, file: name }
  if (box !== 'new' || !await isAbsent(port.files, `${directory}/${name}`)) return fault
  const acked = mailPath(common, address, 'cur')
  const moved = await settle(port.files.read(`${acked}/${name}`))
  if (moved.isOk) return { directory: acked, name, envelope: parseEnvelope(name, moved.value, address) }
  if (!await isAbsent(port.files, `${acked}/${name}`)) return { kind: 'read', directory: acked, file: name }
  const asidePath = staleAsidePath(common, name)
  const aside = await settle(port.files.exists(asidePath))
  if (!aside.isOk) return { kind: 'lookup', path: asidePath }
  return aside.value ? [] : fault
}

/**
 * Keeps the Mail fault rows of a mailbox's files that fail validation in step with its last strict read: each one raises its row, and a
 * row whose file the read no longer counts clears.
 * @param mailbox - The mailbox's directory.
 * @param corrupt - The files the read found failing validation.
 */
function syncCorruptFaults(mailbox: string, corrupt: readonly MailFile[]): void {
  const paths = corrupt.map(file => `${file.directory}/${file.name}`)
  for (const key of [...sessionMemory.faults.keys()]) {
    if (key.startsWith(`${corruptFault}${mailbox}/`) && !paths.includes(key.slice(corruptFault.length))) clearFault(key)
  }
  for (const path of paths) raiseCorruptFault(path)
}

/**
 * Raises the Mail fault row of a mail file that fails validation, which keeps its receiver's owed mail unknown until the user deals with it.
 * @param path - The file.
 */
function raiseCorruptFault(path: string): void {
  const { failure, check } = describeMailFault(toMailFault(path))
  raiseFault(`${corruptFault}${path}`, { kind: 'mail-fault', cause: failure, text: `${failure}; ${check}` })
}

/**
 * Names a mail file's validation fault from its path: quarantined in bad/, or an envelope that does not parse.
 * @param path - The file.
 * @returns The fault.
 */
function toMailFault(path: string): MailFault {
  const slash = path.lastIndexOf('/')
  const directory = path.slice(0, slash)
  return { kind: directory.endsWith('/bad') ? 'quarantined' : 'parse', directory, file: path.slice(slash + 1) }
}

/**
 * Reads every message a mailbox holds, one per id, strictly: a directory that cannot be listed, a file that cannot be read, or a message
 * file whose envelope does not parse or that waits in bad/ knows nothing, never no mail.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param address - The mailbox.
 * @returns The messages, or the first directory or file the read failed on.
 */
export function readMailStrictly(port: EnginePort, common: string, address: string): Promise<Envelope[] | MailFault> {
  return readMailOrFault(port, common, address, 'strict')
}

/**
 * Reads the messages a participant still owes a reply, as collectOwed defines them: its own mailbox strictly, and each sender's for its
 * replies, which leaves a malformed entry out with a Mail fault rather than unknowing every receiver of that sender.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param address - The receiver.
 * @returns The owed messages, or the first fault of a mailbox they depend on.
 */
export function readOwedMailStrictly(port: EnginePort, common: string, address: string): Promise<Envelope[] | MailFault> {
  return collectOwed(address, (each, role) => readMailOrFault(port, common, each, role === 'receiver' ? 'strict' : 'sender'))
}

/**
 * Words a mailbox fault for a reader who checks it by hand.
 * @param fault - The fault.
 * @returns What the mod could not do, and the command that checks it; a file that fails validation is removed, or repaired and moved
 * back to cur/, since a reply finds its message in new/ and cur/ alone.
 */
export function describeMailFault(fault: MailFault): MailFaultText {
  if (fault.kind === 'lookup') return { failure: `could not tell whether ${fault.path} exists`, check: `check with ls -l ${fault.path}` }
  if (fault.kind === 'list') return { failure: `could not list ${fault.directory}`, check: `check with ls ${fault.directory}` }
  const path = `${fault.directory}/${fault.file}`
  if (fault.kind === 'read') return { failure: `could not read ${fault.file} in ${fault.directory}`, check: `check with cat ${path}` }
  const mailbox = fault.directory.slice(0, fault.directory.lastIndexOf('/'))
  return { failure: fault.kind === 'quarantined' ? `found ${fault.file} quarantined in ${fault.directory}` : `could not parse the envelope of ${fault.file} in ${fault.directory}`,
    check: `check with cat ${path}, then remove it, or repair it and move it back to ${mailbox}/cur/` }
}

/**
 * Turns a mailbox fault into the read failure an unknown owed state names.
 * @param fault - The fault.
 * @returns The failure.
 */
function toMailReadFailure(fault: MailFault): ReadFailure {
  const { failure, check } = describeMailFault(fault)
  return { what: 'this unit\'s owed mail', error: failure, check: check.replace(/^check with /, '') }
}

/**
 * Reads the messages a receiver still owes a reply through a mailbox reader: an assign, cancel, question or step that no message from
 * it in its sender's mailbox names in `in_reply_to`; an assign received before a cancel it replied done to is closed by that done.
 * @param address - The receiver.
 * @param read - Reads a mailbox as the receiver's or as a sender's, or why it could not be read.
 * @returns The owed messages, or the first failure of a mailbox they depend on.
 */
async function collectOwed<F>(address: string, read: (address: string, role: 'receiver' | 'sender') => Promise<Envelope[] | F>): Promise<Envelope[] | F> {
  const received = await read(address, 'receiver')
  if (!isMail(received)) return received
  const opened = received.filter(envelope => ['assign', 'cancel', 'question', 'step'].includes(envelope.kind))
  const senders = [...new Set(opened.map(envelope => envelope.from))]
  const boxes: (Envelope[] | F)[] = []
  for (const sender of senders) boxes.push(await read(sender, 'sender'))
  const failed = boxes.find(box => !isMail(box))
  if (failed !== undefined && !isMail(failed)) return failed
  const replies = boxes.flatMap(box => isMail(box) ? box : []).filter(envelope => envelope.from === address)
  const isReplied = (envelope: Envelope): boolean => replies.some(reply => reply.in_reply_to === envelope.id)
  const closers = opened.filter(envelope => envelope.kind === 'cancel' && isReplied(envelope))
  // why: one sender's seq orders its messages even when their timestamps tie; across senders only the clock does.
  const isBefore = (assign: Envelope, cancel: Envelope): boolean => assign.from === cancel.from ? assign.seq < cancel.seq : assign.created_at <= cancel.created_at
  return opened.filter(envelope => !isReplied(envelope) && !(envelope.kind === 'assign' && closers.some(cancel => isBefore(envelope, cancel))))
}

/**
 * Tells a mailbox read's messages from its failure.
 * @param read - What a mailbox read returned.
 * @returns Whether it holds the messages.
 */
function isMail<F>(read: Envelope[] | F): read is Envelope[] {
  return Array.isArray(read)
}
