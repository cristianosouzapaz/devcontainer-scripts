import type { GateRunEnqueue, GateRunEnqueued, GateRunRead, GateRunRecord, GateRunSettled, GateTreeVerdict } from '../../types'
import { describeUnknown } from '../domain/outcome'
import { describeReadFailure } from '../domain/read-direction'
import { isAbsent, removeFile } from '../lib/files'
import { isRecord } from '../lib/guards'
import { readRecordFile, readTextFile } from '../lib/json'
import { moduleState } from '../lib/module-state'
import { fail, formatErrorLine, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { logFailure } from './best-effort'
import type { EnginePort } from './engine-port'
import { stampHost } from './host'
import { readGateTree, verifyMergeTarget } from './merge-gate'
import type { GateOutcome } from './merge-gate'
import { atomicCreate, atomicReplace } from './record-store'
import { readCommonDir, recordsPath } from './record-paths'
import { withRecordLock } from './session-memory'
import { temporaryExpiryMs, tickMs } from './timing'
import { describeCiWait } from './verify-queue'
import { describeSlotLoad } from './verify-slots'

/** Whose a run is, judged from its owner stamp: this load's, a stale or live other load's, one whose process ended, or unknown with why. */
type RunOwner = { kind: 'this load' } | { kind: 'stale'; reason: string } | { kind: 'live' } | { kind: 'unknown'; why: string }

/** The record bucket of gate runs. */
const bucket = 'gates'
/** How many heartbeats a run's owner may miss before another load judges its runner gone. */
const missedBeats = 3
/** What to read when a gate run's worktree or log may be left behind. */
const gateCheck = 'git worktree list'
/** The shape a layer's `<gateId>:<step>` key takes, which also names the run's file. */
const keyShape = /^[\w-]+:\d+$/

/**
 * This load's token and the runs its tick runs: the token tells a run this load enqueued from one of a load a reload replaced. `control`
 * is the runners' own signal, which no dispatch's end aborts.
 */
export const runLoad = moduleState(() => ({ token: crypto.randomUUID(), running: new Set<string>(), control: new AbortController() }))

/**
 * Names a run's record.
 * @param common - The git common directory.
 * @param runId - The run.
 * @returns The path.
 */
const runPath = (common: string, runId: string): string => recordsPath(common, bucket, `${encodeURIComponent(runId)}.json`)

/**
 * Checks a decoded run record's shape.
 * @param value - The decoded value.
 * @returns The record, or what is wrong with it.
 */
function parseRun(value: unknown): Result<GateRunRecord> {
  if (!isRecord(value) || value.v !== 1 || typeof value.runId !== 'string' || typeof value.key !== 'string' || !isRecord(value.request) || !isRecord(value.owner)
    || typeof value.beat !== 'number' || !['pending', 'running', 'settled'].includes(String(value.state))) return fail('it lacks a run id, key, request, owner, heartbeat or state')
  // why: a settled run's end is what a gate reports and merges on, so an end outside the closed union is never read as one.
  if (value.state === 'settled' && !isSettled(value.settled)) return fail('its settled outcome is not a known end with its effect, evidence, text, commands and start')
  return succeed(value as unknown as GateRunRecord)
}

/**
 * Checks a settled outcome's shape: an end of the closed union with its own fields, and the fields every outcome carries.
 * @param value - The decoded outcome.
 * @returns Whether it is a settled outcome.
 */
function isSettled(value: unknown): boolean {
  if (!isRecord(value) || !isRecord(value.end) || !isRecord(value.effect) || !Array.isArray(value.evidenceUnwritten) || typeof value.text !== 'string'
    || !Array.isArray(value.commands) || !['none', 'unknown', 'started'].includes(String(value.start))) return false
  const { end } = value
  switch (end.kind) {
    case 'pass': return true
    case 'red': return Array.isArray(end.redArgv) && end.redArgv.every(each => typeof each === 'string')
    case 'not-verified': return ['exit-75', 'deadline', 'other'].includes(String(end.cause))
    case 'did-not-finish': return typeof end.reason === 'string'
    case 'refused': return typeof end.why === 'string'
    default: return false
  }
}

/**
 * Reads the git common directory a run record lives under.
 * @param port - The engine calls.
 * @returns The directory, or why it cannot be read.
 */
async function readCommon(port: EnginePort): Promise<Result<string>> {
  const read = await readCommonDir(port)
  // read site: gate-runs.readCommon
  if (read.kind === 'absent') return fail('the git common directory could not be read')
  return read.kind === 'unreadable' ? fail(describeReadFailure(read.failure)) : succeed(read.value)
}

/**
 * Enqueues a gate run owned by this load, whose own core tick starts it; a key already enqueued answers its run, so a caller that crashed
 * between the enqueue and its own write enqueues nothing twice.
 * @param port - The engine calls.
 * @param request - The key and the run.
 * @returns The run; why nothing was enqueued; or unknown when the record's read-back failed, so the create may have landed.
 */
export async function enqueueRun(port: EnginePort, request: GateRunEnqueue): Promise<GateRunEnqueued> {
  const { key, ...run } = request
  if (!keyShape.test(key)) return { kind: 'refused', why: `the key ${JSON.stringify(key)} is not <gateId>:<step>` }
  const common = await readCommon(port)
  if (!common.isOk) return { kind: 'refused', why: common.error }
  const runId = key
  const path = runPath(common.value, runId)
  const now = await port.now()
  const record: GateRunRecord = { v: 1, runId, key, request: run, owner: { load: runLoad.token, host: await stampHost(port) }, beat: now, state: 'pending' }
  // why: the create answers false when the file is there, and the read-back then tells a run this key already enqueued from a failed write, which is logged and named.
  const created = await settle(atomicCreate(port, recordsPath(common.value, bucket), path, JSON.stringify(record)))
  logFailure(port, `gate run ${runId} create`, created)
  const back = await readRecordFile(port.files, path, 'gate run record', parseRun)
  if (back.kind === 'found') return { kind: 'enqueued', runId }
  if (back.kind === 'unreadable') return { kind: 'unknown', why: describeReadFailure(back.failure) }
  return { kind: 'refused', why: `the gate run record ${path} could not be created${created.isOk ? '' : ` (${created.error})`}` }
}

/**
 * Reads a gate run: pending until it settles, stuck when its owner's liveness cannot be judged, then its outcome; absent once it was
 * never enqueued or its record was pruned or removed.
 * @param port - The engine calls.
 * @param runId - The run.
 * @returns The run's state.
 */
export async function readRun(port: EnginePort, runId: string): Promise<GateRunRead> {
  const common = await readCommon(port)
  if (!common.isOk) return { kind: 'unreadable', why: common.error }
  const read = await readRecordFile(port.files, runPath(common.value, runId), 'gate run record', parseRun)
  if (read.kind === 'unreadable') return { kind: 'unreadable', why: describeReadFailure(read.failure) }
  if (read.kind === 'absent') return { kind: 'absent' }
  if (read.value.state === 'settled' && read.value.settled) return { kind: 'settled', run: read.value.settled }
  const owner = await judgeRunOwner(port, read.value)
  return owner.kind === 'unknown' ? { kind: 'pending', stuck: { why: owner.why, path: runPath(common.value, runId) } } : { kind: 'pending' }
}

/**
 * Reads the gate-stage verdict already recorded for the commit a parent would move to, without running anything.
 * @param port - The engine calls.
 * @param gate - The commit and the parent's tip.
 * @returns A recorded pass, the refusal its tree's config gives, or none recorded.
 */
export async function readTreeVerdict(port: EnginePort, gate: { target: string; base: string }): Promise<GateTreeVerdict> {
  const read = await readGateTree(port, gate)
  if (read.kind === 'unverified') return { kind: 'unverified' }
  return read.outcome.kind === 'pass' ? { kind: 'pass', text: read.outcome.text } : { kind: 'refused', why: read.outcome.text }
}

/**
 * Runs the core tick's work on every gate run: starts this load's pending runs detached, beats the ones it runs, settles did-not-finish a
 * run whose owner load ended or whose heartbeat is stale, and prunes a settled record a day after its settle.
 * @param port - The engine calls of the tick.
 * @returns Once every record was looked at.
 */
export async function tickGateRuns(port: EnginePort): Promise<void> {
  const common = await readCommon(port)
  if (!common.isOk) return logFailure(port, 'gate run listing', common)
  const directory = recordsPath(common.value, bucket)
  const entries = await port.files.list(directory).catch(async (error: unknown) => {
    if (await isAbsent(port.files, directory)) return []
    logFailure(port, 'gate run listing', fail(formatErrorLine(error)))
    return []
  })
  for (const name of entries.map(entry => entry.name).filter(each => each.endsWith('.json') && !each.startsWith('.'))) {
    const read = await readRecordFile(port.files, `${directory}/${name}`, 'gate run record', parseRun)
    if (read.kind !== 'found') continue
    // why: one run's failed step never stops the others; the next tick takes it up again.
    try { await tickRun(port, `${directory}/${name}`, read.value) } catch (error) { logFailure(port, `gate run ${read.value.runId}`, fail(formatErrorLine(error))) }
  }
}

/**
 * Runs one tick's step for one run.
 * @param port - The engine calls of the tick.
 * @param path - The run's record.
 * @param record - The run as the tick listed it.
 * @returns Once the step is done.
 */
async function tickRun(port: EnginePort, path: string, record: GateRunRecord): Promise<void> {
  if (record.state === 'settled') {
    if (await port.now() - (record.settledAt ?? 0) > temporaryExpiryMs) await removeFile(port.processes, path)
    return
  }
  const owner = await judgeRunOwner(port, record)
  if (owner.kind === 'this load') {
    const now = await port.now()
    if (runLoad.running.has(record.runId)) return rewrite(port, path, record.runId, current => current.state === 'running' ? { ...current, beat: now } : null)
    if (record.state === 'pending') return startRun(port, path, record)
    if (now - record.beat > missedBeats * tickMs) return settleRun(port, path, record.runId, didNotFinish('its runner stopped'))
    return
  }
  if (owner.kind === 'stale') await settleRun(port, path, record.runId, didNotFinish(owner.reason))
}

/**
 * Judges whose a run is from its owner stamp: another boot or a gone or reused pid has ended; the same process under another load is a
 * reload, and a record that names no process is judged by its heartbeat alone; another pid namespace or an unreadable stat stays unknown.
 * @param port - The engine calls.
 * @param record - The run.
 * @returns The judgement.
 */
async function judgeRunOwner(port: EnginePort, record: GateRunRecord): Promise<RunOwner> {
  if (record.owner.load === runLoad.token) return { kind: 'this load' }
  const isStale = await port.now() - record.beat > missedBeats * tickMs
  const recorded = record.owner.host
  if (!recorded) return isStale ? { kind: 'stale', reason: 'its record names no process and its heartbeat stopped' } : { kind: 'live' }
  const own = await stampHost(port)
  if (!own) return { kind: 'unknown', why: 'this process cannot read its own identity' }
  if (recorded.bootId !== own.bootId) return { kind: 'stale', reason: 'its process ended' }
  if (recorded.pidns !== own.pidns) return { kind: 'unknown', why: 'its process runs in another pid namespace on this boot' }
  if (recorded.pid === own.pid && recorded.pidStart === own.pidStart) return isStale ? { kind: 'stale', reason: 'a plugin reload' } : { kind: 'live' }
  const stat = await readTextFile(port.files, `/proc/${recorded.pid}/stat`)
  if (stat.kind === 'unreadable') return { kind: 'unknown', why: `/proc/${recorded.pid}/stat cannot be read and is not proven absent` }
  const isLive = stat.kind === 'found' && stat.value.slice(stat.value.lastIndexOf(')') + 2).split(' ')[19] === recorded.pidStart
  return isLive ? { kind: 'live' } : { kind: 'stale', reason: 'its process ended' }
}

/**
 * Starts a pending run of this load: marks it running and runs it detached, never awaited, so the tick's other work goes on.
 * @param port - The engine calls of the tick.
 * @param path - The run's record.
 * @param record - The run as the tick listed it.
 * @returns Once started, or at once when it is no longer pending.
 */
async function startRun(port: EnginePort, path: string, record: GateRunRecord): Promise<void> {
  const now = await port.now()
  const started = await withRecordLock(async () => {
    const current = await readRecordFile(port.files, path, 'gate run record', parseRun)
    if (current.kind !== 'found' || current.value.state !== 'pending' || current.value.owner.load !== runLoad.token) return false
    await atomicReplace(port, path, JSON.stringify({ ...current.value, state: 'running', beat: now }))
    runLoad.running.add(record.runId)
    return true
  })
  if (started) void runRun(port, path, record)
}

/**
 * Runs a gate to its outcome and settles it; a throw settles it did-not-finish with the error.
 * @param port - The engine calls of the tick.
 * @param path - The run's record.
 * @param record - The running run.
 * @returns Once settled.
 */
async function runRun(port: EnginePort, path: string, record: GateRunRecord): Promise<void> {
  const load = runLoad.token
  try {
    // why: a throw past every outcome the gate words itself left what it did unknown, which the stack words as such; did-not-finish is only a load's end.
    const settled = await verifyMergeTarget(port, record.request, runLoad.control.signal).then(toSettled, (error: unknown): GateRunSettled => ({
      end: { kind: 'not-verified', cause: 'other' }, effect: { kind: 'unknown', check: gateCheck }, evidenceUnwritten: [], commands: [], ci: null, slot: null, start: 'unknown',
      text: describeUnknown('the merge gate', formatErrorLine(error), gateCheck) }))
    if (runLoad.token === load) await settleRun(port, path, record.runId, settled)
  } catch (error) {
    logFailure(port, `gate run ${record.runId} outcome`, fail(formatErrorLine(error)))
  } finally {
    if (runLoad.token === load) runLoad.running.delete(record.runId)
  }
}

/**
 * Writes a run's outcome once, while its record still holds the run unsettled.
 * @param port - The engine calls.
 * @param path - The run's record.
 * @param runId - The run.
 * @param settled - Its outcome.
 * @returns Once written, or at once when another writer settled it.
 */
async function settleRun(port: EnginePort, path: string, runId: string, settled: GateRunSettled): Promise<void> {
  // why: an unreadable clock never costs the run its outcome; its last beat dates it instead, so the expiry sweep keeps it until the gate reads it.
  const at = await port.now().catch((error: unknown) => {
    logFailure(port, `gate run ${runId} settle time`, fail(`${formatErrorLine(error)}; the outcome is dated by the run's last beat instead, and its record expires that much earlier`))
    return null
  })
  await rewrite(port, path, runId, current => current.state === 'settled' ? null : { ...current, state: 'settled', settled, settledAt: at ?? current.beat })
}

/**
 * Replaces a run's record under the record lock, while it still carries the run.
 * @param port - The engine calls.
 * @param path - The run's record.
 * @param runId - The run.
 * @param change - The new record, or null to write nothing.
 * @returns Once done.
 */
async function rewrite(port: EnginePort, path: string, runId: string, change: (current: GateRunRecord) => GateRunRecord | null): Promise<void> {
  await withRecordLock(async () => {
    const current = await readRecordFile(port.files, path, 'gate run record', parseRun)
    const next = current.kind === 'found' && current.value.runId === runId ? change(current.value) : null
    if (next) await atomicReplace(port, path, JSON.stringify(next))
  })
}

/**
 * Builds the outcome of a run its core load did not finish.
 * @param reason - Why.
 * @returns The outcome.
 */
function didNotFinish(reason: string): GateRunSettled {
  return { end: { kind: 'did-not-finish', reason }, effect: { kind: 'unknown', check: 'git worktree list' }, evidenceUnwritten: [], text: `the gate run did not finish (${reason})`,
    commands: [], ci: null, slot: null, start: 'unknown' }
}

/**
 * Words a gate's outcome as the run's record keeps it: a not-verified end before any command started that changed nothing is a refusal.
 * @param outcome - The gate's outcome.
 * @returns The settled run.
 */
function toSettled(outcome: GateOutcome): GateRunSettled {
  const unwritten = outcome.kind !== 'not verified' && outcome.evidence && !outcome.evidence.isOk ? [{ tree: outcome.tree, error: outcome.evidence.error }] : []
  const ci = outcome.ci ? describeCiWait(outcome.ci, outcome.start) : null
  const isDeadline = outcome.kind === 'not verified' && outcome.cause === 'deadline'
  const end: GateRunSettled['end'] = outcome.kind === 'pass' ? { kind: 'pass' } : outcome.kind === 'red' ? { kind: 'red', redArgv: outcome.argv }
    : outcome.cause !== 'other' ? { kind: 'not-verified', cause: isDeadline ? 'deadline' : 'exit-75' }
      : outcome.start === 'none' && outcome.effect.kind === 'none' ? { kind: 'refused', why: outcome.text } : { kind: 'not-verified', cause: 'other' }
  return { end, effect: outcome.effect, evidenceUnwritten: unwritten, text: outcome.text, commands: outcome.commands ?? [], ci, slot: isDeadline ? describeSlotLoad() : null, start: outcome.start }
}
