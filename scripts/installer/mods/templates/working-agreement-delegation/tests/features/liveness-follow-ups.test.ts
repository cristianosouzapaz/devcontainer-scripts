import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { reportStalledUnits } from '../../hooks/core/liveness'
import { pruneLayerRecords } from '../../hooks/core/delegation-pruning'
import { tickMs } from '../../hooks/core/timing'
import { createEmptySession } from '../../hooks/domain/records'
import { renewModuleState } from '../../hooks/lib/module-state'
import { coordinator } from '../support/builders'
import { permissionPrompt, unknownDialog, wrappedPermissionPrompt } from '../support/dialog-screens'
import { failRootRead, inside } from '../support/helpers'
import { createHerdr } from '../support/herdr'
import type { HerdrAgent, HerdrHost } from '../support/herdr'
import { test } from '../support/kit'
import { mailBox, unitAt, unitSession } from '../support/mail'
import { buildScope, buildStat, coordinatorHost, createTestPort, createWorld, markSpawned, records, root, scopeFile, seedHostRecord } from '../support/world'
import type { Options, World } from '../support/world'

/** A coordinator world delegating issue 12 to a running unit, and the unit's agent and screen as herdr shows them. */
interface FollowUpWorld { world: World; agent: HerdrAgent; herdr: HerdrHost }

/** A fault a test turns on and off while the world runs. */
interface Fault { isOn: boolean }

const unitProcess = { pid: 300, pidStart: '8000' }
const minuteMs = 60000
// why: the world has no Verify config, so the 30-minute default gives max(2 × 30, 10) + 5 minutes.
const turnLimitMs = 65 * minuteMs
const stallFile = `${records}/stalls/12.json`
const transcript = `/claude/projects/-wt-12/${unitSession}.jsonl`
const subagentTranscript = `/claude/projects/-wt-12/${unitSession}/subagents/agent-a1.jsonl`

/**
 * Builds a coordinator world, session sid, that delegates issue 12 to the unit session spawn started for it, working in its herdr workspace
 * with a fresh transcript; the mod's memory starts empty, as a new process's does.
 * @param on - The test's hook registration.
 * @param options - Options added to the world's.
 * @returns The world, still in the coordinator's session, and the unit's agent.
 */
function arrange(on: Parameters<typeof createWorld>[0], options: Options = {}): FollowUpWorld {
  renewModuleState()
  const agent: HerdrAgent = { status: 'working', name: 'issue-12' }
  const herdr: HerdrHost = { workspaces: [{ id: 'w1', label: 'wa-spawn:12', path: '/wt/12', agent }], screen: '' }
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, herdrEnv: { ...inside, CLAUDE_CONFIG_DIR: '/claude' }, herdrReply: createHerdr(herdr), ...options })
  world.files.set(scopeFile('sid'), buildScope('sid', [12]))
  markSpawned(world, [12], unitSession, () => '/wt/12')
  world.seedChat(unitSession, createEmptySession(unitSession))
  seedHostRecord(world, unitSession, JSON.stringify({ ...coordinatorHost, ...unitProcess }))
  world.files.set(`/proc/${unitProcess.pid}/stat`, buildStat(unitProcess.pid, unitProcess.pidStart))
  age(world, transcript, 0)
  return { world, agent, herdr }
}

/**
 * Writes a file as last changed some time ago.
 * @param world - The world.
 * @param path - The file.
 * @param ageMs - How long ago it last changed.
 */
function age(world: World, path: string, ageMs: number): void {
  world.files.set(path, '{}\n')
  world.modified.set(path, world.clock.now() - ageMs)
}

/**
 * Starts the coordinator's session, which opens its mailboxes and registers its tick.
 * @param $ - The engine.
 * @returns Once started.
 */
const startCoordinator = async ($: Engine): Promise<void> => { await $.session.start({ cwd: root, surface: null, isInteractive: false }) }

/**
 * Moves the clock a tick on and runs one stall check per tick, as the coordinator named by the world's chat.
 * @param world - The world.
 * @param ticks - How many.
 * @returns Once they ran.
 */
async function tick(world: World, ticks = 1): Promise<void> {
  if (ticks === 0) return
  await world.clock.advance(tickMs)
  await reportStalledUnits(createTestPort(world))
  await tick(world, ticks - 1)
}

/**
 * Reads the bodies of the mod's messages in a coordinator's own mailbox.
 * @param world - The world.
 * @param session - The coordinator's session.
 * @returns The bodies.
 */
const reports = (world: World, session = 'sid'): string[] =>
  [...world.files.entries()].filter(([path]) => path.startsWith(`${mailBox(`coordinator-${session}`)}/new/`) || path.startsWith(`${mailBox(`coordinator-${session}`)}/cur/`))
    .map(([, text]) => JSON.parse(text) as { body: string; author: string }).filter(message => message.author === 'mod').map(message => message.body)

for (const [name, rows] of [['the #860 permission prompt', permissionPrompt], ['a permission prompt whose title wraps', wrappedPermissionPrompt]] as const) {
  // contract: a unit that makes no progress while its pane shows the permission prompt gets exactly one coordinator report naming permission-prompt and that whoever is at the pane answers it
  test(`a unit making no progress on ${name} gets one coordinator report naming it`, async ($, on) => {
    const { world, agent, herdr } = arrange(on)
    await startCoordinator($)
    agent.status = 'blocked'
    herdr.screen = rows.join('\n')
    age(world, transcript, turnLimitMs + tickMs)
    await tick(world, 4)
    expect(reports(world)).toEqual([expect.stringContaining('(permission-prompt), which whoever is at the pane answers.')])
  })
}

// group: An unknown dialog
// contract: the live permission prompt quoted in the scrollback above a dialog the catalogue does not know is no permission prompt: the report shows the unknown dialog's visible screen
test('a permission prompt quoted in the scrollback above an unknown dialog leaves it an unknown dialog in the report', async ($, on) => {
  const { world, agent, herdr } = arrange(on)
  await startCoordinator($)
  agent.status = 'blocked'
  herdr.screen = [...permissionPrompt, ...unknownDialog].join('\n')
  age(world, transcript, turnLimitMs + tickMs)
  await tick(world, 3)
  expect(reports(world)).toEqual([expect.stringContaining('its pane shows a dialog the mod does not know, which whoever is at the pane answers. Its visible screen:')])
  expect(reports(world).join('\n')).not.toContain('permission-prompt')
})

// contract: the live permission prompt quoted above a dialog the catalogue does not know that has its own Esc to cancel footer and cursor is no permission prompt, since the active cursor is not its Yes: the report shows the unknown dialog's visible screen
test('a permission prompt quoted above an unknown dialog with its own footer and cursor leaves it an unknown dialog in the report', async ($, on) => {
  const { world, agent, herdr } = arrange(on)
  await startCoordinator($)
  agent.status = 'blocked'
  herdr.screen = [...permissionPrompt, ...unknownDialog, '', '   Esc to cancel'].join('\n')
  age(world, transcript, turnLimitMs + tickMs)
  await tick(world, 3)
  expect(reports(world)).toEqual([expect.stringContaining('its pane shows a dialog the mod does not know, which whoever is at the pane answers. Its visible screen:')])
  expect(reports(world).join('\n')).not.toContain('permission-prompt')
})

// group: The activity clock
// contract: with herdr showing the unit working, a main transcript older than the turn bound and a subagent transcript within it give no report
test('a working unit whose subagent writes within the bound is not reported as a silent turn', async (_$, on) => {
  const { world } = arrange(on)
  age(world, transcript, turnLimitMs + tickMs)
  age(world, subagentTranscript, minuteMs)
  await tick(world, 2)
  expect(reports(world)).toEqual([])
})

// contract: with both the main and the subagent transcript older than the bound, one silent-turn report
test('a working unit whose transcripts are all older than the bound is reported once as a silent turn', async (_$, on) => {
  const { world } = arrange(on)
  age(world, transcript, turnLimitMs + tickMs)
  age(world, subagentTranscript, turnLimitMs + tickMs)
  await tick(world, 2)
  expect(reports(world)).toEqual([expect.stringContaining('its transcript has not changed for over 65 min')])
})

/**
 * Arranges two coordinators, sid over issue 12 and sid2 over issue 13, each a live coordinator session with its own scope.
 * @param on - The test's hook registration.
 * @param fault - Whether the repository root is unreadable.
 * @returns The world.
 */
function arrangeTwo(on: Parameters<typeof createWorld>[0], fault: Fault): World {
  const { world } = arrange(on, { failRun: argv => fault.isOn ? failRootRead(argv) : undefined })
  world.seedChat('sid2', { ...createEmptySession('sid2'), role: 'coordinator' } as never)
  world.files.set(scopeFile('sid2'), buildScope('sid2', [13]))
  return world
}

/**
 * Runs one stall check as each coordinator.
 * @param world - The world.
 * @returns Once both ran.
 */
async function tickBoth(world: World): Promise<void> {
  await world.clock.advance(tickMs)
  for (const session of ['sid', 'sid2']) {
    world.chat.id = session
    await reportStalledUnits(createTestPort(world))
  }
  world.chat.id = 'sid'
}

// contract: two coordinators with disjoint scopes and an unreadable root each get exactly one pause inform and, once the root reads again, exactly one resume inform
test('two coordinators each get one pause and one resume', async (_$, on) => {
  const fault: Fault = { isOn: true }
  const world = arrangeTwo(on, fault)
  await tickBoth(world)
  await tickBoth(world)
  expect([reports(world, 'sid'), reports(world, 'sid2')].map(told => told.filter(body => body.startsWith('stall watchdog paused')).length)).toEqual([1, 1])
  fault.isOn = false
  await tickBoth(world)
  await tickBoth(world)
  expect([reports(world, 'sid'), reports(world, 'sid2')].map(told => told.filter(body => body.startsWith('stall watchdog resumed')).length)).toEqual([1, 1])
})

// contract: a pause whose record cannot be written is not told, so a root that reads again at the next tick leaves no pause without its resume
test('a pause whose record write fails is never told without its resume', async (_$, on) => {
  const fault: Fault = { isOn: true }
  const { world } = arrange(on, { failRun: argv => fault.isOn ? failRootRead(argv) : undefined, writeFails: path => fault.isOn && path.includes('/stalls/') ? 'disk full' : undefined })
  await tick(world)
  fault.isOn = false
  await tick(world, 2)
  const told = reports(world)
  expect(told.filter(body => body.startsWith('stall watchdog paused')).length).toBe(told.filter(body => body.startsWith('stall watchdog resumed')).length)
})

// contract: a pause told and a resume told stay one each when the pause record's removal fails: the resume is sent again under its id, which is delivered once
test('a resume whose pause record removal fails is told once', async (_$, on) => {
  const fault: Fault = { isOn: true }
  const removal: Fault = { isOn: false }
  const { world } = arrange(on, { failRun: argv => fault.isOn ? failRootRead(argv) : removal.isOn && argv[0] === 'rm' && argv.some(arg => arg.endsWith('/stalls/paused-sid.json')) ? { exitCode: 1, stderr: 'rm: busy' } : undefined })
  await tick(world)
  fault.isOn = false
  removal.isOn = true
  await tick(world, 2)
  removal.isOn = false
  await tick(world, 2)
  expect(reports(world).filter(body => body.startsWith('stall watchdog resumed'))).toHaveLength(1)
  expect(world.files.has(`${records}/stalls/paused-sid.json`)).toBe(false)
})

// contract: one coordinator's resume removes only its own pause record and leaves the other's in place
test('one coordinator\'s resume leaves the other\'s pause record in place', async (_$, on) => {
  const fault: Fault = { isOn: true }
  const world = arrangeTwo(on, fault)
  await tickBoth(world)
  fault.isOn = false
  await tick(world)
  expect([world.files.has(`${records}/stalls/paused-sid.json`), world.files.has(`${records}/stalls/paused-sid2.json`)]).toEqual([false, true])
})

// contract: a reload of a paused coordinator sends no second pause, and its resume still arrives
test('a reloaded paused coordinator sends no second pause, and its resume arrives', async (_$, on) => {
  const fault: Fault = { isOn: true }
  const { world } = arrange(on, { failRun: argv => fault.isOn ? failRootRead(argv) : undefined })
  await tick(world, 2)
  renewModuleState()
  await tick(world, 2)
  fault.isOn = false
  await tick(world, 2)
  const told = reports(world)
  expect(told.filter(body => body.startsWith('stall watchdog paused'))).toHaveLength(1)
  expect(told.filter(body => body.startsWith('stall watchdog resumed'))).toHaveLength(1)
})

for (const [name, options, seed, isKept] of [
  ['absent', {}, (world: World) => { world.files.delete(scopeFile('other')) }, false],
  ['present', {}, () => undefined, true],
  ['unreadable', { statFails: (path: string) => path === scopeFile('other'), listFails: (path: string) => path === `${records}/delegation` }, () => undefined, true],
] as const) {
  // contract: a pause record is pruned once its coordinator's scope record is absent, and kept while it is present or its read fails
  test(`a pause record whose coordinator's scope record is ${name} is ${isKept ? 'kept' : 'pruned'}`, async (_$, on) => {
    const { world } = arrange(on, options)
    const pause = `${records}/stalls/paused-other.json`
    world.files.set(scopeFile('other'), buildScope('other', [14]))
    world.files.set(pause, '{"v":1}')
    seed(world)
    await pruneLayerRecords(createTestPort(world))
    expect(world.files.has(pause)).toBe(isKept)
  })
}

for (const clause of ['tools', 'uncertain', 'blocked']) {
  // contract: a stall record naming a clause no stall has parses as no record, so its episode is reported again
  test(`a stall record naming ${clause} parses as no record, so the stall is reported`, async (_$, on) => {
    const { world } = arrange(on)
    age(world, transcript, turnLimitMs + tickMs)
    world.files.set(stallFile, JSON.stringify({ v: 1, session: unitSession, stall: clause, key: `${unitSession}:${clause}:` }))
    await tick(world, 2)
    expect(reports(world)).toEqual([expect.stringContaining('#12 makes no progress: its host shows it working')])
  })
}

// contract: a message whose listed time is not finite still gives the unread report with its age unknown
test('an unread message whose listed time is not finite is reported with its age unknown', async (_$, on) => {
  const { world, agent } = arrange(on)
  agent.status = 'idle'
  const file = `${mailBox(12)}/new/m1.1.json`
  world.files.set(file, JSON.stringify({ v: 2, id: 'm1', kind: 'assign', from: 'coordinator-sid', to: unitAt(12), issue: 12, in_reply_to: '', seq: 1,
    created_at: new Date(world.clock.now()).toISOString(), expects: '', attempt: 1, body: 'work on it', refs: [], author: 'agent', options: [] }))
  world.modified.set(file, Number.NaN)
  await tick(world)
  expect(reports(world)).toEqual([expect.stringContaining('mail unread whose age is unknown')])
})

// contract: the host showing no session in the unit's workspace gives exactly one cannot-tell report naming it
test('the host showing no session in the workspace gives one cannot-tell report naming it', async (_$, on) => {
  const { world, herdr } = arrange(on)
  delete herdr.workspaces[0]!.agent
  await tick(world, 3)
  expect(reports(world)).toEqual([expect.stringContaining('the host shows no session of the unit')])
})

// contract: an unreadable /proc/<pid>/stat, the file present, gives exactly one cannot-tell report naming that file
test('an unreadable process stat gives one cannot-tell report naming it', async (_$, on) => {
  const { world } = arrange(on, { failRead: path => path === `/proc/${unitProcess.pid}/stat` })
  await tick(world, 3)
  expect(reports(world)).toEqual([expect.stringContaining(`/proc/${unitProcess.pid}/stat`)])
  expect(reports(world)[0]).toContain('The mod cannot tell whether #12 is live, idle or stalled')
})
