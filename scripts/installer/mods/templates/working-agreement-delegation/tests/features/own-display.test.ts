import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { registrationBoundMs, tickMs } from '../../hooks/core/timing'
import { buildOwedFailure } from '../support/auto-handoff-run'
import { coordinator, noFlow, smallFeatureOn1 } from '../support/builders'
import { coreFault, failCore, withheldCore } from '../support/core-fault'
import { installCorePane, listWords, readSection } from '../support/display'
import { advanceTicks, declareFlow, enterOwnPrompt, inside, readFlowReport, startSession } from '../support/helpers'
import { createHerdr } from '../support/herdr'
import { test } from '../support/kit'
import { listNotLive, placeMarker } from '../support/live-copy'
import { mailBox } from '../support/mail'
import { createModuleHarness, newProcess } from '../support/reload'
import { buildScope, coordinatorFile, coordinatorHost, createGate, createTestPort, createWorld, markSpawned, records, root, scopeFile, seedDelegation } from '../support/world'
import type { Options, World } from '../support/world'

/** What a session is to delegation, the word its sidebar row shows and the first line of its section, and what makes it so before its start. */
type OwnCase = [name: string, word: string, line: string, seed: (world: World) => void]

/** A fault of the layer: its section line, whether a coordinator or a delegated unit holds it, the world it needs and the moment after which it shows. */
interface FaultCase { line: string; name: string; isCoordinator?: true; options: Options; raise: ($: Engine, world: World) => Promise<void> }

/** The heartbeat file each pass of the coordinator's monitor writes. */
const heartbeat = `${records}/rung/heartbeat-sid`
/** The session of a unit of issue 1 a user's step declared. */
const { session: unitSession } = smallFeatureOn1(['ready-for-agent'])

const unitCases: OwnCase[] = [
  ['its coordinator runs', 'delegated', 'Delegation  on', () => {}],
  ['its coordinator\'s process ended', 'fault', 'Delegation  coordinator session gone', world => { world.files.delete(`/proc/${coordinatorHost.pid}/stat`) }],
  ['its coordinator recorded no process', 'fault', 'Delegation  unreadable', world => { world.files.set(scopeFile('coord'), buildScope('coord', [1], null)) }],
  ['its spawn record cannot be read', 'fault', 'Delegation  unreadable', world => { world.files.set(`${records}/spawn/1.json`, '{') }],
  ['its coordinator\'s scope cannot be read', 'fault', 'Delegation  unreadable', world => { world.files.set(scopeFile('coord'), '{') }],
]

const coordinatorCases: OwnCase[] = [
  ['with no scope yet', 'Coordinator', 'Delegating  none', () => {}],
  ['that delegates an issue', 'Coordinator', 'Delegating  #1006', world => { world.files.set(scopeFile('sid'), buildScope('sid', [1006])) }],
  ['that delegates the issues it creates', 'Coordinator', 'Delegating  issues it creates', world => { seedCreatedScope(world, []) }],
  ['that delegates an issue and those it creates', 'Coordinator', 'Delegating  #1006 · issues it creates', world => { seedCreatedScope(world, [1006]) }],
  ['whose scope cannot be read', 'Coordinator · fault', 'Delegating  unreadable', world => { world.files.set(scopeFile('sid'), '{') }],
]

const faultCases: FaultCase[] = [
  { line: 'Records     write failed', name: 'a layer record that cannot be written', options: { renameFails: target => target === `${records}/dhost/sid.json` }, raise: startSession },
  { line: 'Mail        unreadable', name: 'a spawn bucket that cannot be listed', options: { listFails: directory => directory === `${records}/spawn` }, raise: startAndTick },
  { line: 'Mail        not sent', name: 'a handoff text that cannot be sent', options: { session: { ...unitSession, ...buildOwedFailure('disk full') } }, raise: async ($, world) => {
    world.files.set(`${records}/notices/handoff-feat.json`, '{')
    await startSession($)
  } },
  { line: 'herdr       resume report failed', name: 'a resume command the host refuses', options: { herdrReply: args => args[1] === 'report-agent-session'
    ? { exitCode: 1, stderr: '{"error":{"code":"invalid_resume_argv","message":"refused"}}' } : args[0] === 'workspace' ? '{"result":{"workspaces":[]}}' : '' }, raise: startAndTick },
  { line: 'Tools       did not register', name: 'tools that did not register', options: { beforeToolRegister: () => { throw new Error('registry closed') } }, raise: startSession },
  { line: 'Tools       no answer', name: 'a tool registration with no answer', options: { beforeToolRegister: () => new Promise<void>(() => {}) }, raise: async ($, world) => {
    const starting = startSession($)
    await world.clock.advance(registrationBoundMs)
    await starting
  } },
  { line: 'Wake        unknown', name: 'a monitor heartbeat that cannot be read', isCoordinator: true, options: { statFails: path => path === heartbeat }, raise: async ($, world) => {
    world.files.set(heartbeat, '1')
    await startAndTick($, world)
  } },
]

/**
 * Seeds the session's own scope as one that covers the issues the coordinator creates.
 * @param world - The world.
 * @param issues - The issues it names too.
 */
function seedCreatedScope(world: World, issues: number[]): void {
  world.files.set(scopeFile('sid'), JSON.stringify({ v: 1, sessionId: 'sid', issues, coversCreated: true, host: coordinatorHost }))
}

/**
 * Starts the session and lets its first tick run.
 * @param $ - The engine.
 * @param world - The world.
 */
async function startAndTick($: Engine, world: World): Promise<void> {
  await startSession($)
  await advanceTicks(world, 1)
}

/**
 * Builds the session of issue 1's unit, spawned and delegated by coordinator `coord`, inside the unit host, over the core's own pane.
 * @param on - The test's hook registration.
 * @param options - World options laid over the unit's.
 * @returns The world.
 */
function arrangeUnit(on: On, options: Options = {}): World {
  const world = createWorld(on, { branch: 'feat' }, { session: unitSession, herdrEnv: inside, ...options })
  seedDelegation(world, 'coord', [1])
  installCorePane(on, world)
  return world
}

/**
 * Builds a coordinator session with no scope, inside the unit host, over the core's own pane.
 * @param on - The test's hook registration.
 * @param options - World options laid over the coordinator's.
 * @returns The world.
 */
function arrangeCoordinator(on: On, options: Options = {}): World {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, herdrEnv: inside, ...options })
  installCorePane(on, world)
  return world
}

/**
 * Gives a coordinator a scope over issue 12 older than a tick, so a monitor with no heartbeat counts as off at the next one.
 * @param world - The world.
 */
function seedOldScope(world: World): void {
  world.files.set(scopeFile('sid'), buildScope('sid', [12]))
  world.modified.set(scopeFile('sid'), world.clock.now() - 2 * tickMs)
}

for (const [name, word, line, seed] of unitCases) {
  // group: What a delegated unit shows
  // contract: from its start a delegated unit's sidebar row says `delegated`, or `fault` when its coordinator is gone or of unknown liveness or its delegation cannot be read, and the first line of its Flow pane says which
  test(`a delegated unit says ${word} when ${name}`, async ($, on) => {
    const world = arrangeUnit(on)
    seed(world)
    await startSession($)
    expect(listWords(world).at(-1)).toBe(word)
    expect((await readSection($))[0]).toBe(line)
  })
}

for (const [name, word, line, seed] of coordinatorCases) {
  // group: What a coordinator shows
  // contract: from its start a coordinator's sidebar row says `Coordinator`, or `Coordinator · fault` when its scope cannot be read, and its Flow pane says what it delegates, or that it cannot be read
  test(`a coordinator ${name} says ${word}`, async ($, on) => {
    const world = arrangeCoordinator(on)
    seed(world)
    await startSession($)
    expect(listWords(world).at(-1)).toBe(word)
    expect(await readSection($)).toEqual([line])
  })
}

// contract: the word goes to the session's own row under the layer's source, apart from the core's tokens, and holds for 150 seconds
test('the word is reported under the layer\'s source and holds for 150 seconds', async ($, on) => {
  const world = arrangeUnit(on)
  await startSession($)
  expect(world.herdrCalls.map(call => call.argv)).toContainEqual(['herdr', 'pane', 'report-metadata', inside.HERDR_PANE_ID, '--source', 'working-agreement-delegation', '--ttl-ms', '150000',
    '--token', 'flow_delegation=delegated'])
})

// contract: a coordinator just started shows `Coordinator` before any prompt and at the next tick, although the row that says no resume command is reported yet stands in /flow report, and its Flow pane is opened once
test('a coordinator just started shows Coordinator, whatever informative row it holds', async ($, on) => {
  const world = arrangeCoordinator(on)
  await startAndTick($, world)
  expect(await readFlowReport($)).toContain('no resume command is reported')
  expect([...new Set(listWords(world))]).toEqual(['Coordinator'])
  expect(await readSection($)).toEqual(['Delegating  none'])
  expect(world.opened).toHaveLength(1)
})

// contract: a fault that starts with no prompt typed shows on both surfaces within one tick, and its end brings the first word back within one more
test('a fault with no prompt typed shows within one tick, and its end brings the first word back', async ($, on) => {
  const world = arrangeCoordinator(on)
  seedOldScope(world)
  await startSession($)
  expect(listWords(world).at(-1)).toBe('Coordinator')
  await advanceTicks(world, 1)
  expect(listWords(world).at(-1)).toBe('Coordinator · fault')
  expect(await readSection($)).toEqual(['Delegating  #12', 'Wake        off'])
  world.files.set(heartbeat, '1')
  await advanceTicks(world, 1)
  expect(listWords(world).at(-1)).toBe('Coordinator')
  expect(await readSection($)).toEqual(['Delegating  #12'])
})

for (const { line, name, isCoordinator, options, raise } of faultCases) {
  // group: What each fault shows
  // contract: a fault the layer holds is one line of the section, its key and its short state, and makes the sidebar's word a fault
  test(`${name} shows ${line.replace(/ {2,}/, ' ')}`, async ($, on) => {
    const world = isCoordinator ? arrangeCoordinator(on, options) : arrangeUnit(on, options)
    if (isCoordinator) seedOldScope(world)
    await raise($, world)
    expect(await readSection($)).toEqual([isCoordinator ? 'Delegating  #12' : 'Delegation  on', line])
    expect(listWords(world).at(-1)).toBe(isCoordinator ? 'Coordinator · fault' : 'fault')
  })
}

// contract: several faults of one key and state, as one per damaged mail file, are one line of the section, while /flow report lists each
test('two damaged mail files are one line of the section and two rows of the report', async ($, on) => {
  const world = arrangeUnit(on)
  for (const name of ['a1', 'b1']) world.files.set(`${mailBox(1)}/new/${name}.1.json`, '{"v":3}')
  await enterOwnPrompt($, 'go on')
  await world.clock.settle()
  expect(await readSection($)).toEqual(['Delegation  on', 'Mail        unreadable'])
  expect((await readFlowReport($) ?? '').split('\n').filter(line => line.startsWith('Mail '))).toHaveLength(2)
})

// contract: a role record that cannot be read shows `Role unknown` on the sidebar and one line in the pane, with no line for a fault the layer holds beside it
test('a role that cannot be read shows Role unknown and stands alone', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, herdrEnv: inside, beforeToolRegister: () => { throw new Error('registry closed') } })
  installCorePane(on, world)
  world.files.set(coordinatorFile('sid'), 'not json')
  await startSession($)
  expect(await readFlowReport($)).toContain('did not register')
  expect(listWords(world).at(-1)).toBe('Role unknown')
  expect(await readSection($)).toEqual(['Flow        role unknown'])
})

for (const [name, arrange, word, end] of [
  ['the end of the delegation', arrangeUnit, 'delegated', (world: World): void => { world.files.delete(scopeFile('coord')) }],
  ['a copy that stops being live', arrangeCoordinator, 'Coordinator', (world: World): void => { placeMarker(world, listNotLive().find(each => each.names === 'fenced')!.content) }],
] as const) {
  // group: What clears both surfaces
  // contract: once a session has no part in delegation, or its copy is not live, the next tick clears the word and the section, and the ticks after it report nothing
  test(`${name} clears the word and the section at the next tick, once`, async ($, on) => {
    const world = arrange(on)
    await startSession($)
    end(world)
    await advanceTicks(world, 2)
    expect(listWords(world)).toEqual([word, ''])
    expect(await readSection($)).toEqual([])
  })
}

// contract: a session spawn started shows no word and no section before it declares its flow, and both at the first prompt after its declaration, the section above the core's own rows
test('a spawned session shows nothing until the first prompt after its declaration', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, herdrEnv: inside })
  seedDelegation(world, 'coord', [3])
  installCorePane(on, world)
  await startAndTick($, world)
  // why: the start cleared what an ended session may have left on the row, which is no word.
  expect(listWords(world)).toEqual([''])
  expect(await readSection($)).toEqual([])
  await declareFlow($, 'fix', [3])
  await enterOwnPrompt($, 'go on')
  await world.clock.settle()
  expect(listWords(world)).toEqual(['', 'delegated'])
  const [first, ...core] = await readSection($)
  expect(first).toBe('Delegation  on')
  expect(core).toContainEqual(expect.stringMatching(/^Branch /))
})

// contract: the first start of an interactive session's process clears its sidebar row once, since a session that ended there may have left its word; rows a replaced load writes after this one cleared its section are cleared at the next tick
test('a start clears a word an ended session left, and a tick rows a replaced load wrote late', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, herdrEnv: inside })
  const harness = createModuleHarness(world)
  await newProcess(harness)
  expect(listWords(world)).toEqual([''])
  const port = createTestPort(world)
  await port.writeSection([{ key: 'Delegation', severity: 'info', mark: null, state: 'on', issues: [] }])
  await harness.ticks[1]?.()
  await world.clock.settle()
  expect(listWords(world)).toEqual(['', ''])
  expect(await port.readSection()).toBeNull()
})

// contract: a start with nobody at the prompt, as a `claude -p` run makes from the pane of a coordinator or a unit, reports no word, nor do its ticks, so the word of the session that holds the row stays
test('a start with nobody at the prompt leaves the word on its row alone', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, herdrEnv: inside })
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  await advanceTicks(world, 1)
  expect(listWords(world)).toEqual([])
})

for (const [silence, plugin, silenceCore] of [['withheld', withheldCore, async (): Promise<void> => {}], ['silent', coreFault, ($: Engine): Promise<void> => failCore($, 'failed')]] as const) {
  for (const [name, session, word, lines] of [
    ['a coordinator', coordinator, 'Coordinator · fault', ['Delegating  none', 'Flow        unreadable']],
    ['any other session', noFlow, 'Role unknown', ['Flow        role unknown']],
  ] as const) {
    // group: A core that gives no answer
    // contract: with the core's noun withheld, or op 1 giving no answer, a coordinator shows a fault with `Flow  unreadable` and any other session an unknown role, never a session with no part in delegation
    test(`with the core ${silence}, ${name} shows ${word}`, { plugins: [plugin] }, async ($, on) => {
      const world = createWorld(on, { branch: 'main' }, { session, herdrEnv: inside })
      installCorePane(on, world)
      await silenceCore($)
      await startSession($)
      expect(listWords(world).at(-1)).toBe(word)
      expect(await readSection($)).toEqual([...lines])
    })
  }
}

// contract: compositions that overlap leave both surfaces with the value of the one asked last: one still reading its units when the role ends never brings the word or the section back
test('two overlapping compositions leave both surfaces with the last one\'s value', async ($, on) => {
  const hold = { isArmed: false, gate: createGate() }
  const world = arrangeCoordinator(on, { herdrReply: createHerdr({ workspaces: [{ id: 'w12', label: 'wa-spawn:12', path: '/wt/12', agent: { status: 'working', tokens: { flow_step: '▸ Code' } } }] }),
    beforeRun: argv => hold.isArmed && argv.join(' ') === 'herdr agent list' ? hold.gate.promise : undefined })
  world.files.set(scopeFile('sid'), buildScope('sid', [12]))
  markSpawned(world, [12], 'unit-12', () => '/wt/12')
  await startSession($)
  expect(await readSection($)).toEqual(['Delegating  #12', '#12         ▸ Code'])
  hold.isArmed = true
  await enterOwnPrompt($, 'go on')
  await world.clock.settle()
  for (const path of [coordinatorFile('sid'), scopeFile('sid')]) world.files.delete(path)
  await enterOwnPrompt($, 'go on')
  await world.clock.settle()
  hold.gate.open()
  await world.clock.settle()
  expect(listWords(world).at(-1)).toBe('')
  expect(await readSection($)).toEqual([])
})

// contract: a clearing the unit host refuses still clears the section, and is reported again at the next tick, so no word outlives the delegation
test('a clearing the host refuses is reported again at the next tick', async ($, on) => {
  const fault = { isOn: false }
  const world = arrangeUnit(on, { failRun: argv => fault.isOn && argv.includes('flow_delegation=') ? { exitCode: 1, stderr: 'no server' } : undefined })
  await startSession($)
  world.files.delete(scopeFile('coord'))
  fault.isOn = true
  await advanceTicks(world, 1)
  expect(await readSection($)).toEqual([])
  fault.isOn = false
  await advanceTicks(world, 2)
  expect(listWords(world)).toEqual(['delegated', '', ''])
})

// contract: a /flow subcommand of the layer answers although an earlier display still waits for the unit host, so it never answers that it did not finish
test('/flow report answers while an earlier display waits for the unit host', async ($, on) => {
  const hold = { isArmed: false, gate: createGate() }
  const world = arrangeUnit(on, { beforeRun: argv => hold.isArmed && argv.some(arg => arg.startsWith('flow_delegation=')) ? hold.gate.promise : undefined })
  await startSession($)
  hold.isArmed = true
  await enterOwnPrompt($, 'go on')
  await world.clock.settle()
  // why: the prompt's report has reached the unit host and waits there, so the display asked next has to wait behind it.
  expect(listWords(world)).toEqual(['delegated', 'delegated'])
  const answer = { text: '' }
  // why: never awaited, so an answer the display holds back fails the assertion, not the test's timeout.
  void readFlowReport($).then(text => { answer.text = text ?? '' })
  await world.clock.settle()
  expect(answer.text).toContain('Delegation')
  hold.gate.open()
  await world.clock.settle()
})

// contract: a display shows what holds when its turn comes, never the boundary its moment began with: a copy that stops being live while a tick works is cleared by that tick
test('a copy that stops being live while a tick works is cleared by that tick', async ($, on) => {
  const flip = { isArmed: false }
  const world: World = arrangeCoordinator(on, { beforeRun: argv => {
    if (flip.isArmed && argv.join(' ') === 'herdr workspace list') placeMarker(world, listNotLive().find(each => each.names === 'fenced')!.content)
  } })
  world.files.set(scopeFile('sid'), buildScope('sid', [12]))
  await startSession($)
  expect(listWords(world)).toEqual(['Coordinator'])
  flip.isArmed = true
  await advanceTicks(world, 1)
  expect(listWords(world)).toEqual(['Coordinator', ''])
  expect(await readSection($)).toEqual([])
})

// contract: a display that waited behind another shows what holds when its turn comes: a copy that stopped being live meanwhile is cleared
test('a display that waits behind another reads the boundary at its turn', async ($, on) => {
  const hold = { isArmed: false, gate: createGate() }
  const world = arrangeCoordinator(on, { beforeRun: argv => hold.isArmed && argv.some(arg => arg.startsWith('flow_delegation=')) ? hold.gate.promise : undefined })
  await startSession($)
  hold.isArmed = true
  for (const text of ['go on', 'go on again']) {
    await enterOwnPrompt($, text)
    await world.clock.settle()
  }
  placeMarker(world, listNotLive().find(each => each.names === 'fenced')!.content)
  hold.gate.open()
  await world.clock.settle()
  expect(listWords(world)).toEqual(['Coordinator', 'Coordinator', ''])
})
