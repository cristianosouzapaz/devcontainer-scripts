import { handbackTool } from '../domain/coordinator'
import { markForAgent, modToolPrefix } from '../domain/messages'
import { unitAddress } from '../domain/mail'
import { describeReadFailure } from '../domain/read-direction'
import { formatErrorLine } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'
import { describeMailFault, readOwedMailStrictly } from './mailbox'
import { readRecordsCommonDir } from './delegation-records'
import { readHeldRecord } from './core-read'
import type { UnansweredCoreError } from './core-read'
import { delegationMemory } from './delegation-memory'
import { progressPath, readSpawnRecord } from './spawn-record'

/** The one tool the guard leaves to the agent. */
const sendTool = `${modToolPrefix}send`

/**
 * Denies every tool but send, and a subagent's handback, to a session holding a unit whose records cannot be read: outside every
 * repository, or when its own spawn record or mailbox cannot be read, or while its unit is being retired. What its coordinator sent it is
 * unknown there, so nothing starts on doubt. It never throws, since a throw would pass the call; a guard that cannot answer denies.
 * @param port - The engine calls.
 * @param tool - The tool called.
 * @param agentId - The subagent making the call, if any.
 * @param sessionId - This session's id, as the caller read it before the session's state; a unit with an unread one is denied.
 * @returns The deny's text, or undefined when the call goes on.
 */
export async function denyUnitWithoutRecords(port: EnginePort, tool: string, agentId: string | undefined, sessionId: Result<string>): Promise<string | undefined> {
  if (isLeftToAgent(tool, agentId)) return undefined
  try {
    const held = await readHeldRecord(port)
    if (held.kind === 'unreadable') return deny(describeReadFailure(held.failure))
    const issues = held.value.unit?.issues ?? []
    if (!sessionId.isOk) return issues.length ? deny(`the session id read failed (${sessionId.error.split('\n')[0] ?? ''})`) : undefined
    const judged = await judgeRecords(port, sessionId.value, issues)
    delegationMemory.gated = { sessionId: sessionId.value, isSpawned: judged.isSpawned }
    return judged.cause === null ? undefined : deny(judged.cause)
  } catch (error) {
    return markForAgent(`whether this unit's records can be read is unknown (${formatErrorLine(error)}). Every tool but send is denied until they read again.`)
  }
}

/**
 * Reads the records a coordinator writes for this session: the spawn record of each of its unit's issues, and the mailbox of each one that
 * names this session.
 * @param port - The engine calls.
 * @param sessionId - This session.
 * @param issues - Its unit's issues, empty with no unit.
 * @returns Which record cannot be read or bars the unit, null for none, and whether a record names this session, true as well while one
 * that may is unread.
 */
async function judgeRecords(port: EnginePort, sessionId: string, issues: number[]): Promise<{ cause: string | null; isSpawned: boolean }> {
  if (!issues.length) return { cause: null, isSpawned: false }
  const bar = (cause: string): { cause: string; isSpawned: true } => ({ cause, isSpawned: true })
  const read = await readRecordsCommonDir(port)
  if (read.kind !== 'found') return bar(describeReadFailure(read.failure))
  const own: number[] = []
  for (const issue of issues) {
    const record = await readSpawnRecord(port, read.value, issue)
    if (record.kind === 'unreadable') return bar(`#${issue}'s spawn record ${progressPath(read.value, issue)} could not be read (${record.failure.error})`)
    if (record.kind === 'absent' || (record.value.sessionId ?? null) !== sessionId) continue
    own.push(issue)
    if (record.value.retiring) return bar(`#${issue}'s unit is being retired (retirement ${record.value.retiring} is unfinished)`)
    if (!record.value.mailEpoch) continue
    const owed = await readOwedMailStrictly(port, read.value, unitAddress(issue, record.value.mailEpoch))
    if (Array.isArray(owed)) continue
    const { failure, check } = describeMailFault(owed)
    return bar(`its mailbox could not be read: ${failure}; ${check}`)
  }
  return { cause: null, isSpawned: own.length > 0 }
}

/**
 * Words the gate's deny of a session whose own engine state cannot be read, the read on which the gate denies every tool but send to any
 * session, so a caller that answers for the gate denies on the read it made.
 * @param port - The engine calls.
 * @returns The deny's text, or undefined when the state reads.
 */
export async function denyUnreadableState(port: EnginePort): Promise<string | undefined> {
  const held = await readHeldRecord(port)
  return held.kind === 'unreadable' ? deny(describeReadFailure(held.failure)) : undefined
}

/**
 * Denies, when op 1 failed twice so this session's unit is unknown, every tool to a session the gate
 * last saw as a spawned unit, or never judged, or whose id is unread; any other session holds no records the gate guards, so its call is
 * left to the guard's doubt rule. send, which cannot address its coordinator without the core, and a subagent's handback are left to that
 * rule too.
 * @param tool - The tool called.
 * @param agentId - The subagent making the call, if any.
 * @param sessionId - This session's id, as the caller read it.
 * @param failure - The failed reads.
 * @returns The deny's text, or undefined when the gate has nothing to guard.
 */
export function denyUnanswered(tool: string, agentId: string | undefined, sessionId: Result<string>, failure: UnansweredCoreError): string | undefined {
  if (isLeftToAgent(tool, agentId)) return undefined
  const gated = delegationMemory.gated
  return gated && sessionId.isOk && gated.sessionId === sessionId.value && !gated.isSpawned ? undefined
    : markForAgent(`this unit's records cannot be read: ${failure.message}. Every tool is denied, send included; calling again asks the core again.`)
}

/**
 * Tells whether a call is left to the agent whatever its unit's records read: send, and a subagent's handback.
 * @param tool - The tool called.
 * @param agentId - The subagent making the call, if any.
 * @returns Whether it is.
 */
export const isLeftToAgent = (tool: string, agentId: string | undefined): boolean => tool === sendTool || (!!agentId && tool === handbackTool)

/**
 * Words the guard's deny.
 * @param cause - Which of the unit's records could not be read, and how to check it.
 * @returns The deny's text.
 */
const deny = (cause: string): string => markForAgent(`this unit's records cannot be read: ${cause}. Every tool but send is denied until they read again.`)
