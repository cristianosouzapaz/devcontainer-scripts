import type { SessionRecord, WorkingAgreementField, WorkingAgreementFlow, WorkingAgreementFlowArgs } from '../../types'
import { describeReadFailure } from '../domain/read-direction'
import type { Session } from '../domain/records'
import type { Read } from '../lib/read'
import type { EnginePort } from './engine-port'

/** This chat's raw record as op 1 answers it, or why it cannot be known; `isUnseeded` marks the empty one of a chat outside every repository. */
export type HeldRecord = { kind: 'found'; value: SessionRecord; isUnseeded: boolean } | Extract<Read<SessionRecord>, { kind: 'unreadable' }>

/** This chat's raw record with its unit's issues, empty with no unit. */
export interface OwnRecord extends SessionRecord { issues: number[] }

/** Op 1's hook failed twice in a row, so what it would have answered is unknown, whatever the records hold. */
export class UnansweredCoreError extends Error {
  /**
   * Names why the second read failed.
   * @param why - The core's own words.
   */
  constructor(why: string) {
    super(`the core did not answer (${why})`)
  }
}

/**
 * Calls op 1, whose failed answer the port already asked for again once, and throws when that failed too.
 * @param port - The engine calls.
 * @param args - The op-1 call.
 * @returns The answer of a hook that ran.
 * @throws An UnansweredCoreError when both failed; an UncalledCoreError when the core is missing or the call was denied.
 */
export async function askCore(port: EnginePort, args: WorkingAgreementFlowArgs): Promise<WorkingAgreementFlow> {
  const answer = await port.readFlow(args)
  if (answer.failed !== undefined) throw new UnansweredCoreError(answer.failed)
  return answer
}

/**
 * Builds a port that answers op 1's session fields from one answer already read, so every check of one call judges, and denies, on the
 * same read.
 * @param port - The engine calls.
 * @param held - The session form's answer.
 * @returns The port; a call that names any other field or form reaches the core.
 */
export function holdAnswer(port: EnginePort, held: WorkingAgreementFlow): EnginePort {
  return { ...port, readFlow: args => args.form === 'session' && args.fields?.every(field => held[field as keyof WorkingAgreementFlow] !== undefined) && !args.observe
    ? Promise.resolve(held) : port.readFlow(args) }
}

/**
 * Reads this chat's raw record through op 1, without its declaration, so a damaged one never makes the record unknown.
 * @param port - The engine calls.
 * @returns The record, or why it cannot be known.
 */
export async function readHeldRecord(port: EnginePort): Promise<HeldRecord> {
  return judgeRecord(await port.readFlow({ form: 'session', fields: ['session'] }))
}

/**
 * Takes this chat's raw record out of an op-1 answer.
 * @param answer - The answer, with its `session` field.
 * @returns The record, or why it cannot be known.
 */
function judgeRecord(answer: WorkingAgreementFlow): HeldRecord {
  const read = answer.session
  if (read?.kind === 'found') return { kind: 'found', value: read.value.record, isUnseeded: read.value.isUnseeded }
  // why: op 1's words name the read already, so they are passed on verbatim.
  const why = answer.failed !== undefined ? `the core did not answer (${answer.failed})` : read?.kind === 'unreadable' ? read.why : 'the core gave no answer for this session'
  return { kind: 'unreadable', failure: { what: "this session's engine state", error: why, check: '', isVerbatim: true } }
}

/**
 * Reads this chat's unit and its issues through op 1, for a judgement that needs no flow.
 * @param port - The engine calls.
 * @returns The raw record with the unit's issues.
 * @throws When the record cannot be read, naming why.
 */
export async function readOwnRecord(port: EnginePort): Promise<OwnRecord> {
  const held = await readHeldRecord(port)
  // read site: core-read.readOwnRecord
  if (held.kind === 'unreadable') throw new Error(describeReadFailure(held.failure))
  return { ...held.value, issues: held.value.unit?.issues ?? [] }
}

/**
 * Reads this chat's record with the flow its unit's declaration names, through op 1.
 * @param port - The engine calls.
 * @returns The session, its flow null with no unit or no declaration.
 * @throws When the record or the declaration cannot be read, naming why.
 */
export async function readOwnSession(port: EnginePort): Promise<Session> {
  const fields: WorkingAgreementField[] = ['session', 'flow']
  const answer = await port.readFlow({ form: 'session', fields })
  const held = judgeRecord(answer)
  // read site: core-read.readOwnSession
  if (held.kind === 'unreadable') throw new Error(describeReadFailure(held.failure))
  if (answer.flow === undefined || answer.flow.kind === 'unreadable') throw new Error(answer.flow?.why ?? "the core gave no answer for this unit's flow")
  return { ...held.value, issues: held.value.unit?.issues ?? [], flow: answer.flow.kind === 'found' ? answer.flow.value : null }
}
