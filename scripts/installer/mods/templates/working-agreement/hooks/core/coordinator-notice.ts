import { composeHandoffCorrection, composeHandoffNotice, composePermissionNotice, composeStepOrderNotice, composeToolsNotice, composeTurnNotice, isNoticeOwed, parseNoticeRecord, recordHandoffNotice, recordNotice } from '../domain/notice'
import type { Notice, NoticeRecord, UnitTurn } from '../domain/notice'
import type { Session } from '../domain/records'
import { isNonEmptyString, isRecord } from '../lib/guards'
import { readJson, readRecordFile } from '../lib/json'
import type { Read } from '../lib/read'
import { fail, formatErrorLine, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { bodyLimit, clipText, coordinatorAddress, parseUnitAddress, userAddress } from '../domain/mail'
import { readLiveDelegation, readLiveScope, recordedParents } from './delegation-coverage'
import type { EnginePort } from './engine-port'
import { readFault, readFaultKind } from './fault-registry'
import { readOwnAddresses, sendMail, sendModInform } from './mailbox'
import type { Unsent } from './mailbox'
import { locatePosition } from './position'
import { atomicReplace } from './record-store'
import { readSession, updateSession } from './session-records'
import { readCommonDir, recordsPath, noticeBucket, noticePath } from './record-paths'
import { describeReadFailure } from '../domain/read-direction'
import { withRecordLock } from './session-memory'
import { readSpawnedSessionId, resolveUnitAddress } from './spawn-record'
import { moduleState } from '../lib/module-state'

/**
 * The tools notice a unit's address owes or sent: its key, its text, the id it is sent under, recorded before the send so it is
 * delivered once whatever load sends it, and whether it was sent.
 */
interface ToolsNoticeRecord { v: 1; key: string; text: string; id: string; isSent: boolean }

/** The step a notice names, with the skill that runs it when one does. */
interface NoticedStep { id: string; label: string; skill?: string }

// why: a failure's own send and the tick may both find a notice owed; one send at a time keeps it to one message.
const handoffSends = moduleState(() => ({ inFlight: null as Promise<void> | null }))
// why: the session start, a late registration's answer, the tick and the turn end may all find the tools notice owed at once.
const toolsSends = moduleState(() => ({ inFlight: null as Promise<void> | null }))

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
    const position = await locatePosition(port, session)
    const current = position?.current?.step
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
 * Sends the handoff notice this session owes its coordinator, once: the owed notice is cleared once sent, kept for the tick when the send
 * fails or the delegation is unread, and dropped where no coordinator delegates the unit.
 * @param port - The engine calls.
 * @returns Once sent, held or dropped.
 */
export function noticeHandoff(port: EnginePort): Promise<void> {
  const sending = handoffSends.inFlight ?? sendOwedHandoffNotice(port).finally(() => { handoffSends.inFlight = null })
  handoffSends.inFlight = sending
  return sending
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
  const cause = readFault('tools')
  if (readFaultKind('tools') !== 'tools-failed' || cause === null) return
  const read = await readCommonDir(port)
  // read site: coordinator-notice.sendOwedToolsNotice.common
  if (read.kind !== 'found') return
  const common = read.value
  const address = (await readOwnAddresses(port)).find(each => parseUnitAddress(each) !== null)
  const parsed = address ? parseUnitAddress(address) : null
  if (!address || !parsed) return
  const session = await readSession(port)
  const issues = session.issues.length ? session.issues : [parsed.issue]
  // read site: coordinator-notice.sendOwedToolsNotice
  const delegation = await readLiveDelegation(port, issues, recordedParents('read', session.info))
  if (delegation.kind !== 'found') return
  const notice = composeToolsNotice(issues, cause)
  const path = toolsNoticePath(common, address)
  // read site: coordinator-notice.sendOwedToolsNotice.record
  const kept = await readToolsRecord(port, path)
  // why: a record that cannot be read may hold the id the notice was sent under, so the notice waits for a tick that reads it rather than going out twice.
  if (kept.kind === 'unreadable') return
  const recorded = kept.kind === 'found' && kept.value.key === notice.key ? kept.value : null
  if (recorded?.isSent) return
  const record: ToolsNoticeRecord = recorded ?? { v: 1, key: notice.key, text: notice.text, id: crypto.randomUUID(), isSent: false }
  // why: the id is on disk before the send, so a send whose outcome was not recorded is found already delivered, never repeated.
  if (!recorded) await withRecordLock(() => atomicReplace(port, path, JSON.stringify(record)))
  const sent = await sendModInform(port, coordinatorAddress(delegation.value.sessionId), issues[0]!, record.text, record.id, address)
  if (sent.isOk) await withRecordLock(() => atomicReplace(port, path, JSON.stringify({ ...record, isSent: true })))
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
  return recordsPath(common, noticeBucket, `tools-${address}.json`)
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
 * Sends the owed handoff notice and records it sent, then the owed correction of a failure, which follows only the failure notice it
 * corrects and only while the failed record it corrects is still the session's.
 * @param port - The engine calls.
 * @returns Once sent, held or dropped.
 */
async function sendOwedHandoffNotice(port: EnginePort): Promise<void> {
  const session = await readSession(port)
  const owed = session.handoffNotice
  if (owed) {
    const text = composeHandoffNotice(session.issues, owed)
    if (text === null) return
    const mailId = owed.kind === 'pending' ? null : owed.mailId ?? await keepNoticeMailId(port, owed.key)
    if (mailId === null) return
    const isSettled = await deliverHandoffText(port, session, owed.key, text,
      saved => saved.handoffNotice?.key === owed.key ? { ...saved, handoffNotice: undefined } : null, undefined, mailId)
    if (!isSettled) return
  }
  const fresh = owed ? await readSession(port) : session
  const correction = fresh.handoffCorrection
  if (!correction) return
  const drop = (saved: Session): Session | null => saved.handoffCorrection?.key === correction.key ? { ...saved, handoffCorrection: undefined } : null
  // why: once a retry or a newer outcome replaced the failure it corrects, the correction would follow that outcome and mislead.
  if (fresh.handoff?.state !== 'failed' || fresh.handoff.apiError?.key !== correction.key) {
    await withRecordLock(() => updateSession(port, drop))
    return
  }
  // why: a retry may start during the send's reads, which keep this dispatch's moment, so only a compare-and-set claim under the record lock sees it.
  const isCorrecting = (saved: Session): boolean => saved.handoff?.state === 'failed' && saved.handoff.apiError?.key === correction.key
  const claim = { isTaken: false }
  const isOwed = async (): Promise<boolean> => {
    claim.isTaken = await updateSession(port, saved => isCorrecting(saved) && saved.handoffCorrection?.key === correction.key ? { ...saved, handoffCorrection: undefined } : null) !== null
    return claim.isTaken
  }
  if (await deliverHandoffText(port, fresh, `${correction.key}:correction`, composeHandoffCorrection(fresh.issues, correction.kind), drop, isOwed) || !claim.isTaken) return
  // why: a claimed correction whose send failed stays owed for the tick, while the failure it corrects is still the session's.
  await withRecordLock(() => updateSession(port, saved => isCorrecting(saved) && !saved.handoffCorrection ? { ...saved, handoffCorrection: correction } : null))
}

/**
 * Keeps on the owed handoff notice the mail id it is sent under, before the send, so a load that resends it after a reload between the
 * send and the clearing finds it already delivered.
 * @param port - The engine calls.
 * @param key - The owed notice's key.
 * @returns The id the notice is sent under, or null when the session no longer owes that notice.
 */
async function keepNoticeMailId(port: EnginePort, key: string): Promise<string | null> {
  const id = crypto.randomUUID()
  await withRecordLock(() => updateSession(port, saved => saved.handoffNotice?.key === key && saved.handoffNotice.kind !== 'pending' && !saved.handoffNotice.mailId
    ? { ...saved, handoffNotice: { ...saved.handoffNotice, mailId: id } } : null))
  const kept = (await readSession(port)).handoffNotice
  return kept?.key === key && kept.kind !== 'pending' ? kept.mailId ?? null : null
}

/**
 * Sends one owed handoff text to the coordinator delegating the unit, records it sent and clears it.
 * @param port - The engine calls.
 * @param session - The session that owes it.
 * @param key - The text's key, which keys a notice record that had none.
 * @param text - The text.
 * @param clear - Clears the owed text from the fresh session, null when it no longer owes it.
 * @param isOwed - Asked under the record lock the send writes under, when given: whether the text is still owed.
 * @param mailId - The id the text is sent under, recorded before the send, when it has one.
 * @returns Whether it is settled: sent, or dropped where no coordinator delegates the unit; false while it stays owed.
 */
async function deliverHandoffText(port: EnginePort, session: Session, key: string, text: string, clear: (saved: Session) => Session | null,
  isOwed?: () => Promise<boolean>, mailId?: string): Promise<boolean> {
  const branch = session.unit?.branch
  const read = await readCommonDir(port)
  const drop = async (): Promise<boolean> => {
    await withRecordLock(() => updateSession(port, clear))
    return true
  }
  // read site: coordinator-notice.sendOwedHandoffNotice.common
  if (read.kind !== 'found') return false
  const common = read.value
  // why: a session with no unit has no coordinator to tell, and a notice kept there would reach one only if the session became a unit later.
  if (!branch) return drop()
  // why: a handoff whose rebind failed leaves no spawn record naming this session, and its coordinator is the one that most needs telling, so the live scope alone decides.
  // read site: coordinator-notice.sendOwedHandoffNotice
  const delegation = await readLiveScope(port, session.issues, recordedParents('read', session.info))
  if (delegation.kind === 'absent') return drop()
  if (delegation.kind !== 'found') return false
  // why: until the rebind names this session, its own addresses are read from the old session's records, so the notice names the unit's mailbox itself, of its current lifetime only; with none, the notice stays owed.
  const address = await resolveUnitAddress(port, session.issues[0]!)
  if (address.kind !== 'found') return false
  const spawned = await readSpawnedSessionId(port, session.issues[0]!)
  if (spawned.kind === 'unreadable') return false
  // why: the unit's mailbox speaks for the session spawn started or one its handoff carried on; a person's own session on the branch has no mailbox, so its notice is dropped.
  if (spawned.kind !== 'found' || (spawned.value !== session.sessionId && spawned.value !== key.split(':')[0])) return drop()
  if (await sendNoticeMail(port, coordinatorAddress(delegation.value.sessionId), session.issues, text, address.value, isOwed, mailId) !== null) return false
  await withRecordLock(async () => atomicReplace(port, noticePath(common, branch), JSON.stringify(recordHandoffNotice(await readNotices(port, branch), key, text))))
  return drop()
}

/**
 * Sends a delegated unit's owed notice as a mod-written inform, to its coordinator's mailbox or the user's, and records the outcome.
 * @param port - The engine calls.
 * @param compose - Composes the notice from the unit's session state, or null when none is owed.
 * @returns Once done; nothing is sent outside a delegated unit.
 */
async function notify(port: EnginePort, compose: (session: Session) => Promise<Notice | null>): Promise<void> {
  const session = await readSession(port)
  const branch = session.unit?.branch
  const read = await readCommonDir(port)
  // read site: coordinator-notice.notify.common
  if (!branch || read.kind !== 'found') return
  const common = read.value
  // read site: coordinator-notice.notify
  const delegation = await readLiveDelegation(port, session.issues, recordedParents('read', session.info))
  // why: a notice the mod cannot address is not sent; the coordinator's stall report is the backstop for a unit whose delegation is unread.
  if (delegation.kind !== 'found') return
  const scope = delegation.value
  const notice = await compose(session)
  // why: the mail send takes the record lock itself, so only the record write is under it; a unit's turn ends one at a time.
  const record = await readNotices(port, branch)
  if (!notice || !isNoticeOwed(record, notice)) return
  const error = await sendNoticeMail(port, notice.to === 'user' ? userAddress : coordinatorAddress(scope.sessionId), session.issues, notice.text)
  await withRecordLock(() => atomicReplace(port, noticePath(common, branch), JSON.stringify(recordNotice(record, notice, error === null))))
}

/**
 * Sends a notice the agent cannot report as a mod-written inform, which opens no conversation, so it is never retried or dead-lettered.
 * @param port - The engine calls.
 * @param to - The coordinator's address, or the user's.
 * @param issues - The unit's issues; the first is the conversation key.
 * @param text - The notice.
 * @param from - The sender's address, when not this session's own.
 * @param isOwed - Asked under the record lock the send writes under, when given: whether the notice is still owed.
 * @param id - The id recorded before the send, when the notice has one.
 * @returns Null once sent, or found already sent under its id, else why not.
 */
async function sendNoticeMail(port: EnginePort, to: string, issues: number[], text: string, from?: string, isOwed?: () => Promise<boolean>, id?: string): Promise<string | null> {
  const sent: Result<string> | Unsent = await sendMail(port, { kind: 'inform', author: 'mod', to, issue: issues[0]!, body: clipText(text, bodyLimit - 64), ...from ? { from } : {}, ...isOwed ? { isOwed } : {},
    ...id ? { id } : {} }).catch((error: unknown) => fail(formatErrorLine(error)))
  return sent.isOk || ('reason' in sent && sent.reason === 'present') ? null : sent.error
}
