import { settle } from '../lib/result'
import { logFailure } from './best-effort'
import type { EnginePort } from './engine-port'
import { readProcessState, transactProcess } from './process-state'
import { judgeInert } from './record-paths'
import { readRepositoryRoot } from './repository-pure'
import { describeInactiveAnswer, describeNotLive } from '../domain/messages'
import { readLiveCopy } from './live-copy'
import { toolClasses } from '../tool-catalog'

/**
 * What the boundary in front of every mod tool answer, the prompt and the tick decides: the session is judged as usual; it is
 * inactive, its directory being in no repository while it holds no unit; or its copy is not live, which refuses every write.
 */
export type Boundary = { kind: 'open' } | { kind: 'inactive'; directory: string } | { kind: 'not-live'; state: string }

/** What a flip of the inert predicate shows the user, once, by the compare-and-set that recorded it. */
type Flip = { kind: 'inactive'; directory: string } | { kind: 'active' } | null

/**
 * How many sessions' inert reports the process state keeps, the latest ones: a session the process ended while inert is otherwise
 * never dropped; one pushed out while still inert is reported once more, a toast at worst.
 */
export const inertSessionLimit = 20

/**
 * Judges the boundary every mod tool answer, prompt and tick passes first. The inert check comes first, as an inert session judges
 * nothing; the live-copy marker is read after it, so no entry point judges either on its own.
 * @param port - The engine calls of this observation.
 * @returns Open, inactive naming the session's directory, or not live naming the marker's state.
 */
export async function judgeBoundary(port: EnginePort): Promise<Boundary> {
  const inert = await judgeInert(port)
  if (inert.kind === 'inert') return { kind: 'inactive', directory: inert.directory }
  const live = await readLiveCopy(port)
  return live.kind === 'live' ? { kind: 'open' } : { kind: 'not-live', state: live.state }
}

/**
 * Words the line the user sees, as a toast and in `/flow status`, while the session is inert.
 * @param directory - The session's directory.
 * @returns The line.
 */
export const describeInactive = (directory: string): string => `working-agreement inactive: ${directory} is not in a git repository`

/**
 * Answers a mod tool's call at the boundary, in front of the tool's own answer: inactive for every tool, and on a copy that is not live
 * a refusal for a tool the catalog classes as a write, or one this load has not registered yet.
 * @param port - The engine calls of the call.
 * @param tool - The tool, without the mod's prefix.
 * @returns The answer when the boundary holds the call, or undefined when the tool answers itself.
 */
export async function answerBoundary(port: EnginePort, tool: string): Promise<string | undefined> {
  const boundary = await judgeBoundary(port)
  if (boundary.kind === 'inactive') return describeInactiveAnswer(tool)
  // why: a tool this load has not registered yet has no class here, so it counts as a write and a copy that is not live refuses it.
  if (boundary.kind === 'not-live' && toolClasses.get(tool) !== 'read') return describeNotLive(boundary.state, tool)
  return undefined
}

/**
 * Reports a flip of the inert predicate once, at a start or a tick: the last value reported lives in the process state keyed by session
 * id, so a reload reports nothing again and a new session in the process reports its own start; only the compare-and-set that records
 * the flip toasts. A start that is not inert reports nothing, and an observation that cannot tell changes nothing. Only the latest
 * inertSessionLimit inert sessions are kept.
 * @param port - The engine calls of this observation.
 */
export async function reportBoundaryFlip(port: EnginePort): Promise<void> {
  const inert = await judgeInert(port)
  if (inert.kind === 'unknown') return
  const isInert = inert.kind === 'inert'
  const sessionId = await port.readSessionId()
  const held = await readProcessState(port)
  // why: a process state that cannot be read leaves the last report unknown, so nothing is toasted twice.
  if (!held || held.inertSessions.includes(sessionId) === isInert) return
  const flip = await settle(transactProcess<Flip>(port, state => state.inertSessions.includes(sessionId) === isInert ? { state, result: null } : {
    state: { ...state, inertSessions: isInert ? [...state.inertSessions, sessionId].slice(-inertSessionLimit) : state.inertSessions.filter(id => id !== sessionId) },
    result: inert.kind === 'inert' ? { kind: 'inactive', directory: inert.directory } : { kind: 'active' } }))
  logFailure(port, 'inactive report', flip)
  const shown = flip.isOk ? flip.value : null
  if (shown?.kind === 'inactive') port.toast(describeInactive(shown.directory))
  if (shown?.kind !== 'active') return
  const root = await readRepositoryRoot(port)
  port.toast(`working-agreement active again in ${root.kind === 'found' ? root.value : await port.readCwd()}`)
}
