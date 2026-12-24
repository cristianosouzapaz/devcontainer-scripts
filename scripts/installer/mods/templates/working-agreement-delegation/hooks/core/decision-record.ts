import { isOwnCoordinator } from './delegation'
import { isNonEmptyString, isRecord, isSafeInteger } from '../lib/guards'
import { readJson } from '../lib/json'
import type { Read } from '../lib/read'
import { executeProcess } from '../lib/process'
import { formatErrorLine } from '../lib/result'
import { describeReadFailure } from '../domain/read-direction'
import type { EnginePort } from './engine-port'
import type { HeldLock } from './host-lock'
import { atomicCreate, atomicReplace } from './delegation-store'
import { readCommonDir, layerPath } from './delegation-records'
import { withLayerLock } from './delegation-memory'

/**
 * A step's outcome a module returned to its agent with the decision's Choice, kept until a later injection point of that module clears it:
 * a process that ends first leaves it for this session's next process to show again. `outcome` is the sentence the agent was shown, and
 * `to` the unit address the step reached, so only a session of that same lifetime of the unit shows it again.
 */
export interface PendingShow { session: string; step: string; from: string; to: string; issue: number; seq: number; createdAt: string; outcome: string }

/** What became of the action a decision authorises: applied, not applied (refused before any effect), or unknown; none while it is pending. */
export type DecisionState = 'applied' | 'not applied' | 'unknown'

/** What a tool-bound decision authorises: the subject a later decision on the same thing supersedes, and the exact step command it relays, if any. */
export interface DecisionFacts { subject: string; action?: string }

/** Where a delegated decision came from, written by the coordinator's own mod when it posted the comment, and whether a step used it. */
export interface DecisionRecord {
  v: 1; url: string; issue: number; coordinatorSessionId: string; bodySha256: string; at: string
  /** What the decision is about, derived from the tool that posted it, such as `(3, approve)`; none for a decision posted with issue_comment. */
  subject?: string
  /** The step command the decision authorises, exactly as the step message carries it; none for an action the posting tool runs itself. */
  action?: string
  /** What became of the action; none while it is pending. */
  state?: DecisionState
  /** The unit session that claimed the decision's step, before it ran: a decision authorises one step, once. */
  consumedBy?: string; consumedAt?: string
  /** The step message that claimed it and the claim's token, written with consumedBy. */
  step?: string; claim?: string
  /** The step's outcome, written once it is known: a claim with none is a step whose effect is unknown, never run again. */
  outcome?: string
  /** How often each step message about the decision was tried, so one that keeps throwing is closed. */
  attempts?: Record<string, number>
  /** The step outcome shown with this decision's Choice that no later injection point acknowledged yet; claim ownership never depends on it. */
  pending?: PendingShow
}

/** A decision record as read: found, confirmed absent or no valid record, or unreadable, where what it holds is unknown. */
export type DecisionRead = { kind: 'found'; record: DecisionRecord } | { kind: 'none' } | { kind: 'unreadable'; error: string }

/** What a decision-record update did: wrote the changed record, kept the record as read, found none, or could not read it. */
export type DecisionUpdate = { kind: 'written'; record: DecisionRecord } | { kind: 'kept'; record: DecisionRecord } | { kind: 'none' } | { kind: 'unreadable'; error: string }

/** The records bucket that holds one file per delegated decision. */
export const decisionBucket = 'dd'
const states: readonly DecisionState[] = ['applied', 'not applied', 'unknown']

/**
 * Names a decision's provenance record, by the comment's id.
 * @param common - The git common directory.
 * @param url - The decision comment's URL.
 * @returns The path, or null when the URL names no comment.
 */
export function decisionPath(common: string, url: string): string | null {
  const id = /#issuecomment-(\d+)$/.exec(url)?.[1]
  return id ? layerPath(common, decisionBucket, `${id}.json`) : null
}

/**
 * Hashes a comment body as GitHub keeps it, line endings and outer whitespace aside.
 * @param body - The markdown.
 * @returns The SHA-256, in hex.
 */
export async function hashBody(body: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body.replace(/\r\n/g, '\n').trim()))
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * Records where a delegated decision came from, once its comment is posted from a coordinator session: only this record lets a step rest on it.
 * Units and the user's own sessions never write one.
 * @param port - The engine calls.
 * @param issue - The issue commented on.
 * @param url - The posted comment's URL.
 * @param body - The posted body.
 * @param facts - What a tool-bound decision authorises; none for a decision posted with issue_comment.
 * @param fence - The held spawn lock a write under it is fenced by and recorded in.
 * @returns Once written; a session that is no coordinator, or one outside a repository, writes nothing.
 * @throws When the common directory is unreadable, or the record cannot be written.
 */
export async function recordDecision(port: EnginePort, issue: number, url: string, body: string, facts?: DecisionFacts, fence?: HeldLock): Promise<void> {
  if (!await isOwnCoordinator(port)) return
  const read = await readCommonDir(port)
  // read site: decision-record.recordDecision
  if (read.kind === 'absent') return
  if (read.kind === 'unreadable') throw new Error(describeReadFailure(read.failure))
  const common = read.value
  const path = decisionPath(common, url)
  if (!path) return
  const record: DecisionRecord = { v: 1, url, issue, coordinatorSessionId: await port.readSessionId(), bodySha256: await hashBody(body),
    at: new Date(await port.now()).toISOString(), ...facts?.subject ? { subject: facts.subject } : {}, ...facts?.action ? { action: facts.action } : {} }
  // why: an incidental write no hold's ledger records: creating an empty directory is idempotent, and no reader treats it as state.
  await executeProcess(port.processes, ['mkdir', '-p', '--', layerPath(common, decisionBucket)])
  await atomicCreate(port, layerPath(common, decisionBucket), path, JSON.stringify(record), fence, `the decision record of ${url}`)
}

/**
 * Reads a decision's provenance record, telling a record that is not there from one that could not be read.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param url - The decision comment's URL.
 * @returns The record; none when there is none or it is no valid record; unreadable, with the error, when the file could not be read or parsed.
 */
export async function readDecisionRecord(port: EnginePort, common: string, url: string): Promise<DecisionRead> {
  const path = decisionPath(common, url)
  if (!path) return { kind: 'none' }
  const read = await readJson(port.files, path).then(value => ({ value }), (error: unknown) => ({ error: formatErrorLine(error) }))
  if ('error' in read) return { kind: 'unreadable', error: read.error }
  const record = parseDecisionRecord(read.value, url)
  return record ? { kind: 'found', record } : { kind: 'none' }
}

/**
 * Reads a decision record from its parsed file.
 * @param value - The parsed file.
 * @param url - The decision comment's URL it must name.
 * @returns The record, or null when it is no valid record of that decision.
 */
export function parseDecisionRecord(value: unknown, url: string): DecisionRecord | null {
  if (!isRecord(value) || value.v !== 1 || value.url !== url || typeof value.issue !== 'number' || typeof value.coordinatorSessionId !== 'string'
    || typeof value.bodySha256 !== 'string' || typeof value.at !== 'string') return null
  const attempts = isRecord(value.attempts) ? Object.fromEntries(Object.entries(value.attempts).filter((entry): entry is [string, number] => typeof entry[1] === 'number')) : undefined
  const state = states.find(each => each === value.state)
  return { v: 1, url, issue: value.issue, coordinatorSessionId: value.coordinatorSessionId, bodySha256: value.bodySha256, at: value.at,
    ...typeof value.subject === 'string' ? { subject: value.subject } : {}, ...typeof value.action === 'string' ? { action: value.action } : {},
    ...state ? { state } : {},
    ...typeof value.consumedBy === 'string' ? { consumedBy: value.consumedBy } : {}, ...typeof value.consumedAt === 'string' ? { consumedAt: value.consumedAt } : {},
    ...typeof value.step === 'string' ? { step: value.step } : {}, ...typeof value.claim === 'string' ? { claim: value.claim } : {},
    ...typeof value.outcome === 'string' ? { outcome: value.outcome } : {}, ...attempts ? { attempts } : {}, ...parsePending(value.pending) }
}

/**
 * Reads a record's pending mark, dropping one that is not well-formed.
 * @param value - The parsed field.
 * @returns The mark as a record field, or no field.
 */
function parsePending(value: unknown): { pending?: PendingShow } {
  if (!isRecord(value)) return {}
  const { session, step, from, to, issue, seq, createdAt, outcome } = value
  return isNonEmptyString(session) && isNonEmptyString(step) && isNonEmptyString(from) && isNonEmptyString(to) && isSafeInteger(issue) && isSafeInteger(seq)
    && typeof createdAt === 'string' && typeof outcome === 'string' ? { pending: { session, step, from, to, issue, seq, createdAt, outcome } } : {}
}

/**
 * Updates a decision's record: reads it, asks the change for the next record and writes that one in its place. It must run under
 * `withLayerLock`, which serialises the updates of one process only: it claims no atomicity across processes, and a record another
 * process writes between its read and its write is overwritten.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param url - The decision comment's URL.
 * @param change - Builds the next record from the one read, or returns null to keep it; values it needs from the engine are read before.
 * @param fence - The held spawn lock a write under it is fenced by and recorded in.
 * @returns Written or kept, with the record now held; none when there is no record; unreadable, with the error; a failed write rejects.
 */
export async function applyDecisionUpdate(port: EnginePort, common: string, url: string, change: (record: DecisionRecord) => DecisionRecord | null,
  fence?: HeldLock): Promise<DecisionUpdate> {
  const path = decisionPath(common, url)
  const read = await readDecisionRecord(port, common, url)
  if (read.kind !== 'found' || !path) return read.kind === 'found' ? { kind: 'none' } : read
  const next = change(read.record)
  if (!next) return { kind: 'kept', record: read.record }
  await atomicReplace(port, path, JSON.stringify(next), undefined, fence, `the decision record of ${url}`)
  return { kind: 'written', record: next }
}

/**
 * Updates a decision's record under `withLayerLock`, as every update but the claim does, whose lock also covers its read-back.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param url - The decision comment's URL.
 * @param change - Builds the next record from the one read, or returns null to keep it.
 * @param fence - The held spawn lock a write under it is fenced by and recorded in.
 * @returns What the update did; a failed write rejects.
 */
export function updateDecisionRecord(port: EnginePort, common: string, url: string, change: (record: DecisionRecord) => DecisionRecord | null,
  fence?: HeldLock): Promise<DecisionUpdate> {
  return withLayerLock(() => applyDecisionUpdate(port, common, url, change, fence))
}

/**
 * Writes what became of a decision's action, keeping the rest of its record; a decision whose state is already known keeps it.
 * @param port - The engine calls.
 * @param url - The decision comment's URL.
 * @param state - The state.
 * @param fence - The held spawn lock a write under it is fenced by and recorded in.
 * @returns Once written or kept; a record that is missing, unreadable or unwritable, or an unreadable common directory, rejects.
 */
export async function setDecisionState(port: EnginePort, url: string, state: DecisionState, fence?: HeldLock): Promise<void> {
  const read = await readCommonDir(port)
  // read site: decision-record.setDecisionState
  if (read.kind === 'unreadable') throw new Error(describeReadFailure(read.failure))
  const common = read.kind === 'found' ? read.value : null
  const path = common ? decisionPath(common, url) : null
  if (!common || !path) throw new Error(`${url} has no decision record`)
  const update = await updateDecisionRecord(port, common, url, record => record.state ? null : { ...record, state }, fence)
  if (update.kind === 'unreadable') throw new Error(`its decision record ${path} could not be read (${update.error})`)
  if (update.kind === 'none') throw new Error(`${path} holds no decision record`)
}

/**
 * Reads what this clone's records hold of a decision's action, telling a record that is not there from one that could not be read.
 * @param port - The engine calls.
 * @param url - The decision comment's URL.
 * @returns The state, pending when the record holds none; absent outside a repository or with no valid record; unreadable, naming the record or the common directory.
 */
export async function readDecisionState(port: EnginePort, url: string): Promise<Read<DecisionState | 'pending'>> {
  const commonDir = await readCommonDir(port)
  // read site: decision-record.readDecisionState.common
  if (commonDir.kind !== 'found') return commonDir
  const common = commonDir.value
  // read site: decision-record.readDecisionState
  const read = await readDecisionRecord(port, common, url)
  if (read.kind === 'unreadable') return { kind: 'unreadable', failure: { what: `the decision record of ${url}`, error: read.error, check: decisionPath(common, url) ?? url } }
  return read.kind === 'found' ? { kind: 'found', value: read.record.state ?? 'pending' } : { kind: 'absent' }
}

/**
 * Reads a decision record from the file a listing of the bucket named.
 * @param port - The engine calls.
 * @param path - The file.
 * @returns The record, or null when it cannot be read.
 */
export async function readListedDecision(port: EnginePort, path: string): Promise<DecisionRecord | null> {
  // why: null says the record cannot be read, which each caller names or leaves out; nothing is written over it.
  const value: unknown = await readJson(port.files, path).catch(() => null)
  return isRecord(value) && typeof value.url === 'string' ? parseDecisionRecord(value, value.url) : null
}

/**
 * Lists the decision records of one issue on one subject, as a posting tool reads them to close the superseded ones.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @param subject - The subject.
 * @returns The records; one that cannot be read is left out, and none outside a repository or when the common directory is unreadable, so nothing is closed.
 */
export async function listSubjectRecords(port: EnginePort, issue: number, subject: string): Promise<DecisionRecord[]> {
  const read = await readCommonDir(port)
  // read site: decision-record.listSubjectRecords
  if (read.kind !== 'found') return []
  const common = read.value
  const names = await port.files.list(layerPath(common, decisionBucket)).catch(() => [])
  // why: a record that cannot be read is left out, so its decision is never closed and stays for the user; nothing is written over it.
  const records = await Promise.all(names.filter(({ name }) => name.endsWith('.json')).map(({ name }) => readListedDecision(port, layerPath(common, decisionBucket, name))))
  return records.filter((record): record is DecisionRecord => record !== null && record.issue === issue && record.subject === subject)
}
