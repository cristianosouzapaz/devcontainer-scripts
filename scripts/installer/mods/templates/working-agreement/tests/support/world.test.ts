import { expect } from 'claude-code/testing'
import type { Engine, Plugin } from 'claude-code/testing'

import { updateProcessState } from '../../hooks/core/process-state'
import { enterQueuedHandoff } from './auto-handoff'
import { test } from './kit'
import { noFlow } from './builders'
import { become, declareFlow, endTurn, startSkill } from './helpers'
import { createModuleHarness, newProcess, reloadModule } from './reload'
import { configBlob, createWorld, dispatchCommand, root } from './world'
import type { Options } from './world'

// why: a test cannot read the session store itself, but any plugin may read another's value through it.
const reader: Plugin = { name: 'reader', register: on => {
  on('command.run', { command: 'read-twice' }, async $ => {
    const first = (await $.state.get({ plugin: 'working-agreement', key: 'session' })).version
    await $.clock.sleep(1000)
    const second = (await $.state.get({ plugin: 'working-agreement', key: 'session' })).version
    return { text: `${first} ${second}` }
  })
} }

// why: only a plugin's own `$.prompt.fill` resolves the draft after the write, so a probe plugin makes the write the test asks for.
const filler: Plugin = { name: 'filler', register: on => {
  on('command.run', { command: 'fill' }, async ($, e) => {
    const filled = await $.prompt.fill(JSON.parse(e.args) as Parameters<typeof $.prompt.fill>[0]).catch((error: unknown) => ({ error: String(error) }))
    return { text: JSON.stringify({ filled, read: await $.prompt.read() }) }
  })
} }

// why: a test registers each event once, beside the world's own handlers, so a probe plugin observes the events the world raises; its hooks run in their own environment, so it reports through ui.log, which the world records.
const handoffProbe: Plugin = { name: 'handoff-probe', register: on => {
  on('prompt.submit', ($, e, next) => { $.ui.log(`probe prompt.submit ${e.command?.name ?? ''}`, { to: 'debug' }); return next(e) })
  on('skill.prompt', ($, e, next) => { $.ui.log(`probe skill.prompt ${e.skill}`, { to: 'debug' }); return next(e) })
  on('classic.UserPromptSubmit', ($, e, next) => {
    $.ui.log(`probe UserPromptSubmit ${String(e.prompt).split(' ')[0] ?? ''}`, { to: 'debug' })
    return next(e)
  })
  on('turn.start', ($, e, next) => {
    $.ui.log(`probe turn.start ${e.text.includes('<command-name>/handoff</command-name>') ? 'envelope' : e.text}`, { to: 'debug' })
    return next(e)
  })
} }


/**
 * Makes the probe plugin write the prompt box.
 * @param $ - The engine.
 * @param args - The write.
 * @returns The write's answer and the box the plugin reads after it.
 */
const fill = async ($: Engine, args: object): Promise<{ filled: Record<string, unknown>; read: { text: string; cursor: number } }> =>
  JSON.parse((await $.command.run({ command: 'fill', args: JSON.stringify(args), origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })).text ?? '{}') as never

test('a dispatch reads one moment of the session while another dispatch writes it', { plugins: [reader] }, async ($, on) => {
  const world = createWorld(on, { branch: 'fix' }, { session: noFlow })
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  await declareFlow($, 'fix', [1])
  const reading = $.command.run({ command: 'read-twice', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
  await world.clock.settle()
  await startSkill($, 'diagnosing-bugs')
  await world.clock.advance(1000)
  const [first, second] = (await reading).text?.split(' ') ?? []
  expect(first).toBeDefined()
  expect(second).toBe(first)
})

test('a fixture names a blob as git hash-object does', () => {
  expect(configBlob('')).toBe('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391')
  expect(configBlob('hello')).toBe('b6fc4c620b67d95f953a5c1c1230aaab5db5a1b0')
  expect(configBlob('x'.repeat(200))).toBe('debcf03c10222209e6ac75be3fa2c1796d204d91')
})

// contract: the world's prompt box takes a write by its mode, and a plugin's write resolves to the draft the box then holds
test('the prompt box applies append, insert and replace, and a write resolves to the draft after it', { plugins: [filler] }, async ($, on) => {
  const world = createWorld(on, { branch: 'fix' }, { session: noFlow, draft: 'ab' })
  expect(await fill($, { text: 'X', mode: 'append' })).toEqual({ filled: { isFilled: true, text: 'abX', cursor: 3 }, read: { text: 'abX', cursor: 3 } })
  world.box.cursor = 1
  expect((await fill($, { text: 'Y', mode: 'insert' })).filled).toEqual({ isFilled: true, text: 'aYbX', cursor: 2 })
  expect((await fill($, { text: 'Z' })).filled).toEqual({ isFilled: true, text: 'Z', cursor: 1 })
  expect(world.fills).toEqual([{ text: 'X', mode: 'append' }, { text: 'Y', mode: 'insert' }, { text: 'Z', mode: 'replace' }])
})

// contract: the world answers a configured refusal, a thrown error or a rewriting hook, and records each write as it was made
test('the prompt box answers a refusal with no cause through the engine, a throw, a rewriting hook and text typed before the write lands', { plugins: [filler] }, async ($, on) => {
  const options: Options = { session: noFlow }
  const world = createWorld(on, { branch: 'fix' }, options)
  for (const refusal of ['no_composer', 'dialog', undefined] as const) {
    options.fillAnswer = () => ({ kind: 'refuse', refusal })
    // why: the kit strips a test hook's cause as the engine strips a hook's; a direct-dispatch port carries the engine's own.
    expect((await fill($, { text: 'X', mode: 'append' })).filled, String(refusal)).toEqual({ isFilled: false, text: '', cursor: 0 })
  }
  options.fillAnswer = () => ({ kind: 'throw', message: 'box broke' })
  // why: the kit skips a test hook that throws and rejects the call with its own message; a direct-dispatch port rejects with the world's.
  expect((await fill($, { text: 'X', mode: 'append' })).filled).toEqual({ error: expect.stringContaining('prompt.fill') })
  options.fillAnswer = () => ({ kind: 'rewrite', text: 'other' })
  expect((await fill($, { text: 'X', mode: 'append' })).filled).toEqual({ isFilled: true, text: 'other', cursor: 5 })
  world.box.text = ''
  options.fillAnswer = () => ({ kind: 'type', text: 'mine ' })
  expect((await fill($, { text: 'X', mode: 'append' })).filled).toEqual({ isFilled: true, text: 'mine X', cursor: 6 })
  expect(world.fills.every(each => each.text === 'X' && each.mode === 'append')).toBe(true)
})

// contract: a dispatched command holds the session busy until it answers, and its completion clears it
test('a command dispatch holds the session busy until it completes', async (_$, on) => {
  const world = createWorld(on, { branch: 'fix' }, { session: noFlow })
  const during = await dispatchCommand(async () => world.busy.commands)
  expect({ during, after: world.busy.commands }).toEqual({ during: 1, after: 0 })
})

// contract: a dispatch nested in another leaves the session busy until the outer one completes
test('a nested dispatch does not clear the busy state early', async (_$, on) => {
  const world = createWorld(on, { branch: 'fix' }, { session: noFlow })
  const afterInner = await dispatchCommand(async () => {
    await dispatchCommand(async () => {})
    return world.busy.commands
  })
  expect({ afterInner, after: world.busy.commands }).toEqual({ afterInner: 1, after: 0 })
})

// contract: a dispatch that throws still clears the busy state
test('a dispatch that throws still clears the busy state', async (_$, on) => {
  const world = createWorld(on, { branch: 'fix' }, { session: noFlow })
  await expect(dispatchCommand(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom')
  expect(world.busy.commands).toBe(0)
})

// contract: a main-loop model turn holds the session busy from turn.start to turn.complete
test('a model turn holds the session busy from its start to its completion', async ($, on) => {
  const world = createWorld(on, { branch: 'fix' }, { session: noFlow })
  await $.turn.start({ text: 'work', turnId: 't' })
  const during = world.busy.isTurn
  await endTurn($)
  expect({ during, after: world.busy.isTurn }).toEqual({ during: true, after: false })
})

// contract: a suggestion proposed during a command dispatch is refused, and the same suggestion proposed once the session is idle is shown
test('a suggestion is refused during a command dispatch and shown after it', async ($, on) => {
  const world = createWorld(on, { branch: 'fix' }, { session: noFlow })
  const suggest = async (): Promise<boolean> => (await $.prompt.suggest({ text: 'go', origin: { kind: 'plugin', name: 'other' } })).isShown
  expect({ during: await dispatchCommand(suggest), after: await suggest(), shown: world.shownSuggestions }).toEqual({ during: false, after: true, shown: ['go'] })
})

// contract: the engine shows no suggestion while the prompt box holds text
test('a suggestion is refused while the box holds text', async ($, on) => {
  const world = createWorld(on, { branch: 'fix' }, { session: noFlow, draft: 'typed' })
  expect(await $.prompt.suggest({ text: 'go', origin: { kind: 'plugin', name: 'other' } })).toEqual({ isShown: false })
  world.box.text = ''
  expect(await $.prompt.suggest({ text: 'go', origin: { kind: 'plugin', name: 'other' } })).toEqual({ isShown: true })
  expect({ attempted: world.suggestions, shown: world.shownSuggestions }).toEqual({ attempted: ['go', 'go'], shown: ['go'] })
})

// contract: the world runs a plugin's /handoff queued behind a turn as the engine does (probe 2): nothing while that turn runs; once it ends, prompt.submit with the plugin as origin, UserPromptSubmit, the skill's expansion, then the /handoff turn's start with the command envelope
test('a plugin\'s /handoff queued behind a turn enters after that turn ends, in the engine\'s order', { plugins: [handoffProbe] }, async ($, on) => {
  const world = createWorld(on, { branch: 'fix' }, { session: noFlow })
  const seen = (): string[] => world.logs.map(entry => entry.text).filter(text => text.startsWith('probe ')).map(text => text.slice('probe '.length))
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  await $.turn.start({ text: 'work', turnId: 't' })
  const before = seen().length
  const args = 'Write it at /tmp/handoff.md.'
  await dispatchCommand(() => $.command.run({ command: 'handoff', args, origin: { kind: 'plugin', name: 'working-agreement' }, presentation: { isFullscreen: false, columns: 80 } }))
  const whileTurn = seen().slice(before)
  await endTurn($)
  const after = seen().length
  await enterQueuedHandoff($, args, 'h')
  expect({ whileTurn, entered: seen().slice(after) })
    .toEqual({ whileTurn: [], entered: ['prompt.submit handoff', 'UserPromptSubmit /handoff', 'skill.prompt handoff', 'turn.start envelope'] })
})

// contract: the direct port holds the process state per session as the engine does (probe of 2026-12-10, engine 2.1.341): a value the mod wrote reads undefined in the chat a /clear moves to, and is kept across a reload within one chat
test('the process state is kept across a reload and starts empty in the chat a /clear moves to', async (_$, on) => {
  const world = createWorld(on, { branch: 'fix' }, { session: noFlow })
  const harness = createModuleHarness(world)
  await newProcess(harness)
  await updateProcessState(harness.port, state => ({ ...state, inertSessions: ['kept'] }))
  await reloadModule(harness)
  const afterReload = (await harness.port.readProcessState() as { inertSessions?: string[] } | undefined)?.inertSessions
  become(world, 'next')
  expect({ afterReload, cleared: await harness.port.readProcessState() }).toEqual({ afterReload: ['kept'], cleared: undefined })
})
