import type { MergeGateRecord } from '../../types'
import { isAbsent, removeFile } from '../lib/files'
import { isRecord } from '../lib/guards'
import { readRecordFile } from '../lib/json'
import { moduleState } from '../lib/module-state'
import { hasExitedZero } from '../lib/process'
import type { Read } from '../lib/read'
import { fail, formatErrorLine, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { logFailure } from './best-effort'
import type { EnginePort } from './engine-port'
import { atomicCreate, atomicReplace } from './record-store'
import { readCommonDir, readRecordsCommonDir, recordsPath } from './record-paths'
import { describeReadFailure } from '../domain/read-direction'

/** What creating a parent's gate record established: created, another gate's record already there, or unknown with why. */
export type GateCreation = { kind: 'created' } | { kind: 'exists'; record: MergeGateRecord } | { kind: 'absent'; error: string } | { kind: 'unknown'; error: string }

/** A settled gate's outcome, as its record and its claim keep it. */
export type GateOutcomeRecord = NonNullable<MergeGateRecord['outcome']>

/** A gate record's file and what reading it gave. */
interface ListedGate { path: string; read: Read<MergeGateRecord> }

/** The record bucket of merge gates. */
const bucket = 'merge-gates'
/** The states a gate record may hold. */
const states = new Set(['queued', 'running', 'finished', 'delivered'])

/**
 * This module load's token and the gates its runners run: the token tells a gate of this load from one of a load a reload replaced,
 * whose tick no longer runs, and from another process's. `control` is the runners' own signal: no dispatch's end aborts it, and the
 * engine kills a runner's commands only when it unloads the module.
 */
export const gateLoad = moduleState(() => ({ token: crypto.randomUUID(), running: new Set<string>(), control: new AbortController() }))

/**
 * Names a parent's gate record.
 * @param common - The git common directory.
 * @param parent - The parent branch.
 * @returns The path.
 */
export const gatePath = (common: string, parent: string): string => recordsPath(common, bucket, `${encodeURIComponent(parent)}.json`)

/**
 * Names the claim that settles one gate of a parent.
 * @param common - The git common directory.
 * @param record - The gate.
 * @returns The path.
 */
const claimPath = (common: string, record: MergeGateRecord): string => recordsPath(common, bucket, `${encodeURIComponent(record.parent)}.${record.gateId}.settled`)

/**
 * Checks a decoded gate record's shape.
 * @param value - The decoded value.
 * @returns The record, or what is wrong with it.
 */
function parseGate(value: unknown): Result<MergeGateRecord> {
  if (!isRecord(value) || value.v !== 1 || typeof value.gateId !== 'string' || typeof value.parent !== 'string' || typeof value.parentTip !== 'string'
    || !states.has(String(value.state)) || !Array.isArray(value.children) || !value.children.length || !isRecord(value.owner) || typeof value.beat !== 'number'
    || typeof value.mailId !== 'string') return fail('it lacks a gate id, parent, state, children, owner, heartbeat or mail id')
  return succeed(value as unknown as MergeGateRecord)
}

/**
 * Checks a decoded claim's outcome.
 * @param value - The decoded value.
 * @returns The outcome, or what is wrong with it.
 */
function parseClaim(value: unknown): Result<GateOutcomeRecord> {
  if (!isRecord(value) || typeof value.end !== 'string' || typeof value.text !== 'string' || typeof value.to !== 'string') return fail('it lacks an end, a text or a mailbox')
  return succeed(value as unknown as GateOutcomeRecord)
}

/**
 * Reads a parent's gate record.
 * @param port - The engine calls.
 * @param parent - The parent branch.
 * @returns The record, absent once proven missing, or unreadable with why.
 */
export async function readGate(port: EnginePort, parent: string): Promise<Read<MergeGateRecord>> {
  const common = await readRecordsCommonDir(port)
  if (common.kind === 'unreadable') return common
  // read site: gate-record.readGate
  return readRecordFile(port.files, gatePath(common.value, parent), 'merge gate record', parseGate)
}

/**
 * Reads every parent's gate record, each one's read on its own, so one unreadable record hides no other.
 * @param port - The engine calls.
 * @returns The reads with their paths; empty when the bucket does not exist yet.
 * @throws When the bucket exists but cannot be listed, or the common directory is absent or unreadable.
 */
export async function listGates(port: EnginePort): Promise<ListedGate[]> {
  const read = await readCommonDir(port)
  // read site: gate-record.listGates.common
  if (read.kind === 'absent') throw new Error('the git common directory could not be read')
  if (read.kind === 'unreadable') throw new Error(describeReadFailure(read.failure))
  const directory = recordsPath(read.value, bucket)
  const entries = await port.files.list(directory).catch(async (error: unknown) => {
    if (await isAbsent(port.files, directory)) return []
    throw error
  })
  const names = entries.map(entry => entry.name).filter(name => name.endsWith('.json') && !name.startsWith('.')).sort()
  // read site: gate-record.listGates
  return Promise.all(names.map(async name => ({ path: `${directory}/${name}`, read: await readRecordFile(port.files, `${directory}/${name}`, 'merge gate record', parseGate) })))
}

/**
 * Creates a parent's gate record only while none is there, and reads it back when the creation throws, as the file may have landed.
 * @param port - The engine calls.
 * @param record - The new gate.
 * @returns Created, the record already there, absent after a failed creation or when the common directory is absent or unreadable (nothing written), or unknown when the read-back fails too.
 */
export async function createGate(port: EnginePort, record: MergeGateRecord): Promise<GateCreation> {
  const read = await readCommonDir(port)
  // read site: gate-record.createGate
  if (read.kind === 'absent') return { kind: 'absent', error: 'the git common directory could not be read' }
  if (read.kind === 'unreadable') return { kind: 'absent', error: describeReadFailure(read.failure) }
  const common = read.value
  const created = await atomicCreate(port, recordsPath(common, bucket), gatePath(common, record.parent), JSON.stringify(record))
    .then(isCreated => ({ isCreated }), (error: unknown) => ({ error: formatErrorLine(error) }))
  if ('isCreated' in created && created.isCreated) return { kind: 'created' }
  const back = await readGate(port, record.parent)
  if (back.kind === 'found') return back.value.gateId === record.gateId ? { kind: 'created' } : { kind: 'exists', record: back.value }
  const error = 'error' in created ? created.error : 'the record was there and then gone'
  return back.kind === 'absent' ? { kind: 'absent', error } : { kind: 'unknown', error: `${error}; reading it back failed: ${back.failure.error}` }
}

/**
 * Replaces a gate's record only while the file still carries that gate's id, so a writer whose gate was consumed, replaced or removed writes nothing.
 * @param port - The engine calls.
 * @param record - The gate's new record.
 * @returns Whether it was written; false when the file no longer carries the gate.
 * @throws When the file or the common directory cannot be read, or the file cannot be written.
 */
export async function writeGate(port: EnginePort, record: MergeGateRecord): Promise<boolean> {
  const current = await readGate(port, record.parent)
  if (current.kind === 'unreadable') throw new Error(current.failure.error)
  if (current.kind === 'absent' || current.value.gateId !== record.gateId) return false
  const read = await readCommonDir(port)
  // read site: gate-record.writeGate
  if (read.kind === 'absent') throw new Error('the git common directory could not be read')
  if (read.kind === 'unreadable') throw new Error(describeReadFailure(read.failure))
  await atomicReplace(port, gatePath(read.value, record.parent), JSON.stringify(record))
  return true
}

/**
 * Claims the settling of a gate, once, keeping its outcome in the claim: of every writer that tries, a runner or a tick judging it
 * orphaned, exactly one wins, and a winner whose outcome write then fails leaves the outcome for a later tick to complete.
 * @param port - The engine calls.
 * @param record - The gate.
 * @param outcome - The outcome the claim keeps.
 * @returns Whether this writer won; false when the gate is no longer recorded or another writer claimed it.
 * @throws When the claim cannot be created or read, or the common directory cannot be read.
 */
export async function claimGate(port: EnginePort, record: MergeGateRecord, outcome: GateOutcomeRecord): Promise<boolean> {
  const current = await readGate(port, record.parent)
  if (current.kind === 'unreadable') throw new Error(current.failure.error)
  if (current.kind === 'absent' || current.value.gateId !== record.gateId) return false
  const read = await readCommonDir(port)
  // read site: gate-record.claimGate
  if (read.kind === 'absent') throw new Error('the git common directory could not be read')
  if (read.kind === 'unreadable') throw new Error(describeReadFailure(read.failure))
  return atomicCreate(port, recordsPath(read.value, bucket), claimPath(read.value, record), JSON.stringify(outcome))
}

/**
 * Reads the outcome a gate's claim keeps.
 * @param port - The engine calls.
 * @param record - The gate.
 * @returns The outcome, absent while no writer claimed the gate, or unreadable with why.
 */
export async function readClaim(port: EnginePort, record: MergeGateRecord): Promise<Read<GateOutcomeRecord>> {
  const common = await readRecordsCommonDir(port)
  if (common.kind === 'unreadable') return common
  // read site: gate-record.readClaim
  return readRecordFile(port.files, claimPath(common.value, record), 'merge gate claim', parseClaim)
}

/**
 * Removes every settled claim whose gate record is gone or now carries another gate, leaving a claim whose record cannot be read; a
 * bucket that cannot be listed is left for the next pruning and logged.
 * @param port - The engine calls.
 * @returns Once swept.
 */
export async function pruneGateClaims(port: EnginePort): Promise<void> {
  const read = await readCommonDir(port)
  // read site: gate-record.pruneGateClaims
  if (read.kind !== 'found') return
  const directory = recordsPath(read.value, bucket)
  const entries = await port.files.list(directory).then(listed => listed, async (error: unknown) => {
    if (!await isAbsent(port.files, directory)) logFailure(port, 'gate claim prune', fail(formatErrorLine(error)))
    return []
  })
  for (const { name } of entries.filter(entry => entry.name.endsWith('.settled'))) {
    // why: one claim whose name cannot be decoded or whose removal fails never stops the sweep, so each is caught and logged alone.
    try { await pruneClaim(port, directory, name) } catch (error) { logFailure(port, `gate claim prune of ${name}`, fail(formatErrorLine(error))) }
  }
}

/**
 * Removes one settled claim when its gate record is gone or now carries another gate.
 * @param port - The engine calls.
 * @param directory - The bucket.
 * @param name - The claim's file name.
 * @returns Once removed or kept.
 * @throws When its name is not valid encoding or its removal fails.
 */
async function pruneClaim(port: EnginePort, directory: string, name: string): Promise<void> {
  const stem = name.slice(0, -'.settled'.length)
  const [parent, gateId] = [decodeURIComponent(stem.slice(0, stem.lastIndexOf('.'))), stem.slice(stem.lastIndexOf('.') + 1)]
  const current = await readGate(port, parent)
  if (current.kind === 'found' && current.value.gateId === gateId || current.kind === 'unreadable') return
  const removed = hasExitedZero(await removeFile(port.processes, `${directory}/${name}`), 'rm exited non-zero')
  if (!removed.isOk) throw new Error(removed.error)
}

/**
 * Removes a consumed gate's record, then its claim, only while the file still carries that gate.
 * @param port - The engine calls.
 * @param record - The gate.
 * @returns Whether it was removed, or why not.
 */
export async function removeGate(port: EnginePort, record: MergeGateRecord): Promise<Result<void>> {
  const read = await readCommonDir(port)
  // read site: gate-record.removeGate
  if (read.kind === 'absent') return fail('the git common directory could not be read')
  if (read.kind === 'unreadable') return fail(describeReadFailure(read.failure))
  const common = read.value
  const current = await readGate(port, record.parent)
  if (current.kind === 'unreadable') return fail(current.failure.error)
  if (current.kind === 'found' && current.value.gateId !== record.gateId) return succeed(undefined)
  const removed = hasExitedZero(await removeFile(port.processes, gatePath(common, record.parent), claimPath(common, record)), 'rm exited non-zero')
  return removed.isOk ? succeed(undefined) : fail(removed.error)
}
