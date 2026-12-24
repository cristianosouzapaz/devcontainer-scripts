import { isIssueNumber } from '../lib/guards'
import { readJson } from '../lib/json'
import { executeProcess } from '../lib/process'
import { formatErrorLine } from '../lib/result'
import type { ReadFailure } from '../lib/read'
import type { EnginePort } from './engine-port'
import { herdrReadCommands, readHerdrHost } from './hosts/herdr/host'
import { readCommonDir, layerPath } from './delegation-records'
export { UnitHostError } from './unit-host-error'
export type { HostOutcome } from './unit-host-error'

/** A unit session the host holds: its worktree path, and a handle only the host reads. */
interface HostUnit { path: string; handle: string }

/** A unit the host holds, with the issue its spawn record names for its path. */
export interface UnitWorkspace extends HostUnit { issue: number }

/** The handle a host read found before it failed, kept so its failure names it; unset until its listing finds one. */
export interface FoundWorkspace { handle?: string }

/**
 * What starting a unit session needs: the coordinator's checkout, the unit, its branch, the handle of its open workspace if any, the
 * branch's checkout git lists, which the host opens instead of creating one, and the claude arguments, passed on unchanged.
 */
interface StartRequest {
  root: string; issue: number; branch: string; handle: string | undefined; checkout: string | undefined; argv: string[]
  /** Whether the caller still holds the lock its start runs under, asked before any host effect after the start itself; absent when it holds none. */
  isHeld?: () => Promise<boolean>
}

/** What a start returned: the unit's opaque handle, and the checkout the host created or opened for it; none when it reused the unit's workspace. */
interface Started { handle: string; path?: string }

/** What a screen read returned: the recent lines asked for, or only the visible frame when the host could give no more. */
interface Screen { text: string; isVisibleOnly: boolean }

/** What the host shows of a unit's session: the step it last reported, empty for none, and whether it is idle or at work, neither when the host does not know. */
export interface UnitSight { step: string; isIdle: boolean; isAtWork: boolean }

/**
 * The session host's lifecycle, the only part of a host the mod drives: no message ever travels through it. A handle is opaque to
 * the core; the host alone writes and reads it.
 */
export interface UnitHost {
  list: (port: EnginePort) => Promise<HostUnit[]>
  state: (port: EnginePort, handle: string | undefined) => Promise<SessionState>
  /** Reads what the host shows of every unit's session, in one call, by the unit's handle; a unit with no session is left out. */
  steps: (port: EnginePort) => Promise<ReadonlyMap<string, UnitSight>>
  start: (port: EnginePort, request: StartRequest) => Promise<Started>
  close: (port: EnginePort, handle: string, timeoutMs: number) => Promise<void>
  screen: (port: EnginePort, handle: string, lines?: number) => Promise<Screen>
  /** Records the command that resumes the calling session in its own place after a host restart. */
  resume: (port: EnginePort, own: string, argv: string[]) => Promise<void>
  /** Shows a word on the calling session's own row in the host for this long; an empty word clears it. */
  label: (port: EnginePort, own: string, word: string, holdMs: number) => Promise<void>
  /** The calling session's own handle, undefined when the host does not hold it. */
  ownHandle: (port: EnginePort) => Promise<string | undefined>
  /** Names a failed host read of a unit, with the host's own commands to check it. */
  describeFailure: (issue: number, error: string, handle?: string) => ReadFailure
  /** The host's own command that close runs for a handle, as a user would type it. */
  describeClose: (handle: string) => string
  /** The host's own command that lists its units, as a user would type it. */
  describeList: string
  /** The host's read-only list commands, each an argv, which a coordinator may run. */
  readCommands: readonly (readonly string[])[]
}

/**
 * Whether a unit's session runs, and if so whether it is ready for input; a host's state it cannot read throws, never reads as none or
 * idle.
 */
type SessionState = 'none' | 'idle' | 'working'


/** The opening of a duplicate-unit refusal, which a caller tells from an unreadable host by it. */
const duplicateUnit = /^(two|\d+) units of #\d+ are listed: /

/** The refusal of a host tool in a session no unit host holds. */
export const noUnitHost = 'this session runs in no unit host, which every unit session needs'

/** The read-only commands of every unit host the mod knows, each an argv prefix, which the mod's own reads may run. */
export const hostReadCommands: readonly (readonly string[])[] = herdrReadCommands

/**
 * Picks the host unit sessions run in.
 * @param port - The engine calls.
 * @returns The host this session runs in, else null: without a host no unit starts, and only the host tools refuse.
 */
export async function readUnitHost(port: EnginePort): Promise<UnitHost | null> {
  const host = await readHerdrHost(port)
  // why: a duplicate-unit refusal comes from a listing that was read, so it is passed on as it is, never worded as an unreadable host.
  return host && { ...host, describeFailure: (issue, error, handle) => isDuplicateUnit(error) ? { what: `#${issue}'s unit`, error, check: '', isVerbatim: true }
    : host.describeFailure(issue, error, handle) }
}

/**
 * Lists the units the host holds by issue: each host unit whose path a spawn record names; a host unit no record names is no unit's.
 * @param port - The engine calls.
 * @param host - The session host.
 * @param onUnreadable - Takes each spawn record that cannot be read, by issue with the error, which is then left out; unset, such a record throws.
 * @returns The units.
 * @throws When the host's list, the spawn records' directory or, with no onUnreadable, a spawn record cannot be read.
 */
export async function listUnits(port: EnginePort, host: UnitHost, onUnreadable?: (issue: number, error: string) => void): Promise<UnitWorkspace[]> {
  const listed = await host.list(port)
  if (!listed.length) return []
  const read = await readCommonDir(port)
  if (read.kind !== 'found') throw new Error(read.kind === 'absent' ? 'this session is not inside a git repository, which holds the spawn records' : read.failure.error)
  const bucket = layerPath(read.value, 'spawn')
  const names = await port.files.list(bucket).catch(async (error: unknown) => {
    if (await port.files.exists(bucket)) throw error
    return []
  })
  const paths = new Map<string, number>()
  for (const { name } of names) {
    const issue = Number(/^(\d+)\.json$/.exec(name)?.[1])
    if (!isIssueNumber(issue)) continue
    const record: unknown = await readJson(port.files, `${bucket}/${name}`).catch((error: unknown) => {
      if (!onUnreadable) throw error
      onUnreadable(issue, formatErrorLine(error))
      return undefined
    })
    const path = typeof record === 'object' && record !== null ? (record as Record<string, unknown>).path : undefined
    // why: spawn writes the record's path canonical, so only the host's side is resolved here, once per listed unit.
    if (typeof path === 'string' && path) paths.set(path, issue)
  }
  const units: UnitWorkspace[] = []
  for (const unit of listed) {
    const issue = paths.get(await canonicalPath(port, unit.path))
    if (issue !== undefined) units.push({ ...unit, issue })
  }
  return units
}

/**
 * Resolves a path as the filesystem reads it, following symlinks and `..`, even when its last part does not exist: the host and a spawn
 * record may spell one checkout differently, as through a symlink or with a trailing slash.
 * @param port - The engine calls.
 * @param path - The path.
 * @returns The canonical path.
 * @throws When realpath gives none, so the listing fails closed rather than leaving a unit out.
 */
export async function canonicalPath(port: EnginePort, path: string): Promise<string> {
  const run = await executeProcess(port.processes, ['realpath', '-m', '--', path])
  const resolved = run.stdout.trim()
  if (run.exitCode !== 0 || !resolved) throw new Error(`the path ${path} could not be resolved: ${run.stderr.trim() || `realpath exited ${run.exitCode}`}`)
  return resolved
}

/**
 * Lists the units the host holds for a lookup about one issue: another unit's unreadable spawn record leaves that unit out, so one bad
 * record never blocks the others, while the issue's own unreadable record still fails the lookup closed.
 * @param port - The engine calls.
 * @param host - The session host.
 * @param issue - The issue the lookup is about.
 * @returns The units.
 * @throws When the host's list, the spawn records' directory or the issue's own spawn record cannot be read.
 */
export function listUnitsAround(port: EnginePort, host: UnitHost, issue: number): Promise<UnitWorkspace[]> {
  return listUnits(port, host, (each, error) => {
    if (each === issue) throw new Error(error)
  })
}

/**
 * Tells whether a failure's text is a duplicate-unit refusal, which a caller passes on as it is: the listing was read, so it is no
 * unreadable host.
 * @param text - The failure's text.
 * @returns Whether it names more than one listed unit of an issue.
 */
export function isDuplicateUnit(text: string): boolean {
  return duplicateUnit.test(text)
}

/**
 * Picks one issue's unit from a host listing: with two of them, which one is meant is unknown, so nothing may act on either.
 * @param units - The units the host listed.
 * @param issue - The issue.
 * @param describeClose - How the host closes a unit, which names each one.
 * @returns The unit, or undefined when the listing holds none of it.
 * @throws When the listing holds more than one unit of the issue.
 */
export function pickUnit(units: UnitWorkspace[], issue: number, describeClose: UnitHost['describeClose']): UnitWorkspace | undefined {
  const own = units.filter(unit => unit.issue === issue)
  if (own.length > 1) {
    throw new Error(`${own.length === 2 ? 'two' : own.length} units of #${issue} are listed: ${own.map(unit => `\`${describeClose(unit.handle)}\``).join(', ')}; `
      + 'close the stray one')
  }
  return own[0]
}

/**
 * Finds one issue's unit on the host, isolated from every other unit's spawn record as listUnitsAround is.
 * @param port - The engine calls.
 * @param host - The session host.
 * @param issue - The issue.
 * @returns The unit, or undefined when the host holds none of it.
 * @throws When the host's list, the spawn records' directory or the issue's own spawn record cannot be read, or when the host lists
 * more than one unit of the issue.
 */
export async function findUnit(port: EnginePort, host: UnitHost, issue: number): Promise<UnitWorkspace | undefined> {
  return pickUnit(await listUnitsAround(port, host, issue), issue, host.describeClose)
}
