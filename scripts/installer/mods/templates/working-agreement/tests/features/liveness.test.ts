import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { reportStalledUnits } from '../../hooks/core/liveness'
import { handleToolCall } from '../../hooks/handlers/tool-call'
import { handleTurnStart } from '../../hooks/handlers/turn'
import { sessionMemory } from '../../hooks/core/session-memory'
import { tickMs } from '../../hooks/core/timing'
import { createEmptySession } from '../../hooks/domain/records'
import { coordinator } from '../support/builders'
import { dialogScreens, dockScreen, noDialog, unknownDialog } from '../support/dialog-screens'
import { callModTool, failRootRead, holdSpawnLock, inside, releaseSpawnLock, rootUnreadable } from '../support/helpers'
import { createHerdr } from '../support/herdr'
import type { HerdrAgent, HerdrHost } from '../support/herdr'
import { test } from '../support/kit'
import { mailBox, unitSession, unitAt } from '../support/mail'
import { createModuleHarness, newProcess, reloadModule } from '../support/reload'
import { buildScope, buildStat, coordinatorHost, createTestPort, createWorld, markSpawned, records, root, scopeFile } from '../support/world'
import type { Options, World } from '../support/world'

/**
 * The unit's host as herdr shows it: the fake herdr holding its spawn workspace, the agent in that workspace's pane, whether a close
 * ends once the next listing is answered, and whether herdr's agent waits fail.
 */
interface FakeHost { herdr: HerdrHost; agent: HerdrAgent; isClosing: boolean; isDown: boolean }

/** A coordinator world delegating issue 12 to a running unit, and the unit's host as herdr shows it. */
interface LivenessWorld { world: World; host: FakeHost }

/** A fault a test turns on and off while the world runs. */
interface Fault { isOn: boolean }

const unitProcess = { pid: 300, pidStart: '8000' }
const minuteMs = 60000
// why: the world has no Verify config, so the 30-minute default gives max(2 × 30, 10) + 5 minutes.
const turnLimitMs = 65 * minuteMs
/** The stall record of issue 12. */
const stallFile = `${records}/stalls/12.json`
/** The unit's transcript, under the project its checkout /wt/12 names. */
const transcript = `/claude/projects/-wt-12/${unitSession}.jsonl`
/** The coordinator's own mailbox, where every stall report goes. */
const coordinatorBox = mailBox('coordinator-sid')

/** The record of a watchdog pause, present from its report until the watchdog resumes. */
const pauseFile = `${records}/stalls/paused-sid.json`

/**
 * Builds a coordinator world, session sid, that delegates issue 12 to the unit session spawn started for it, running in a herdr workspace,
 * working with a fresh transcript.
 * @param on - The test's hook registration.
 * @param options - Options added to the world's, such as a fault.
 * @returns The world, still in the coordinator's session, and the unit's fake host.
 */
function arrange(on: Parameters<typeof createWorld>[0], options: Options = {}): LivenessWorld {
  const agent: HerdrAgent = { status: 'working', name: 'issue-12' }
  const herdr: HerdrHost = { workspaces: [{ id: 'w1', label: 'wa-spawn:12', path: '/wt/12', agent }], screen: '' }
  const host: FakeHost = { herdr, agent, isClosing: false, isDown: false }
  const server = createHerdr(herdr)
  const closing: { world?: World } = {}
  const herdrReply: Options['herdrReply'] = args => {
    if (host.isDown && args[0] === 'agent' && args[1] === 'wait') return { exitCode: 1, stderr: 'no server' }
    const reply = server(args)
    if (!host.isClosing || args[0] !== 'workspace' || args[1] !== 'list') return reply
    herdr.workspaces.splice(0)
    // why: every real close runs under the spawn lock's hold, which replaces the lifecycle token first.
    closing.world?.files.set(`${records}/locks/spawn.token`, JSON.stringify({ v: 1, token: crypto.randomUUID() }))
    return reply
  }
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, herdrEnv: { ...inside, CLAUDE_CONFIG_DIR: '/claude' }, herdrReply, ...options })
  world.files.set(scopeFile('sid'), buildScope('sid', [12]))
  markSpawned(world, [12], unitSession)
  world.seedChat(unitSession, createEmptySession(unitSession))
  world.files.set(`${records}/host/${unitSession}.json`, JSON.stringify({ ...coordinatorHost, ...unitProcess }))
  world.files.set(`/proc/${unitProcess.pid}/stat`, buildStat(unitProcess.pid, unitProcess.pidStart))
  seedTranscript(world, 0)
  closing.world = world
  return { world, host }
}

/**
 * Writes the unit's transcript as last changed some time ago, as its tool calls and turn events leave it.
 * @param world - The world.
 * @param ageMs - How long ago it last changed.
 */
function seedTranscript(world: World, ageMs: number): void {
  world.files.set(transcript, '{}\n')
  world.modified.set(transcript, world.clock.now() - ageMs)
}

/**
 * Leaves a message from the coordinator unread in the unit's mailbox, its file delivered there some time ago.
 * @param world - The world.
 * @param ageMs - How long ago its file reached new/.
 * @param id - The message's id.
 * @param sentAgoMs - How long ago it was first sent, which a retry keeps; the delivery by default.
 */
function seedUnreadMail(world: World, ageMs: number, id = 'm1', sentAgoMs = ageMs): void {
  const file = `${mailBox(12)}/new/${id}.1.json`
  world.files.set(file, JSON.stringify({ v: 2, id, kind: 'assign', from: 'coordinator-sid', to: unitAt(12), issue: 12, in_reply_to: '', seq: 1,
    created_at: new Date(world.clock.now() - sentAgoMs).toISOString(), expects: '', attempt: 1, body: 'work on it', refs: [], author: 'agent', options: [] }))
  world.modified.set(file, world.clock.now() - ageMs)
}

/**
 * Runs ticks of the coordinator after a restart: this test's own instance of the mod's modules stands for the new process, its memory
 * emptied as a new process starts, so it knows of earlier reports only through the records. The engine's clock is not moved, so the
 * coordinator before the restart sends nothing more.
 * @param world - The world.
 * @param ticks - How many ticks run.
 * @returns Once they ran.
 */
async function tickAfterRestart(world: World, ticks: number): Promise<void> {
  sessionMemory.stallReports.clear()
  sessionMemory.blockedUnits.clear()
  await tickRestarted(world, ticks)
}

/**
 * Runs ticks of the restarted coordinator without emptying its memory again.
 * @param world - The world.
 * @param ticks - How many ticks run.
 * @returns Once they ran.
 */
async function tickRestarted(world: World, ticks: number): Promise<void> {
  if (ticks === 0) return
  await reportStalledUnits(createTestPort(world))
  await tickRestarted(world, ticks - 1)
}

/**
 * Reads the bodies of the mod's messages in the coordinator's own mailbox, delivered or already read.
 * @param world - The world.
 * @returns The bodies.
 */
const reports = (world: World): string[] =>
  [...world.files.entries()].filter(([path]) => path.startsWith(`${coordinatorBox}/new/`) || path.startsWith(`${coordinatorBox}/cur/`))
    .map(([, text]) => JSON.parse(text) as { body: string; author: string }).filter(message => message.author === 'mod').map(message => message.body)

/**
 * Reads the messages delivered to the user's mailbox.
 * @param world - The world.
 * @returns Each message's kind, body and options.
 */
const userMail = (world: World): Array<{ kind: string; body: string; options: string[] }> =>
  [...world.files.entries()].filter(([path]) => path.startsWith(`${records}/mail/user/new/`)).map(([, text]) => JSON.parse(text) as { kind: string; body: string; options: string[] })

/**
 * Lists the herdr calls that read a unit's screen, send it a key or type a prompt into it.
 * @param world - The world.
 * @returns Each call's verb and its last argument.
 */
const paneCalls = (world: World): string[][] =>
  world.herdrCalls.filter(call => call.argv[1] === 'agent' && ['read', 'send-keys', 'prompt'].includes(call.argv[2] ?? '')).map(call => [call.argv[2] ?? '', call.argv.at(-1) ?? ''])

/**
 * Starts the coordinator's session, which registers its tick, then lets ticks run; a session already started only ticks.
 * @param $ - The engine.
 * @param world - The world.
 * @param ticks - How many ticks run.
 * @param isStarted - Whether the session already started.
 */
async function runTicks($: Engine, world: World, ticks: number, isStarted = false): Promise<void> {
  if (!isStarted) await $.session.start({ cwd: root, surface: null, isInteractive: false })
  if (ticks === 0) return
  await world.clock.advance(tickMs)
  await world.clock.settle()
  await runTicks($, world, ticks - 1, true)
}

/**
 * Makes the spawn lock's state unreadable while the fault is on, as the lock script exits on a lock file it cannot open.
 * @param fault - Whether the fault is on.
 * @returns The world's failing runs.
 */
const unreadableLock = (fault: Fault): Options => ({ failRun: argv => fault.isOn && argv[0] === 'perl' && argv[2] === 'list'
  ? { exitCode: 2, stderr: 'host-lock: cannot open lock: Is a directory' } : undefined })

// group: Dead units
// contract: a unit whose host process is gone is reported dead once to the coordinator's mailbox, naming the issue and that spawn resumes it, even while herdr still shows it blocked
test('a unit whose process ended is reported dead once to the coordinator, naming spawn', async ($, on) => {
  const { world, host } = arrange(on)
  host.agent.status = 'blocked'
  world.files.delete(`/proc/${unitProcess.pid}/stat`)
  await runTicks($, world, 3)
  expect(reports(world)).toEqual(['#12 is dead: its session\'s process ended; `spawn 12` resumes it.'])
  expect(userMail(world)).toEqual([])
})

// contract: a unit whose workspace its host no longer lists, as after merge_child closed it, is not watched
test('a unit whose workspace is closed is not reported', async ($, on) => {
  const { world, host } = arrange(on)
  host.herdr.workspaces.splice(0)
  world.files.delete(`/proc/${unitProcess.pid}/stat`)
  await runTicks($, world, 1)
  expect(reports(world)).toEqual([])
})

// contract: a dead unit judged while the spawn lock is held is reported neither now nor lost: once the lock is released, it is reported dead once
test('a dead unit seen under a held spawn lock is reported once the lock is released', async ($, on) => {
  const { world } = arrange(on)
  world.files.delete(`/proc/${unitProcess.pid}/stat`)
  holdSpawnLock(world)
  await runTicks($, world, 2)
  expect(reports(world)).toEqual([])
  // why: an unjudged sweep keeps only its run in the stall record, under a key no report uses.
  expect(JSON.parse(world.files.get(stallFile) ?? '{}')).toMatchObject({ stall: 'cannot-tell', key: 'unjudged:12' })
  releaseSpawnLock(world)
  await runTicks($, world, 2, true)
  expect(reports(world)).toEqual(['#12 is dead: its session\'s process ended; `spawn 12` resumes it.'])
})

// contract: a dead unit whose spawn lock cannot be read is not judged, so it is neither reported dead nor dropped: it is reported dead once the lock reads
test('a dead unit whose spawn lock cannot be read is reported dead once the lock reads', async ($, on) => {
  const fault = { isOn: true }
  const { world } = arrange(on, unreadableLock(fault))
  world.files.delete(`/proc/${unitProcess.pid}/stat`)
  await runTicks($, world, 3)
  expect(reports(world)).toEqual([])
  fault.isOn = false
  await runTicks($, world, 2, true)
  expect(reports(world)).toEqual(['#12 is dead: its session\'s process ended; `spawn 12` resumes it.'])
})

// contract: a dead unit whose workspace a close removed during the sweep, under the close's lifecycle token bump, is not reported; the next sweep, with the workspace unlisted, ends its unjudged run and reports nothing
test('a dead unit whose workspace closed during the sweep is not reported', async (_$, on) => {
  const { world, host } = arrange(on)
  const turn = { v: 1, session: unitSession, stall: 'turn', key: `${unitSession}:turn:1` }
  world.files.set(stallFile, JSON.stringify(turn))
  world.files.delete(`/proc/${unitProcess.pid}/stat`)
  host.isClosing = true
  await reportStalledUnits(createTestPort(world))
  expect(reports(world)).toEqual([])
  expect(JSON.parse(world.files.get(stallFile) ?? '{}')).toMatchObject({ ...turn, unjudged: expect.anything() })
  host.isClosing = false
  await reportStalledUnits(createTestPort(world))
  expect(reports(world)).toEqual([])
  expect(JSON.parse(world.files.get(stallFile) ?? '{}')).toEqual(turn)
})

// contract: a new episode of the same clause is reported without a healthy tick between: a dead unit whose recorded process changed
test('a dead unit whose recorded process changed is reported dead again', async ($, on) => {
  const { world } = arrange(on)
  world.files.delete(`/proc/${unitProcess.pid}/stat`)
  await runTicks($, world, 1)
  world.files.set(`${records}/host/${unitSession}.json`, JSON.stringify({ ...coordinatorHost, ...unitProcess, pidStart: '9000' }))
  await runTicks($, world, 1, true)
  expect(reports(world)).toEqual(['#12 is dead: its session\'s process ended; `spawn 12` resumes it.', '#12 is dead: its session\'s process ended; `spawn 12` resumes it.'])
})

// group: Blocked units
// contract: a unit herdr reports blocked on two ticks in a row is reported stalled once, naming herdr's blocked
test('a unit herdr reports blocked is reported once', async ($, on) => {
  const { world, host } = arrange(on)
  host.agent.status = 'blocked'
  await runTicks($, world, 1)
  expect(reports(world)).toEqual([])
  await runTicks($, world, 2, true)
  expect(reports(world)).toEqual(['#12 is stalled: herdr reports it blocked; read its pane with `unit_read 12`.'])
})

// contract: a unit herdr reports blocked on a known dialog is reported naming the dialog and the dismiss_dialog call that clears it, and that call clears it
test('a unit blocked on a known dialog is reported naming it, and dismiss_dialog clears it', async ($, on) => {
  const { world, host } = arrange(on)
  host.agent.status = 'blocked'
  host.herdr.screen = dockScreen(dialogScreens['exit-background-work'] ?? [])
  await runTicks($, world, 2)
  expect(reports(world)).toEqual(['#12 is stalled: herdr reports it blocked; its pane shows the exit-with-background-work dialog (exit-background-work): '
    + '`dismiss_dialog 12 exit-background-work` clears it with Esc.'])
  expect(await callModTool($, 'dismiss_dialog', { number: 12, dialog: 'exit-background-work' })).toMatchObject({ isError: false, text: expect.stringContaining('Sent Esc to #12') })
  expect(paneCalls(world).filter(([verb]) => verb === 'send-keys')).toEqual([['send-keys', 'esc']])
})

// contract: a unit that recovers is reported again when it stalls again
test('a unit that recovers and stalls again is reported again', async ($, on) => {
  const { world, host } = arrange(on)
  host.agent.status = 'blocked'
  await runTicks($, world, 2)
  host.agent.status = 'working'
  await runTicks($, world, 1, true)
  host.agent.status = 'blocked'
  await runTicks($, world, 2, true)
  expect(reports(world)).toHaveLength(2)
})

// group: Silent turns
// contract: a unit herdr reports working whose transcript has not changed for longer than T2 is reported stalled once, naming the clause
test('a working unit whose transcript is older than T2 is reported once', async ($, on) => {
  const { world } = arrange(on)
  seedTranscript(world, turnLimitMs)
  await runTicks($, world, 2)
  expect(reports(world)).toEqual(['#12 is stalled: herdr reports it working, and its transcript has not changed for over 65 min; read its pane with `unit_read 12`.'])
})

// contract: a unit inside the longest legitimate Verify or Bash call, its transcript still for up to T2, is never reported, nor is an idle unit whose transcript is old
test('a unit inside a long Verify or Bash call, or idle with an old transcript, is not reported', async ($, on) => {
  const { world, host } = arrange(on)
  seedTranscript(world, turnLimitMs - 2 * tickMs)
  await runTicks($, world, 1)
  host.agent.status = 'idle'
  seedTranscript(world, 2 * turnLimitMs)
  await runTicks($, world, 1, true)
  expect(reports(world)).toEqual([])
})

// group: Unread mail
// contract: a live unit herdr reports idle, holding a message unread for longer than T, is reported once to the coordinator as interrupted or held, and no prompt is entered in the unit
test('an idle unit holding unread mail past T is reported interrupted or held, and not woken', async ($, on) => {
  const { world, host } = arrange(on)
  host.agent.status = 'idle'
  seedUnreadMail(world, 6 * minuteMs)
  await runTicks($, world, 2)
  expect(reports(world)).toEqual(['#12 is interrupted or held: herdr reports it idle with mail unread for over 5 min, and the mod does not wake it; read its pane with `unit_read 12`.'])
  expect(paneCalls(world).filter(([verb]) => verb !== 'read')).toEqual([])
})

// contract: unread mail younger than T is no stall, nor is mail a working unit has not reached yet
test('mail younger than T, or waiting for a working unit, is not reported', async ($, on) => {
  const { world, host } = arrange(on)
  host.agent.status = 'idle'
  seedUnreadMail(world, 2 * minuteMs)
  await runTicks($, world, 1)
  host.agent.status = 'working'
  seedUnreadMail(world, 30 * minuteMs)
  await runTicks($, world, 1, true)
  expect(reports(world)).toEqual([])
})

// contract: a retried message is aged from its redelivery, the time of its file in new/: an old send time with a fresh file is no stall
test('a retried message whose file was redelivered is not reported', async ($, on) => {
  const { world, host } = arrange(on)
  host.agent.status = 'idle'
  seedUnreadMail(world, minuteMs, 'm1', 20 * minuteMs)
  await runTicks($, world, 2)
  expect(reports(world)).toEqual([])
})

// contract: a new episode of the same clause is reported without a healthy tick between: a new oldest unread message
test('a new oldest unread message is a new mail stall, reported again', async ($, on) => {
  const { world, host } = arrange(on)
  host.agent.status = 'idle'
  seedUnreadMail(world, 6 * minuteMs)
  await runTicks($, world, 1)
  world.files.delete(`${mailBox(12)}/new/m1.1.json`)
  seedUnreadMail(world, 6 * minuteMs, 'm2')
  await runTicks($, world, 1, true)
  expect(reports(world)).toHaveLength(2)
})

// contract: a spawned unit with no process record is still judged: mail it holds unread past T while idle is a stall, and the report names the dialog its pane shows
test('a unit with no process record holding mail past T is reported, naming the dialog its pane shows', async ($, on) => {
  const { world, host } = arrange(on)
  world.files.delete(`${records}/host/${unitSession}.json`)
  host.agent.status = 'idle'
  host.herdr.screen = dockScreen(dialogScreens['settings-error'] ?? [])
  seedUnreadMail(world, 6 * minuteMs)
  await runTicks($, world, 1)
  expect(reports(world)).toEqual(['#12 is interrupted or held: herdr reports it idle with mail unread for over 5 min, and the mod does not wake it; its pane shows the Settings Error dialog '
    + '(settings-error): the mod sends it no key: the user answers it in the unit\'s pane.'])
})

// contract: a unit just spawned, with no process record yet, is not reported while its start assignment is young
test('a unit just spawned, with no process record yet, is not reported', async ($, on) => {
  const { world, host } = arrange(on)
  world.files.delete(`${records}/host/${unitSession}.json`)
  host.agent.status = 'idle'
  seedUnreadMail(world, minuteMs)
  await runTicks($, world, 2)
  expect(reports(world)).toEqual([])
})

// group: Facts that cannot be read
// contract: an unreadable herdr answer makes the unit's liveness unknown: the coordinator is told once that it cannot tell, and no report claims the unit dead or idle
test('an unreadable herdr answer is reported once as unknown, never as dead or idle', async ($, on) => {
  const { world, host } = arrange(on)
  host.isDown = true
  host.agent.status = 'idle'
  seedUnreadMail(world, 6 * minuteMs)
  await runTicks($, world, 3)
  expect(reports(world)).toEqual([expect.stringContaining('The mod cannot tell whether #12 is live, idle or stalled: #12\'s herdr workspace and session are unreadable')])
  expect(reports(world)[0]).toContain('no server')
})

// contract: an unreadable host record makes the unit's liveness unknown: the coordinator is told once that it cannot tell, and the unit is never reported dead
test('an unreadable host record is reported once as unknown, never as dead', async ($, on) => {
  const path = `${records}/host/${unitSession}.json`
  const { world } = arrange(on, { failRead: file => file === path })
  world.files.delete(`/proc/${unitProcess.pid}/stat`)
  await runTicks($, world, 3)
  expect(reports(world)).toEqual([expect.stringContaining(`The mod cannot tell whether #12 is live, idle or stalled: the host record ${path} is unreadable`)])
})

// contract: a working unit whose transcript cannot be found has its silent turn unknown: the coordinator is told once, and no silent turn is claimed
test('a working unit whose transcript cannot be read is reported once as unknown, never as a silent turn', async ($, on) => {
  const { world } = arrange(on)
  world.files.delete(transcript)
  await runTicks($, world, 3)
  expect(reports(world)).toEqual([expect.stringContaining(`The mod cannot tell whether #12 is live, idle or stalled: ${unitSession}'s transcript is unreadable`)])
})

// group: No activity record
// contract: a unit's own session, through its start, a turn, a reload of its mod mid-turn and a tool call after it, writes no activity record, and the coordinator then reports no uncertain stall for mail older than T while herdr shows the unit working
test('a unit reloaded mid-turn writes no activity record and is reported no uncertain stall', async (_$, on) => {
  const { world, host } = arrange(on)
  world.chat.id = unitSession
  const harness = createModuleHarness(world)
  await newProcess(harness)
  await handleTurnStart(harness.port, { text: 'work', turnId: 't1' } as never, (async () => ({})) as never)
  await reloadModule(harness)
  await handleToolCall(harness.port, { tool: 'Read', input: { file_path: '/repo/README.md' }, tool_use_id: 'read-1' } as never, async () => ({ result: 'read' }) as never)
  await world.clock.settle()
  // why: the harness runs the unit as a process of its own, whose stat the coordinator reads to judge it live.
  world.files.set(`/proc/${harness.pid}/stat`, buildStat(harness.pid, String(harness.pid * 10)))
  world.chat.id = 'sid'
  host.agent.status = 'working'
  seedUnreadMail(world, 6 * minuteMs)
  await tickRestarted(world, 2)
  expect([...world.files.keys()].filter(path => path.includes('/activity/'))).toEqual([])
  expect(reports(world)).toEqual([])
})

// contract: a unit whose unread mail cannot be read has its mail unknown: it is never reported as holding no mail nor told as a stall of its own, which the idle clause carries as unknown, and its stall record is kept
test('unread mail that cannot be read is never taken for no mail, and its stall record is kept', async ($, on) => {
  const directory = `${mailBox(12)}/new`
  const fault = { isOn: false }
  const { world, host } = arrange(on, { listFails: path => fault.isOn && path === directory })
  host.agent.status = 'idle'
  seedUnreadMail(world, 6 * minuteMs)
  await runTicks($, world, 1)
  expect(reports(world)).toHaveLength(1)
  fault.isOn = true
  await runTicks($, world, 3, true)
  expect(reports(world)).toEqual([expect.stringContaining('is interrupted or held')])
  expect(world.files.has(stallFile)).toBe(true)
  fault.isOn = false
  await runTicks($, world, 1, true)
  expect(reports(world)).toHaveLength(1)
})

for (const [clause, stall] of [
  ['mail', (world: World, host: FakeHost): void => { host.agent.status = 'idle'; seedUnreadMail(world, 6 * minuteMs) }],
  ['blocked', (_world: World, host: FakeHost): void => { host.agent.status = 'blocked' }],
  ['turn', (world: World): void => seedTranscript(world, turnLimitMs)],
  ['dead', (world: World): void => { world.files.delete(`/proc/${unitProcess.pid}/stat`) }],
] as const) {
  // group: Reports across a coordinator restart
  // contract: a stall still in place after a coordinator restart is not reported again
  test(`a ${clause} stall still in place after a coordinator restart is not reported again`, async ($, on) => {
    const { world, host } = arrange(on)
    stall(world, host)
    await runTicks($, world, 2)
    expect(reports(world)).toHaveLength(1)
    await tickAfterRestart(world, 3)
    expect(reports(world)).toHaveLength(1)
  })
}

// contract: a stall record that cannot be read counts as none, so the stall is reported again rather than lost
test('a corrupt stall record leads to a new report', async ($, on) => {
  const { world, host } = arrange(on)
  host.agent.status = 'blocked'
  await runTicks($, world, 2)
  world.files.set(stallFile, 'not json')
  await tickAfterRestart(world, 2)
  expect(reports(world)).toHaveLength(2)
})

/**
 * Stalls the unit on a silent turn while its pane shows a screen, and lets the coordinator report it.
 * @param $ - The engine.
 * @param world - The world.
 * @param host - The unit's fake host.
 * @param rows - The left column of the unit's screen.
 * @returns Once the report was sent.
 */
async function stallOn($: Engine, world: World, host: FakeHost, rows: string[]): Promise<void> {
  host.herdr.screen = dockScreen(rows)
  seedTranscript(world, turnLimitMs)
  await runTicks($, world, 1)
}

// group: Naming the dialog
// contract: a stalled unit's report names the catalogued dialog its pane shows and the dismiss_dialog call that clears it with Esc
test('a stall on the exit-with-background-work dialog is reported naming it', async ($, on) => {
  const { world, host } = arrange(on)
  await stallOn($, world, host, dialogScreens['exit-background-work'] ?? [])
  expect(reports(world)).toEqual(['#12 is stalled: herdr reports it working, and its transcript has not changed for over 65 min; its pane shows the exit-with-background-work dialog '
    + '(exit-background-work): `dismiss_dialog 12 exit-background-work` clears it with Esc.'])
})

// contract: a stalled unit whose visible screen herdr cannot read is still reported, its report naming no dialog
test('a stall whose screen read fails is reported with no dialog named', async ($, on) => {
  const { world } = arrange(on, { failRun: argv => argv.join(' ').startsWith('herdr agent read') && argv.includes('visible') ? { exitCode: 1, stderr: 'no pane' } : undefined })
  seedTranscript(world, turnLimitMs)
  await runTicks($, world, 1)
  expect(reports(world)).toEqual([expect.stringContaining('#12 is stalled: herdr reports it working, and its transcript has not changed for over 65 min')])
  expect(reports(world)[0]).not.toContain('its pane shows')
  expect(world.herdrCalls.some(call => call.argv.join(' ').startsWith('herdr agent read'))).toBe(true)
})

// contract: a dialog the catalogue allows no key on is named, and the report says the mod sends it none
test('a stall on the Settings Error dialog is named, with no key offered', async ($, on) => {
  const { world, host } = arrange(on)
  await stallOn($, world, host, dialogScreens['settings-error'] ?? [])
  expect(reports(world)[0]).toContain('its pane shows the Settings Error dialog (settings-error): the mod sends it no key: the user answers it in the unit\'s pane.')
})

// contract: an unknown dialog is never touched: it becomes a question to the user carrying the pane excerpt, and no key is sent
test('an unknown dialog becomes a question to the user with the excerpt, and nothing is sent', async ($, on) => {
  const { world, host } = arrange(on)
  await stallOn($, world, host, unknownDialog)
  const [question] = userMail(world)
  expect(question?.kind).toBe('question')
  expect(question?.body).toContain('its pane shows a dialog the mod does not know, so it sent no key')
  expect(question?.body).toContain('❯ 1. Red')
  expect(question?.options).toHaveLength(2)
  expect(paneCalls(world).filter(([verb]) => verb === 'send-keys')).toEqual([])
})

// contract: no detection path reads a pane: a unit that is not stalled, or dead, is never read, and a reported stall is read once, not on every tick
test('only identification after a stall report reads the pane, once per report', async ($, on) => {
  const { world, host } = arrange(on)
  host.herdr.screen = dockScreen(dialogScreens['exit-background-work'] ?? [])
  host.agent.status = 'blocked'
  await runTicks($, world, 1)
  expect(paneCalls(world)).toEqual([])
  await runTicks($, world, 3, true)
  expect(paneCalls(world)).toEqual([['read', 'visible']])
  world.files.delete(`/proc/${unitProcess.pid}/stat`)
  await runTicks($, world, 2, true)
  expect(reports(world).at(-1)).toContain('is dead')
  expect(paneCalls(world)).toEqual([['read', 'visible']])
})

// group: Clearing it with dismiss_dialog
// contract: dismiss_dialog sends Esc to a dialog a report named and the catalogue allows it on, after reading the pane again, and forgets the report
test('dismiss_dialog sends Esc to the named dialog and forgets the report', async ($, on) => {
  const { world, host } = arrange(on)
  await stallOn($, world, host, dialogScreens['exit-background-work'] ?? [])
  const outcome = await callModTool($, 'dismiss_dialog', { number: 12, dialog: 'exit-background-work' })
  expect(outcome).toMatchObject({ isError: false, text: expect.stringContaining('Sent Esc to #12') })
  expect(paneCalls(world).filter(([verb]) => verb === 'send-keys')).toEqual([['send-keys', 'esc']])
  expect((await callModTool($, 'dismiss_dialog', { number: 12, dialog: 'exit-background-work' })).isError).toBe(true)
})

for (const [name, named, args] of [
  ['the auto-mode setup dialog, even when a report named it', 'auto-mode-setup', { dialog: 'auto-mode-setup' }],
  ['any key but Esc', 'exit-background-work', { dialog: 'exit-background-work', key: 'Enter' }],
  ['a dialog no report named', 'exit-background-work', { dialog: 'settings-error' }],
] as const) {
  // contract: dismiss_dialog refuses the auto-mode setup dialog even when asked, any key but Esc, and a dialog the report did not name, and sends nothing
  test(`dismiss_dialog refuses ${name}`, async ($, on) => {
    const { world, host } = arrange(on)
    await stallOn($, world, host, dialogScreens[named] ?? [])
    expect(reports(world)[0]).toContain(`(${named})`)
    expect((await callModTool($, 'dismiss_dialog', { number: 12, ...args })).isError).toBe(true)
    expect(paneCalls(world).filter(([verb]) => verb === 'send-keys')).toEqual([])
  })
}

for (const [name, command] of [['workspace list', 'herdr workspace list'], ['screen read', 'herdr agent read']] as const) {
  // contract: dismiss_dialog whose herdr workspace list or screen read fails names that read and sends no key
  test(`dismiss_dialog whose ${name} fails names the read and sends no key`, async ($, on) => {
    const fault = { isOn: false }
    const { world, host } = arrange(on, { failRun: argv => fault.isOn && argv.join(' ').startsWith(command) ? { exitCode: 1, stderr: 'no server' } : undefined })
    await stallOn($, world, host, dialogScreens['exit-background-work'] ?? [])
    fault.isOn = true
    const outcome = await callModTool($, 'dismiss_dialog', { number: 12, dialog: 'exit-background-work' })
    expect(outcome).toEqual({ isError: true, text: expect.stringContaining(`${command}: exit 1: no server`) })
    expect(outcome.text).toContain('no key sent')
    expect(paneCalls(world).filter(([verb]) => verb === 'send-keys')).toEqual([])
  })
}

// contract: dismiss_dialog refuses a pane that changed between the report and the call, and sends nothing
test('dismiss_dialog refuses a pane that changed since the report', async ($, on) => {
  const { world, host } = arrange(on)
  await stallOn($, world, host, dialogScreens['exit-background-work'] ?? [])
  host.herdr.screen = dockScreen(noDialog)
  expect(await callModTool($, 'dismiss_dialog', { number: 12, dialog: 'exit-background-work' })).toMatchObject({ isError: true, text: expect.stringContaining('no longer shows') })
  expect(paneCalls(world).filter(([verb]) => verb === 'send-keys')).toEqual([])
})

// contract: R7 — a report the coordinator's tick writes lands in its own new/ as <id>.<attempt>.json from its own coordinator address, the mail the coordinator monitor rings for, and no nudge is sent for it
test('a stall report is self-written mail in the coordinator\'s own new/, which its monitor rings for, and sends no nudge', async ($, on) => {
  const { world, host } = arrange(on)
  host.agent.status = 'blocked'
  world.files.delete(`/proc/${unitProcess.pid}/stat`)
  await runTicks($, world, 3)
  const written = [...world.files.entries()].filter(([path]) => path.startsWith(`${coordinatorBox}/new/`))
    .map(([path, text]) => ({ name: path.slice(`${coordinatorBox}/new/`.length), from: (JSON.parse(text) as { from: string }).from }))
  expect(written).toHaveLength(1)
  expect(written[0]!.name).toMatch(/^[\w-]+\.\d+\.json$/)
  expect(written[0]!.from).toBe('coordinator-sid')
  expect(world.sends).toEqual([])
})

/**
 * Makes the repository root unreadable while the fault is on.
 * @param fault - Whether the fault is on.
 * @returns The world's failing runs.
 */
const unreadableRoot = (fault: Fault): Options => ({ failRun: argv => fault.isOn ? failRootRead(argv) : undefined })

// group: Watchdog paused
// contract: regression: while the repository root is unreadable the watchdog tells the coordinator once that it is paused, judges no unit on the default timeout and keeps every stall record
test('a coordinator whose repository root is unreadable is told once that the stall watchdog paused, and no unit is judged', async ($, on) => {
  const fault = { isOn: true }
  const { world } = arrange(on, unreadableRoot(fault))
  seedTranscript(world, turnLimitMs)
  const seeded = JSON.stringify({ v: 1, session: unitSession, stall: 'blocked', key: 'seeded' })
  world.files.set(stallFile, seeded)
  await runTicks($, world, 3)
  const told = reports(world)
  expect(told).toHaveLength(1)
  expect(told[0]?.startsWith(`stall watchdog paused: ${rootUnreadable}`)).toBe(true)
  expect(told[0]).toContain('check git rev-parse --show-toplevel')
  expect(told[0]).toContain('No unit is judged stalled or dead until the read succeeds.')
  expect(world.files.get(stallFile)).toBe(seeded)
})

// contract: new contract: the first tick whose root read succeeds tells the coordinator once that the watchdog resumed and removes the pause record, so a later outage is told again
test('a stall watchdog that resumes says so once and removes its pause, and a second outage is reported again', async ($, on) => {
  const fault = { isOn: true }
  const { world } = arrange(on, unreadableRoot(fault))
  await runTicks($, world, 2)
  expect(world.files.has(pauseFile)).toBe(true)
  fault.isOn = false
  await runTicks($, world, 2, true)
  expect(world.files.has(pauseFile)).toBe(false)
  fault.isOn = true
  await runTicks($, world, 2, true)
  const told = reports(world)
  expect(told).toHaveLength(3)
  expect(told[0]?.startsWith('stall watchdog paused: ')).toBe(true)
  expect(told[1]?.startsWith('stall watchdog resumed')).toBe(true)
  expect(told[2]?.startsWith('stall watchdog paused: ')).toBe(true)
})

// contract: regression: one judgement reads the repository root once, so a fault on a second read never judges units on the default timeout
test('a stall check whose root reads once and then would fail keeps the working tree\'s timeout and reports no unit', async ($, on) => {
  const fault = { isOn: false, reads: 0 }
  const { world } = arrange(on, { failRun: argv => {
    if (fault.isOn && argv.join(' ') === 'git --no-optional-locks rev-parse --show-toplevel') fault.reads += 1
    return fault.reads > 1 ? failRootRead(argv) : undefined
  } })
  world.files.set(`${root}/.claude/working-agreement.json`, JSON.stringify({ always: [['./scripts/check.sh']], timeoutMinutes: 120 }))
  // why: past the default timeout's limit, within the 120-minute config's, so only a fallback to the default reports it.
  seedTranscript(world, 2 * turnLimitMs)
  await runTicks($, world, 0)
  fault.isOn = true
  await reportStalledUnits(createTestPort(world))
  fault.reads = 0
  await reportStalledUnits(createTestPort(world))
  expect(reports(world)).toEqual([])
})
