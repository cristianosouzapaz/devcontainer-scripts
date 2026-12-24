import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { coordinator, diagnosed, diagnosisComment } from '../support/builders'
import { test } from '../support/kit'
import { advanceTicks, enterOwnPrompt, readFlowReport, startSession } from '../support/helpers'
import { createModuleHarness, newProcess, reloadModule } from '../support/reload'
import { createWorld, records, seedDelegation } from '../support/world'
import type { Options, World } from '../support/world'
import { resumeArgvs } from '../support/resume-argvs'
import { unitArgs } from '../../hooks/core/unit-args'
import { inheritMode, levelFlags } from '../../hooks/core/unit-level'

/** What the fake herdr answers a call with: its standard output, or a failure. */
type Answer = string | { exitCode: number; stderr: string }

/** The fake herdr's answer to a resume report, which a test may change while the world runs. */
interface Herdr { report: () => Answer }

/** A session's world, its herdr and its options. */
interface Arranged { world: World; herdr: Herdr; options: Options }

/** A report herdr received: the pane and the argv after `--`. */
interface Report { pane: string; argv: string[] }

/** The resume fault's line on each of the layer's surfaces, empty where none shows. */
interface ShownFault { report: string; prompt: string }

/** The session's own pane. */
const ownPane = 'w1:p1'
/** The unit's spawn record. */
const spawnFile = `${records}/spawn/1.json`
/** The words of the resume fault. */
const faultWords = 'resume command'
/** The words of the row a coordinator with no mode read shows. */
const unreadWords = 'no resume command is reported'
/** What both surfaces show with no resume fault. */
const noFault: ShownFault = { report: '', prompt: '' }

/**
 * Builds herdr's failure with an error code.
 * @param code - The code.
 * @returns The answer.
 */
const failure = (code: string): Answer => ({ exitCode: 1, stderr: JSON.stringify({ error: { code, message: `herdr answered ${code}` } }) })

/**
 * Builds a session in herdr pane `w1:p1` whose resume reports herdr answers as the test says, accepted by default.
 * @param on - The test's hook registration.
 * @param changes - World options added to the default unit's: a delegated unit of issue 1 at Diagnose of a Fix, its session `sid`.
 * @returns The session.
 */
function arrange(on: Parameters<typeof createWorld>[0], changes: Options = {}): Arranged {
  const herdr: Herdr = { report: () => '{}' }
  const options: Options = Object.assign({
    session: { flow: 'fix' }, unit: { skills: ['diagnosing-bugs'], ...diagnosed }, issueLabels: { 1: ['ready-for-agent'] }, comments: { 1: [diagnosisComment] },
    herdrEnv: { HERDR_ENV: '1', HERDR_PANE_ID: ownPane },
    herdrReply: (args: string[]) => args[0] === 'pane' && args[1] === 'report-agent-session' ? herdr.report()
      : args[0] === 'workspace' && args[1] === 'list' ? JSON.stringify({ result: { workspaces: [] } })
        : args[0] === 'agent' && args[1] === 'get' ? JSON.stringify({ result: { agent: { pane_id: args[2], name: 'issue-1', agent_session: { value: world.chat.id } } } }) : '',
  }, changes)
  const world = createWorld(on, { branch: 'fix/1-bug' }, options)
  seedDelegation(world, 'coord', [1])
  return { world, herdr, options }
}

/**
 * Lists the resume reports herdr received.
 * @param world - The world.
 * @returns Each report's pane and argv, in order.
 */
const reports = (world: World): Report[] => world.herdrCalls.filter(call => call.argv[1] === 'pane' && call.argv[2] === 'report-agent-session').map(call => {
  expect(call.argv.slice(4, call.argv.indexOf('--'))).toEqual(['--source', 'working-agreement', '--agent', 'claude'])
  return { pane: call.argv[3] ?? '', argv: call.argv.slice(call.argv.indexOf('--') + 1) }
})

/**
 * Builds the command a unit's report must carry, from its parts.
 * @param record - The spawn record's mode and level.
 * @param record.mode - The recorded mode.
 * @param record.model - The recorded model.
 * @param record.effort - The recorded effort, if any.
 * @param session - The session it resumes.
 * @returns The argv.
 */
const unitCommand = (record: { mode: string; model: string; effort?: 'high' }, session: string): string[] =>
  ['claude', ...unitArgs({ mode: inheritMode(record.mode), continueAtUsageLimit: false }), ...levelFlags(record), '--resume', session]

/**
 * Rewrites the unit's spawn record with these fields.
 * @param world - The world.
 * @param fields - The fields that replace the record's.
 */
function editRecord(world: World, fields: Record<string, unknown>): void {
  world.files.set(spawnFile, JSON.stringify({ ...JSON.parse(world.files.get(spawnFile) ?? '{}') as Record<string, unknown>, ...fields }))
}

/**
 * Reads the `/flow report` line holding these words.
 * @param $ - The engine.
 * @param words - The words.
 * @returns The line, or '' when none shows.
 */
const reportRow = async ($: Engine, words: string): Promise<string> => (await readFlowReport($) ?? '').split('\n').find(line => line.includes(words)) ?? ''

/**
 * Reads the resume fault where the layer shows a fault: its row in /flow report, and its line at the next prompt.
 * @param $ - The engine.
 * @returns The line each shows.
 */
async function readFault($: Engine): Promise<ShownFault> {
  const report = await reportRow($, faultWords)
  const context = await enterOwnPrompt($, 'go on')
  return { report, prompt: context.split('\n').find(line => line.includes(faultWords)) ?? '' }
}

/**
 * Reports a permission mode as the engine does with a prompt.
 * @param $ - The engine.
 * @param mode - The mode.
 */
async function reportMode($: Engine, mode: string): Promise<void> {
  await $.classic.UserPromptSubmit({ prompt: 'go on', permission_mode: mode } as never)
}

// group: A unit's report
// contract: a unit's session reports claude, unitArgs of its inherited mode, levelFlags of its level and --resume <session> for its own pane at its first tick, and never again while nothing changed
test('a unit reports its built command at its first tick and not again while nothing changes', async ($, on) => {
  const { world } = arrange(on)
  await startSession($)
  await advanceTicks(world, 1)
  expect(reports(world)).toEqual([{ pane: ownPane, argv: unitCommand({ mode: 'default', model: 'default' }, 'sid') }])
  await advanceTicks(world, 3)
  expect(reports(world)).toHaveLength(1)
  expect(reports(world)[0]?.argv).not.toContain('--session-id')
  expect(reports(world)[0]?.argv.slice(-2)).toEqual(['--resume', 'sid'])
})

// contract: a level change in the spawn record is reported again at the next tick, with the new level flags
test('a level change is reported again at the next tick', async ($, on) => {
  const { world } = arrange(on)
  await startSession($)
  await advanceTicks(world, 1)
  editRecord(world, { model: 'opus', effort: 'high' })
  await advanceTicks(world, 2)
  expect(reports(world).map(report => report.argv)).toEqual([unitCommand({ mode: 'default', model: 'default' }, 'sid'), unitCommand({ mode: 'default', model: 'opus', effort: 'high' }, 'sid')])
})

// contract: a pane change is reported again at the next tick, for the new pane
test('a pane change is reported again for the new pane', async ($, on) => {
  // why: with envFails the world reads options.herdrEnv at every call, so the pane changes in place.
  const { world, options } = arrange(on, { envFails: () => false })
  await startSession($)
  await advanceTicks(world, 1)
  Object.assign(options.herdrEnv ?? {}, { HERDR_PANE_ID: 'w1:p2' })
  await advanceTicks(world, 2)
  expect(reports(world).map(report => report.pane)).toEqual([ownPane, 'w1:p2'])
})

// contract: a handoff's successor, whose unit entry names the session it carries the unit from, is named in the spawn record by its next tick, which reports its own session id, never the old one
test('a handoff successor reports the new session id, never the old one', async ($, on) => {
  const { world } = arrange(on)
  await startSession($)
  await advanceTicks(world, 1)
  // why: seeded as the core's carry-over past a handoff's /clear leaves it, since the core's hooks do not run beneath the layer here.
  const cleared = world.sessions.get('sid')!
  world.seedChat('next', { ...cleared, sessionId: 'next', units: cleared.units.map(entry => ({ ...entry, carriedFrom: 'sid' })) })
  world.chat.id = 'next'
  await advanceTicks(world, 2)
  expect((JSON.parse(world.files.get(spawnFile) ?? '{}') as { sessionId?: string }).sessionId).toBe('next')
  const sent = reports(world)
  expect(sent).toHaveLength(2)
  expect(sent[1]?.argv).toEqual(unitCommand({ mode: 'default', model: 'default' }, 'next'))
  expect(sent[1]?.argv).not.toContain('sid')
})

// contract: a restored unit, the same session loaded again with no spawn, reports at its first tick
test('a reload reports again at its first tick', async (_$, on) => {
  const { world } = arrange(on)
  const harness = createModuleHarness(world)
  await newProcess(harness)
  await harness.tick()
  await harness.tick()
  expect(reports(world)).toHaveLength(1)
  await reloadModule(harness)
  await harness.tick()
  expect(reports(world)).toHaveLength(2)
  expect(reports(world)[1]).toEqual(reports(world)[0])
})

// contract: the fixtures the real-herdr Bats file restores are what the builder makes of a real spawn record before and after a level change
test('the Bats argv fixtures are the reports of a real record before and after its level change', async ($, on) => {
  const { world } = arrange(on)
  editRecord(world, { mode: 'auto', model: 'sonnet' })
  await startSession($)
  await advanceTicks(world, 1)
  editRecord(world, { model: 'opus', effort: 'high' })
  await advanceTicks(world, 1)
  const withSession = (argv: string[]): string[] => [...argv.slice(0, -1), 'sid']
  expect(reports(world).map(report => report.argv)).toEqual([withSession(resumeArgvs.unit), withSession(resumeArgvs.escalated)])
})

// contract: the longest real unit command keeps herdr's rules: a plain command name first, at most 64 arguments and 8192 bytes, no apostrophe and no control character
test('the longest unit command is within herdr\'s resume argv rules', { options: { continueAtUsageLimit: true } }, async ($, on) => {
  const { world } = arrange(on)
  editRecord(world, { mode: 'acceptEdits', model: 'claude-opus-5-5[1m]', effort: 'high' })
  await startSession($)
  await advanceTicks(world, 1)
  const argv = reports(world)[0]?.argv ?? []
  expect(argv[0]).toBe('claude')
  expect(argv.length).toBeLessThanOrEqual(64)
  expect(new TextEncoder().encode(argv.join(' ')).length).toBeLessThanOrEqual(8192)
  expect(argv.some(arg => arg.includes('\'') || /[\u0000-\u001f\u007f]/.test(arg))).toBe(false)
})

// group: A coordinator's report
// contract: a coordinator with a mode read reports claude --permission-mode <mode> --resume <session> for its own pane, bypassPermissions included, and again at a mode change
test('a coordinator reports its mode raw, and again when the mode changes', async ($, on) => {
  const { world } = arrange(on, { session: coordinator })
  await startSession($)
  await reportMode($, 'bypassPermissions')
  await advanceTicks(world, 2)
  await reportMode($, 'auto')
  await advanceTicks(world, 2)
  expect(reports(world)).toEqual([{ pane: ownPane, argv: ['claude', '--permission-mode', 'bypassPermissions', '--resume', 'sid'] },
    { pane: ownPane, argv: ['claude', '--permission-mode', 'auto', '--resume', 'sid'] }])
})

// contract: a coordinator reports again for a new session
test('a coordinator reports again at a session change', async ($, on) => {
  const { world } = arrange(on, { session: coordinator })
  await startSession($)
  await reportMode($, 'auto')
  await advanceTicks(world, 1)
  const held = world.sessions.get('sid')
  if (held) world.seedChat('next', structuredClone(held))
  world.chat.id = 'next'
  await advanceTicks(world, 1)
  expect(reports(world).map(report => report.argv.at(-1))).toEqual(['sid', 'next'])
})

// contract: a coordinator with no mode read reports nothing, and /flow report says so until a mode is read, with no prompt line, since the prompt itself reports the mode
test('a coordinator with no mode read reports nothing and says so', async ($, on) => {
  const { world } = arrange(on, { session: coordinator })
  await startSession($)
  await advanceTicks(world, 2)
  expect(reports(world)).toEqual([])
  expect(await reportRow($, unreadWords)).not.toBe('')
  expect(await enterOwnPrompt($, 'go on')).not.toContain(unreadWords)
  await reportMode($, 'default')
  await advanceTicks(world, 1)
  expect(reports(world)).toHaveLength(1)
  expect(await reportRow($, unreadWords)).toBe('')
})

for (const code of ['server_error', 'resume_not_accepted']) {
  // group: Report failures
  // contract: a transport failure or resume_not_accepted is retried at every tick and shows the resume fault, naming the code, at the prompt and in /flow report after three in a row, never before; a success clears it from both
  test(`a report answered ${code} is retried, faults after three ticks, and a success clears it`, async ($, on) => {
    const { world, herdr } = arrange(on)
    herdr.report = () => failure(code)
    await startSession($)
    await advanceTicks(world, 2)
    expect(await readFault($)).toEqual(noFault)
    await advanceTicks(world, 1)
    expect(reports(world)).toHaveLength(3)
    expect(await readFault($)).toEqual({ report: expect.stringContaining(code), prompt: expect.stringContaining(code) })
    herdr.report = () => '{}'
    await advanceTicks(world, 1)
    expect(await readFault($)).toEqual(noFault)
  })
}

// contract: after a failed report herdr's command is unknown, so a return to the last accepted command is reported again
test('a command that returns to the last accepted one after a failed report is reported again', async ($, on) => {
  const { world, herdr } = arrange(on, { session: coordinator })
  await startSession($)
  await reportMode($, 'auto')
  await advanceTicks(world, 1)
  herdr.report = () => failure('server_error')
  await reportMode($, 'plan')
  await advanceTicks(world, 1)
  herdr.report = () => '{}'
  await reportMode($, 'auto')
  await advanceTicks(world, 1)
  expect(reports(world).map(report => report.argv[2])).toEqual(['auto', 'plan', 'auto'])
})

// contract: invalid_resume_argv shows the resume fault at the prompt and in /flow report at once and keeps it there, and the same command is not sent again
test('an invalid_resume_argv answer faults at once and is not retried', async ($, on) => {
  const { world, herdr } = arrange(on)
  herdr.report = () => failure('invalid_resume_argv')
  await startSession($)
  await advanceTicks(world, 1)
  const shown = { report: expect.stringContaining('invalid_resume_argv'), prompt: expect.stringContaining('invalid_resume_argv') }
  expect(await readFault($)).toEqual(shown)
  await advanceTicks(world, 2)
  expect(reports(world)).toHaveLength(1)
  expect(await readFault($)).toEqual(shown)
})

// contract: the coordinator's own tick raises the same resume fault, shown at its prompt and in its /flow report
test('a coordinator\'s failing report shows the resume fault after three ticks', async ($, on) => {
  const { world, herdr } = arrange(on, { session: coordinator })
  herdr.report = () => failure('resume_not_accepted')
  await startSession($)
  await reportMode($, 'auto')
  await advanceTicks(world, 3)
  expect(await readFault($)).toEqual({ report: expect.stringContaining('resume_not_accepted'), prompt: expect.stringContaining('resume_not_accepted') })
})
