import type { LiveCopy } from '../../types'
import type { EnginePort } from './engine-port'
import { isConfirmedAbsent } from './record-store'

/** The project volume's root when the environment names none, as the kit's persistent data takes it. */
const defaultProjectRoot = '/workspace'
/** The marker's path under the project root, which only the PC's switch writes. */
const markerPath = '.devkit/live.json'
/** A state the marker may name: a plain word, so a state with a newline or a space in it is never taken for one. */
const plainWord = /^[A-Za-z0-9-]+$/

/**
 * Reads the live-copy marker of the project volume: live when its state is `live`, or when a listing proves there is no marker; not
 * live for any other state; and not live as `unreadable` for a marker that cannot be read (a failed read of a marker no listing proves
 * absent, a dangling link, a `.devkit` that is no directory), is not JSON, is empty, or holds no state that is a plain word.
 * @param port - The engine calls.
 * @returns How the marker reads.
 */
export async function readLiveCopy(port: EnginePort): Promise<LiveCopy> {
  const root = (await port.readProjectRoot?.())?.replace(/\/+$/, '') || defaultProjectRoot
  const path = `${root}/${markerPath}`
  // why: the engine's failures carry no missing-file code, so only a listing proves no marker; any other failure may hide one that says not live.
  const text = await port.files.read(path).catch(async (error: unknown) => {
    if (await isConfirmedAbsent(port, path)) return null
    port.logDebug(`live-copy marker ${path}: ${String(error)}`)
    return undefined
  })
  if (text === null) return { kind: 'live' }
  const state = text === undefined ? undefined : readState(text)
  if (!state) return { kind: 'not-live', state: 'unreadable' }
  return state === 'live' ? { kind: 'live' } : { kind: 'not-live', state }
}

/**
 * Takes the state out of the marker's text.
 * @param text - The marker's text.
 * @returns The state, or undefined when the text is not JSON or holds no state that is a plain word.
 */
function readState(text: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    const state: unknown = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>).state : undefined
    return typeof state === 'string' && plainWord.test(state) ? state : undefined
  } catch {
    return undefined
  }
}
