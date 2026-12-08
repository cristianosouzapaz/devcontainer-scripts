import { coordinatorAddress, parseUnitAddress, userAddress } from '../domain/mail'
import type { Envelope } from '../domain/mail'
import { describeReadFailure } from '../domain/read-direction'
import { moduleState } from '../lib/module-state'
import { formatErrorLine } from '../lib/result'
import type { EnginePort } from './engine-port'
import { readSpawnedSessionId, resolveUnitAddress } from './spawn-record'

/**
 * What became of a nudge: queued at the receiver's socket, which is never delivery; refused by the engine with its reason; not sent
 * because the receiver's session id could not be read; or not owed, for the user's mailbox and the sending session's own.
 */
export type NudgeOutcome = { kind: 'queued'; session: string } | { kind: 'refused'; session: string; reason: string }
  | { kind: 'unaddressed'; reason: string } | { kind: 'none' }

/** The nudge texts this load registered just before sending them, until their send settles: the only SendMessage calls the guards pass untouched. */
const registered = moduleState(() => ({ texts: new Set<string>() }))

/**
 * Words a nudge: the message's id and attempt, unique for every write, and the mailbox it waits in.
 * @param envelope - The message's id and attempt.
 * @param address - The receiver's mailbox.
 * @returns The text.
 */
export const nudgeText = (envelope: Pick<Envelope, 'id' | 'attempt'>, address: string): string => `mail ${envelope.id}.${envelope.attempt} for ${address}`

/**
 * Words a reminder of a nudge, which differs from its original and from a reminder to another receiver process.
 * @param envelope - The message's id and attempt.
 * @param address - The receiver's mailbox.
 * @param process - The receiver's process, or `unknown`.
 * @returns The text.
 */
export const reminderText = (envelope: Pick<Envelope, 'id' | 'attempt'>, address: string, process: string): string =>
  `${nudgeText(envelope, address)} (reminder, process ${process})`

/**
 * Tells whether a SendMessage call is a nudge this load is sending now: a model-typed call with the same text is never one.
 * @param message - The call's message argument.
 * @returns Whether it is registered and its send has not settled.
 */
export const isRegisteredNudge = (message: unknown): boolean => typeof message === 'string' && registered.texts.has(message)

/**
 * Names the session a mailbox belongs to: a unit's by its spawn record, a coordinator's by its address.
 * @param port - The engine calls.
 * @param address - The mailbox.
 * @returns The session id, null for a mailbox no session reads (the user's), or why it cannot be read.
 */
export async function resolveReceiverSession(port: EnginePort, address: string): Promise<{ session: string } | { reason: string } | null> {
  if (address === userAddress) return null
  const prefix = coordinatorAddress('')
  if (address.startsWith(prefix)) return { session: address.slice(prefix.length) }
  const unit = parseUnitAddress(address)
  if (!unit) return null
  // why: an address of an ended lifetime belongs to no session, whatever session the issue's unit runs as now.
  const current = await resolveUnitAddress(port, unit.issue)
  if (current.kind === 'unreadable') return { reason: describeReadFailure(current.failure) }
  if (current.kind !== 'found' || current.value !== address) return null
  const spawned = await readSpawnedSessionId(port, unit.issue)
  if (spawned.kind === 'found') return { session: spawned.value }
  return { reason: spawned.kind === 'absent' ? `no spawn record names #${unit.issue}'s session` : describeReadFailure(spawned.failure) }
}

/**
 * Wakes another session for mail just written into its mailbox: sends it the text as a peer message, registered first so the sender's
 * own guards pass it. Never sends to the user's mailbox or to this session itself, whose refusal would read as a dead receiver.
 * @param port - The engine calls.
 * @param address - The receiver's mailbox.
 * @param text - The nudge's text, unique to this write.
 * @returns What became of it; a send that throws reads as refused.
 */
export async function nudgeMailbox(port: EnginePort, address: string, text: string): Promise<NudgeOutcome> {
  // read site: nudge.nudgeMailbox
  const receiver = await resolveReceiverSession(port, address).catch((error: unknown) => ({ reason: formatErrorLine(error) }))
  if (receiver === null) return { kind: 'none' }
  if ('reason' in receiver) return { kind: 'unaddressed', reason: receiver.reason }
  if (receiver.session === await port.readSessionId()) return { kind: 'none' }
  registered.texts.add(text)
  try {
    const sent = await port.sendToSession(receiver.session, text)
    return sent.isDelivered ? { kind: 'queued', session: receiver.session } : { kind: 'refused', session: receiver.session, reason: sent.reason }
  } catch (error) {
    return { kind: 'refused', session: receiver.session, reason: formatErrorLine(error) }
  } finally {
    registered.texts.delete(text)
  }
}

/**
 * Words what became of a nudge for a sender's answer: never more than queued, and the mail waits in new/ until a prompt there takes it.
 * @param outcome - The nudge's outcome.
 * @returns The sentence, empty when no nudge was owed.
 */
export function describeNudge(outcome: NudgeOutcome): string {
  const waits = 'the message waits in its new/ until a prompt there takes it'
  switch (outcome.kind) {
    case 'queued': return `Its session ${outcome.session} was nudged: the nudge is queued at that session, which is not delivery; ${waits}.`
    case 'refused': return `The nudge to its session ${outcome.session} was refused (${outcome.reason}), so nothing wakes it; ${waits}.`
    case 'unaddressed': return `No nudge was sent, since the receiver's session id cannot be read (${outcome.reason}); ${waits}.`
    case 'none': return ''
  }
}
