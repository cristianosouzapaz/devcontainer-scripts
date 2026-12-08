import type { Envelope } from '../domain/mail'
import { moduleState } from '../lib/module-state'
import { formatErrorLine } from '../lib/result'
import type { EnginePort } from './engine-port'
import { hostLockPath, UnansweredLinkError, withHostLock } from './host-lock'
import type { HeldLock } from './host-lock'
import { readDeliveryFact, redirectMail, sendNudged } from './mailbox'
import { nudgeMailbox, nudgeText } from './nudge'

/**
 * What one attempt at a notice did, which is never a delivery fact, since another contender may deliver meanwhile: linked by this
 * contender, found already there, sent nothing with why, lost when its lock was lost before its link landed, or unknown with why when
 * its link was asked and never answered.
 */
export type NoticeAttempt = { kind: 'linked' } | { kind: 'present' } | { kind: 'unsent'; why: string } | { kind: 'lost' } | { kind: 'unknown'; why: string }

/** A dead-letter notice: an inform from the mod, under its derived id, whose text is composed at its send. */
export interface Notice { id: string; from: string; to: string; issue: number; compose: () => Promise<string> }

/** The host lock every dead-letter notice and forward copy is sent under, one at a time across processes. */
const noticeLock = 'mail-notices'

/** This load's holds, so each wait has an id of its own in the lock's queue. */
const holds = moduleState(() => ({ sequence: 0 }))

/**
 * Derives a dead-letter notice's id from the dead letter and its receiver, so every attempt at that notice uses one id.
 * @param id - The dead letter's id.
 * @param receiver - The notice's receiver.
 * @returns The id.
 */
export const deriveNoticeId = (id: string, receiver: string): string => `${id}-dl-${receiver}`

/**
 * Sends a dead-letter notice once: under the mail-notices lock, its text is composed, the receiver's mailbox is read and, when it holds
 * no attempt of the notice's id, the notice is linked into new/ by the lock's holder; the receiver is nudged once the lock is freed.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param notice - The notice.
 * @returns The attempt's result.
 */
export async function sendNotice(port: EnginePort, common: string, notice: Notice): Promise<NoticeAttempt> {
  const attempt = await holdNoticeLock(port, common, async held => {
    const { compose, ...envelope } = notice
    const sent = await sendNudged(port, { kind: 'inform', author: 'mod', ...envelope, body: await compose(), fence: held, isNudgeSkipped: true })
    if (sent.isOk) return { kind: 'linked' }
    return 'reason' in sent && sent.reason === 'present' ? { kind: 'present' } : { kind: 'unsent', why: sent.error }
  })
  if (attempt.kind === 'linked') await nudgeMailbox(port, notice.to, nudgeText({ id: notice.id, attempt: 1 }, notice.to))
  return attempt
}

/**
 * Copies a message to another mailbox once, as its original envelope with only its receiver changed, under the mail-notices lock: the
 * mailbox is read and, when it holds no attempt of the message, the copy is linked by the lock's holder; the receiver is nudged once
 * the lock is freed.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param envelope - The message.
 * @param to - The new receiver.
 * @returns The attempt's result.
 */
export async function redirectOnce(port: EnginePort, common: string, envelope: Envelope, to: string): Promise<NoticeAttempt> {
  const attempt = await holdNoticeLock(port, common, async held => {
    const fact = await readDeliveryFact(port, common, to, envelope.id)
    if (fact.kind === 'told') return { kind: 'present' }
    if (fact.kind === 'unknown') return { kind: 'unsent', why: fact.why }
    return await redirectMail(port, common, envelope, to, held) ? { kind: 'linked' } : { kind: 'present' }
  })
  if (attempt.kind === 'linked') await nudgeMailbox(port, to, nudgeText(envelope, to))
  return attempt
}

/**
 * Runs one notice's check and link while this process holds the mail-notices lock; the wait is bounded by a deadline of now, since a
 * free lock is taken before the deadline is checked, so a contender either holds it at once or sends nothing.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param work - The check and link, given the held lock.
 * @returns The work's result, or why this contender sent nothing.
 */
async function holdNoticeLock(port: EnginePort, common: string, work: (held: HeldLock) => Promise<NoticeAttempt>): Promise<NoticeAttempt> {
  const id = `${await port.readSessionId()}/notice-${++holds.sequence}`
  const outcome = await withHostLock(port, hostLockPath(common, noticeLock), id, async (held): Promise<NoticeAttempt> => {
    const attempt = await work(held).catch((error: unknown): NoticeAttempt =>
      error instanceof UnansweredLinkError ? { kind: 'unknown', why: error.message } : { kind: 'unsent', why: formatErrorLine(error) })
    return held.lost.aborted && attempt.kind === 'unsent' ? { kind: 'lost' } : attempt
  },
  { deadline: await port.now(), renames: true }).catch((error: unknown) => ({ kind: 'failed' as const, error: formatErrorLine(error) }))
  if (outcome.kind === 'done') return outcome.value
  if (outcome.kind === 'timeout') return { kind: 'unsent', why: `another session holds the ${noticeLock} lock` }
  return { kind: 'unsent', why: outcome.kind === 'failed' ? outcome.error : 'the wait was cancelled' }
}
