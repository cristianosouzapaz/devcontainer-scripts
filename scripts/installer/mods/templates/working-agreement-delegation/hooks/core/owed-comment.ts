import { listOpen } from '../domain/delegated-decision'
import { reviewLabel } from '../domain/delegated-decision'
import { describeReadFailure } from '../domain/read-direction'
import { isNonEmptyString, isRecord } from '../lib/guards'
import { readMarkedComments } from '../lib/github'
import { readJson } from '../lib/json'
import { fail, formatErrorLine, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { commentIssue, commentIssueHeld } from './decision-write'
import type { EnginePort } from './engine-port'
import type { HeldLock } from './host-lock'
import { editReviewLabel } from './decision-write'
import { atomicReplace } from './delegation-store'
import { readCommonDir, layerPath } from './delegation-records'
import { withLayerLock } from './delegation-memory'
import { trackEffect } from './spawn-effects'

/** An issue comment the mod owes, until it is posted. */
interface CommentRecord { v: 1; issue: number; id: string; body: string; isPosted: boolean; error: string }

/** An owed comment's post: its URL once posted, else empty, and a note for the caller's result, empty once posted. */
export interface OwedComment { url: string; note: string }

/** An owed comment's record as written after a try, and its URL when the try found it posted. */
interface CommentTry { record: CommentRecord; url: string }

/**
 * Marks a comment the mod posts with its id, so a retry finds it posted and never posts it twice.
 * @param id - The comment's id.
 * @returns The marker.
 */
export const commentMarker = (id: string): string => `<!-- mail:${id} -->`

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
  // read site: owed-comment.oweComment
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
  const unkept = await withLayerLock(() => atomicReplace(port, commentPath(common, id), JSON.stringify(record), undefined, held, `the owed comment record of ${id}`))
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
  await withLayerLock(() => atomicReplace(port, commentPath(common, record.id), JSON.stringify(next), undefined, held, `the owed comment record of ${record.id}`)).catch(() => undefined)
  return { record: next, url: outcome.isOk ? outcome.value : '' }
}

/**
 * Posts every comment still owed; run by a coordinator session's tick.
 * @param port - The engine calls.
 * @returns Once each was tried.
 */
export async function retryOwedComments(port: EnginePort): Promise<void> {
  const read = await readCommonDir(port)
  // read site: owed-comment.retryOwedComments
  if (read.kind !== 'found') return
  const common = read.value
  for (const record of (await readComments(port, common)).filter(each => !each.isPosted)) await postComment(port, common, record)
}


/**
 * Names a comment record.
 * @param common - The git common directory.
 * @param id - The message the comment records.
 * @returns The path.
 */
const commentPath = (common: string, id: string): string => layerPath(common, 'comments', `${id}.json`)

/**
 * Reads every comment record.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @returns The valid records.
 */
async function readComments(port: EnginePort, common: string): Promise<CommentRecord[]> {
  // why: the bucket exists only once a comment was owed.
  const names = await port.files.list(layerPath(common, 'comments')).catch(() => [])
  const read = await Promise.all(names.filter(({ name }) => name.endsWith('.json')).map(async ({ name }): Promise<CommentRecord[]> => {
    const value: unknown = await readJson(port.files, layerPath(common, 'comments', name))
    return isRecord(value) && value.v === 1 && typeof value.issue === 'number' && isNonEmptyString(value.id) && isNonEmptyString(value.body) && typeof value.isPosted === 'boolean'
      ? [{ v: 1, issue: value.issue, id: value.id, body: value.body, isPosted: value.isPosted, error: typeof value.error === 'string' ? value.error : '' }] : []
  }))
  return read.flat()
}
