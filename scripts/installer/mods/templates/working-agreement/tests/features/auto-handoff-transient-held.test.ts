import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { Next } from 'claude-code'

import { endHandoffTurn } from '../../hooks/features/handoff'
import { handleStopFailure } from '../../hooks/handlers/turn'
import { test } from '../support/kit'
import { nounCaller } from '../support/noun-caller'
import { reloadModule } from '../support/reload'
import { failRootRead, rootUnreadable, startSkill } from '../support/helpers'
import type { World } from '../support/world'
import { enterPrompt, handoffTurn, quiet, stopFailure, turn } from '../support/auto-handoff'
import { expectHeld, judgeQuietAnswer, queueHandoff, readFailure, startDirect, unknownYet } from '../support/transient-handoff'

/** A way an API error's kind stays unknown or lasting, from the /handoff prompt to the StopFailure, and the words its failure then has. */
interface HeldCase { name: string; reason: string; run: ($: Engine, world: World) => Promise<void> }

/** The words of an API error that is lasting, or that no later kind can reach, since the /handoff prompt recorded no id. */
const plainEnd = 'turn ended with error'

const heldCases: HeldCase[] = [
  ...['invalid_request', 'billing_error', 'something_new'].map((kind): HeldCase => ({
    name: `a ${kind} StopFailure`, reason: plainEnd, run: async ($, world) => { await handoffTurn($, world, { promptId: 'P', reason: 'error', failure: kind }) },
  })),
  { name: 'no StopFailure', reason: unknownYet, run: async ($, world) => { await handoffTurn($, world, { promptId: 'P', reason: 'error' }) } },
  { name: 'a subagent\'s StopFailure', reason: unknownYet, run: async ($, world) => {
    await handoffTurn($, world, { promptId: 'P', reason: 'error' })
    await stopFailure($, 'rate_limit', { promptId: 'P', agentId: 'sub' })
  } },
  { name: 'a StopFailure with no prompt id', reason: unknownYet, run: async ($, world) => {
    await handoffTurn($, world, { promptId: 'P', reason: 'error' })
    await stopFailure($, 'rate_limit')
  } },
  { name: 'a /handoff prompt with no prompt id', reason: plainEnd, run: async ($, world) => {
    await enterPrompt($, `/handoff ${world.commandArgs.at(-1) ?? ''}`)
    await handoffTurn($, world, { reason: 'error' })
    await stopFailure($, 'rate_limit', { promptId: 'P' })
  } },
  { name: 'a /handoff prompt carrying the previous prompt\'s id', reason: plainEnd, run: async ($, world) => {
    await handoffTurn($, world, { promptId: 'Q', reason: 'error' })
    await stopFailure($, 'rate_limit', { promptId: 'Q' })
  } },
  { name: 'a wake entering while /handoff is queued', reason: plainEnd, run: async ($, world) => {
    await enterPrompt($, 'wake', 'W')
    await handoffTurn($, world, { reason: 'error' })
    await stopFailure($, 'rate_limit', { promptId: 'W' })
  } },
]

/**
 * Asserts that the chat shows a failed handoff in the words given and owes its notice in the same words, marked as saying themselves what
 * comes next only where they do.
 * @param world - The world.
 * @param reason - The words.
 */
const expectFailure = (world: World, reason: string): void => {
  const saved = world.sessions.get('sid')
  expect(readFailure(world)).toBe(reason)
  expect(saved?.handoffNotice).toEqual({ kind: 'failed', key: saved?.handoff?.key, reason, ...reason === unknownYet ? { isOutcomeWorded: true } : {} })
}

for (const { name, reason, run } of heldCases) {
  // contract: a /handoff turn's API error whose kind is not proved transient for its own prompt is worded as what is known of it, on the record and the notice it owes, and op 4 starts no handoff after it
  test(`${name} keeps the failed handoff held`, { plugins: [nounCaller] }, async ($, on) => {
    const world = await queueHandoff($, on)
    await run($, world)
    expectFailure(world, reason)
    await expectHeld($, world)
  })
}

// contract: an earlier prompt's StopFailure that arrives after the /handoff prompt entered never attaches to the handoff
test('an earlier turn\'s delayed StopFailure leaves the handoff held', { plugins: [nounCaller] }, async ($, on) => {
  const world = await queueHandoff($, on)
  await enterPrompt($, 'more', 'Q2')
  await turn($, world, 'e', quiet, 'error')
  await enterPrompt($, `/handoff ${world.commandArgs.at(-1) ?? ''}`, 'P')
  await stopFailure($, 'rate_limit', { promptId: 'Q2' })
  await handoffTurn($, world, { reason: 'error' })
  expectFailure(world, unknownYet)
  await expectHeld($, world)
})

// contract: a reload between an early StopFailure of a /handoff turn no record binds and its end fails the handoff naming /flow handoff, dropping the buffered kind: the handoff stays held
test('a reload after an early StopFailure leaves the kind unknown and the handoff held', async (_$, on) => {
  const { harness, port } = await startDirect(on)
  await handleStopFailure(harness.port, { error: 'rate_limit', prompt_id: 'P' } as never, (async () => ({})) as unknown as Next<'classic.StopFailure'>)
  expect(harness.world.sessions.get('sid')?.handoff).toMatchObject({ state: 'running', promptId: 'P', failure: 'rate_limit' })
  await reloadModule(harness)
  expect(endHandoffTurn('h', 'error')).toBe(false)
  const handoff = harness.world.sessions.get('sid')?.handoff
  expect({ state: handoff?.state, apiError: handoff?.state === 'failed' ? handoff.apiError : 'none', isNamed: handoff?.state === 'failed' && handoff.reason.includes('/flow handoff') })
    .toEqual({ state: 'failed', apiError: undefined, isNamed: true })
  expect(await judgeQuietAnswer(port)).toBe('held: handoff recorded')
})

// contract: a retry running when the mod reloads is failed as lost with its retry mark kept, and holds
test('a retry lost to a reload keeps its retry mark and holds', async (_$, on) => {
  const { harness, port } = await startDirect(on, true)
  await reloadModule(harness)
  expect(harness.world.sessions.get('sid')?.handoff).toMatchObject({ state: 'failed', isRetry: true })
  expect(await judgeQuietAnswer(port)).toBe('held: handoff recorded')
})

// contract: a handoff whose document's root read failed holds after a quiet answer, keeping no API error
test('a handoff failed on its root read stays held', { plugins: [nounCaller] }, async ($, on) => {
  const flag = { isUnreadable: false }
  const world = await queueHandoff($, on, { failRun: argv => flag.isUnreadable ? failRootRead(argv) : undefined })
  flag.isUnreadable = true
  await handoffTurn($, world, { promptId: 'P' })
  flag.isUnreadable = false
  const handoff = world.sessions.get('sid')?.handoff
  expect(readFailure(world)).toContain(`the handoff document cannot be judged: ${rootUnreadable}`)
  expect(handoff?.state === 'failed' ? handoff.apiError : 'none').toBeUndefined()
  await expectHeld($, world)
})

// contract: a delivery turn running when the /handoff prompt enters keeps its StopFailure of that prompt from the handoff, whose own error end is then of unknown kind
test('a delivery turn\'s StopFailure carrying the /handoff prompt id is not the handoff\'s', { plugins: [nounCaller] }, async ($, on) => {
  const world = await queueHandoff($, on)
  await $.turn.start({ text: 'work', turnId: 'd' })
  await enterPrompt($, `/handoff ${world.commandArgs.at(-1) ?? ''}`, 'P')
  await startSkill($, 'handoff')
  await stopFailure($, 'rate_limit', { promptId: 'P' })
  await $.turn.complete({ reason: 'error', answer: '', durationMs: 0, isAborted: false, turnId: 'd' })
  await handoffTurn($, world, { reason: 'error' })
  expectFailure(world, unknownYet)
  await expectHeld($, world)
})
