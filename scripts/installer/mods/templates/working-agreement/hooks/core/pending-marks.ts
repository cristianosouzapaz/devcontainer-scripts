import { isAbsent } from '../lib/files'
import { readDecisionReasoning } from '../domain/delegated-decision'
import { envelopeVersion } from '../domain/mail'
import type { Envelope, StepTerms } from '../domain/mail'
import { markForAgent } from '../domain/messages'
import { isRecord } from '../lib/guards'
import { readAuthoredComment } from '../lib/github'
import { readJson } from '../lib/json'
import { fail, formatErrorLine, settle } from '../lib/result'
import { decisionBucket, decisionPath, hashBody, parseDecisionRecord, readDecisionRecord, updateDecisionRecord } from './decision-record'
import type { DecisionRecord, PendingShow } from './decision-record'
import type { EnginePort } from './engine-port'
import { readOwnAddresses } from './mailbox'
import { readCommonDir, recordsPath } from './record-paths'
import { sessionMemory } from './session-memory'

/** A step outcome shown again from its pending mark, with its terms and its decision's URL. */
interface Recovered { envelope: Envelope; terms: StepTerms; url: string }

/** What an injection point found of the pending marks: the outcomes to show again, and the notes new to the agent. */
export interface PendingCheck { recovered: Recovered[]; notes: string[] }

/** What a pending mark's write established: whether it was written, and whether it also recorded an outcome its own write had lost. */
export interface MarkWrite { error: string | null; isOutcomeKept: boolean }

/**
 * Reads a claimed decision's Choice again from its comment, for a close that did not check it now: shown only when the body still has
 * the hash recorded when it was checked.
 * @param port - The engine calls.
 * @param record - The decision's record.
 * @returns The terms, or why they are not shown.
 */
export async function readTermsAgain(port: EnginePort, record: DecisionRecord): Promise<StepTerms> {
  const comment = await readAuthoredComment(port.processes, record.issue, record.url).catch((error: unknown) => fail(formatErrorLine(error)))
  if (!comment.isOk) return { kind: 'unread', url: record.url, error: comment.error }
  if (await hashBody(comment.value.body) !== record.bodySha256) return { kind: 'changed', url: record.url }
  const reasoning = readDecisionReasoning(comment.value.body)
  return reasoning ? { kind: 'shown', url: record.url, choice: reasoning.choice } : { kind: 'unread', url: record.url, error: 'it is no well-formed delegated decision' }
}

/**
 * Marks a decision's record with the step outcome about to be shown with its Choice, keeping whoever claimed it.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param envelope - The step message.
 * @param outcome - The sentence the agent is shown.
 * @param lost - The step's outcome whose own write failed, recorded with the mark while this session's claim of the step holds none.
 * @returns Null once written, or why it was not, naming the record, and whether the lost outcome was recorded with it.
 */
export async function markPending(port: EnginePort, common: string, envelope: Envelope, outcome: string, lost?: string): Promise<MarkWrite> {
  const url = envelope.refs[0] ?? ''
  const path = decisionPath(common, url)
  const failed = (error: string): MarkWrite => ({ error, isOutcomeKept: false })
  if (!path) return failed(`its pending mark has no decision record to go in, since ${url} names no comment`)
  const session = await port.readSessionId()
  const pending: PendingShow = { session, step: envelope.id, from: envelope.from, to: envelope.to, issue: envelope.issue, seq: envelope.seq, createdAt: envelope.created_at, outcome }
  // why: the change runs on the record as read under the lock, so whether it kept the lost outcome is known only there.
  const kept = { isOutcomeKept: false }
  const update = await updateDecisionRecord(port, common, url, record => {
    kept.isOutcomeKept = lost !== undefined && !record.outcome && record.step === envelope.id && record.consumedBy === session
    return { ...record, ...kept.isOutcomeKept ? { outcome: lost } : {}, pending }
  })
    .catch((error: unknown) => ({ kind: 'failed', error: formatErrorLine(error) }) as const)
  if (update.kind === 'failed') return failed(`its pending mark could not be written to ${path} (${update.error})`)
  if (update.kind === 'unreadable') return failed(`its pending mark could not be written to ${path}, which could not be read (${update.error})`)
  if (update.kind === 'none') return failed(`its pending mark could not be written to ${path}, which holds no decision record`)
  return { error: null, isOutcomeKept: kept.isOutcomeKept }
}

/**
 * Settles the pending marks at an injection point: clears those this module returned at an earlier one, whose hook has finished, and,
 * until one scan of the decision records succeeded in this module, finds this session's marks that no module here returned, as a process
 * that ended before injecting its block leaves them, to show their outcome and terms again. A failure is named once per state and tried
 * again at the next injection point, never taken for a mark cleared or absent.
 * @param port - The engine calls.
 * @param skipped - The steps this injection point shows or replays itself, whose marks it leaves alone.
 * @returns The outcomes to show again, the decisions they mark by step, and the notes new to the agent.
 */
export async function checkPendingMarks(port: EnginePort, skipped: ReadonlySet<string>): Promise<PendingCheck> {
  const check: PendingCheck = { recovered: [], notes: [] }
  const commonDir = await readCommonDir(port)
  // read site: pending-marks.checkPendingMarks
  if (commonDir.kind !== 'found') return check
  const common = commonDir.value
  const session = await port.readSessionId()
  // why: the derived session id is reused by a fresh spawn after a retirement, so only a mark of one of this session's current addresses is its own.
  const addresses = await settle(readOwnAddresses(port))
  noteOnce(check, 'addresses', addresses.isOk ? null : markForAgent(`The mod could not read this session's mail addresses (${addresses.error}), so whether a step's `
    + 'outcome and terms wait to be shown again is unknown; it tries again at the next prompt, Stop or denied call; nothing to do.'))
  for (const [url, step] of sessionMemory.shownMarks) {
    const cleared = await clearPending(port, common, url, step, session).then(() => null, (error: unknown) => formatErrorLine(error))
    noteOnce(check, `clear:${url}`, cleared === null ? null : markForAgent(`The mod could not clear the pending mark of step ${step} in ${decisionPath(common, url) ?? url} `
      + `(${cleared}): its outcome was shown here, but a new process of this session may show it again; it tries again at the next prompt, Stop or denied call; nothing to do.`))
    if (cleared === null) sessionMemory.shownMarks.delete(url)
  }
  // why: with no address read, no mark is known to be this session's or another's, so none is dropped and the scan stays pending.
  if (!addresses.isOk) return check
  const own = addresses.value
  // why: a mark whose Choice was not shown yet, as one whose comment could not be read, is read again until it is, and never cleared before.
  for (const [url, step] of sessionMemory.unshownMarks) {
    const path = decisionPath(common, url) ?? url
    const read = await readDecisionRecord(port, common, url)
    noteOnce(check, `read:${path}`, read.kind === 'unreadable' ? markForAgent(`The mod could not read the decision record ${path} (${read.error}), so whether it holds a step's `
      + 'outcome and terms to show again is unknown; it tries again at the next prompt, Stop or denied call; check that file.') : null)
    if (read.kind === 'unreadable' || skipped.has(step)) continue
    const pending = read.kind === 'found' ? read.record.pending : undefined
    if (read.kind !== 'found' || pending?.step !== step || pending.session !== session || !own.includes(pending.to)) {
      sessionMemory.unshownMarks.delete(url)
      continue
    }
    check.recovered.push({ envelope: recoverEnvelope(url, pending), terms: await readTermsAgain(port, read.record), url })
  }
  if (sessionMemory.isPendingScanned) return check
  const directory = recordsPath(common, decisionBucket)
  const names = await listRecords(port, directory)
  noteOnce(check, 'scan', typeof names === 'string' ? markForAgent(`The mod could not list the decision records in ${directory} (${names}), so whether a step's outcome `
    + 'and terms wait to be shown again after a restart is unknown; it tries again at the next prompt, Stop or denied call; to check, look for "pending" in that directory\'s files.') : null)
  if (typeof names === 'string') return check
  const unread: string[] = []
  for (const name of names.filter(each => each.endsWith('.json'))) {
    const path = recordsPath(common, decisionBucket, name)
    const read = await readJson(port.files, path).then(value => ({ value }), (error: unknown) => ({ error: formatErrorLine(error) }))
    noteOnce(check, `read:${path}`, 'error' in read ? markForAgent(`The mod could not read the decision record ${path} (${read.error}), so whether it holds a step's outcome `
      + 'and terms to show again is unknown; it tries again at the next prompt, Stop or denied call; check that file.') : null)
    if ('error' in read) unread.push(path)
    const url = 'value' in read && isRecord(read.value) && typeof read.value.url === 'string' ? read.value.url : ''
    const record = 'value' in read ? parseDecisionRecord(read.value, url) : null
    const pending = record?.pending
    if (!record || !pending || pending.session !== session || !own.includes(pending.to) || sessionMemory.shownMarks.has(url) || sessionMemory.unshownMarks.has(url)) continue
    // why: a step this injection point replays shows its own Choice, but one whose comment cannot be read then leaves the mark to read again.
    if (skipped.has(pending.step)) {
      sessionMemory.unshownMarks.set(url, pending.step)
      continue
    }
    check.recovered.push({ envelope: recoverEnvelope(url, pending), terms: await readTermsAgain(port, record), url })
  }
  sessionMemory.isPendingScanned = unread.length === 0
  return check
}

/**
 * Adds a note to a check when its state is new, and forgets the state once its failure is gone, so a failure that comes back is named again.
 * @param check - The check.
 * @param key - What the note is about.
 * @param note - The note, or null when there is no failure.
 */
function noteOnce(check: PendingCheck, key: string, note: string | null): void {
  if (note === null) {
    sessionMemory.pendingNotes.delete(key)
    return
  }
  if (sessionMemory.pendingNotes.has(key)) return
  sessionMemory.pendingNotes.set(key, 'failed')
  check.notes.push(note)
}

/**
 * Lists the decision records, telling a bucket confirmed missing from one that could not be listed.
 * @param port - The engine calls.
 * @param directory - The bucket.
 * @returns The file names, none for a bucket confirmed missing, or why it could not be listed.
 */
async function listRecords(port: EnginePort, directory: string): Promise<string[] | string> {
  const listed = await port.files.list(directory).then(entries => entries.map(entry => entry.name), (error: unknown) => formatErrorLine(error))
  if (typeof listed !== 'string') return listed
  const isPresent = !await isAbsent(port.files, directory)
  return isPresent ? listed : []
}

/**
 * Clears a decision's pending mark once the block that showed it was returned: only this session's mark for that step, whoever claimed it.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param url - The decision's URL.
 * @param step - The step whose outcome was shown.
 * @param session - This session.
 * @returns Once cleared or found gone; a record that cannot be read or written rejects.
 */
async function clearPending(port: EnginePort, common: string, url: string, step: string, session: string): Promise<void> {
  const update = await updateDecisionRecord(port, common, url, record => record.pending?.step === step && record.pending.session === session ? { ...record, pending: undefined } : null)
  if (update.kind === 'unreadable') throw new Error(`it could not be read (${update.error})`)
}

/**
 * Builds the entry of a step outcome shown again from its pending mark, as the mod's: no done is sent again and nothing is applied again.
 * @param url - The decision's URL.
 * @param pending - The mark.
 * @returns The envelope shown in place of the step message.
 */
function recoverEnvelope(url: string, pending: PendingShow): Envelope {
  return { v: envelopeVersion, id: pending.step, kind: 'step', from: pending.from, to: pending.to, issue: pending.issue, in_reply_to: '',
    seq: pending.seq, created_at: pending.createdAt, expects: '', attempt: 1, refs: [url], author: 'mod', options: [],
    body: markForAgent(`The coordinator relayed step ${pending.step}; its outcome is shown again: this session may not have received it. ${pending.outcome}. `
      + 'Its done was already sent to the coordinator, or is kept for a resend; nothing was applied again: send nothing about it.') }
}
