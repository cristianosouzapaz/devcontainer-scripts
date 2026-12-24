import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import type { EnginePort } from '../../hooks/core/engine-port'
import * as mailHooks from '../../hooks/handlers/mail'
import { createEmptySession } from '../../hooks/domain/records'
import { coordinator } from '../support/builders'
import { arrange as arrangeStep, countSkips, relaySkip, stopTurn } from '../support/delegated-step'
import { callModTool, inside, peerPrompt, startSession } from '../support/helpers'
import { createHerdr } from '../support/herdr'
import { test } from '../support/kit'
import { become, mailBox, mailNudge, readBox, unitSession } from '../support/mail'
import { buildScope, createTestPort, createWorld, markSpawned, records, scopeFile } from '../support/world'
import type { World } from '../support/world'

const unitBox = mailBox(12)
const subagent = { id: 'a1', type: 'subagent', status: 'running', description: 'review' }

/**
 * Builds a coordinator `sid` delegating issue 12, whose unit session runs, with one message sent to the unit.
 * @param $ - The engine.
 * @param on - The test's hook registration.
 * @returns The world, in the unit's session.
 */
async function arrange($: Engine, on: Parameters<typeof createWorld>[0]): Promise<World> {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, herdrEnv: inside, herdrReply: createHerdr({ workspaces: [] }) })
  world.files.set(scopeFile('sid'), buildScope('sid', [12]))
  markSpawned(world, [12], unitSession)
  expect((await callModTool($, 'unit_prompt', { number: 12, text: 'News for the unit.' })).isError).toBe(false)
  world.seedChat(unitSession, createEmptySession(unitSession))
  become(world, unitSession)
  return world
}

/**
 * Wraps the world's port so op 1 answers the session's handoff as unreadable while the switch says so.
 * @param world - The world.
 * @param handoff - The switch, read at each call.
 * @returns The port.
 */
function holdUnread(world: World, handoff: { isUnreadable: boolean }): EnginePort {
  const port = createTestPort(world)
  return { ...port, readFlow: async args => {
    const answer = await port.readFlow(args)
    return handoff.isUnreadable && args.form !== 'list' && args.fields?.includes('handoff') ? { ...answer, handoff: { kind: 'unreadable', why: 'the session record is unreadable' } } : answer
  } }
}

/**
 * Wraps the world's port so op 1 answers the session's handoff as unreadable on one read only, every other read finding no hold.
 * @param world - The world.
 * @param failing - The read that fails, counted from 1.
 * @returns The port.
 */
function holdUnreadAt(world: World, failing: number): EnginePort {
  const port = createTestPort(world)
  const reads: true[] = []
  return { ...port, readFlow: async args => {
    const answer = await port.readFlow(args)
    if (args.form === 'list' || !args.fields?.includes('handoff')) return answer
    reads.push(true)
    return reads.length === failing ? { ...answer, handoff: { kind: 'unreadable', why: 'the session record is unreadable' } } : answer
  } }
}

const stop = async ($: Engine, tasks: unknown[] = []): Promise<string> =>
  (await $.classic.Stop({ stop_hook_active: false, background_tasks: tasks } as never) as { block?: string }).block ?? ''

// contract: a wake entering a running turn takes no mail: the mail stays unread, and the turn's Stop delivers it
test('a wake entering mid-turn takes no mail, which the turn\'s Stop delivers', async ($, on) => {
  const world = await arrange($, on)
  await $.turn.start({ text: 'work', turnId: 't' })
  const entered = await $.classic.UserPromptSubmit({ prompt: peerPrompt(world.sends[0]!.text), permission_mode: 'default' } as never) as { additionalContext?: string[] }
  expect(entered.additionalContext?.join('\n') ?? '').not.toContain('News for the unit.')
  expect(readBox(world, unitBox, 'new')).toHaveLength(1)
  expect(await stop($)).toContain('News for the unit.')
  expect(readBox(world, unitBox, 'new')).toEqual([])
})

// contract: a compaction takes no mail: its session start injects none and the mail stays unread
test('a compaction takes no mail', async ($, on) => {
  const world = await arrange($, on)
  await startSession($)
  const start = await $.classic.SessionStart({ source: 'compact' } as never) as { additionalContext?: string[] }
  expect(start.additionalContext?.join('\n') ?? '').not.toContain('News for the unit.')
  expect(readBox(world, unitBox, 'new')).toHaveLength(1)
})

// contract: a relayed step changes the unit's state only at a prompt that starts a turn or at Stop, never at a wake entering a running turn
test('a relayed step is applied at the Stop, never at a wake entering a running turn', async ($, on) => {
  const { world } = await arrangeStep(on)
  await startSession($)
  await relaySkip($, world)
  become(world, 'sid')
  await $.turn.start({ text: 'work', turnId: 't' })
  await $.classic.UserPromptSubmit({ prompt: mailNudge, permission_mode: 'default' } as never)
  expect(countSkips(world)).toBe(0)
  expect(await stopTurn($, world, false)).toContain('applied: Skipped Diagnose')
  expect(countSkips(world)).toBe(1)
})

// contract: a unit's Stop that lists a running background subagent takes no mail; its next Stop without one does
test('a unit\'s Stop with a running background subagent takes no mail, and its next Stop without one does', async ($, on) => {
  const world = await arrange($, on)
  await $.turn.start({ text: 'work', turnId: 't' })
  expect(await stop($, [subagent])).not.toContain('News for the unit.')
  expect(readBox(world, unitBox, 'new')).toHaveLength(1)
  expect(await stop($)).toContain('News for the unit.')
  expect(readBox(world, unitBox, 'new')).toEqual([])
})

// contract: a coordinator's Stop takes its mail while a background subagent runs
test('a coordinator\'s Stop takes mail while a background subagent runs', async ($, on) => {
  const world = await arrange($, on)
  become(world, 'sid')
  world.files.set(`${records}/mail/coordinator-sid/new/r1.1.json`, JSON.stringify({ v: 2, id: 'r1', kind: 'inform', from: 'coordinator-sid', to: 'coordinator-sid', issue: 12,
    in_reply_to: '', seq: 1, created_at: '2026-11-03T00:00:00.000Z', expects: '', attempt: 1, body: '#12 is stalled.', refs: [], author: 'mod', options: [] }))
  await $.turn.start({ text: 'work', turnId: 't' })
  expect(await stop($, [subagent])).toContain('#12 is stalled.')
  expect(world.files.has(`${records}/mail/coordinator-sid/cur/r1.1.json`)).toBe(true)
})

// contract: a Stop whose hook is aborted acknowledges no mail
test('an aborted Stop acknowledges no mail', async ($, on) => {
  const world = await arrange($, on)
  const aborted = new AbortController()
  aborted.abort()
  // why: the test kit gives no hook an aborted signal, so the layer's Stop is dispatched directly, the core's chain answering nothing.
  await mailHooks.handleLayerStop(createTestPort(world), { stop_hook_active: false, background_tasks: [] } as never, () => Promise.resolve({}), aborted.signal)
  expect(readBox(world, unitBox, 'new')).toHaveLength(1)
})

// contract: a handoff op 1 cannot read holds the mail with an unknown turn: neither the Stop nor a wake takes it, no empty-doorbell line shows, and it is delivered once the read recovers
test('an unreadable handoff holds the mail until its read recovers, with no empty-doorbell line', async ($, on) => {
  const world = await arrange($, on)
  const handoff = { isUnreadable: true }
  const held = holdUnread(world, handoff)
  const stopEvent = { stop_hook_active: false, background_tasks: [] } as never
  expect((await mailHooks.handleLayerStop(held, stopEvent, () => Promise.resolve({}))).block ?? '').not.toContain('News for the unit.')
  const entered = await mailHooks.handleMailPromptSubmit(held, { prompt: mailNudge, permission_mode: 'default' } as never, (() => Promise.resolve({})) as never)
  expect(entered.additionalContext?.join('\n') ?? '').not.toMatch(/News for the unit\.|No mail is waiting/)
  expect(readBox(world, unitBox, 'new')).toHaveLength(1)
  handoff.isUnreadable = false
  expect((await mailHooks.handleLayerStop(held, stopEvent, () => Promise.resolve({}))).block).toContain('News for the unit.')
})

// contract: a wake that starts a turn while op 1 cannot read the handoff is told that whether mail waits is unknown and that it tries again at the next prompt; it takes no mail and shows no empty-doorbell line
test('a wake under an unreadable handoff says whether mail waits is unknown, and takes no mail', async ($, on) => {
  const world = await arrange($, on)
  const held = holdUnread(world, { isUnreadable: true })
  const entered = await mailHooks.handleMailPromptSubmit(held, { prompt: mailNudge, permission_mode: 'default' } as never, (() => Promise.resolve({})) as never)
  const context = entered.additionalContext?.join('\n') ?? ''
  expect(context).toContain('The mod could not read whether a handoff holds this session\'s mail, so whether mail waits is unknown; it tries again at the next prompt.')
  expect(context).not.toMatch(/News for the unit\.|No mail is waiting/)
  expect(readBox(world, unitBox, 'new')).toHaveLength(1)
})

// contract: a wake reads the handoff hold once: when that read fails and a later one would find no hold, it takes no mail, shows no empty-doorbell line, and says whether mail waits is unknown
test('a wake whose one handoff read fails says whether mail waits is unknown, with no empty-doorbell line', async ($, on) => {
  const world = await arrange($, on)
  const entered = await mailHooks.handleMailPromptSubmit(holdUnreadAt(world, 1), { prompt: mailNudge, permission_mode: 'default' } as never, (() => Promise.resolve({})) as never)
  const context = entered.additionalContext?.join('\n') ?? ''
  expect(context).toContain('The mod could not read whether a handoff holds this session\'s mail, so whether mail waits is unknown; it tries again at the next prompt.')
  expect(context).not.toMatch(/News for the unit\.|No mail is waiting/)
  expect(readBox(world, unitBox, 'new')).toHaveLength(1)
})

// contract: a Stop reads the handoff hold once: when that read finds no hold and a later one would fail, it delivers the mail
test('a Stop whose one handoff read finds no hold delivers the mail, whatever a later read would answer', async ($, on) => {
  const world = await arrange($, on)
  const stopEvent = { stop_hook_active: false, background_tasks: [] } as never
  expect((await mailHooks.handleLayerStop(holdUnreadAt(world, 2), stopEvent, () => Promise.resolve({}))).block).toContain('News for the unit.')
  expect(readBox(world, unitBox, 'new')).toEqual([])
})
