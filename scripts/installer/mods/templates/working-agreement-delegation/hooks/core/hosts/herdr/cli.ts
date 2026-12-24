import { parseJson } from '../../../lib/json'
import { executeProcess } from '../../../lib/process'
import type { EnginePort } from '../../engine-port'

/** A herdr worktree workspace a caller takes as its own: its workspace, checkout and what its label holds after the first colon. */
export interface HerdrWorktree { workspaceId: string; path: string }

const herdrTimeoutMs = 5000

/**
 * Tells whether the session runs in a herdr pane.
 * @param port - The engine calls.
 * @returns True when herdr set its environment marker.
 */
export async function isInsideHerdr(port: EnginePort): Promise<boolean> {
  return (await port.readHerdrEnv()).environment === '1'
}

/**
 * Lists the herdr worktree workspaces whose label a caller takes as its own.
 * @param port - The engine calls.
 * @param isOwn - Tells a label of the caller's: one session's prefix, the mod-created shape, or the spawn label.
 * @returns The matching worktrees, each named by what its label holds after the first colon.
 * @throws When herdr fails or answers with no JSON, with no workspace list, or with an entry it cannot read.
 */
export async function listHerdrWorktrees(port: EnginePort, isOwn: (label: string) => boolean): Promise<HerdrWorktree[]> {
  const workspaces = readField(await runHerdr(port, ['workspace', 'list']), 'result', 'workspaces')
  if (!Array.isArray(workspaces)) throw new Error('herdr answered workspace list without a workspace list')
  return workspaces.flatMap((workspace: unknown, index: number) => {
    const label = readField(workspace, 'label')
    const workspaceId = readField(workspace, 'workspace_id')
    const path = readField(workspace, 'worktree', 'checkout_path')
    const isOurs = typeof label === 'string' && isOwn(label)
    // why: a count that skips an entry it cannot read would report a slot free that may not be.
    if ((typeof workspace !== 'object' || workspace === null || isOurs && (typeof workspaceId !== 'string' || typeof path !== 'string'))) {
      throw new Error(`herdr answered workspace list with entry ${index + 1} malformed${isOurs ? ` (${label})` : ''}`)
    }
    if (!isOurs || typeof workspaceId !== 'string' || typeof path !== 'string') return []
    return [{ workspaceId, path }]
  })
}


/**
 * Runs a herdr command and returns what it printed.
 * @param port - The engine calls.
 * @param args - The herdr arguments.
 * @param timeoutMs - How long it may run.
 * @returns Its standard output.
 * @throws With the first stderr line, or the message of the JSON error herdr prints on stdout, when it exits non-zero.
 */
export async function runHerdrText(port: EnginePort, args: string[], timeoutMs = herdrTimeoutMs): Promise<string> {
  const result = await executeProcess(port.processes, ['herdr', ...args], { timeoutMs })
  if (result.exitCode === 0) return result.stdout
  const stderr = result.stderr.trim().split(/\r?\n/)[0]
  const parsed = parseJson(result.stdout)
  const reply = parsed.isOk ? readField(parsed.value, 'error', 'message') : undefined
  const detail = stderr || (typeof reply === 'string' ? reply : '')
  // why: herdr prints its JSON error on stderr or stdout; its code, not its wording, is what a caller may branch on.
  const replied = [parseJson(stderr ?? ''), parsed].map(json => json.isOk ? readField(json.value, 'error', 'code') : undefined).find(code => typeof code === 'string')
  throw new HerdrError(`herdr ${args.slice(0, 2).join(' ')}: exit ${result.exitCode}${detail ? `: ${detail}` : ''}`, typeof replied === 'string' ? replied : undefined)
}

/** A failed herdr command, carrying the error code of herdr's JSON reply when it printed one. */
export class HerdrError extends Error {
  /**
   * @param message - The command and what it reported.
   * @param code - herdr's error code, such as `agent_not_idle`.
   */
  constructor(message: string, readonly code?: string) {
    super(message)
  }
}

/**
 * Runs a herdr command and parses its JSON reply.
 * @param port - The engine calls.
 * @param args - The herdr arguments.
 * @param timeoutMs - How long it may run.
 * @returns The parsed reply.
 * @throws When herdr exits non-zero or prints no JSON.
 */
export async function runHerdr(port: EnginePort, args: string[], timeoutMs = herdrTimeoutMs): Promise<unknown> {
  const parsed = parseJson(await runHerdrText(port, args, timeoutMs))
  if (!parsed.isOk) throw new Error(`herdr ${args.slice(0, 2).join(' ')}: not JSON`)
  return parsed.value
}

/**
 * Reads a nested field of an unknown JSON value.
 * @param value - The parsed JSON.
 * @param keys - The field path.
 * @returns The field, or undefined when any step is missing.
 */
export function readField(value: unknown, ...keys: string[]): unknown {
  return keys.reduce<unknown>((current, key) => typeof current === 'object' && current !== null ? (current as Record<string, unknown>)[key] : undefined, value)
}
