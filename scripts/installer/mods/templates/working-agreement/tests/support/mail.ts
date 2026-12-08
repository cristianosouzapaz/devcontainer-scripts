import { peerPrompt } from './helpers'
import { unitAddress } from '../../hooks/domain/mail'
import { records, testEpoch } from './world'
import type { World } from './world'

/** A message as its file holds it: the union of the envelope fields the tests read. */
export interface Mail {
  id: string; kind: string; from: string; to: string; issue: number; in_reply_to: string; seq: number
  expects: string; attempt: number; body: string; refs: string[]; author: string; options: string[]
}

/** The session id of issue 12's unit, as the tests that spawn it record it. */
export const unitSession = 'unit-12'

/** The mail epoch of a unit lifetime that follows the one the tests record. */
export const nextEpoch = 'ffffffffffffffff'

/** A peer's nudge prompt, which wakes a session for its mail; the mod reads only its kind, never its id or address. */
export const mailNudge = peerPrompt('mail 0e1.1 for 1')

/**
 * Moves the world's chat to a session, as a turn of that session would run.
 * @param world - The world.
 * @param sessionId - The session to become.
 */
export const become = (world: World, sessionId: string): void => { world.chat.id = sessionId }

/**
 * Names an issue's unit address under the epoch the tests record for it.
 * @param issue - The issue.
 * @returns The address.
 */
export const unitAt = (issue: number): string => unitAddress(issue, testEpoch(issue))

/**
 * Builds the mailbox directory of an address.
 * @param address - An issue number, for its unit's address under the epoch the tests record, `coordinator-<session>` or `user`.
 * @returns The mailbox path.
 */
export const mailBox = (address: string | number): string => `${records}/mail/${typeof address === 'number' ? unitAddress(address, testEpoch(address)) : address}`

/**
 * Follows a unit mailbox to the epoch its spawn record holds, since a unit spawn recorded draws a random one; any other mailbox is kept.
 * @param world - The world.
 * @param box - The mailbox, from mailBox.
 * @returns The mailbox the unit's record names.
 */
export function followEpoch(world: World, box: string): string {
  const issue = /\/mail\/(\d+)_[0-9a-f]{16}$/.exec(box)?.[1]
  const record = issue ? world.files.get(`${records}/spawn/${issue}.json`) : undefined
  const epoch: unknown = record ? (JSON.parse(record) as Record<string, unknown>).mailEpoch : undefined
  return issue && typeof epoch === 'string' ? `${records}/mail/${unitAddress(Number(issue), epoch)}` : box
}

/**
 * Reads the messages of a mailbox directory, skipping any file that does not hold a JSON object.
 * @param world - The world.
 * @param box - The mailbox, from mailBox.
 * @param directory - new or cur.
 * @returns The messages.
 */
export const readBox = (world: World, box: string, directory: 'new' | 'cur'): Mail[] =>
  [...world.files.entries()].filter(([path, text]) => path.startsWith(`${followEpoch(world, box)}/${directory}/`) && text.startsWith('{')).map(([, text]) => JSON.parse(text) as Mail)

/**
 * Starts an issue's next unit lifetime as a fresh spawn after a completed retirement leaves it: its spawn record keeps its session and names
 * {@link nextEpoch}, whose boxes exist, while the ended lifetime's boxes are left as they are.
 * @param world - The world.
 * @param issue - The issue.
 * @returns The new lifetime's address.
 */
export function startNewLifetime(world: World, issue: number): string {
  const path = `${records}/spawn/${issue}.json`
  world.files.set(path, JSON.stringify({ ...JSON.parse(world.files.get(path) ?? '{}') as Record<string, unknown>, mailEpoch: nextEpoch }))
  for (const box of ['tmp', 'new', 'cur', 'bad']) world.directories.add(`${records}/mail/${unitAddress(issue, nextEpoch)}/${box}`)
  return unitAddress(issue, nextEpoch)
}
