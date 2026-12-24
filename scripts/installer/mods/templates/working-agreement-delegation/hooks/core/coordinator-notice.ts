import { composeHandoffCorrection, composeHandoffNotice, composePermissionNotice, composeStepOrderNotice, composeToolsNotice, composeTurnNotice, isNoticeOwed, parseNoticeRecord, recordHandoffNotice, recordNotice } from '../domain/notice'
import type { Notice, NoticeRecord, UnitTurn } from '../domain/notice'
import type { DelegationScope } from '../../types'
import { isNonEmptyString, isRecord } from '../lib/guards'
import { readJson, readRecordFile } from '../lib/json'
import type { Read } from '../lib/read'
import { fail, formatErrorLine, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { bodyLimit, clipText, coordinatorAddress, parseUnitAddress } from '../domain/mail'
import { formatIssueReferences } from '../domain/messages'
import { readLiveDelegation, readLiveScope, recordedParents } from './delegation-coverage'
import type { EnginePort } from './engine-port'
import { clearFault, raiseFault, readFault, readFaultKind } from './delegation-faults'
import { readCarriedFrom, readOwnAddresses, sendMail, sendModInform, speaksFor } from './mailbox'
import type { Unsent } from './mailbox'
import { atomicReplace } from './delegation-store'
import { readOwnRecord } from './core-read'
import type { OwnRecord } from './core-read'
import { readCommonDir, layerPath, noticePath } from './delegation-records'
import { describeReadFailure } from '../domain/read-direction'
import { withLayerLock } from './delegation-memory'
import { describeNoAddress, readSpawnedSessionId, resolveUnitAddress } from './spawn-record'
import { moduleState } from '../lib/module-state'

/**
 * The tools notice a unit's address owes or sent: its key, its text, the id it is sent under, recorded before the send so it is
 * delivered once whatever load sends it, and whether it was sent.
 */
interface ToolsNoticeRecord { v: 1; key: string; text: string; id: string; isSent: boolean }

/** The step a notice names, with the skill that runs it when one does. */
interface NoticedStep { id: string; label: string; skill?: string }

/** One handoff text the layer sends a coordinator: its key, whether it is a notice or a correction, its text, the id it is sent under and whether it was sent. */
interface HandoffMail { key: string; kind: 'notice' | 'correction'; text: string; mailId: string; isSent: boolean }

/** The handoff texts a unit branch owes or sent, newest last, each kept before its send so it goes out once under one id. */
interface HandoffMails { v: 1; mails: HandoffMail[] }

/** What became of one handoff text's send: sent; dropped where no coordinator delegates the unit; or held, owed still, with why. */
type Delivery = { kind: 'sent' } | { kind: 'dropped' } | { kind: 'held'; why: string }

/** The fault a handoff text that cannot be sent holds until a send of the owed texts runs through. */
const handoffNoticeFault = 'handoff-notice'

// why: a failure's own send and the tick may both find a notice owed; one send at a time keeps it to one message, and a call made while one runs runs it once more after, since what it found owed may have come after that send read.
const handoffSends = moduleState(() => ({ inFlight: null as Promise<void> | null, isRerun: false }))
// why: the session start, a late registration's answer, the tick and the turn end may all find the tools notice owed at once.
const toolsSends = moduleState(() => ({ inFlight: null as Promise<void> | null }))

// why: a session with no mailbox stays without one while it carries the same unit, so a rebind notice it cannot send is said once per session and carried session, never at every intake.
const rebindNotices = moduleState(() => ({ noMailboxSaid: null as string | null }))

/** Why a notice is not sent from a session with no mailbox, which no notice is kept owed for. */
const noMailbox = 'this session has no mailbox to send from: only a coordinator session, a unit session spawn started and a session that carries that unit, by a handoff or a declaration that joined its succession, have one, so the coordinator is not told'

/** The most handoff texts a branch's record keeps, the latest ones. */
const keptMails = 20

/**
 * Reads the notices a unit branch sent its coordinator.
 * @param port - The engine calls.
 * @param branch - The unit branch.
 * @returns The record, or null when the unit sent none or no repository holds the records.
 * @throws When the git common directory cannot be read: which notices were sent is then unknown.
 */
export async function readNotices(port: EnginePort, branch: string): Promise<NoticeRecord | null> {
  const read = await readCommonDir(port)
  // read site: coordinator-notice.readNotices
  if (read.kind === 'unreadable') throw new Error(describeReadFailure(read.failure))
  return read.kind === 'found' ? parseNoticeRecord(await readJson(port.files, noticePath(read.value, branch))) : null
}

/**
 * Reports what a delegated unit's turn ended on, once per changed state: to the coordinator holding its scope, or to the user at one of the user's steps;
 * a failed send stays owed and is sent again at the next turn end.
 * @param port - The engine calls.
 * @param turn - How the turn ended.
 * @returns Once the notice is sent, skipped or held.
 */
export function noticeTurnEnd(port: EnginePort, turn: Pick<UnitTurn, 'reason'>): Promise<void> {
  return notify(port, async session => {
    const position = (await port.readFlow({ form: 'session', fields: ['unit.position'] }))['unit.position']
    const current = position?.kind === 'found' ? position.value.current?.step : undefined
    return composeTurnNotice({ ...turn, issues: session.issues, step: current ? { id: current.id, label: current.label, isHuman: !!current.isHuman } : null })
  })
}

/**
 * Tells the coordinator holding this delegated unit's scope that a permission dialog blocks the unit.
 * @param port - The engine calls.
 * @param message - The dialog's notification text.
 * @returns Once the notice is sent, skipped or held.
 */
export function noticePermission(port: EnginePort, message: string): Promise<void> {
  return notify(port, session => Promise.resolve(composePermissionNotice(session.issues, message)))
}

/**
 * Tells the coordinator holding this delegated unit's scope which step the unit lacks before a delegable step's skill it was refused.
 * @param port - The engine calls.
 * @param skill - The refused skill.
 * @param step - The earlier step that is not done.
 * @returns Once the notice is sent, skipped or held.
 */
export function noticeStepOrder(port: EnginePort, skill: string, step: NoticedStep): Promise<void> {
  return notify(port, session => Promise.resolve(composeStepOrderNotice(session.issues, session.unit?.branch ?? '', skill, step)))
}

/**
 * Tells the live coordinator whose scope covers the carried issues, once per failure, that the rebind of the unit this session carries
 * failed; no notice where none covers them, nor from a session with no mailbox to send from, as one a third session's spawn record excludes.
 * @param port - The engine calls.
 * @param text - The failure, as the guard words it.
 * @returns Once the notice is sent, skipped or held.
 * @throws When the scope cannot be read, naming it, or, once per session and the session it carries the unit from, when this session has
 * no mailbox, so the notice is never dropped silently.
 */
export async function noticeRebind(port: EnginePort, text: string): Promise<void> {
  // why: a rebind that failed may leave the spawn record naming another session, so the coordinator is found by scope alone; the read only addresses the notice.
  const sent = await settle(notify(port, session => Promise.resolve({ key: `rebind:${text}`, text: `${formatIssueReferences(session.issues, ', ')} handoff carried, rebind failed: ${text}` }),
    async issues => {
      const scope = await readLiveScope(port, issues, recordedParents('read'))
      if (scope.kind === 'unreadable') throw new Error(`the coordinator to tell cannot be found: ${describeReadFailure(scope.failure)}`)
      return scope
    }))
  if (sent.isOk) return
  if (sent.error !== noMailbox) throw new Error(sent.error)
  const carried = (await port.readFlow({ form: 'session', fields: ['carriedFrom'] })).carriedFrom
  const said = `${await port.readSessionId()}:${carried?.kind === 'found' ? carried.value : ''}`
  if (rebindNotices.noMailboxSaid === said) return
  rebindNotices.noMailboxSaid = said
  throw new Error(sent.error)
}

/**
 * Sends the handoff texts this session owes its coordinator, once each: a notice is settled once sent, kept for the tick when the send
 * fails or the delegation is unread, and dropped where no coordinator delegates the unit; the layer's session start, turn end and tick call it.
 * @param port - The engine calls.
 * @returns Once sent, held or dropped.
 */
export function noticeHandoff(port: EnginePort): Promise<void> {
  if (handoffSends.inFlight) {
    handoffSends.isRerun = true
    return handoffSends.inFlight
  }
  const sending = runHandoffSends(port)
  handoffSends.inFlight = sending
  return sending
}

/**
 * Runs the owed handoff texts' send, again for each call that came while it ran; a send that cannot run holds the handoff-notice fault
 * until one runs through.
 * @param port - The engine calls.
 * @returns Once the last run sent, held or dropped.
 * @throws Why the last run could not send, the texts staying owed.
 */
async function runHandoffSends(port: EnginePort): Promise<void> {
  // why: the run ends in the step that last found no rerun asked for, so a call that comes after it starts a run of its own, never joins one that is ending.
  try {
    for (;;) {
      handoffSends.isRerun = false
      const sent = await settle(sendOwedHandoffNotice(port))
      if (sent.isOk) clearFault(handoffNoticeFault)
      else raiseFault(handoffNoticeFault, { kind: 'mail-fault', state: 'not sent', cause: sent.error, text: `the handoff texts owed to the coordinator cannot be sent (${sent.error}); they stay owed and the tick tries again` })
      if (handoffSends.isRerun) continue
      if (!sent.isOk) throw new Error(sent.error)
      return
    }
  } finally {
    handoffSends.inFlight = null
  }
}

/**
 * Tells this delegated unit's coordinator, once per failure, that the mod's tools failed to register in its session, whatever path finds
 * it owed: the session start, a late registration's answer, the tick or a turn end; a registration that is only late, or that succeeded,
 * owes nothing, and a failed send stays owed for the next of them.
 * @param port - The engine calls.
 * @returns Once sent, held or found not owed.
 */
export function noticeToolsFailure(port: EnginePort): Promise<void> {
  const sending = toolsSends.inFlight ?? sendOwedToolsNotice(port).finally(() => { toolsSends.inFlight = null })
  toolsSends.inFlight = sending
  return sending
}

/**
 * Sends the tools notice when it is owed, addressed by the unit's own spawn address, which a fresh unit has before it declares a branch.
 * @param port - The engine calls.
 * @returns Once sent and recorded, or held.
 */
async function sendOwedToolsNotice(port: EnginePort): Promise<void> {
  // why: the core and the delegation layer each register their own tools, so either failure owes the notice, which names each failed side; the layer holds its own failure's cause, while the core's reaches it as a key of op 1's faults, which names none.
  const layerCause = readFaultKind('tools:layer') === 'tools-failed' ? readFault('tools:layer') : null
  const core = (await port.readFlow({ form: 'session', fields: ['faults'] })).faults
  const isCoreFailed = core?.kind === 'found' && core.value.includes('tools')
  if (layerCause === null && !isCoreFailed) return
  const read = await readCommonDir(port)
  // read site: coordinator-notice.sendOwedToolsNotice.common
  if (read.kind !== 'found') return
  const common = read.value
  const address = (await readOwnAddresses(port)).find(each => parseUnitAddress(each) !== null)
  const parsed = address ? parseUnitAddress(address) : null
  if (!address || !parsed) return
  const session = await readOwnRecord(port)
  const issues = session.issues.length ? session.issues : [parsed.issue]
  // read site: coordinator-notice.sendOwedToolsNotice
  const delegation = await readLiveDelegation(port, issues, recordedParents('read'))
  if (delegation.kind !== 'found') return
  const notice = composeToolsNotice(issues, { isCoreFailed, layerCause })
  const path = toolsNoticePath(common, address)
  // read site: coordinator-notice.sendOwedToolsNotice.record
  const kept = await readToolsRecord(port, path)
  // why: a record that cannot be read may hold the id the notice was sent under, so the notice waits for a tick that reads it rather than going out twice.
  if (kept.kind === 'unreadable') return
  const recorded = kept.kind === 'found' && kept.value.key === notice.key ? kept.value : null
  if (recorded?.isSent) return
  const record: ToolsNoticeRecord = recorded ?? { v: 1, key: notice.key, text: notice.text, id: crypto.randomUUID(), isSent: false }
  // why: the id is on disk before the send, so a send whose outcome was not recorded is found already delivered, never repeated.
  if (!recorded) await withLayerLock(() => atomicReplace(port, path, JSON.stringify(record)))
  const sent = await sendModInform(port, coordinatorAddress(delegation.value.sessionId), issues[0]!, record.text, record.id, address)
  if (sent.isOk) await withLayerLock(() => atomicReplace(port, path, JSON.stringify({ ...record, isSent: true })))
}

/**
 * Reads the tools notice a spawned unit sent its coordinator, for its report.
 * @param port - The engine calls.
 * @param issue - The unit's issue.
 * @returns The notice's text once sent, none when no tools notice was sent or no repository holds the records.
 * @throws When the git common directory, the unit's mail address or its tools notice record cannot be read.
 */
export async function readSentToolsNotice(port: EnginePort, issue: number): Promise<string[]> {
  const read = await readCommonDir(port)
  // read site: coordinator-notice.readSentToolsNotice
  if (read.kind === 'unreadable') throw new Error(describeReadFailure(read.failure))
  const address = await resolveUnitAddress(port, issue)
  if (address.kind === 'unreadable') throw new Error(describeReadFailure(address.failure))
  if (read.kind !== 'found' || address.kind !== 'found') return []
  const record = await readToolsRecord(port, toolsNoticePath(read.value, address.value))
  if (record.kind === 'unreadable') throw new Error(describeReadFailure(record.failure))
  return record.kind === 'found' && record.value.isSent ? [record.value.text] : []
}

/**
 * Names a unit address's tools notice record.
 * @param common - The git common directory.
 * @param address - The unit's mail address.
 * @returns The file path.
 */
function toolsNoticePath(common: string, address: string): string {
  return layerPath(common, 'notices', `tools-${address}.json`)
}

/**
 * Reads a tools notice record.
 * @param port - The engine calls.
 * @param path - The record.
 * @returns The record, absent when none was written, or unreadable with why.
 */
function readToolsRecord(port: EnginePort, path: string): Promise<Read<ToolsNoticeRecord>> {
  return readRecordFile(port.files, path, 'tools notice record', parseToolsRecord)
}

/**
 * Validates a tools notice record read from disk.
 * @param value - The decoded JSON.
 * @returns The record, or its defect.
 */
function parseToolsRecord(value: unknown): Result<ToolsNoticeRecord> {
  return isRecord(value) && value.v === 1 && isNonEmptyString(value.key) && isNonEmptyString(value.text) && isNonEmptyString(value.id) && typeof value.isSent === 'boolean'
    ? succeed({ v: 1, key: value.key, text: value.text, id: value.id, isSent: value.isSent }) : fail('it is not a v1 record of key, text, id and isSent')
}

/**
 * Sends the handoff texts this session owes its coordinator, as op 1 answers them: an owed notice, kept with its mail id before the send
 * and settled through op 4 once sent, or dropped where no coordinator delegates the unit; then, only while no notice is owed, a
 * correction, claimed in order: kept in this record, settled through op 4, sent, marked sent. A correction kept unsent is settled again
 * before each retry, and dropped unsent once its settle is stale.
 * @param port - The engine calls.
 * @returns Once sent, held or dropped.
 */
async function sendOwedHandoffNotice(port: EnginePort): Promise<void> {
  // why: the declaration names the unit without judging its succession, which reads every session mirror, so a mirror no send needs never holds one.
  const read = await port.readFlow({ form: 'session', fields: ['handoff', 'unit.declaration'] })
  const handoff = read.handoff
  const unit = read['unit.declaration']
  if (handoff?.kind === 'unreadable') throw new Error(`the session's handoff is unreadable: ${handoff.why}`)
  if (unit?.kind === 'unreadable') throw new Error(`the session's unit is unreadable: ${unit.why}`)
  if (handoff?.kind !== 'found' || unit?.kind !== 'found') return
  const { identity } = unit.value
  const common = await readCommonDir(port)
  // read site: coordinator-notice.sendOwedHandoffNotice.common
  if (common.kind === 'unreadable') throw new Error(`the repository's common directory is unreadable: ${describeReadFailure(common.failure)}`)
  if (common.kind !== 'found') return
  const path = layerPath(common.value, 'notices', `handoff-${encodeURIComponent(identity.branch)}.json`)
  const { notice, correction } = handoff.value
  if (notice) {
    const text = composeHandoffNotice(identity.issues, notice)
    if (text === null) return
    const mail = await keepMail(port, path, { key: notice.key, kind: 'notice', text })
    const sent: Delivery = mail.isSent ? { kind: 'sent' } : await deliverHandoffText(port, identity, common.value, mail)
    if (sent.kind === 'held') throw new Error(sent.why)
    // why: the core clears the notice and lists its key as reported only for the session that still owes it, so a stale settle sends nothing again.
    const settled = await port.applyUserStep({ form: 'settle', notice: notice.key })
    if (sent.kind === 'sent') await markSent(port, path, mail.key)
    // why: the settle may have run or may still be running, so the notice keeps its fault until a tick finds it owed no more, or settles it.
    if (settled.kind === 'unfinished') throw new Error(`whether the handoff notice was settled is unknown: ${settled.why}`)
    return
  }
  if (correction) await keepMail(port, path, { key: `${correction.key}:correction`, kind: 'correction', text: composeHandoffCorrection(identity.issues, correction.kind) })
  const kept = await readMails(port, path)
  if (kept.kind === 'unreadable') throw new Error(describeReadFailure(kept.failure))
  if (kept.kind !== 'found') return
  const held: string[] = []
  for (const mail of kept.value.mails.filter(each => each.kind === 'correction' && !each.isSent)) {
    // why: every attempt settles first, so a correction whose failure was retried or replaced meanwhile is dropped unsent.
    const settled = await port.applyUserStep({ form: 'settle', correction: mail.key.replace(/:correction$/, '') })
    // why: an unfinished settle proves the correction neither stale nor settled, so it stays owed and the next tick settles it again before it sends.
    if (settled.kind === 'unfinished') {
      held.push(`whether the handoff correction was settled is unknown: ${settled.why}`)
      continue
    }
    if (settled.kind !== 'settled') {
      await dropMail(port, path, mail.key)
      continue
    }
    const sent = await deliverHandoffText(port, identity, common.value, mail)
    if (sent.kind === 'sent') await markSent(port, path, mail.key)
    if (sent.kind === 'dropped') await dropMail(port, path, mail.key)
    if (sent.kind === 'held') held.push(sent.why)
  }
  if (held.length) throw new Error(held.join('; '))
}

/**
 * Reads a branch's handoff texts.
 * @param port - The engine calls.
 * @param path - The record.
 * @returns The record, absent when none was written, or unreadable with why.
 */
function readMails(port: EnginePort, path: string): Promise<Read<HandoffMails>> {
  return readRecordFile(port.files, path, 'handoff mail record', value => isRecord(value) && value.v === 1 && Array.isArray(value.mails) && value.mails.every(isHandoffMail)
    ? succeed({ v: 1, mails: value.mails }) : fail('it is not a v1 record of handoff mails'))
}

/**
 * Validates one kept handoff text.
 * @param value - The decoded entry.
 * @returns Whether it is one.
 */
function isHandoffMail(value: unknown): value is HandoffMail {
  return isRecord(value) && isNonEmptyString(value.key) && (value.kind === 'notice' || value.kind === 'correction') && isNonEmptyString(value.text)
    && isNonEmptyString(value.mailId) && typeof value.isSent === 'boolean'
}

/**
 * Keeps a handoff text with the id it is sent under, before its send, so a load that resends it after a reload between the send and its
 * settle finds it already delivered; a text already kept keeps its id.
 * @param port - The engine calls.
 * @param path - The record.
 * @param text - The text's key, kind and text.
 * @returns The kept text.
 * @throws Why the record cannot be read.
 */
async function keepMail(port: EnginePort, path: string, text: Pick<HandoffMail, 'key' | 'kind' | 'text'>): Promise<HandoffMail> {
  return withLayerLock(async () => {
    const read = await readMails(port, path)
    // why: a record that cannot be read may hold the id the text was sent under, so the text waits for a tick that reads it rather than going out twice.
    if (read.kind === 'unreadable') throw new Error(describeReadFailure(read.failure))
    const mails = read.kind === 'found' ? read.value.mails : []
    const kept = mails.find(mail => mail.key === text.key)
    if (kept) return kept
    const mail: HandoffMail = { ...text, mailId: crypto.randomUUID(), isSent: false }
    await atomicReplace(port, path, JSON.stringify({ v: 1, mails: [...mails, mail].slice(-keptMails) }))
    return mail
  })
}

/**
 * Marks a kept handoff text sent.
 * @param port - The engine calls.
 * @param path - The record.
 * @param key - The text's key.
 */
function markSent(port: EnginePort, path: string, key: string): Promise<void> {
  return changeMails(port, path, mails => mails.map(mail => mail.key === key ? { ...mail, isSent: true } : mail))
}

/**
 * Drops a kept handoff text unsent.
 * @param port - The engine calls.
 * @param path - The record.
 * @param key - The text's key.
 */
function dropMail(port: EnginePort, path: string, key: string): Promise<void> {
  return changeMails(port, path, mails => mails.filter(mail => mail.key !== key))
}

/**
 * Rewrites a branch's kept handoff texts.
 * @param port - The engine calls.
 * @param path - The record.
 * @param change - The change.
 * @throws When the record cannot be read.
 */
function changeMails(port: EnginePort, path: string, change: (mails: HandoffMail[]) => HandoffMail[]): Promise<void> {
  return withLayerLock(async () => {
    const read = await readMails(port, path)
    if (read.kind === 'unreadable') throw new Error(describeReadFailure(read.failure))
    await atomicReplace(port, path, JSON.stringify({ v: 1, mails: change(read.kind === 'found' ? read.value.mails : []) }))
  })
}

/**
 * Sends one handoff text to the coordinator delegating the unit, under its kept id, and records it among the unit's sent notices.
 * @param port - The engine calls.
 * @param unit - The session's unit.
 * @param common - The git common directory.
 * @param mail - The kept text.
 * @returns Sent; dropped where no coordinator delegates the unit or the unit's mailbox does not speak for this session; held, with why, while it stays owed.
 */
async function deliverHandoffText(port: EnginePort, unit: { branch: string; issues: number[] }, common: string, mail: HandoffMail): Promise<Delivery> {
  const issue = unit.issues[0]!
  // why: a handoff whose rebind failed leaves no spawn record naming this session, and its coordinator is the one that most needs telling, so the live scope alone decides.
  // read site: coordinator-notice.sendOwedHandoffNotice
  const delegation = await readLiveScope(port, unit.issues, recordedParents('read'))
  if (delegation.kind === 'absent') return { kind: 'dropped' }
  if (delegation.kind === 'unreadable') return { kind: 'held', why: `the coordinator to tell cannot be found: ${describeReadFailure(delegation.failure)}` }
  // why: until the rebind names this session, its own addresses are read from the old session's records, so the text names the unit's mailbox itself, of its current lifetime only; with none, it stays owed.
  const address = await resolveUnitAddress(port, issue)
  if (address.kind !== 'found') return { kind: 'held', why: describeNoAddress(issue, address) }
  const spawned = await readSpawnedSessionId(port, issue)
  if (spawned.kind === 'unreadable') return { kind: 'held', why: `the session #${issue}'s mailbox speaks for is unknown: ${describeReadFailure(spawned.failure)}` }
  const carried = await settle(readCarriedFrom(port))
  if (!carried.isOk) return { kind: 'held', why: carried.error }
  // why: the mailbox speaks for this session as its mail does, for the session it carries the unit from too, by a handoff or a declaration that joined its succession, whoever started the handoff the text tells of; a person's own session on the branch has no mailbox, so its text is dropped.
  if (!speaksFor(spawned.kind === 'found' ? spawned.value : null, await port.readSessionId(), carried.value)) return { kind: 'dropped' }
  // why: a retry may start between a correction's settle and its publication, so the send settles it again under the lock it writes under.
  const isOwed = mail.kind === 'correction'
    ? async () => {
      const settled = await port.applyUserStep({ form: 'settle', correction: mail.key.replace(/:correction$/, '') })
      if (settled.kind === 'unfinished') throw new Error(`whether the handoff correction is still owed is unknown: ${settled.why}`)
      return settled.kind === 'settled'
    } : undefined
  const unsent = await sendNoticeMail(port, coordinatorAddress(delegation.value.sessionId), unit.issues, mail.text, address.value, mail.mailId, isOwed)
  if (unsent !== null) return { kind: 'held', why: `the send to the coordinator failed: ${unsent}` }
  await withLayerLock(async () => atomicReplace(port, noticePath(common, unit.branch), JSON.stringify(recordHandoffNotice(await readNotices(port, unit.branch), mail.key, mail.text))))
  return { kind: 'sent' }
}

/**
 * Sends a delegated unit's owed notice as a mod-written inform, to its coordinator's mailbox or the user's, and records the outcome.
 * @param port - The engine calls.
 * @param compose - Composes the notice from the unit's session state, or null when none is owed.
 * @param readScope - Finds the coordinator to tell from the unit's issues; this session's own delegation by default.
 * @returns Once done; nothing is sent outside a delegated unit.
 * @throws When this session has no mailbox to send from, before any notice is kept owed.
 */
async function notify(port: EnginePort, compose: (session: OwnRecord) => Promise<Notice | null>,
  readScope = (issues: number[]): Promise<Read<DelegationScope>> => readLiveDelegation(port, issues, recordedParents('read'))): Promise<void> {
  const session = await readOwnRecord(port)
  const branch = session.unit?.branch
  const read = await readCommonDir(port)
  // read site: coordinator-notice.notify.common
  if (!branch || read.kind !== 'found') return
  const common = read.value
  // read site: coordinator-notice.notify
  const delegation = await readScope(session.issues)
  // why: a notice the mod cannot address is not sent; the coordinator's stall report is the backstop for a unit whose delegation is unread.
  if (delegation.kind !== 'found') return
  const scope = delegation.value
  // why: checked before the record is written, so no notice is left owed that no tick could send; an unreadable list leaves it to the send.
  if (!await readOwnAddresses(port).then(addresses => addresses.length > 0, () => true)) throw new Error(noMailbox)
  const notice = await compose(session)
  // why: the mail send takes the record lock itself, so only the record write is under it; a unit's turn ends one at a time.
  const record = await readNotices(port, branch)
  if (!notice || !isNoticeOwed(record, notice)) return
  const error = await sendNoticeMail(port, coordinatorAddress(scope.sessionId), session.issues, notice.text)
  await withLayerLock(() => atomicReplace(port, noticePath(common, branch), JSON.stringify(recordNotice(record, notice, error === null))))
}

/**
 * Sends a notice the agent cannot report as a mod-written inform, which opens no conversation, so it is never retried or dead-lettered.
 * @param port - The engine calls.
 * @param to - The coordinator's address, or the user's.
 * @param issues - The unit's issues; the first is the conversation key.
 * @param text - The notice.
 * @param from - The sender's address, when not this session's own.
 * @param id - The id recorded before the send, when the notice has one.
 * @param isOwed - Whether the notice is still owed, asked just before it is written, when it can stop being owed meanwhile.
 * @returns Null once sent, or found already sent under its id, else why not.
 */
async function sendNoticeMail(port: EnginePort, to: string, issues: number[], text: string, from?: string, id?: string, isOwed?: () => Promise<boolean>): Promise<string | null> {
  const sent: Result<string> | Unsent = await sendMail(port, { kind: 'inform', author: 'mod', to, issue: issues[0]!, body: clipText(text, bodyLimit - 64), ...from ? { from } : {},
    ...id ? { id } : {}, ...isOwed ? { isOwed } : {} }).catch((error: unknown) => fail(formatErrorLine(error)))
  return sent.isOk || ('reason' in sent && sent.reason === 'present') ? null : sent.error
}
