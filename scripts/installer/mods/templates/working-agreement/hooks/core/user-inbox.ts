import { listOpen } from '../domain/delegated-decision'
import { holdsIssue } from '../domain/delegation'
import { reviewLabel } from '../domain/issue-fields'
import { coordinatorAddress, mailFileName, parseUnitAddress, userAddress } from '../domain/mail'
import type { Envelope } from '../domain/mail'
import { deriveReplyId } from '../domain/mail-reply'
import { answerUsage, commentMarker, composeAnswerComment, composeQuestionComment, composeUserAnswer, formatInboxEntry, minimumOptions } from '../domain/user-inbox'
import { isNonEmptyString, isRecord } from '../lib/guards'
import { readMarkedComments } from '../lib/github'
import { isAbsent } from '../lib/files'
import { readJson, readRecordFile } from '../lib/json'
import { fail, formatErrorLine, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { readOwnScope } from './delegation'
import { readLiveScope } from './delegation-coverage'
import type { EnginePort } from './engine-port'
import { commentIssue, commentIssueHeld } from './decision-write'
import type { HeldLock } from './host-lock'
import { trackEffect } from './spawn-effects'
import { editReviewLabel } from './issue-write'
import { findMessage, judgeLifetime, markShown, readDeliveryFact, readMailbox, sendMail, sendNudged } from './mailbox'
import { mailPath } from './record-paths'
import type { DeliveryFact } from './mailbox'
import { redirectOnce } from './mail-notices'
import { deadLetterReply } from './mail-retry'
import { atomicCreate, atomicReplace } from './record-store'
import { readCommonDir, recordsPath } from './record-paths'
import { describeReadFailure } from '../domain/read-direction'
import { withRecordLock } from './session-memory'

/** A unit's question the coordinator forwarded to the user: after it, only the user answers it. */
interface ForwardRecord { v: 1; id: string; coordinator: string; at: string; note: string }

/** An issue comment that records a question to the user or the user's answer, owed until it is posted. */
interface CommentRecord { v: 1; issue: number; id: string; body: string; isPosted: boolean; error: string }

/** An owed comment's post: its URL once posted, else empty, and a note for the caller's result, empty once posted. */
export interface OwedComment { url: string; note: string }

/** An owed comment's record as written after a try, and its URL when the try found it posted. */
interface CommentTry { record: CommentRecord; url: string }

/** The user's mailbox as the inbox and the pane read it. */
export interface InboxCounts { open: number; unrecorded: number }

/**
 * Reads the forward record of a message.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param id - The message's id.
 * @returns The record, or null when the message was never forwarded.
 */
export async function readForward(port: EnginePort, common: string, id: string): Promise<ForwardRecord | null> {
  return parseForward(await readJson(port.files, forwardPath(common, id)), id)
}

/**
 * Forwards a unit's question from the coordinator's mailbox to the user's, unchanged but for its receiver, so the unit stays the asker
 * and the user's answer goes back to it; the forward is recorded, and the question recorded on its issue.
 * @param port - The engine calls.
 * @param coordinator - The coordinator's address.
 * @param id - The question's id.
 * @param note - The coordinator's note for the user.
 * @returns What happened, or why nothing was forwarded.
 */
export async function forwardToUser(port: EnginePort, coordinator: string, id: string, note: string): Promise<Result<string>> {
  const read = await readCommonDir(port)
  // read site: user-inbox.forwardToUser
  if (read.kind === 'absent') return fail('this session is not inside a git repository, which holds the mailboxes')
  if (read.kind === 'unreadable') return fail(`${describeReadFailure(read.failure)}; nothing was forwarded`)
  const common = read.value
  const question = await findMessage(port, common, coordinator, id)
  if (!question || question.kind !== 'question' || !parseUnitAddress(question.from)) return fail(`no unit's question ${id} reached this coordinator's mailbox, so there is nothing to forward`)
  if (question.options.length < minimumOptions) {
    return fail(`question ${id} offers ${question.options.length} options and a question to the user needs at least ${minimumOptions}: answer the unit and ask it to send the question again with options`)
  }
  if (await findMessage(port, common, question.from, deriveReplyId(id, coordinator))) return fail(`question ${id} already has this coordinator's answer, so it is not the user's to answer`)
  const record: ForwardRecord = { v: 1, id, coordinator, at: new Date(await port.now()).toISOString(), note }
  // why: the record is the claim, so a copy that did not land after it is owed, and completed by a second forward or a covering tick.
  const isNew = await atomicCreate(port, recordsPath(common, 'forwards'), forwardPath(common, id), JSON.stringify(record))
  if (!isNew) return completeForward(port, common, question)
  await redirectOnce(port, common, question, userAddress)
  const copy = await readDeliveryFact(port, common, userAddress, id)
  const recorded = (await recordComment(port, common, question.issue, question.id, composeQuestionComment(question, note))).note
  if (copy.kind === 'told') return succeed(`Forwarded question ${id} from #${question.issue}'s unit to the user's mailbox; the user's answer goes to the unit, and this session is told.${recorded}`)
  return succeed(`The forward of question ${id} from #${question.issue}'s unit is recorded, but ${describeOwedCopy(copy)}; a second forward or the tick of a coordinator whose scope covers #${question.issue} completes it.${recorded}`)
}

/**
 * Completes a forward already recorded: a copy owed is sent as the original envelope, a copy in the user's mailbox stays the only one,
 * and one whose presence is unknown sends nothing.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param question - The question.
 * @returns What happened, or why nothing was sent.
 */
async function completeForward(port: EnginePort, common: string, question: Envelope): Promise<Result<string>> {
  const before = await readDeliveryFact(port, common, userAddress, question.id)
  if (before.kind === 'told') return fail(`question ${question.id} was already forwarded to the user`)
  if (before.kind === 'unknown') return fail(`question ${question.id} was forwarded, and ${describeOwedCopy(before)}, so nothing was sent`)
  await redirectOnce(port, common, question, userAddress)
  const after = await readDeliveryFact(port, common, userAddress, question.id)
  return after.kind === 'told' ? succeed(`Completed the forward of question ${question.id} from #${question.issue}'s unit: its copy, owed since the forward was recorded, is now in the user's mailbox; the user's answer goes to the unit.`)
    : fail(`question ${question.id} was forwarded, and ${describeOwedCopy(after)}; the tick of a coordinator whose scope covers #${question.issue} retries`)
}

/**
 * Lists, for /flow status, each forward whose copy is not proven in the user's mailbox, and each forward record that cannot be read.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @returns One line each.
 */
export async function listOwedForwards(port: EnginePort, common: string): Promise<string[]> {
  const forwards = await readForwards(port, common)
  if (!Array.isArray(forwards)) return [forwards.line]
  return forwards.flatMap(forward => {
    if ('line' in forward) return [forward.line]
    const { question, copy } = forward
    return copy.kind === 'told' ? [] : [`forward ${question.id} about #${question.issue} · ${copy.kind === 'owed' ? 'not in the user\'s mailbox' : `unknown (${copy.why})`}`
      + ` · needs a coordinator whose scope covers #${question.issue}`]
  })
}

/**
 * Completes, at a coordinator's tick, each owed forward copy about an issue in its scope, as the original envelope.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issues - The coordinator's scope.
 * @returns Once each was tried.
 */
export async function retryOwedForwards(port: EnginePort, common: string, issues: readonly number[]): Promise<void> {
  const forwards = await readForwards(port, common)
  if (!Array.isArray(forwards)) return
  for (const forward of forwards) {
    if ('line' in forward || forward.copy.kind !== 'owed' || !issues.includes(forward.question.issue)) continue
    const attempt = await redirectOnce(port, common, forward.question, userAddress)
    if (attempt.kind === 'unsent' || attempt.kind === 'unknown') port.logDebug(`working-agreement: the forward copy of ${forward.question.id} was not sent by this attempt: ${attempt.why}`)
  }
}

/**
 * Reads every forward strictly, each with its question and whether its copy is in the user's mailbox: the listing is empty only when
 * the directory is proven absent, and a record that cannot be read, or whose question is not in its coordinator's mailbox, is a line.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @returns The forwards, or the line naming the listing that failed.
 */
async function readForwards(port: EnginePort, common: string): Promise<({ question: Envelope; copy: DeliveryFact } | { line: string })[] | { line: string }> {
  const directory = recordsPath(common, 'forwards')
  const listed = await settle(port.files.list(directory))
  if (!listed.isOk) return await isAbsent(port.files, directory) ? [] : { line: `forwards unreadable: ${directory} cannot be listed` }
  return Promise.all(listed.value.filter(({ name }) => name.endsWith('.json')).map(async ({ name }) => {
    const id = name.slice(0, -'.json'.length)
    const read = await readRecordFile(port.files, forwardPath(common, id), 'forward', value => {
      const record = parseForward(value, id)
      return record ? succeed(record) : fail(`it is not a forward of ${id}`)
    })
    if (read.kind !== 'found') return { line: read.kind === 'unreadable' ? describeReadFailure(read.failure) : `${forwardPath(common, id)} is gone` }
    const question = await findMessage(port, common, read.value.coordinator, id)
    if (!question) return { line: `forward ${id} · unknown (its question is not in ${read.value.coordinator}'s mailbox)` }
    return { question, copy: await readDeliveryFact(port, common, userAddress, id) }
  }))
}

/**
 * Names a forward's record.
 * @param common - The git common directory.
 * @param id - The question's id.
 * @returns The path.
 */
const forwardPath = (common: string, id: string): string => recordsPath(common, 'forwards', `${id}.json`)

/**
 * Words a forward copy that is not proven in the user's mailbox.
 * @param copy - The copy's fact.
 * @returns The clause.
 */
const describeOwedCopy = (copy: DeliveryFact): string => copy.kind === 'unknown' ? `whether its copy is in the user's mailbox is unknown (${copy.why})` : 'its copy is not in the user\'s mailbox yet'

/**
 * Validates a forward read from its record.
 * @param value - The parsed record.
 * @param id - The id its name gives.
 * @returns The record, or null when it is not one.
 */
function parseForward(value: unknown, id: string): ForwardRecord | null {
  return isRecord(value) && value.v === 1 && value.id === id && isNonEmptyString(value.coordinator) && typeof value.at === 'string' && typeof value.note === 'string'
    ? { v: 1, id, coordinator: value.coordinator, at: value.at, note: value.note } : null
}

/**
 * Opens the coordinator's own question to the user, whose answer comes back to the coordinator; the question is recorded on its issue.
 * @param port - The engine calls.
 * @param issue - The issue the question is about.
 * @param body - The question.
 * @param options - Its options.
 * @param refs - What the body points to.
 * @returns What happened, or why nothing was sent.
 */
export async function askUser(port: EnginePort, issue: number, body: string, options: string[], refs: string[]): Promise<Result<string>> {
  if (options.length < minimumOptions) return fail(`a question to the user needs at least ${minimumOptions} options, labelled a, b, c… in the inbox`)
  const sent = await sendMail(port, { kind: 'question', to: userAddress, issue, body, options, refs })
  if (!sent.isOk) return sent
  const read = await readCommonDir(port)
  // read site: user-inbox.askUser
  if (read.kind === 'absent') return sent
  // why: the question is already in the user's mailbox, so only its record on the issue is missing.
  if (read.kind === 'unreadable') return succeed(`Sent question ${sent.value} to the user's mailbox; the user's answer arrives in this session's mailbox. `
    + `It was not recorded on #${issue}: ${describeReadFailure(read.failure)}; post it again.`)
  const common = read.value
  const question = await findMessage(port, common, userAddress, sent.value)
  const recorded = question ? (await recordComment(port, common, issue, question.id, composeQuestionComment(question, ''))).note : ''
  return succeed(`Sent question ${sent.value} to the user's mailbox; the user's answer arrives in this session's mailbox.${recorded}`)
}

/**
 * Tells whether a question to the user still waits for the user's answer: its asker's mailbox holds no reply from the user, and its asker's
 * address is still current, so a question of a unit lifetime that ended no longer waits; one whose lifetime cannot be read still does.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param question - The question.
 * @returns Whether it is open.
 */
async function isOpen(port: EnginePort, common: string, question: Envelope): Promise<boolean> {
  return question.kind === 'question' && !await findMessage(port, common, question.from, deriveReplyId(question.id, userAddress))
    && (await judgeLifetime(port, question.from)).kind !== 'ended'
}

/**
 * Lists the questions to the user still waiting for an answer, which never expire: they are read from the mailboxes, never from a time.
 * @param port - The engine calls.
 * @returns The open questions, none outside a repository.
 * @throws When the git common directory cannot be read: which questions wait is then unknown.
 */
async function listOpenQuestions(port: EnginePort): Promise<Envelope[]> {
  const read = await readCommonDir(port)
  // read site: user-inbox.listOpenQuestions
  if (read.kind === 'unreadable') throw new Error(describeReadFailure(read.failure))
  if (read.kind === 'absent') return []
  const common = read.value
  const mail = (await readMailbox(port, common, userAddress)).map(({ envelope }) => envelope)
  const open = await Promise.all(mail.map(async envelope => await isOpen(port, common, envelope) ? [envelope] : []))
  return open.flat()
}

/**
 * Counts the user's open questions and the issue comments not yet recorded.
 * @param port - The engine calls.
 * @returns The counts, none outside a repository.
 * @throws When the git common directory cannot be read: the counts are then unknown.
 */
export async function countInbox(port: EnginePort): Promise<InboxCounts> {
  const read = await readCommonDir(port)
  // read site: user-inbox.countInbox
  if (read.kind === 'unreadable') throw new Error(describeReadFailure(read.failure))
  if (read.kind === 'absent') return { open: 0, unrecorded: 0 }
  const common = read.value
  return { open: (await listOpenQuestions(port)).length, unrecorded: (await readComments(port, common)).filter(record => !record.isPosted).length }
}

/**
 * Runs the user's `/flow inbox`: with no words it shows every open question and the mail not shown yet, then marks it shown; with
 * `answer <id> <letter|no> [words]` it sends the user's answer to the asker.
 * @param port - The engine calls.
 * @param words - The arguments after the subcommand.
 * @param text - Those arguments as typed.
 * @returns The inbox, the answer's outcome, or why nothing was sent.
 */
export async function runInboxCommand(port: EnginePort, words: string[], text: string): Promise<string> {
  const read = await readCommonDir(port)
  // read site: user-inbox.runInboxCommand
  if (read.kind === 'absent') return 'The inbox needs a git repository, which holds the mailboxes.'
  if (read.kind === 'unreadable') return `The inbox cannot be read: ${describeReadFailure(read.failure)}.`
  const common = read.value
  if (words[0] === 'answer') {
    const id = words[1] ?? ''
    const said = text.replace(/^answer\s+\S+\s*/, '')
    if (!id || !said) return answerUsage
    const answered = await answerQuestion(port, common, id, said)
    return answered.isOk ? answered.value : `Not sent: ${answered.error}.`
  }
  if (words.length) return answerUsage
  const mail = await readMailbox(port, common, userAddress)
  const entries = await Promise.all(mail.map(async ({ box, envelope }) => ({ box, envelope, isOpen: await isOpen(port, common, envelope) })))
  const shown = entries.filter(entry => entry.isOpen || entry.box === 'new')
  if (!shown.length) return 'The inbox is empty: no question waits for you.'
  const lines = await Promise.all(shown.map(async entry => formatInboxEntry(entry.envelope, entry.isOpen, (await readForward(port, common, entry.envelope.id))?.note ?? '')))
  await markShown(port, common, userAddress, shown.filter(entry => entry.box === 'new').map(entry => entry.envelope))
  const open = shown.filter(entry => entry.isOpen).length
  return [`Inbox: ${open} open question${open === 1 ? '' : 's'} for you. An answer is information to the asker and never approves anything.`, ...lines].join('\n\n')
}

/**
 * Sends the user's answer to a question in their mailbox, from the user, to the question's sender, which is the unit for a forwarded
 * one; tells the coordinator that forwarded it, and records the answer on the issue.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param id - The question's id.
 * @param said - What the user typed after the id.
 * @returns What was sent, or why not.
 */
async function answerQuestion(port: EnginePort, common: string, id: string, said: string): Promise<Result<string>> {
  const question = await findMessage(port, common, userAddress, id)
  if (!question || question.kind !== 'question') return fail(`no question ${id} is in your inbox`)
  const body = composeUserAnswer(question.options, said)
  const replyId = deriveReplyId(id, userAddress)
  // why: a unit's address carries its lifetime, so the answer goes only while the asker's address is still current, never to the next lifetime.
  const lifetime = await judgeLifetime(port, question.from)
  if (lifetime.kind === 'unreadable') return fail(`whether ${question.from} is still #${question.issue}'s unit address is unknown: ${lifetime.error}; nothing was sent, so answer again`)
  const reply = { kind: 'answer' as const, id: replyId, from: userAddress, to: question.from, issue: question.issue, in_reply_to: id, body, refs: [], author: 'user' as const }
  const undelivered = async (reason: string): Promise<Result<string>> => {
    const letter = await deadLetterReply(port, common, reply, reason)
    await markShown(port, common, userAddress, [question])
    return letter
  }
  if (lifetime.kind === 'ended') return undelivered(`${question.from}'s unit lifetime ended, as a retirement ends it`)
  const sent = await sendNudged(port, { kind: 'answer', from: userAddress, author: 'user', to: question.from, issue: question.issue, body,
    reply: { inReplyTo: id, id: replyId, from: userAddress } })
  if (!sent.isOk && 'reason' in sent && sent.reason === 'gone') return undelivered(`${question.from}'s mailbox is gone, as a retirement moves a unit's boxes`)
  if (!sent.isOk) return fail(sent.error.includes('replied to once') ? `question ${id} is already answered` : sent.error)
  await markShown(port, common, userAddress, [question])
  const forward = await readForward(port, common, id)
  const told = forward ? await sendMail(port, { kind: 'inform', author: 'mod', from: userAddress, to: forward.coordinator, issue: question.issue,
    body: `The user answered #${question.issue}'s question ${id}, which you forwarded; the answer went to the unit:\n${body}` })
    .catch((error: unknown) => fail(formatErrorLine(error))) : succeed('')
  const untold = forward && !told.isOk ? ` ${forward.coordinator} was not told (${told.error}): tell it in the coordinator's pane.` : ''
  const answer = await findMessage(port, common, question.from, replyId)
  const recorded = answer ? (await recordComment(port, common, question.issue, replyId, composeAnswerComment(answer))).note : ''
  return succeed(`Answered ${id} to ${question.from}: ${body.split('\n')[0]}.${untold}${recorded}`)
}

/**
 * Owes an issue comment the mod writes after acting, such as the delegated decision of a retirement, and tries to post it at once; the
 * coordinator's tick retries a failed post. The body carries its marker anywhere, so a retry never posts it twice.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @param id - The comment's id, whose marker the body carries.
 * @param body - The comment.
 * @returns The comment's URL once posted, and a note for the caller's result: empty once posted, else the failure and the retry; where the
 * git common directory cannot be read, the note says no record of the comment was kept.
 */
export function oweComment(port: EnginePort, issue: number, id: string, body: string): Promise<OwedComment> {
  return oweWith(port, issue, id, body, undefined)
}

/**
 * Records an issue comment as owed and posts it, as oweComment does, under the spawn lock: its record writes are fenced by the hold and
 * its post recorded in the hold's ledger.
 * @param held - The held spawn lock.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @param id - The message the comment records.
 * @param body - The comment, which ends with its marker.
 * @returns As oweComment.
 */
export function oweCommentHeld(held: HeldLock, port: EnginePort, issue: number, id: string, body: string): Promise<OwedComment> {
  return oweWith(port, issue, id, body, held)
}

/**
 * Records an issue comment as owed and posts it, the one implementation of its free and held forms.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @param id - The message the comment records.
 * @param body - The comment, which ends with its marker.
 * @param held - The held spawn lock of the held form; none for the free one.
 * @returns As oweComment.
 */
async function oweWith(port: EnginePort, issue: number, id: string, body: string, held: HeldLock | undefined): Promise<OwedComment> {
  const read = await readCommonDir(port)
  // read site: user-inbox.oweComment
  if (read.kind === 'found') return recordComment(port, read.value, issue, id, body, held)
  const posted = held ? await commentIssueHeld(held, port, { number: issue, body }) : await commentIssue(port, { number: issue, body })
  const unkept = read.kind === 'absent' ? 'outside a repository no retry is kept' : `no record of it was kept, as ${describeReadFailure(read.failure)}`
  if (posted.isOk) return { url: posted.value.url, note: read.kind === 'absent' ? '' : ` Its comment record was not kept (${describeReadFailure(read.failure)}).` }
  return { url: '', note: ` Posting it on #${issue} did not finish (${posted.error}), and ${unkept}: post it again.` }
}

/**
 * Records an issue comment as owed and tries to post it at once; a failure never blocks the message, and the coordinator's tick retries it.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The issue.
 * @param id - The message the comment records.
 * @param body - The comment, which ends with its marker.
 * @param held - The held spawn lock, if any, which fences the record writes and records the post.
 * @returns The comment's URL once posted, and a note for the caller's result: empty once posted, else the failure and the retry.
 */
async function recordComment(port: EnginePort, common: string, issue: number, id: string, body: string, held?: HeldLock): Promise<OwedComment> {
  const record: CommentRecord = { v: 1, issue, id, body, isPosted: false, error: '' }
  // why: the comment is owed for what was already done, so a record that cannot be written must not stop its post.
  const unkept = await withRecordLock(() => atomicReplace(port, commentPath(common, id), JSON.stringify(record), undefined, held, `the owed comment record of ${id}`))
    .then(() => '', (error: unknown) => formatErrorLine(error))
  const { record: posted, url } = await postComment(port, common, record, held)
  if (posted.isPosted) return { url, note: '' }
  return { url: '', note: unkept ? ` Recording it on #${issue} did not finish (${posted.error}), and its owed record could not be written (${unkept}), so no retry is kept: post it again.`
    : ` Recording it on #${issue} did not finish (${posted.error}); the coordinator retries it.` }
}

/**
 * Posts an owed comment unless the issue already carries its marker, and records the outcome.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param record - The owed comment.
 * @param held - The held spawn lock, if any, which fences the record write and records the post.
 * @returns The record as written, and the comment's URL once posted.
 */
async function postComment(port: EnginePort, common: string, record: CommentRecord, held?: HeldLock): Promise<CommentTry> {
  const outcome = await (async (): Promise<Result<string>> => {
    const comments = await readMarkedComments(port.processes, record.issue)
    if (!comments.isOk) return comments
    const found = comments.value.find(comment => comment.body.includes(commentMarker(record.id)))
    if (!found) {
      const input = { number: record.issue, body: record.body }
      const posted = held ? await commentIssueHeld(held, port, input) : await commentIssue(port, input)
      return posted.isOk ? succeed(posted.value.url) : posted
    }
    // why: a post that landed while its label failed leaves an open decision unlabelled, so it stays owed until the label lands.
    if (!listOpen(comments.value).includes(found.url)) return succeed(found.url)
    const labelled = await trackEffect(held, `the edit of ${reviewLabel} on #${record.issue} was under way`, `gh issue view ${record.issue} --json labels`,
      () => editReviewLabel(port.processes, record.issue, '--add-label'),
      edited => edited.kind === 'applied' ? `added ${reviewLabel} on #${record.issue}` : edited.kind === 'refused' ? null : undefined)
    if (labelled.kind === 'applied') return succeed(found.url)
    return fail(labelled.kind === 'refused' ? `${found.url} is posted, but adding ${reviewLabel} failed: ${labelled.error}` : `${found.url} is posted, but ${labelled.error}`)
  })().catch((error: unknown) => fail(formatErrorLine(error)))
  const next: CommentRecord = { ...record, isPosted: outcome.isOk, error: outcome.isOk ? '' : outcome.error }
  // why: the outcome is returned whatever its write does, and a record left unposted is only tried again.
  await withRecordLock(() => atomicReplace(port, commentPath(common, record.id), JSON.stringify(next), undefined, held, `the owed comment record of ${record.id}`)).catch(() => undefined)
  return { record: next, url: outcome.isOk ? outcome.value : '' }
}

/**
 * Posts every comment still owed; run by a coordinator session's tick.
 * @param port - The engine calls.
 * @returns Once each was tried.
 */
export async function retryOwedComments(port: EnginePort): Promise<void> {
  const read = await readCommonDir(port)
  // read site: user-inbox.retryOwedComments
  if (read.kind !== 'found') return
  const common = read.value
  for (const record of (await readComments(port, common)).filter(each => !each.isPosted)) await postComment(port, common, record)
}

/**
 * Raises a notification in a coordinator session when mail reaches the user's mailbox about an issue this coordinator delegates, or
 * from it; a session that is no coordinator, or not that issue's, raises none.
 * @param port - The engine calls.
 * @param path - The file the event names.
 * @returns Whether it notified.
 */
export async function notifyUserMail(port: EnginePort, path: string): Promise<boolean> {
  const read = await readCommonDir(port)
  // read site: user-inbox.notifyUserMail
  if (read.kind !== 'found' || !path.startsWith(`${mailPath(read.value, userAddress, 'new')}/`)) return false
  const common = read.value
  const scope = await readOwnScope(port)
  if (!scope) return false
  const name = path.slice(path.lastIndexOf('/') + 1)
  const envelope = (await readMailbox(port, common, userAddress)).find(entry => mailFileName(entry.envelope) === name)?.envelope
  if (!envelope || (!holdsIssue(scope, envelope.issue) && envelope.from !== coordinatorAddress(scope.sessionId))) return false
  const subject = envelope.kind === 'question' ? `#${envelope.issue} asks you` : `#${envelope.issue}`
  await port.notify(`${subject}: ${envelope.body.split('\n')[0]?.slice(0, 120) ?? ''} — /flow inbox`)
  return true
}

/**
 * Tells the user, never the model, how many questions wait for them when no live coordinator delegates any of their issues.
 * @param port - The engine calls.
 * @returns Once told, or when there was nothing to tell.
 */
export async function remindUnwatchedQuestions(port: EnginePort): Promise<void> {
  const open = await listOpenQuestions(port)
  if (!open.length) return
  // read site: user-inbox.remindUnwatchedQuestions
  // why: a question whose coordinator cannot be read counts as unwatched, so the user still hears of it.
  for (const question of open) if ((await readLiveScope(port, [question.issue], null)).kind === 'found') return
  port.toast(`${open.length === 1 ? '1 question for you waits' : `${open.length} questions for you wait`} in /flow inbox.`)
}

/**
 * Names a comment record.
 * @param common - The git common directory.
 * @param id - The message the comment records.
 * @returns The path.
 */
const commentPath = (common: string, id: string): string => recordsPath(common, 'comments', `${id}.json`)

/**
 * Reads every comment record.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @returns The valid records.
 */
async function readComments(port: EnginePort, common: string): Promise<CommentRecord[]> {
  // why: the bucket exists only once a comment was owed.
  const names = await port.files.list(recordsPath(common, 'comments')).catch(() => [])
  const read = await Promise.all(names.filter(({ name }) => name.endsWith('.json')).map(async ({ name }): Promise<CommentRecord[]> => {
    const value: unknown = await readJson(port.files, recordsPath(common, 'comments', name))
    return isRecord(value) && value.v === 1 && typeof value.issue === 'number' && isNonEmptyString(value.id) && isNonEmptyString(value.body) && typeof value.isPosted === 'boolean'
      ? [{ v: 1, issue: value.issue, id: value.id, body: value.body, isPosted: value.isPosted, error: typeof value.error === 'string' ? value.error : '' }] : []
  }))
  return read.flat()
}
