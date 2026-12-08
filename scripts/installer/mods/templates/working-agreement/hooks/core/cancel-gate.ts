import { handbackTool } from '../domain/coordinator'
import { describeUnknownCancel } from '../domain/instruction'
import type { Envelope } from '../domain/mail'
import { markForAgent, modToolPrefix } from '../domain/messages'
import type { ReadFailure } from '../lib/read'
import { fail, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { bestEffort } from './best-effort'
import type { EnginePort } from './engine-port'
import { takeMailBlock } from './mail-delivery'
import { AddressReadError, describeMailFault, readCancelMailbox, readOwedMailStrictly, sendMail } from './mailbox'
import { updateSession } from './session-records'
import { readCommonDir } from './record-paths'
import { describeReadFailure } from '../domain/read-direction'
import { withRecordLock } from './session-memory'
import { describeNoAddress, resolveUnitAddress } from './spawn-record'
import { readGatingCancels } from './cancel-state'

/** Why a wait stopped: a cancel that gates the unit, or a cancel state that could not be read. */
export type WaitStop = { kind: 'cancel'; id: string } | { kind: 'unknown'; failure: ReadFailure }

/** A wait-only signal that a records check aborts once a cancel gates the unit or its cancel state turns unknown, and why it aborted. */
export interface CancelWatch { signal: AbortSignal; check: () => Promise<void>; stopped: () => WaitStop | undefined }

/** The watch a cancel gate reads, absent when none is set. */
interface WatchRead { watch?: string }

/** The one tool the gate leaves to the agent. */
const sendTool = `${modToolPrefix}send`

/**
 * Names the reply that lifts the gate.
 * @param cancels - The gating cancels.
 * @returns The send call to make.
 */
const describeReply = (cancels: readonly Envelope[]): string =>
  cancels.map(envelope => `send with kind done and in_reply_to ${envelope.id}`).join(', then ')

/**
 * Denies a tool call while a cancel gates the unit, or while whether one does is unknown: every tool but send, and a subagent's
 * handback, which it needs to stop with its report. It decides this itself and never throws, since a throw would pass the call on doubt.
 * On the main thread a known cancel's deny is an injection point that delivers and acknowledges all unread mail; a subagent's deny
 * acknowledges nothing, since its context is not the session's turn.
 * @param port - The engine calls.
 * @param tool - The tool called.
 * @param agentId - The subagent making the call, if any.
 * @returns The deny's text, or undefined when the call goes on.
 */
export async function denyCancelledCall(port: EnginePort, tool: string, agentId: string | undefined): Promise<string | undefined> {
  if (tool === sendTool || (agentId && tool === handbackTool)) return undefined
  const read = await readGatingCancels(port)
  if (read.kind === 'unreadable') {
    const cause = describeReadFailure(read.failure)
    return markForAgent(agentId
      ? `The cancel gate cannot read this unit's mail, so ${describeUnknownCancel(cause)} Every tool but send and ${handbackTool} is denied: stop now and hand your report back with ${handbackTool}, saying where you stopped.`
      : `The cancel gate cannot read this unit's mail, so ${describeUnknownCancel(cause)} Every tool but send is denied until it reads again.`)
  }
  if (read.kind === 'absent' || !read.value.length) return undefined
  const cancels = read.value
  const ids = cancels.map(envelope => envelope.id).join(', ')
  if (agentId) return markForAgent(`Cancel ${ids} is open in this unit, so every tool but send and ${handbackTool} is denied: stop now and hand your report back `
    + `with ${handbackTool}, saying where you stopped; the main thread replies ${describeReply(cancels)}.`)
  const block = await takeMailBlock(port)
  const deny = markForAgent(`This unit's coordinator cancelled its work (cancel ${ids}): every tool but send is denied until you reply ${describeReply(cancels)}, `
    + 'saying where you stopped. A command already running finishes. Only the user\'s /flow lift, typed in this terminal, lifts the gate without the reply.')
  return block ? `${deny}\n\n${block}` : deny
}

/**
 * Runs the user's `/flow lift`: records the gating cancels as lifted by id, so tools work again across a resume and a retried cancel,
 * and tells each cancel's sender with a mod-written inform. Each cancel stays owed its done.
 * @param port - The engine calls.
 * @returns What was lifted, or why nothing was: an unknown cancel state lifts nothing, naming its fault.
 */
export async function liftCancels(port: EnginePort): Promise<Result<string>> {
  const read = await readGatingCancels(port)
  if (read.kind === 'unreadable') return fail(`Nothing was lifted: ${describeUnknownCancel(describeReadFailure(read.failure))}`)
  const cancels = read.kind === 'found' ? read.value : []
  if (!cancels.length) return fail('No cancel gates this session\'s tools, so there is nothing to lift.')
  const ids = cancels.map(envelope => envelope.id)
  await withRecordLock(() => updateSession(port, session => ({ ...session, liftedCancels: [...new Set([...session.liftedCancels ?? [], ...ids])] })))
  for (const envelope of cancels) {
    await bestEffort(port, 'lift inform', () => sendMail(port, { kind: 'inform', author: 'mod', to: envelope.from, issue: envelope.issue,
      body: markForAgent(`The user lifted the tool gate of cancel ${envelope.id} with /flow lift in #${envelope.issue}'s own terminal; the cancel still waits for the unit's done.`) }), undefined)
  }
  return succeed(`Lifted the tool gate of cancel ${ids.join(', ')}: tools work again. Each cancel still waits for this unit's done, and a new cancel gates again.`)
}

/**
 * Refuses a coordinator's cancel to a unit that owes no assign, or still owes a done to an earlier cancel: one cancel at a time. A unit
 * mailbox that cannot be read strictly refuses too, since an earlier cancel may be owed.
 * @param port - The engine calls.
 * @param issue - The unit's issue.
 * @returns The refusal, or null when the cancel may go.
 */
export async function refuseCancel(port: EnginePort, issue: number): Promise<string | null> {
  const read = await readCommonDir(port)
  // read site: cancel-gate.refuseCancel
  if (read.kind === 'absent') return 'this session is not inside a git repository, which holds the mailboxes'
  if (read.kind === 'unreadable') return `${describeReadFailure(read.failure)}; nothing sent`
  const address = await resolveUnitAddress(port, issue)
  if (address.kind !== 'found') return `${describeNoAddress(issue, address)}; nothing was sent`
  const owed = await readOwedMailStrictly(port, read.value, address.value)
  if (!Array.isArray(owed)) {
    const { failure, check } = describeMailFault(owed)
    return `whether #${issue}'s unit owes a cancel or an assign is unknown: ${failure}; ${check}; nothing was sent`
  }
  const open = owed.find(envelope => envelope.kind === 'cancel')
  if (open) return `cancel ${open.id} to #${issue} is still unanswered: a unit holds one cancel at a time`
  return owed.some(envelope => envelope.kind === 'assign') ? null : `#${issue} owes no assign, so there is no work to cancel`
}

/**
 * Watches for a cancel during a wait: each check reads the gate from the records and aborts the wait-only signal once one gates the unit,
 * or once whether one does turns unknown, so a lost nudge never hides it. The dispatch's own signal still aborts the wait.
 * @param port - The engine calls.
 * @param signal - The dispatch's cancellation signal.
 * @returns The watch.
 */
export function watchCancels(port: EnginePort, signal: AbortSignal): CancelWatch {
  const control = new AbortController()
  const found: { stop?: WaitStop } = {}
  return {
    signal: AbortSignal.any([signal, control.signal]),
    check: async () => {
      if (control.signal.aborted) return
      const read = await readGatingCancels(port)
      const cancel = read.kind === 'found' ? read.value[0] : undefined
      if (read.kind === 'unreadable') found.stop = { kind: 'unknown', failure: read.failure }
      else if (cancel) found.stop = { kind: 'cancel', id: cancel.id }
      else return
      control.abort()
    },
    stopped: () => found.stop,
  }
}

/**
 * Reads the directory a wait watches for a cancel, as the options of a Verify-queue wait take it.
 * @param port - The engine calls.
 * @returns The watch, or nothing outside a delegated unit.
 */
export async function readWatch(port: EnginePort): Promise<WatchRead> {
  // why: the watch is a fast path; an address read that failed raised the Mail fault, and a wait with no readable address watches no cancel, as the tool gate passes on it too.
  const dir = await readCancelMailbox(port).catch((error: unknown) => { if (error instanceof AddressReadError) return undefined; throw error })
  return dir ? { watch: dir } : {}
}

/**
 * Says a wait stopped for a cancel, or for a cancel state that could not be read.
 * @param what - The wait: the Verify queue, or CI.
 * @param stop - Why it stopped.
 * @returns The tool's answer.
 */
export const describeStoppedWait = (what: string, stop: WaitStop): string => markForAgent(stop.kind === 'cancel'
  ? `Stopped waiting for ${what}: cancel ${stop.id} arrived from the coordinator; nothing ran and no record was written. Reply with send, kind done, in_reply_to ${stop.id}.`
  : `Stopped waiting for ${what}: ${describeUnknownCancel(describeReadFailure(stop.failure))} Nothing ran and no record was written.`)
