import { unknown } from '../domain/outcome'
import { readBackFailedWrite } from '../lib/gh-call'
import { appendWriteMarker, readGraphql, readMarkedComments, runGh, writeMarkerStart } from '../lib/github'
import type { WrittenRow } from '../lib/github'
import type { ProcessPort } from '../lib/process'
import { fail, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'

/** Lists what a write may have made. */
export type WrittenList = (processes: ProcessPort) => Promise<Result<WrittenRow[]>>

/** What a read-back found: the write, nothing that rules it out, or nothing. */
type Landed = { kind: 'found'; url: string } | { kind: 'uncertain' } | { kind: 'none' }

/** A write made once: the URL it made, with gh's error when gh failed after it landed, or why it failed, whether gh ran and whether it may have landed. */
type OnceWrite = { isOk: true; url: string; error?: string } | { isOk: false; error: string; isSent: boolean; isUncertain: boolean }

/** GitHub's limit on an issue or comment body, in characters. */
const bodyLimit = 65536

/**
 * Posts a comment once: a transient failure is read back, never repeated blindly.
 * @param port - The engine calls.
 * @param number - The issue.
 * @param body - The comment's markdown.
 * @returns The comment's URL; a failure when nothing was posted; an unknown outcome when it may have been.
 */
export async function postComment(port: EnginePort, number: number, body: string): Promise<Result<string>> {
  // why: addComment is gh's only request for a comment, so a comment is a single write.
  const posted = await writeOnce(port, ['issue', 'comment', String(number)], body, true, processes => readCommentRows(processes, number))
  if (!posted.isOk) {
    return posted.isUncertain ? unknown(`gh issue comment may have been written: ${posted.error}`, `${await readIssuesUrl(port.processes)}/${number} before posting it again`)
      : fail(`gh issue comment failed: ${posted.error}`)
  }
  if (!posted.url.includes('#issuecomment-')) {
    return unknown(`gh issue comment printed no comment URL: ${posted.url || 'nothing'}`, `${await readIssuesUrl(port.processes)}/${number} before posting it again`)
  }
  return succeed(posted.url)
}

/**
 * Makes a write that a repeat would duplicate, once: it is never sent again. The body carries a hidden marker with a fresh id, and a
 * failed write is read back by that marker alone. A write found is done; a single write whose request never left, or that failed for
 * good, and reads back none is refused; anything else is uncertain.
 * @param port - The engine calls.
 * @param args - The gh arguments, without the body.
 * @param body - The body as composed.
 * @param isSingleWrite - Whether the gh command makes this write as its one request, as `issue comment` does and `issue create` does not.
 * @param list - Lists what the write may have made.
 * @param writeId - The id the marker carries.
 * @returns The URL gh printed or the readback found, or the failure, whether gh ran and whether the write may have landed.
 */
export async function writeOnce(port: EnginePort, args: string[], body: string, isSingleWrite: boolean, list: WrittenList, writeId: string = crypto.randomUUID()): Promise<OnceWrite> {
  if (body.includes(writeMarkerStart)) return { isOk: false, error: `the body contains a write marker (\`${writeMarkerStart}\`); remove it`, isSent: false, isUncertain: false }
  const marked = appendWriteMarker(body, writeId)
  if (marked.length > bodyLimit) {
    return { isOk: false, error: `the body is ${body.length} characters, ${marked.length} with its write marker, past GitHub's ${bodyLimit}-character limit`, isSent: false, isUncertain: false }
  }
  const sent = await runGh(port.processes, [...args, '--body', marked], 'once')
  if (sent.isOk) return { isOk: true, url: sent.value.trim().split('\n').pop() ?? '' }
  const landed = await findLanded(port.processes, writeId, list)
  if (landed.kind === 'found') return { isOk: true, url: landed.url, error: sent.error }
  // why: one gh command may send several requests, so only a single write that never left, or failed for good, is ruled out by none.
  const isRuledOut = isSingleWrite && landed.kind === 'none' && (!sent.isOutcomeUnknown || sent.isNeverSent === true)
  return { isOk: false, error: sent.error, isSent: true, isUncertain: !isRuledOut }
}

/**
 * Reads back a write whose outcome is unknown, after a short settle wait, by its marker alone: exactly one row carrying the write's id
 * is the write; none is none; more than one, or a readback that fails, is uncertain.
 * @param processes - The engine's process runner.
 * @param writeId - The write's id.
 * @param list - Lists what the write may have made.
 * @returns The landed write's URL, uncertain, or none.
 */
async function findLanded(processes: ProcessPort, writeId: string, list: WrittenList): Promise<Landed> {
  const written = await readBackFailedWrite(processes, list)
  if (!written.isOk) return { kind: 'uncertain' }
  const matches = written.value.filter(each => each.writeId === writeId)
  if (matches.length === 1 && matches[0]) return { kind: 'found', url: matches[0].url }
  return matches.length ? { kind: 'uncertain' } : { kind: 'none' }
}

/**
 * Lists an issue's comments as a readback identifies them.
 * @param processes - The engine's process runner.
 * @param issue - The issue number.
 * @returns The comments, or the read failure.
 */
async function readCommentRows(processes: ProcessPort, issue: number): Promise<Result<WrittenRow[]>> {
  const comments = await readMarkedComments(processes, issue)
  return comments.isOk ? succeed(comments.value.map(comment => ({ url: comment.url, writeId: comment.writeId }))) : comments
}

/**
 * Reads the repository's issues page, where a user checks a write that may have landed.
 * @param processes - The engine's process runner.
 * @returns Its URL, or a pointer to it when the repository cannot be read.
 */
export async function readIssuesUrl(processes: ProcessPort): Promise<string> {
  const repository = await readGraphql(processes, 'query($owner:String!,$name:String!){repository(owner:$owner,name:$name){url}}')
  return repository.isOk && typeof repository.value.url === 'string' ? `${repository.value.url}/issues` : "the repository's issues"
}
