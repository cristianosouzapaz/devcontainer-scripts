import type { Next } from 'claude-code'

import { createFeaturePort } from '../../hooks/core/feature-port'
import type { HandoffPort } from '../../hooks/features/handoff'
import { judgeAutoHandoff, recordHandoffDocument, startHandoff } from '../../hooks/features/handoff'
import { createModuleHarness, newProcess } from './reload'
import type { ModuleHarness } from './reload'
import { handoffTurnText } from './world'
import type { World } from './world'
import { underTest } from './under-test'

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
 * Starts a long unit's automatic handoff in a direct-dispatch module whose `/clear` moves the chat to `next`.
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
  await underTest.load.turnStart(harness.port, { text, turnId } as never, (async () => ({ turnId })) as unknown as Next<'turn.start'>)
}

/**
 * Ends a main-agent turn through the plugin's turn end, and lets the work it deferred settle.
 * @param harness - The harness.
 * @param turnId - The turn.
 * @param reason - How it ends.
 */
export async function completeTurnDirect(harness: ModuleHarness, turnId: string, reason: 'answer' | 'aborted' | 'error' = 'answer'): Promise<void> {
  await underTest.load.turnComplete(harness.port, { reason, answer: '', durationMs: 0, isAborted: reason === 'aborted', turnId } as never, (async () => ({ text: '' })) as unknown as Next<'turn.complete'>)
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
 * Enters a prompt through the plugin's classic prompt submit.
 * @param harness - The harness.
 * @param prompt - The prompt's text.
 * @returns The context the plugin adds, joined.
 */
export async function enterDirect(harness: ModuleHarness, prompt: string): Promise<string> {
  const result = await underTest.load.enterPrompt(harness.port, { prompt, permission_mode: 'default' } as never, (async () => ({})) as unknown as Next<'classic.UserPromptSubmit'>)
  return result.additionalContext?.join('\n') ?? ''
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
  const outcome = await judgeAutoHandoff(port, turnId, 'answer')
  return outcome.kind === 'held' ? `held: ${outcome.gate}` : outcome.kind
}
