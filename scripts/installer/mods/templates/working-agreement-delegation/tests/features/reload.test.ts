import { expect } from 'claude-code/testing'
import type { Next } from 'claude-code'
import { handleLayerStop } from '../../hooks/handlers/mail'
import { handleTurnComplete, handleTurnStart } from '../../.claude-plugin/types/working-agreement/hooks/handlers/turn'
import { handleStop } from '../../.claude-plugin/types/working-agreement/hooks/handlers/worktree'
import { inside } from '../support/helpers'
import { test } from '../support/kit'
import { mailNudge, mailBox, unitAt } from '../support/mail'
import { childCheckout, parChild } from '../support/parallel-worktrees'
import { createModuleHarness, newProcess, nextTurnId, reloadModule } from '../support/reload'
import type { ModuleHarness } from '../support/reload'
import { coordinatorHost, createTestPort, createWorld, markSpawned, scopeFile } from '../support/world'
import type { World } from '../support/world'
import { handleLayerTurnStart, handleLayerTurnComplete, handleLayerPrompt } from '../../hooks/handlers/delegation'
import { handleOwnPromptEntry } from '../../.claude-plugin/types/working-agreement/hooks/handlers/prompt'

/** The words a unit's stop names when its turn sent its coordinator nothing. */
const noMessage = 'with no message to its coordinator'
/** Why a stop after a reload cannot tell whether its turn sent a message. */
const unvouched = 'the mod reloaded since this turn\'s start could be observed and cannot tell whether this turn sent a message'
/**
 * Builds unit `a` of issue 1, at Integrate, delegated by a running coordinator `coord`.
 * @param on - The test's hook registration.
 * @returns The world.
 */
function arrangeDelegatedChild(on: Parameters<typeof createWorld>[0]): World {
  const world = createWorld(on, childCheckout(), { ...parChild(), herdrEnv: inside })
  world.files.set(scopeFile('coord'), JSON.stringify({ v: 1, sessionId: 'coord', issues: [1], coversCreated: false, host: coordinatorHost }))
  markSpawned(world, [1])
  return world
}

/**
 * Starts the main loop's turn, as the engine does after a prompt entered.
 * @param harness - The direct-dispatch harness.
 * @param turnId - The turn.
 * @returns Once the turn start settled.
 */
const startTurn = (harness: ModuleHarness, turnId = nextTurnId(harness)): Promise<unknown> =>
  handleLayerTurnStart(harness.port, { text: 'go', turnId } as never, started => handleTurnStart(harness.port, started, (async () => ({ turnId })) as unknown as Next<'turn.start'>))

/**
 * Ends the main loop's turn as the engine does.
 * @param harness - The direct-dispatch harness.
 * @param turnId - The turn.
 * @param isAborted - Whether the user interrupted it.
 * @returns Once the turn's end settled.
 */
async function completeTurn(harness: ModuleHarness, turnId = harness.turns.last, isAborted = false): Promise<void> {
  await handleLayerTurnComplete(harness.port, { reason: isAborted ? 'aborted' : 'answer', answer: '', durationMs: 0, isAborted, turnId } as never, ended => handleTurnComplete(harness.port, ended, (async () => ({ text: '' })) as unknown as Next<'turn.complete'>))
  await harness.world.clock.settle()
}

/**
 * Raises the main agent's stop through the layer's Stop around the core's, and reads its block.
 * @param harness - The direct-dispatch harness.
 * @returns The block's text, empty when the stop goes through.
 */
async function stop(harness: ModuleHarness): Promise<string> {
  const result = await handleLayerStop(harness.port, { stop_hook_active: false, background_tasks: [] } as never,
    event => handleStop(harness.port, event, (async () => ({})) as unknown as Next<'classic.Stop'>))
  return (result as { block?: string }).block ?? ''
}

// contract: A10 after a reload mid-turn: the new load did not see the turn start, so the turn end asks once more, saying it cannot tell whether the turn sent a message, then not again; a turn it saw start in the same state is not asked again
test('a turn end asked before a reload is asked once more, saying the mod cannot tell, and a later turn of that state is not', async (_$, on) => {
  const world = arrangeDelegatedChild(on)
  world.files.set(`${mailBox(1)}/cur/a1.1.json`, JSON.stringify({ v: 2, id: 'a1', kind: 'assign', from: 'coordinator-coord', to: unitAt(1), issue: 1, in_reply_to: '', seq: 1,
    created_at: '2026-11-03T00:00:00.000Z', expects: '', attempt: 1, body: 'do it', refs: [], author: 'agent', options: [] }))
  const harness = createModuleHarness(world)
  await newProcess(harness)
  await startTurn(harness)
  expect(await stop(harness)).toContain(noMessage)
  expect(await stop(harness)).not.toContain(noMessage)
  await reloadModule(harness)
  const again = await stop(harness)
  expect(again).toContain(unvouched)
  expect(await stop(harness)).not.toContain('turn ends at')
  await completeTurn(harness)
  await startTurn(harness)
  expect(await stop(harness)).not.toContain(noMessage)
})

// contract: after a reload while idle the load cannot rule out a running turn, so the first wake, though it took only an inform, is asked exactly once, with the wording that the mod cannot tell whether the turn sent a message
test('a reload while idle, then an inform wake, gives exactly one ask saying the mod cannot tell', async (_$, on) => {
  const world = arrangeDelegatedChild(on)
  const harness = createModuleHarness(world)
  await newProcess(harness)
  await reloadModule(harness)
  world.files.set(`${mailBox(1)}/new/n1.1.json`, JSON.stringify({ v: 2, id: 'n1', kind: 'inform', from: 'coordinator-coord', to: unitAt(1), issue: 1, in_reply_to: '', seq: 1,
    created_at: '2026-11-03T00:00:00.000Z', expects: '', attempt: 1, body: 'FYI: the parent moved.', refs: [], author: 'agent', options: [] }))
  await handleLayerPrompt(harness.port, { prompt: mailNudge, permission_mode: 'default' } as never, ((entered: never) => handleOwnPromptEntry(harness.port, entered, (async () => ({})) as unknown as Next<'classic.UserPromptSubmit'>)) as unknown as Next<'classic.UserPromptSubmit'>)
  const asks = [await stop(harness), await stop(harness)].filter(block => block.includes('turn ends at'))
  expect({ count: asks.length, isWorded: asks[0]?.includes(unvouched) ?? false }).toEqual({ count: 1, isWorded: true })
})

// contract: the layer judges a reload from its own host-held state, never from the core's: a reload after which the host holds no core state is still a reload to the layer, so the first wake, though it took only an inform, is asked exactly once, with the wording that the mod cannot tell whether the turn sent a message
test('a reload the core\'s state no longer shows is still a reload to the layer, which asks the first wake once', async (_$, on) => {
  const world = arrangeDelegatedChild(on)
  const harness = createModuleHarness(world)
  await newProcess(harness)
  world.processState.clear()
  await reloadModule(harness)
  world.files.set(`${mailBox(1)}/new/n1.1.json`, JSON.stringify({ v: 2, id: 'n1', kind: 'inform', from: 'coordinator-coord', to: unitAt(1), issue: 1, in_reply_to: '', seq: 1,
    created_at: '2026-11-03T00:00:00.000Z', expects: '', attempt: 1, body: 'FYI: the parent moved.', refs: [], author: 'agent', options: [] }))
  await handleLayerPrompt(harness.port, { prompt: mailNudge, permission_mode: 'default' } as never, ((entered: never) => handleOwnPromptEntry(harness.port, entered, (async () => ({})) as unknown as Next<'classic.UserPromptSubmit'>)) as unknown as Next<'classic.UserPromptSubmit'>)
  const asks = [await stop(harness), await stop(harness)].filter(block => block.includes('turn ends at'))
  expect({ count: asks.length, isWorded: asks[0]?.includes(unvouched) ?? false }).toEqual({ count: 1, isWorded: true })
})

// contract: a layer state seed that fails at a start is retried by the layer's tick, so a reload later in that process is still a reload to the layer, which asks the first wake once
test('a failed layer state seed at a start lands at the next tick, so a later reload is still a reload to the layer', async (_$, on) => {
  const world = arrangeDelegatedChild(on)
  const direct = createTestPort(world)
  const seeds: true[] = []
  const harness = createModuleHarness(world, { updateDelegationState: async change => {
    seeds.push(true)
    if (seeds.length === 1) throw new Error('the host state write failed')
    return direct.updateDelegationState(change)
  } })
  await newProcess(harness)
  await harness.tick()
  await reloadModule(harness)
  world.files.set(`${mailBox(1)}/new/n1.1.json`, JSON.stringify({ v: 2, id: 'n1', kind: 'inform', from: 'coordinator-coord', to: unitAt(1), issue: 1, in_reply_to: '', seq: 1,
    created_at: '2026-11-03T00:00:00.000Z', expects: '', attempt: 1, body: 'FYI: the parent moved.', refs: [], author: 'agent', options: [] }))
  await handleLayerPrompt(harness.port, { prompt: mailNudge, permission_mode: 'default' } as never, ((entered: never) => handleOwnPromptEntry(harness.port, entered, (async () => ({})) as unknown as Next<'classic.UserPromptSubmit'>)) as unknown as Next<'classic.UserPromptSubmit'>)
  const asks = [await stop(harness), await stop(harness)].filter(block => block.includes('turn ends at'))
  expect({ count: asks.length, isWorded: asks[0]?.includes(unvouched) ?? false }).toEqual({ count: 1, isWorded: true })
})

