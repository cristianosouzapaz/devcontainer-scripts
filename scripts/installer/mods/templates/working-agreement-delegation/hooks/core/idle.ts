import { composeIdleReport, idleBoundMs } from '../domain/liveness'
import type { IdlePending } from '../domain/liveness'
import { describeReadFailure } from '../domain/read-direction'
import { removeFile } from '../lib/files'
import { hasOnlyKeys, isFiniteNumber, isNonEmptyString, isRecord } from '../lib/guards'
import { readRecordFile } from '../lib/json'
import { matchRead } from '../lib/read'
import { moduleState } from '../lib/module-state'
import { hasExitedZero } from '../lib/process'
import { fail, formatErrorLine, settle, succeed } from '../lib/result'
import { logFailure } from './best-effort'
import type { EnginePort } from './engine-port'
import { judgeAwaitingEscalation } from './escalation'
import { describeMailFault, readOwedMailStrictly, sendModInform } from './mailbox'
import { atomicReplace } from './delegation-store'
import { layerPath } from './delegation-records'
import { readUnitSession, resolveUnitAddress } from './spawn-record'
import { readStopRecord } from './stop-record'
import type { StopRecord } from './stop-record'
import { tickMs } from './timing'
import type { WorkingAgreementPosition } from '../../types'
import { readSubagentTime } from './transcript'
import { readAwaitedStrictly } from './turn-end'
import type { UnitWorkspace } from './unit-host'

/**
 * A unit's idle period, as its coordinator keeps it so neither a reload nor a tick that could not read a fact reports it twice: the
 * coordinator, the unit's session, the Stop that began it or null while that is unknown, the first tick that saw the unit idle in it,
 * the id its report is sent under, delivered once, and whether it was reported.
 */
interface IdleRecord { v: 1; coordinator: string; session: string; at: number | null; since: number; id: string; isReported: boolean }

/** The unit an idle check judges, and the coordinator judging it. */
interface IdleUnit {
  common: string; coordinator: string; to: string; issue: number; session: string; workspace: UnitWorkspace; verifyTimeoutMinutes: number; mailFault: string | null
}

/** What the step read left: the unit is exempt, at a step, or at a step that cannot be read. */
type StepRead = { kind: 'exempt' } | { kind: 'step'; label: string; position: WorkingAgreementPosition } | { kind: 'unknown'; cause: string }

// why: a record whose write failed is held here, so the tick after does not take the period for a new one.
const held = moduleState(() => ({ records: new Map<number, IdleRecord>(), written: new Map<number, string>() }))

/**
 * Names a unit's idle period record.
 * @param common - The git common directory.
 * @param issue - The unit's issue.
 * @returns The file path.
 */
const idlePath = (common: string, issue: number): string => layerPath(common, 'stalls', `${issue}.idle.json`)

/**
 * Judges a unit the host shows idle with no unread mail: once per idle period, anchored on its last Stop, or on the first tick that saw it
 * idle while that Stop is unknown, a unit not exempt is reported to its coordinator past its idle bound, with what it was last recorded as
 * waiting on; a unit exempt by its step or stopped by its coordinator ends its period.
 * @param port - The engine calls.
 * @param unit - The unit and its coordinator.
 * @returns Whether the unit is past its idle bound; a failed send is retried at the next tick.
 */
export async function judgeIdleUnit(port: EnginePort, unit: IdleUnit): Promise<boolean> {
  const { common, issue } = unit
  const now = await port.now()
  const stop = await readStopRecord(port, common, unit.session)
  const stoppedAt = stop.kind === 'found' && stop.value.state === 'stopped' ? stop.value.at : null
  const record = continuePeriod(await readIdleRecord(port, common, issue), unit, stoppedAt, now)
  const step = await readStep(port, issue)
  const owed = step.kind === 'exempt' ? null : await readOwed(port, common, issue)
  // why: a unit whose step cannot be read may be at any step, so owing nothing never exempts it.
  if (step.kind === 'exempt' || step.kind === 'step' && owed?.kind === 'none') {
    await endIdlePeriod(port, common, issue)
    return false
  }
  const anchor = record.at ?? record.since
  const pending = await readPending(port, unit, stop, stoppedAt, step, owed)
  const isDue = !record.isReported && now - anchor > idleBoundMs(pending, tickMs, unit.verifyTimeoutMinutes)
  if (!isDue) {
    await keepRecord(port, common, issue, record)
    return record.isReported
  }
  const body = composeIdleReport(issue, now - anchor, step.kind === 'step' ? { label: step.label } : { unknown: step.cause }, pending)
  // why: the period's id is recorded before its report, so a report whose record write failed is never delivered twice.
  await keepRecord(port, common, issue, record)
  const sent = await sendModInform(port, unit.to, issue, body, record.id)
  logFailure(port, 'idle report', sent)
  await keepRecord(port, common, issue, sent.isOk ? { ...record, isReported: true } : record)
  return true
}

/**
 * Ends a unit's idle period: it is gone, closed or exempt, so its next idle period is reported again.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The unit's issue.
 * @returns Once removed; a failed removal is logged, and the record stays until a tick removes it.
 */
export async function endIdlePeriod(port: EnginePort, common: string, issue: number): Promise<void> {
  held.records.delete(issue)
  held.written.delete(issue)
  const path = idlePath(common, issue)
  const exists = await settle(port.files.exists(path))
  if (exists.isOk && !exists.value) return
  logFailure(port, 'idle record delete', exists.isOk ? hasExitedZero(await removeFile(port.processes, path)) : exists)
}

/**
 * Takes the idle period a tick sees: the recorded one while the session and its Stop are the same, a Stop that cannot be read never
 * ending it, and a Stop read later at or before its first idle tick adopted into it; else a new period from now.
 * @param recorded - The period recorded, or null.
 * @param unit - The unit.
 * @param stoppedAt - The time of its last Stop, or null when that is unknown.
 * @param now - The time.
 * @returns The period.
 */
function continuePeriod(recorded: IdleRecord | null, unit: IdleUnit, stoppedAt: number | null, now: number): IdleRecord {
  const fresh: IdleRecord = { v: 1, coordinator: unit.coordinator, session: unit.session, at: stoppedAt, since: now, id: crypto.randomUUID(), isReported: false }
  if (!recorded || recorded.session !== unit.session || recorded.coordinator !== unit.coordinator) return fresh
  if (stoppedAt === null || recorded.at === stoppedAt) return recorded
  return recorded.at === null && stoppedAt <= recorded.since ? { ...recorded, at: stoppedAt } : fresh
}

/**
 * Reads a unit's step as `/flow status` reads it, from the cached GitHub facts, and whether it exempts the unit from the idle clause: a
 * delivery step, a finished unit, or a step that is the user's.
 * @param port - The engine calls.
 * @param issue - The unit's issue.
 * @returns The step, exempt, or why it cannot be read.
 */
async function readStep(port: EnginePort, issue: number): Promise<StepRead> {
  const read = await settle((async () => {
    const resolved = await readUnitSession(port, issue)
    if (!resolved.isOk) throw new Error(resolved.error)
    const record = resolved.value
    const answer = await port.readFlow({ form: 'unit', identity: record.unit, session: record, fields: ['unit.declaration', 'unit.position'] })
    const [declaration, located] = [answer['unit.declaration'], answer['unit.position']]
    if (declaration?.kind === 'unreadable') throw new Error(declaration.why)
    if (declaration?.kind !== 'found') throw new Error(`#${issue}'s unit ${record.unit.branch} has no declaration`)
    if (located?.kind === 'unreadable') throw new Error(located.why)
    return located?.kind === 'found' ? located.value : null
  })())
  if (!read.isOk) return { kind: 'unknown', cause: read.error }
  const position = read.value
  if (!position) return { kind: 'unknown', cause: `#${issue}'s flow cannot be located` }
  if (position.finished === 'yes' || position.delivery || position.current?.step.isHuman) return { kind: 'exempt' }
  return position.current ? { kind: 'step', label: position.current.step.label, position } : { kind: 'unknown', cause: `#${issue}'s flow has no current step` }
}

/**
 * Reads what a unit still owes a reply, strictly, which tells a unit its coordinator stopped: one that owes nothing, every assignment
 * closed by its done.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The unit's issue.
 * @returns None owed, some owed, or why it cannot be read, which never exempts the unit.
 */
async function readOwed(port: EnginePort, common: string, issue: number): Promise<{ kind: 'none' } | { kind: 'some' } | { kind: 'unknown'; cause: string }> {
  const address = await resolveUnitAddress(port, issue)
  if (address.kind === 'unreadable') return { kind: 'unknown', cause: `${address.failure.what} cannot be read: ${address.failure.error}` }
  if (address.kind !== 'found') return { kind: 'some' }
  const owed = await readOwedMailStrictly(port, common, address.value)
  if (!Array.isArray(owed)) return { kind: 'unknown', cause: `the mod ${describeMailFault(owed).failure}` }
  return owed.length ? { kind: 'some' } : { kind: 'none' }
}

/**
 * Reads what an idle unit was last recorded as waiting on, naming each fact that cannot be read.
 * @param port - The engine calls.
 * @param unit - The unit.
 * @param stop - Its Stop record's read.
 * @param stoppedAt - The time of its last Stop, or null when that is unknown.
 * @param step - Its step's read.
 * @param owed - Its owed read.
 * @returns What it waits on.
 */
async function readPending(port: EnginePort, unit: IdleUnit, stop: Awaited<ReturnType<typeof readStopRecord>>, stoppedAt: number | null, step: Exclude<StepRead, { kind: 'exempt' }>,
  owed: { kind: 'none' } | { kind: 'some' } | { kind: 'unknown'; cause: string } | null): Promise<IdlePending> {
  const unknowns: string[] = [...step.kind === 'unknown' ? ['its step cannot be read'] : [], ...unit.mailFault ? [unit.mailFault] : [], ...describeStopUnknowns(unit.session, stop)]
  if (stoppedAt !== null) {
    const subagents = await readSubagentTime(port, unit.session, unit.workspace.path)
    if (!subagents.isOk) unknowns.push(`its subagents' transcripts cannot be read: ${subagents.error}`)
    else if (subagents.value !== null && subagents.value > stoppedAt) unknowns.push(`a subagent transcript changed at ${new Date(subagents.value).toISOString()}, after its Stop`)
  }
  if (owed?.kind === 'unknown') unknowns.push(owed.cause)
  const awaited = await readAwaited(port, unit)
  if (!awaited.isOk) unknowns.push(awaited.error)
  const escalation = await judgeAwaitingEscalation(port, unit.common, unit.issue).catch((error: unknown) => ({ kind: 'unreadable' as const, failure: { what: `#${unit.issue}'s escalation`, error: formatErrorLine(error), check: '' } }))
  if (escalation.kind === 'unreadable') unknowns.push(`whether it awaits its escalation cannot be read: ${describeReadFailure(escalation.failure)}`)
  const record = stop.kind === 'found' && stop.value.state === 'stopped' ? stop.value : null
  return { mailFault: unit.mailFault, stoppedAt, tasks: record?.tasks ?? [], crons: record?.crons ?? [], awaited: awaited.isOk ? awaited.value : [],
    approval: step.kind === 'step' ? describeApproval(step.position) : null, isEscalating: escalation.kind === 'yes', unknowns }
}

/**
 * Names what a Stop record leaves unknown: none recorded, one that cannot be read, a turn it still records running while the host shows the
 * unit idle, or a list the Stop event omitted.
 * @param session - The unit's session.
 * @param stop - The record's read.
 * @returns The causes.
 */
function describeStopUnknowns(session: string, stop: Awaited<ReturnType<typeof readStopRecord>>): string[] {
  if (stop.kind === 'absent') return [`no Stop of ${session} is recorded`]
  if (stop.kind === 'unreadable') return [describeReadFailure(stop.failure)]
  const record: StopRecord = stop.value
  if (record.state === 'running') return [`its Stop record still says running, from ${new Date(record.at).toISOString()}, while the host shows it idle`]
  return [...record.tasks === null ? ['its last Stop omitted its background tasks'] : [], ...record.crons === null ? ['its last Stop omitted its session crons'] : []]
}

/**
 * Reads the questions a unit awaits from its coordinator, strictly.
 * @param port - The engine calls.
 * @param unit - The unit.
 * @returns Their ids, or why they cannot be read.
 */
async function readAwaited(port: EnginePort, unit: IdleUnit): Promise<{ isOk: true; value: string[] } | { isOk: false; error: string }> {
  const address = await resolveUnitAddress(port, unit.issue)
  if (address.kind === 'unreadable') return { isOk: false, error: `${address.failure.what} cannot be read: ${address.failure.error}` }
  if (address.kind !== 'found') return { isOk: true, value: [] }
  const awaited = await readAwaitedStrictly(port, unit.common, address.value, unit.to)
  return awaited.isOk ? { isOk: true, value: awaited.value.map(envelope => envelope.id) } : { isOk: false, error: `the awaited conversations cannot be read: ${awaited.error}` }
}

/**
 * Words the approval a unit's step waits for: the diagnosis's `/flow approve` command its position carries, or the Verify config's
 * approval command and blob id its Verify state carries.
 * @param position - The unit's position.
 * @returns The words, or null when no approval is awaited.
 */
function describeApproval(position: WorkingAgreementPosition): string | null {
  const current = position.current
  if (!current?.isWaitingApproval) return null
  if (position.verify.isWaitingApproval && position.verify.approval) return `Verify config approval: \`${position.verify.approval}\` (blob ${position.verify.approvalBlob ?? 'unknown'})`
  return current.command ? `diagnosis approval: \`${current.command}\`` : 'an approval'
}

/**
 * Reads a unit's idle period record: the one held in memory, else the one on disk; a record that cannot be read counts as none, so its
 * period starts again and is reported later, never earlier.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The unit's issue.
 * @returns The record, or null.
 */
async function readIdleRecord(port: EnginePort, common: string, issue: number): Promise<IdleRecord | null> {
  const kept = held.records.get(issue)
  if (kept) return kept
  // read site: idle.readIdleRecord
  return matchRead(await readRecordFile(port.files, idlePath(common, issue), 'idle record', value => {
    const record = parseIdleRecord(value)
    return record ? succeed(record) : fail('it is not a v1 idle period record')
  }), { found: record => record, absent: () => null, unreadable: () => null })
}

/**
 * Writes a unit's idle period record unless this load already wrote the same one, holding it in memory as well.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The unit's issue.
 * @param record - The record.
 * @returns Once written; a failed write is logged, held in memory and retried at the next tick.
 */
async function keepRecord(port: EnginePort, common: string, issue: number, record: IdleRecord): Promise<void> {
  const text = JSON.stringify(record)
  held.records.set(issue, record)
  if (held.written.get(issue) === text) return
  const written = await settle(atomicReplace(port, idlePath(common, issue), text))
  logFailure(port, 'idle record', written)
  if (written.isOk) held.written.set(issue, text)
}

/**
 * Validates an idle period record read from disk.
 * @param value - The decoded JSON.
 * @returns The record, or null.
 */
function parseIdleRecord(value: unknown): IdleRecord | null {
  if (!isRecord(value) || !hasOnlyKeys(value, ['v', 'coordinator', 'session', 'at', 'since', 'id', 'isReported']) || value.v !== 1) return null
  if (!isNonEmptyString(value.coordinator) || !isNonEmptyString(value.session) || !isFiniteNumber(value.since) || !isNonEmptyString(value.id)
    || typeof value.isReported !== 'boolean') return null
  if (value.at !== null && !isFiniteNumber(value.at)) return null
  return { v: 1, coordinator: value.coordinator, session: value.session, at: value.at, since: value.since, id: value.id, isReported: value.isReported }
}
