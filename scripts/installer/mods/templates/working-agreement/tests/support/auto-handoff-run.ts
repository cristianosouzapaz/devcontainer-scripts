import type { Next } from 'claude-code'

import { createFeaturePort } from '../../hooks/core/feature-port'
import type { SessionRecord } from '../../hooks/domain/records'
import type { HandoffPort } from '../../hooks/features/handoff'
import { judgeAutoHandoff, noteHandoffStop, recordHandoffDocument, startHandoff } from '../../hooks/features/handoff'
import { handleMailPromptSubmit } from '../../hooks/handlers/mail'
import { handleClassicSessionStart } from '../../hooks/handlers/session'
import { handleTurnComplete, handleTurnStart } from '../../hooks/handlers/turn'
import { handleStop } from '../../hooks/handlers/worktree'
import { createModuleHarness, newProcess } from './reload'
import type { ModuleHarness } from './reload'
import { handoffTurnText } from './world'
import type { World } from './world'
import { quiet } from './auto-handoff'

/** A direct-dispatch module and its feature port. */
export interface DirectHandoff { harness: ModuleHarness; port: HandoffPort }

/**
 * Writes a handoff document as the Write tool does: the file lands on disk, written now, and the mod hears the write.
 * @param harness - The direct-dispatch module.
 * @param path - Where the document is written.
 */
export async function writeHandoffDocument(harness: ModuleHarness, path = '/tmp/handoff.md'): Promise<void> {
  harness.world.files.set(path, 'Continue.')
  harness.world.modified.set(path, harness.world.clock.now())
  await recordHandoffDocument(createFeaturePort(harness.port), 'Write', path, false)
}

/**
 * Builds the session fields a handoff leaves when it failed and its coordinator notice is still owed, as a failed send leaves them.
 * @param reason - The failure's reason.
 * @returns The failed handoff and its owed notice.
 */
export function buildOwedFailure(reason: string): Pick<SessionRecord, 'handoff' | 'handoffNotice'> {
  return { handoff: { state: 'failed', reason }, handoffNotice: { kind: 'failed', key: 'sid:0', reason } }
}

/**
 * Starts a delegated long unit's automatic handoff in a direct-dispatch module whose `/clear` moves the chat to `next`.
 * @param world - The unit's world, as `arrangeUnit` builds it.
 * @param onClear - Runs once the `/clear` moved the chat, as a hook the engine runs inside `/clear` would.
 * @returns The harness and its feature port.
 */
export async function startDirectHandoff(world: World, onClear: () => Promise<void> = async () => {}): Promise<DirectHandoff> {
  const harness = createModuleHarness(world, {
    runSlashCommand: async command => {
      world.commands.push(command)
      if (command !== 'clear') return
      world.chat.id = 'next'
      await onClear()
    },
  })
  await newProcess(harness)
  const port = createFeaturePort(harness.port)
  await startHandoff(port, true)
  await world.clock.settle()
  return { harness, port }
}

/**
 * Starts a main-agent turn through the mod's turn start.
 * @param harness - The harness.
 * @param turnId - The turn.
 * @param text - The turn's text: a /handoff turn's names its document, as the engine's command envelope does.
 */
export async function startTurnDirect(harness: ModuleHarness, turnId: string, text = 'work'): Promise<void> {
  await handleTurnStart(harness.port, { text, turnId } as never, (async () => ({ turnId })) as unknown as Next<'turn.start'>)
}

/**
 * Ends a main-agent turn with an answer through the mod's turn end, and lets the work it deferred settle.
 * @param harness - The harness.
 * @param turnId - The turn.
 */
export async function completeTurnDirect(harness: ModuleHarness, turnId: string): Promise<void> {
  await handleTurnComplete(harness.port, { reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId } as never,
    (async () => ({ text: '' })) as unknown as Next<'turn.complete'>)
  await harness.world.clock.settle()
}

/**
 * Runs the handoff's `/handoff` turn h, which writes its document, through its `/clear`, the carry-over and the continuation's submit.
 * @param direct - The handoff's harness.
 */
export async function runHandoffTurnDirect({ harness }: DirectHandoff): Promise<void> {
  await startTurnDirect(harness, 'h', handoffTurnText(harness.world))
  await writeHandoffDocument(harness)
  await completeTurnDirect(harness, 'h')
}

/**
 * Enters a prompt through the mod's mail delivery on prompt submit.
 * @param harness - The harness.
 * @param prompt - The prompt's text.
 * @returns The context the mod adds, joined.
 */
export async function enterDirect(harness: ModuleHarness, prompt: string): Promise<string> {
  const result = await handleMailPromptSubmit(harness.port, { prompt, permission_mode: 'default' } as never,
    (async () => ({})) as unknown as Next<'classic.UserPromptSubmit'>)
  return result.additionalContext?.join('\n') ?? ''
}

/**
 * Raises a quiet main-loop Stop through the mod's Stop.
 * @param harness - The harness.
 * @returns The Stop's answer, as text.
 */
export async function stopDirect(harness: ModuleHarness): Promise<string> {
  const event = { stop_hook_active: false, background_tasks: quiet.tasks, session_crons: quiet.crons }
  return JSON.stringify(await handleStop(harness.port, event as never, (async () => ({})) as unknown as Next<'classic.Stop'>))
}

/**
 * Raises a compaction's session start through the mod's classic session start.
 * @param harness - The harness.
 * @returns Its answer, as text.
 */
export async function compactDirect(harness: ModuleHarness): Promise<string> {
  return JSON.stringify(await handleClassicSessionStart(harness.port, { source: 'compact' } as never, (async () => ({})) as unknown as Next<'classic.SessionStart'>))
}

/**
 * Judges a quiet answer turn end's automatic handoff, the session long, so only the handoff's own state can hold it.
 * @param port - The feature port.
 * @param turnId - The turn that ended.
 * @returns The outcome: started, or held with its gate.
 */
export async function judgeAnswerDirect(port: HandoffPort, turnId: string): Promise<string> {
  // why: the direct-dispatch port reads no context size, so the session is marked long as a turn end in the engine marks it.
  await port.withLock(() => port.updateSession(session => ({ ...session, isLong: true })))
  noteHandoffStop(turnId, quiet.tasks, quiet.crons)
  const outcome = await judgeAutoHandoff(port, turnId, 'answer')
  return outcome.kind === 'held' ? `held: ${outcome.gate}` : outcome.kind
}
