import type { Engine } from 'claude-code/testing'

import { handoffResumeLead } from '../../hooks/features/handoff'
import { diagnosed, diagnosisComment } from './builders'
import { mailBox, unitAt } from './mail'
import { startSkill } from './helpers'
import { createWorld, markSpawned, records, seedDelegation } from './world'
import type { Options, World } from './world'
import { handoffEnvelope, handoffTurnText } from './world'

/** A background task as the engine lists it in a Stop. */
interface Task { id: string; type: string; status: string; description: string; command?: string }

/** A turn's Stop: its background tasks and session crons, or undefined for a list the Stop leaves out. */
interface StopLists { tasks?: Task[]; crons?: unknown[] }

/** A delegated, long unit and the options it runs on, which a test may change while the world runs. */
export interface Unit { world: World; options: Options; size: { tokens: number } }

/**
 * The mod's own mail-wake monitor as the engine lists it in a Stop's background tasks: captured verbatim from Claude Code 2.1.329
 * on 2026-11-20. Its `command` is observed on a `monitor` entry, though the engine's typings document it for `shell` tasks only.
 */
export const modMonitor = JSON.parse(String.raw`{"id":"bpoccfvvm","type":"monitor","status":"running","description":"working-agreement mail wake","command":"perl \"/root/.claude/skills/working-agreement\"/scripts/coordinator-monitor.pl"}`) as Task

/** A Stop that leaves nothing in flight but the mod's monitor. */
export const quiet: StopLists = { tasks: [modMonitor], crons: [] }

/** The continuation of a handoff whose document is `/tmp/handoff.md`. */
export const continuation = `${handoffResumeLead}/tmp/handoff.md. Read it first, then follow its suggested skills.`

/** The unit's spawn record. */
export const spawnFile = `${records}/spawn/1.json`

/** The unit's mailbox. */
export const unitBox = mailBox(1)

/**
 * Builds a delegated unit at Code of a Fix whose session is long and whose `/clear` moves to the chats given, one per `/clear`.
 * @param on - The test's hook registration.
 * @param ids - The chat id each `/clear` moves to.
 * @param changes - World options added to the unit's.
 * @param isDelegated - Whether a coordinator's scope covers the unit.
 * @returns The unit.
 */
export function arrangeUnit(on: Parameters<typeof createWorld>[0], ids: string[] = ['next'], changes: Options = {}, isDelegated = true): Unit {
  const queue = [...ids]
  const size = { tokens: 160000 }
  // why: this probe precedes the world, whose command handler ends the chain.
  on('command.run', { command: 'clear' }, (_$, event, next) => { world.chat.id = queue.shift() ?? world.chat.id; return next(event) })
  const options: Options = Object.assign(changes, {
    session: { flow: 'fix' }, unit: { skills: ['diagnosing-bugs'], ...diagnosed }, issueLabels: { 1: ['ready-for-agent'] }, comments: { 1: [diagnosisComment] },
    contextUsage: () => ({ window: 1000000, tokens: size.tokens }), ...changes,
  })
  const world = createWorld(on, { branch: 'feature' }, options)
  if (isDelegated) seedDelegation(world, 'coord', [1])
  else markSpawned(world, [1])
  return { world, options, size }
}

/**
 * Raises the main agent's Stop with the lists given.
 * @param $ - The engine.
 * @param lists - The background tasks and session crons, each left out when undefined.
 * @returns The Stop's block, or undefined.
 */
export async function stop($: Engine, lists: StopLists): Promise<string | undefined> {
  const input = { stop_hook_active: false, ...lists.tasks ? { background_tasks: lists.tasks } : {}, ...lists.crons ? { session_crons: lists.crons } : {} }
  return (await $.classic.Stop(input as never) as { block?: string }).block
}

/**
 * Runs one main-agent turn that ends after a Stop with the lists given, or with no Stop.
 * @param $ - The engine.
 * @param world - The world.
 * @param turnId - The turn.
 * @param lists - The Stop's lists, or null for a turn with no Stop.
 * @param reason - How the turn ends.
 */
export async function turn($: Engine, world: World, turnId: string, lists: StopLists | null = quiet, reason: 'answer' | 'aborted' | 'error' = 'answer'): Promise<void> {
  await $.turn.start({ text: 'work', turnId })
  if (lists) await stop($, lists)
  await $.turn.complete({ reason, answer: '', durationMs: 0, isAborted: reason === 'aborted', turnId })
  await world.clock.settle()
}

/**
 * Enters the /handoff command the mod queued, as the engine does once no turn runs (probe 2, 2026-12-07): its prompt.submit with the
 * mod as origin, its UserPromptSubmit, its skill's expansion, then its turn's start with the command envelope as text.
 * @param $ - The engine.
 * @param args - The /handoff arguments the mod queued.
 * @param turnId - The /handoff turn.
 */
export async function enterQueuedHandoff($: Engine, args: string, turnId: string): Promise<void> {
  await $.prompt.submit({ text: `/handoff ${args}`, wait: false, command: { name: 'handoff', args }, origin: { kind: 'plugin', name: 'working-agreement' } } as never)
  await enterPrompt($, `/handoff ${args}`)
  await $.skill.prompt({ skill: 'handoff', text: '', source: 'userSettings' })
  await $.turn.start({ text: handoffEnvelope(args), turnId })
}

/**
 * Enters a main-agent prompt as the engine's classic UserPromptSubmit raises it, with the prompt id given.
 * @param $ - The engine.
 * @param prompt - The prompt's text.
 * @param promptId - Its prompt id, left out when undefined.
 */
export async function enterPrompt($: Engine, prompt: string, promptId?: string): Promise<void> {
  await $.classic.UserPromptSubmit({ prompt, permission_mode: 'default', ...promptId === undefined ? {} : { prompt_id: promptId } } as never)
}

/**
 * Raises the classic StopFailure the engine sends when an API error ends a turn.
 * @param $ - The engine.
 * @param error - The error's kind.
 * @param ids - The prompt id and agent id it carries, each left out when undefined.
 * @param ids.promptId - The prompt id.
 * @param ids.agentId - The subagent's id.
 */
export async function stopFailure($: Engine, error: string, ids: { promptId?: string; agentId?: string } = {}): Promise<void> {
  await $.classic.StopFailure({ error, ...ids.promptId === undefined ? {} : { prompt_id: ids.promptId }, ...ids.agentId === undefined ? {} : { agent_id: ids.agentId } } as never)
}

/**
 * Runs the /handoff turn the engine starts once the handoff skill expands: with a prompt id, its `/handoff` prompt enters first, as the
 * engine raises it before the skill expands; it writes the document unless told not to, and ends. A turn that ends on an error raises no
 * Stop, and the StopFailure given, if any, before its end.
 * @param $ - The engine.
 * @param world - The world.
 * @param ending - Whether it writes the document, how it ends, its prompt id and its StopFailure's kind.
 * @param ending.write - Whether it writes `/tmp/handoff.md`.
 * @param ending.reason - How it ends.
 * @param ending.promptId - The `/handoff` prompt's id, or undefined for no prompt.
 * @param ending.failure - The kind of the StopFailure carrying the prompt id, raised before an error end.
 * @param ending.turnId - The turn's id.
 * @returns Its Stop's block, or undefined.
 */
export async function handoffTurn($: Engine, world: World,
  ending: { write?: boolean; reason?: 'answer' | 'aborted' | 'error'; promptId?: string; failure?: string; turnId?: string } = {}): Promise<string | undefined> {
  const { write = true, reason = 'answer', promptId, failure, turnId = 'h' } = ending
  if (promptId !== undefined) await enterPrompt($, `/handoff ${world.commandArgs.at(-1) ?? ''}`.trimEnd(), promptId)
  await startSkill($, 'handoff')
  await $.turn.start({ text: handoffTurnText(world), turnId })
  if (write) await $.tool.call({ tool: 'Write', file_path: '/tmp/handoff.md', content: 'Continue.' })
  const block = reason === 'error' ? undefined : await stop($, quiet)
  if (failure !== undefined) await stopFailure($, failure, { promptId })
  await $.turn.complete({ reason, answer: '', durationMs: 0, isAborted: reason === 'aborted', turnId })
  await world.clock.settle()
  return block
}

/**
 * Delivers a coordinator's inform into the unit's mailbox, as its send leaves it.
 * @param world - The world.
 * @param id - The message's id.
 * @param body - Its text.
 * @param kind - Its kind.
 * @param directory - Where it lands: `new` unread, `cur` already taken.
 */
export function deliver(world: World, id: string, body: string, kind = 'inform', directory: 'new' | 'cur' = 'new'): void {
  world.files.set(`${unitBox}/${directory}/${id}.1.json`, JSON.stringify({ v: 2, id, kind, from: 'coordinator-coord', to: unitAt(1), issue: 1, in_reply_to: '', seq: 1,
    created_at: '2026-11-03T00:00:00.000Z', expects: '', attempt: 1, body, refs: [], author: 'agent', options: [] }))
}

/**
 * Counts the `/handoff` runs the engine recorded.
 * @param world - The world.
 * @returns The count.
 */
export const handoffRuns = (world: World): number => world.commands.filter(command => command === 'handoff').length
