import { judgeAncestry, readGitOutput, readWorktreeStatus } from '../lib/git'
import { parseJson } from '../lib/json'
import { executeProcess, runProcess } from '../lib/process'
import { fail, settle } from '../lib/result'
import { describeReadFailure } from '../domain/read-direction'
import { logFailure } from './best-effort'
import type { EnginePort } from './engine-port'
import { readRepositoryRoot } from './repository'
import { holdError, sessionMemory } from './session-memory'

/** How a herdr worktree creation ended: outside herdr, at the checkout herdr reported, left to Claude Code's default creator, or blocked. */
export type HerdrCreation = { kind: 'outside' } | { kind: 'created'; path: string } | { kind: 'default' } | { kind: 'blocked'; reason: string }

/** How a herdr worktree removal ended: removed, not a mod-created worktree and left to the chain, or blocked with why. */
export type HerdrRemoval = { kind: 'removed' } | { kind: 'unowned' } | { kind: 'blocked'; reason: string }

/** Names a worktree this mod created through herdr: its workspace, checkout and Claude Code worktree name. */
interface HerdrWorktree { workspaceId: string; path: string; name: string }

const herdrTimeoutMs = 5000
/** Every mod-created workspace label starts with this, followed by the creating session's id prefix, a colon and the worktree name. */
const labelPrefix = 'claude-'
/**
 * The whole shape of a mod-created workspace label: the 8 hex characters a Claude session id starts with, then the worktree name. A user's
 * own `claude-…` label, such as `claude-code:scratch`, is not the mod's.
 */
const modLabel = /^claude-[0-9a-f]{8}:.+$/
/** Where a parallel unit starts inside herdr: the coordinator's spawn tool opens its workspace and session. */
export const spawnGuide = 'a coordinator session (/flow coordinate) starts it with the spawn tool, in its own herdr workspace and Claude session'
/** The refusal of a unit tool in a session outside herdr. */
export const outsideHerdr = 'this session does not run inside herdr, which hosts every unit session'

/**
 * Tells whether the session runs in a herdr pane.
 * @param port - The engine calls.
 * @returns True when herdr set its environment marker.
 */
export async function isInsideHerdr(port: EnginePort): Promise<boolean> {
  return (await port.readHerdrEnv()).environment === '1'
}

/**
 * Creates a Claude Code worktree as a herdr worktree workspace, without focus, from the chat checkout's HEAD. Only a herdr that could not
 * start, with its label proven absent from the workspace list, leaves the worktree to Claude Code's default creator: any other end may have
 * made or be making the checkout, so it blocks, naming the label and its listed checkout and the checks to read.
 * @param port - The engine calls.
 * @param name - The worktree name Claude Code chose.
 * @param cwd - The directory the hook runs in, inside the repository.
 * @returns The checkout herdr reported, the default creator's turn, a block with its reason, or outside herdr; a failure is held in the
 * worktree error window.
 */
export async function createHerdrWorktree(port: EnginePort, name: string, cwd: string): Promise<HerdrCreation> {
  if (!await isInsideHerdr(port)) return { kind: 'outside' }
  const label = `${await ownLabelPrefix(port)}${name}`
  const run = await runProcess(port.processes, ['herdr', 'worktree', 'create', '--cwd', cwd, '--branch', `worktree-${name}`, '--base', 'HEAD', '--label', label, '--no-focus'], herdrTimeoutMs)
  const reply = run.isOk && run.value.exitCode === 0 ? parseJson(run.value.stdout) : null
  const path = reply?.isOk ? readField(reply.value, 'result', 'worktree', 'path') : undefined
  if (typeof path === 'string') {
    sessionMemory.worktreeError = null
    return { kind: 'created', path }
  }
  const why = !run.isOk ? run.error : run.value.exitCode === 0 ? 'herdr exited 0 without naming a checkout'
    : `herdr worktree create: exit ${run.value.exitCode}${run.value.stderr.trim() ? `: ${run.value.stderr.trim().split(/\r?\n/)[0]}` : ''}`
  sessionMemory.worktreeError = holdError(sessionMemory.worktreeError, why, await port.now())
  const found = await settle(listHerdrWorktrees(port, each => each === label))
  // why: no herdr error code is proven to mean nothing ran, so only a herdr that never started may leave the creation to the default.
  if (!run.isOk && run.kind === 'spawn' && found.isOk && !found.value.length) return { kind: 'default' }
  const listing = !found.isOk ? `herdr workspace list cannot be read (${found.error}), so whether herdr made it is unknown`
    : found.value[0] ? `${label} is listed at ${found.value[0].path}, but herdr did not report the checkout finished`
      : `no workspace labelled ${label} is listed now, and herdr may still complete it`
  return { kind: 'blocked', reason: `herdr worktree create for ${name}, labelled ${label}, did not finish (${why}): ${listing}; check herdr workspace list and git worktree list before creating it again` }
}

/**
 * Removes a mod-created herdr worktree Claude Code has already confirmed for removal, then its branch when merged.
 * @param port - The engine calls.
 * @param path - The checkout path Claude Code removes.
 * @returns Removed when the path was a mod-created herdr worktree and is gone, unowned for any other path; blocked when herdr's workspace
 * list cannot be read, so neither herdr nor Claude Code's default removes the path, saying nothing was removed, or when
 * `herdr worktree remove` fails once started, saying the removal may be partial and what to check.
 */
export async function removeHerdrWorktree(port: EnginePort, path: string): Promise<HerdrRemoval> {
  // read site: herdr-worktrees.removeHerdrWorktree
  const listed = await settle(listHerdrWorktrees(port, label => modLabel.test(label)))
  if (!listed.isOk) return { kind: 'blocked', reason: `${path} was not removed: ${listed.error}` }
  const worktree = listed.value.find(entry => entry.path === path)
  if (!worktree) return { kind: 'unowned' }
  const removed = await settle(runHerdr(port, ['worktree', 'remove', '--workspace', worktree.workspaceId, '--force']))
  if (!removed.isOk) {
    return { kind: 'blocked', reason: `${path} may be partially removed: herdr worktree remove ran for workspace ${worktree.workspaceId} and `
      + `failed (${removed.error}); check \`herdr workspace list\` and \`git worktree list\`` }
  }
  await readGitOutput(port.processes, ['branch', '-d', `worktree-${worktree.name}`])
  return { kind: 'removed' }
}

/**
 * Removes this session's mod-created worktrees that hold no work: a clean checkout whose HEAD the chat's HEAD contains.
 * A worktree with work stays, in the sidebar under its label.
 * @param port - The engine calls.
 * @returns Once every removable worktree is gone.
 */
export async function sweepHerdrWorktrees(port: EnginePort): Promise<void> {
  if (!await isInsideHerdr(port)) return
  const read = await readRepositoryRoot(port)
  // read site: herdr-worktrees.sweepHerdrWorktrees.root
  // why: without the root the session's own worktree cannot be told from the others, so the sweep removes nothing until a later run reads it.
  if (read.kind === 'unreadable') return logFailure(port, 'worktree sweep', fail(describeReadFailure(read.failure)))
  const root = read.kind === 'found' ? read.value : null
  // read site: herdr-worktrees.sweepHerdrWorktrees
  const own = await ownLabelPrefix(port)
  for (const worktree of await listHerdrWorktrees(port, label => label.startsWith(own))) {
    if (worktree.path === root || await readWorktreeStatus(port.processes, worktree.path) !== '') continue
    const head = await readGitOutput(port.processes, ['-C', worktree.path, 'rev-parse', 'HEAD'])
    // read site: herdr-worktrees.sweepHerdrWorktrees.ancestry
    if (!head || (await judgeAncestry(port.processes, head, 'HEAD')).kind !== 'yes') continue
    await runHerdr(port, ['worktree', 'remove', '--workspace', worktree.workspaceId])
    await readGitOutput(port.processes, ['branch', '-d', `worktree-${worktree.name}`])
  }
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
    return [{ workspaceId, path, name: label.slice(label.indexOf(':') + 1) }]
  })
}

/**
 * Builds this session's label prefix, so a sweep never takes another live session's worktree.
 * @param port - The engine calls.
 * @returns The prefix, ending in a colon.
 */
async function ownLabelPrefix(port: EnginePort): Promise<string> {
  return `${labelPrefix}${(await port.readSessionId()).slice(0, 8)}:`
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
