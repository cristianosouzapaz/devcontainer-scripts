import type { DelegationScope } from '../domain/delegation'
import { coordinatorAddress, parseUnitAddress, userAddress } from '../domain/mail'
import type { Envelope, MailKind } from '../domain/mail'
import { deriveReplyId, isReplyKind, judgeReply, sendKinds, withArticle } from '../domain/mail-reply'
import { isIssueNumber, isStringArray } from '../lib/guards'
import { matchRead } from '../lib/read'
import { fail, formatErrorLine, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { freshParents, readLiveDelegation } from './delegation-coverage'
import type { EnginePort } from './engine-port'
import { deadLetterReply, recordLateReply } from './mail-retry'
import { describeMailFault, findMessage, judgeLifetime, readOwedMailStrictly, readOwnAddresses, sendNudged } from './mailbox'
import { describeNudge } from './nudge'
import type { NudgeOutcome } from './nudge'
import { readCommonDir } from './record-paths'
import { describeReadFailure } from '../domain/read-direction'
import { noteSent } from './turn-evidence'
import { askUser, forwardToUser, readForward } from './user-inbox'

/**
 * Runs an agent's `send`: a reply goes to the sender of the message it answers, from the mailbox that message reached, under the
 * legal-reply map and a derived id; a unit's question or blocked opens a conversation with the coordinator that delegates it, and its
 * inform, a report that takes no reply, goes there too unless an assign or cancel waits on its done; a coordinator's question to the
 * user forwards a unit's question unchanged, or opens its own, and needs options either way.
 * @param port - The engine calls.
 * @param args - The call's arguments.
 * @returns The sent message's id and receiver, or why nothing was sent.
 */
export async function sendTyped(port: EnginePort, args: Record<string, unknown>): Promise<Result<string>> {
  const { kind, body, in_reply_to: inReplyTo, refs = [], to, forward, options = [], issue: about } = args
  const known = sendKinds.find(each => each === kind)
  if (!known) return fail(`kind must be one of ${sendKinds.join(', ')}`)
  if (typeof body !== 'string' || !body.trim()) return fail('body must be the message\'s text')
  if (!isStringArray(refs)) return fail('refs must be a list of URLs or repository paths')
  if (!isStringArray(options) || options.some(option => !option.trim())) return fail('options must be a list of non-empty choices')
  if (options.length && known !== 'question') return fail('only a question carries options')
  if (to !== undefined && to !== userAddress) return fail(`to is ${userAddress} or left out, for the coordinator`)
  if (forward !== undefined && to !== userAddress) return fail(`forward names a question forwarded to the user: send it with to ${userAddress}`)
  const commonRead = await readCommonDir(port)
  // read site: mail-send.sendTyped
  if (commonRead.kind === 'absent') return fail('this session is not inside a git repository, which holds the mailboxes')
  if (commonRead.kind === 'unreadable') return fail(`${describeReadFailure(commonRead.failure)}; nothing was sent`)
  const common = commonRead.value
  const read = await settle(readOwnAddresses(port))
  if (!read.isOk) return fail(`this session's mailbox addresses could not be read (${read.error}), so nothing was sent; retry the send`)
  const own = read.value
  if (to === userAddress) {
    const coordinator = own.find(address => address.startsWith('coordinator-'))
    if (!coordinator) return fail('a unit asks its coordinator only: send the question with options to it, and it forwards a question only the user can answer')
    if (known !== 'question' || inReplyTo !== undefined) return fail('only a question is sent to the user, and it opens a conversation')
    const sent = typeof forward === 'string' && /^[\w-]+$/.test(forward) ? await forwardToUser(port, coordinator, forward, body)
      : forward !== undefined ? fail('forward must be the id of a unit\'s question in this mailbox')
        : isIssueNumber(about) ? await askUser(port, about, body, options, refs) : fail('a question of the coordinator\'s own to the user names its issue')
    if (sent.isOk) noteSent()
    return sent
  }
  if (!isReplyKind(known)) {
    if (inReplyTo !== undefined) {
      return fail(known === 'inform' ? 'an inform opens no conversation and is never a reply: send it without in_reply_to'
        : `a ${known} opens a conversation and is never a reply: send it without in_reply_to`)
    }
    const unit = own.find(address => parseUnitAddress(address) !== null)
    const issue = unit ? parseUnitAddress(unit)?.issue ?? 0 : 0
    if (!unit || !issue) return fail(`only a unit session spawn started sends ${withArticle(known)} with send; a coordinator messages a unit with unit_prompt`)
    const scope = await findUnitCoordinator(port, issue, known)
    if (!scope.isOk) return scope
    if (!scope.value) return fail(`no running coordinator delegates #${issue}, so no session would read ${withArticle(known)}`)
    if (known === 'inform') {
      const open = await findOpenWork(port, common, unit)
      if (!open.isOk) return open
      // why: the coordinator waits on that assign's or cancel's done, so a report sent beside it would leave the done owed.
      if (open.value) return fail(`${open.value.kind} ${open.value.id} is open: put this in its done, sent with in_reply_to ${open.value.id}; nothing was sent`)
    }
    const coordinator = coordinatorAddress(scope.value.sessionId)
    const sent = await sendNudged(port, { kind: known, to: coordinator, issue, body, refs, options })
    if (!sent.isOk) return sent
    noteSent()
    const told = known === 'inform' ? `Sent inform ${sent.value.id} to the coordinator (${coordinator}); it takes no reply.`
      : `Sent ${known} ${sent.value.id} to the coordinator (${coordinator}); its answer arrives in this session's mailbox.`
    return succeed(joinNudge(told, sent.value.nudge))
  }
  if (typeof inReplyTo !== 'string' || !/^[\w-]+$/.test(inReplyTo)) return fail(`${withArticle(known)} is a reply: in_reply_to must be the id of the message it answers`)
  for (const address of own) {
    const original = await findMessage(port, common, address, inReplyTo)
    if (!original) continue
    const refusal = judgeReply(original.kind, known)
    if (refusal) return fail(`${refusal}: message ${inReplyTo} is ${withArticle(original.kind)}`)
    // why: a step's outcome is the mod's to report, from the checks it ran, so no agent closes one.
    if (original.kind === 'step') return fail(`step ${inReplyTo} is closed by this session's mod once it applied or refused the step, never with send`)
    // why: a forwarded question is the user's to answer, and its asker takes one answer only.
    if (await readForward(port, common, inReplyTo)) return fail(`question ${inReplyTo} was forwarded to the user, whose answer goes to the unit`)
    // why: a unit's address carries its lifetime, so a reply goes only to the address that is still its issue's current one, never to the next lifetime.
    const lifetime = await judgeLifetime(port, original.from)
    if (lifetime.kind === 'unreadable') return fail(`whether ${original.from} is still #${original.issue}'s unit address is unknown: ${lifetime.error}; nothing was sent, so retry the send`)
    const id = deriveReplyId(inReplyTo, address)
    const reply = { kind: known, id, from: address, to: original.from, issue: original.issue, in_reply_to: inReplyTo, body, refs, author: 'agent' as const }
    if (lifetime.kind === 'ended') return deadLetterReply(port, common, reply, `${original.from}'s unit lifetime ended, as a retirement ends it`)
    const sent = await sendNudged(port, { kind: known, to: original.from, issue: original.issue, body, refs, reply: { inReplyTo, id, from: address } })
    if (!sent.isOk && 'reason' in sent && sent.reason === 'gone') return deadLetterReply(port, common, reply, `${original.from}'s mailbox is gone, as a retirement moves a unit's boxes`)
    if (!sent.isOk) return sent
    noteSent()
    const late = await recordLateReply(port, common, inReplyTo, sent.value.id) ? ' It came after the message\'s dead letter, so it is recorded on that dead letter too.' : ''
    return succeed(joinNudge(`Sent ${known} ${sent.value.id} to ${original.from}, in reply to ${inReplyTo}.${late}`, sent.value.nudge))
  }
  return fail(`no message ${inReplyTo} reached this session's mailbox, so there is nothing to reply to`)
}

/**
 * Adds to a send's answer what became of its nudge.
 * @param told - The answer.
 * @param nudge - The nudge's outcome.
 * @returns The answer, then the nudge's sentence when one was owed.
 */
const joinNudge = (told: string, nudge: NudgeOutcome): string => [told, describeNudge(nudge)].filter(Boolean).join(' ')

/**
 * Finds the coordinator whose live scope delegates a unit, telling a coordinator that is gone from one whose liveness could not be established.
 * @param port - The engine calls.
 * @param issue - The unit's issue.
 * @param kind - The kind being sent, named in the refusal.
 * @returns The live scope, null when no scope delegates the unit or its coordinator is gone, or why that is unknown, with nothing sent.
 */
async function findUnitCoordinator(port: EnginePort, issue: number, kind: MailKind): Promise<Result<DelegationScope | null>> {
  const unknown = (why: string, check: string): Result<never> =>
    fail(`whether a running coordinator delegates #${issue} is unknown: ${why}. Nothing was sent, never to a recorded address; ${check}, then send the ${kind} again`)
  try {
    // read site: mail-send.findUnitCoordinator
    return matchRead<DelegationScope, Result<DelegationScope | null>>(await readLiveDelegation(port, [issue], freshParents(true)), { found: succeed,
      absent: () => succeed(null), unreadable: failure => unknown(`${failure.what} is unreadable (${failure.error})`, `check ${failure.check}`) })
  } catch (error) {
    return unknown(`the delegation records could not be read (${formatErrorLine(error)})`, 'check that the records named there can be read')
  }
}

/**
 * Finds an assign or cancel the unit still owes its done, at its current address only, so no message of an earlier lifetime counts. A
 * step's done is its mod's to write, so a step is never one.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param unit - The unit's current address.
 * @returns The open cancel, else the first open assign, null when none is open, or why that is unknown, with nothing sent.
 */
async function findOpenWork(port: EnginePort, common: string, unit: string): Promise<Result<Envelope | null>> {
  const owed = await readOwedMailStrictly(port, common, unit)
  if (!Array.isArray(owed)) {
    const { failure, check } = describeMailFault(owed)
    return fail(`whether an assign or cancel is open is unknown: the mod ${failure}, which this unit's owed mail is read from. Nothing was sent; ${check}, then send the inform again`)
  }
  // why: a cancel's done also closes the assign it stopped, so an open cancel is the one to name.
  return succeed(owed.find(envelope => envelope.kind === 'cancel') ?? owed.find(envelope => envelope.kind === 'assign') ?? null)
}
