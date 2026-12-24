import { expect } from 'claude-code/testing'

import { renewModuleState } from '../../hooks/lib/module-state'
import { tickMs } from '../../hooks/core/timing'
import { approvalCommand, buildVerifyRun, diagnoseRuns, diagnosisComment, verifyId } from '../support/builders'
import { appendTranscript, arrangeIdle, codeUnit, coordinatorBox, idleFile, idleReportsOf, longBoundMs, reportsOf, seedMail, seedStop, shortBoundMs, stopFile, tickAfter, unitSessionOf } from '../support/idle'
import type { IdleUnit } from '../support/idle'
import { test } from '../support/kit'
import { mailBox, startNewLifetime, unitAt } from '../support/mail'
import { records } from '../support/world'
import type { Options, World } from '../support/world'

/** A fault a test turns on and off while the world runs. */
interface Fault { isOn: boolean }

/** An acknowledgement a test makes land while the coordinator lists its mailbox, once armed, after letting the given listings of its new/ pass. */
interface AckRace { world?: World; isArmed: boolean; skips: number }

/** An unknown an idle unit's reads leave: its name, its seed, its world options, the cause its report names, and how much later its bound counts from. */
type Unknown = [string, (world: World) => void, Options, string, number?]

/** A shell task a Stop lists, its command longer than a report carries. */
const shellTask = { id: 't1', type: 'shell', status: 'running', description: 'wait for the gate', command: `gh run watch 123 ${'--interval 5 '.repeat(20)}` }
/** A cron a Stop lists. */
const cron = { id: 'c1', schedule: '*/5 * * * *', recurring: true, prompt: 'check the gate' }
/** The coordinator's address. */
const coordinatorAddress = 'coordinator-sid'

/** The unknowns an idle unit's Stop record leaves, each seeded on its own. */
const stopUnknowns: Unknown[] = [
  ['an absent Stop record', world => { world.files.delete(stopFile(1)) }, {}, `no Stop of ${unitSessionOf(1)} is recorded`, tickMs],
  ['an unreadable Stop record', () => undefined, { failRead: path => path === stopFile(1) }, `the Stop record ${stopFile(1)} is unreadable: the read failed (EIO`, tickMs],
  ['a Stop record still running while herdr shows the unit idle', world => {
    world.files.set(stopFile(1), JSON.stringify({ v: 1, state: 'running', at: world.clock.now(), tasks: null, crons: null }))
  }, {}, 'its Stop record still says running', tickMs],
  ['a subagent transcript written after the Stop', world => {
    const path = `/claude/projects/-par/${unitSessionOf(1)}/subagents/agent-a1.jsonl`
    world.files.set(path, '{}\n')
    world.modified.set(path, world.clock.now() + tickMs / 2)
  }, {}, 'a subagent transcript changed at 1970-01-01T00:00:30.000Z, after its Stop'],
  ['a Stop that omitted its background tasks', world => { seedStop(world, 1, { tasks: null }) }, {}, 'its last Stop omitted its background tasks'],
  ['a Stop that omitted its session crons', world => { seedStop(world, 1, { crons: null }) }, {}, 'its last Stop omitted its session crons'],
]

/** The unknowns the strict reads of the awaited and owed conversations leave, each seeded on its own. */
const mailUnknowns: Unknown[] = [
  ['an unreadable new/ in the coordinator\'s mailbox', () => undefined, { listFails: path => path === `${coordinatorBox}/new` }, `could not list ${coordinatorBox}/new`],
  ['an unreadable cur/ in the coordinator\'s mailbox', () => undefined, { listFails: path => path === `${coordinatorBox}/cur` }, `could not list ${coordinatorBox}/cur`],
  ['an unreadable message file in the coordinator\'s mailbox', world => {
    seedMail(world, 1, 'cur', { id: 'q8', kind: 'question', from: unitAt(1), to: coordinatorAddress })
  }, { failRead: path => path === `${coordinatorBox}/cur/q8.1.json` }, `could not read q8.1.json in ${coordinatorBox}/cur`],
  ['an unreadable new/ in the unit\'s mailbox', () => undefined, { listFails: path => path === `${mailBox(1)}/new` }, `its unread mail cannot be read: ${mailBox(1)}/new cannot be listed`],
  ['an unreadable cur/ in the unit\'s mailbox', () => undefined, { listFails: path => path === `${mailBox(1)}/cur` }, `could not list ${mailBox(1)}/cur`],
  ['an unreadable message file in the unit\'s mailbox', () => undefined, { failRead: path => path === `${mailBox(1)}/cur/s1.1.json` }, `could not read s1.1.json in ${mailBox(1)}/cur`],
  ['an envelope that does not parse in the coordinator\'s mailbox', world => { world.files.set(`${coordinatorBox}/cur/x1.1.json`, '{"v":2') }, {},
    `could not parse the envelope of x1.1.json in ${coordinatorBox}/cur`],
  ['an envelope that does not parse in the unit\'s mailbox', world => { world.files.set(`${mailBox(1)}/cur/x2.1.json`, '{"v":2') }, {}, `could not parse the envelope of x2.1.json in ${mailBox(1)}/cur`],
  ['a dead-letter read that fails', world => {
    seedMail(world, 1, 'cur', { id: 'q9', kind: 'question', from: unitAt(1), to: coordinatorAddress })
    world.files.set(`${records}/deadletters/q9.json`, JSON.stringify({ v: 1, id: 'q9', reason: 'expired', at: new Date(0).toISOString(), from: unitAt(1), notices: ['user', unitAt(1)],
      envelope: JSON.parse(world.files.get(`${coordinatorBox}/cur/q9.1.json`) ?? '{}') as object }))
  }, { failRead: path => path === `${records}/deadletters/q9.json` }, `the awaited conversations cannot be read: the dead letter ${records}/deadletters/q9.json is unreadable: the read failed (EIO`],
]

/**
 * Runs the coordinator's stall check once per tick until the clock has moved by the given time.
 * @param world - The world.
 * @param ms - How far the clock moves, in whole ticks.
 * @returns Once every check ran.
 */
async function tickFor(world: World, ms: number): Promise<void> {
  if (ms <= 0) return
  await tickAfter(world, tickMs)
  await tickFor(world, ms - tickMs)
}

/**
 * Empties the coordinator's memory, as a reload of its mod starts a new one, so it knows of earlier reports only through the records.
 */
function reloadCoordinator(): void {
  renewModuleState()
}

/**
 * Arranges unit 1 at Code, idle since its Stop now, and checks it gets no report within the long bound and exactly one past it.
 * @param on - The test's hook registration.
 * @param seed - Seeds what the unit waits on.
 * @param options - World options.
 * @param unit - The unit, at Code by default.
 * @param lateMs - How much later the bound counts from: a tick when the Stop's time is unknown, as the period then starts at the first tick that saw the unit idle.
 * @returns The world and the one report.
 */
async function expectLongBound(on: Parameters<typeof arrangeIdle>[0], seed: (world: World) => void, options: Options = {}, unit: IdleUnit = codeUnit, lateMs = 0): Promise<{ world: World; report: string }> {
  const { world } = await arrangeIdle(on, [unit], options)
  seed(world)
  await tickFor(world, shortBoundMs)
  expect(idleReportsOf(world)).toEqual([])
  await tickFor(world, longBoundMs + lateMs - shortBoundMs)
  expect(idleReportsOf(world)).toEqual([])
  await tickFor(world, tickMs)
  expect(idleReportsOf(world)).toHaveLength(1)
  return { world, report: idleReportsOf(world)[0] ?? '' }
}

// group: Nothing pending
// contract: a unit idle at Code, with no unread mail, a stopped Stop record listing nothing, nothing awaited, nothing owed but its assignment and no approval wait, gets no report at one tick and exactly one at two ticks from its Stop, naming its step, its idle minutes and that nothing is pending; engine writes to its main transcript after the Stop neither delay it, nor make it unknown, nor start a new period
test('an idle unit with nothing pending is reported once at two ticks from its Stop, whatever the engine writes to its transcript', async (_$, on) => {
  const { world } = await arrangeIdle(on)
  appendTranscript(world, codeUnit, 'stop_hook_summary')
  appendTranscript(world, codeUnit, 'turn_duration')
  await tickAfter(world, tickMs)
  expect(idleReportsOf(world)).toEqual([])
  await tickAfter(world, tickMs)
  expect(idleReportsOf(world)).toEqual([expect.stringContaining('#1 is held: it is idle for 2 min at Code, with no unread mail and no turn running; nothing pending')])
  appendTranscript(world, codeUnit, 'away_summary')
  await tickFor(world, 3 * tickMs)
  appendTranscript(world, codeUnit, 'compact_boundary')
  await tickFor(world, longBoundMs)
  expect(idleReportsOf(world)).toHaveLength(1)
  expect(reportsOf(world)).toHaveLength(1)
})

for (const [name, lists, words] of [
  ['a pending shell task', { tasks: [shellTask] }, ['shell task', 'wait for the gate', '`gh run watch 123 --interval 5']],
  ['a cron', { crons: [cron] }, ['cron */5 * * * *', 'check the gate']],
] as const) {
  // contract: a Stop record listing a background task or a cron gives no report before the long bound, then one naming the task's type, description and clipped command, or the cron, with the time of that Stop as last recorded
  test(`an idle unit whose Stop listed ${name} is reported past the long bound, naming it as last recorded`, async (_$, on) => {
    const stoppedAt = { value: 0 }
    const { report } = await expectLongBound(on, world => { stoppedAt.value = world.clock.now(); seedStop(world, 1, lists) })
    expect(report).toContain(`pending (last recorded at ${new Date(stoppedAt.value).toISOString()})`)
    for (const word of words) expect(report).toContain(word)
    expect(report).not.toContain(shellTask.command)
    expect(report).not.toContain('nothing pending')
  })
}

// contract: a recorded task whose completion brings no new Stop is still named as last recorded under the long bound, never as nothing pending
test('a recorded task that completes without a new Stop is still named as last recorded', async (_$, on) => {
  const { report } = await expectLongBound(on, world => { seedStop(world, 1, { tasks: [{ ...shellTask, command: 'sleep 1' }] }) })
  expect(report).toContain('`sleep 1`')
  expect(report).not.toContain('nothing pending')
})

// group: Waiting on someone
// contract: a unit awaiting an answer to a question it sent gets no report at two ticks and one past the long bound, naming the question's id
test('a unit awaiting an answer to its question is reported past the long bound, naming the question', async (_$, on) => {
  const { report } = await expectLongBound(on, world => { seedMail(world, 1, 'cur', { id: 'q7', kind: 'question', from: unitAt(1), to: coordinatorAddress }) })
  expect(report).toContain('awaited: question q7')
})

// contract: a question its receiver acknowledges while the awaited read lists the receiver's mailbox is still awaited, never read as nothing pending
test('a question acknowledged between the listings of its receiver\'s mailbox is still awaited', async (_$, on) => {
  // why: the owed read lists the coordinator's new/ before the awaited read does in a tick; the race is the awaited read's.
  const race: AckRace = { isArmed: false, skips: 1 }
  const { world } = await arrangeIdle(on, [codeUnit], { beforeList: async directory => {
    if (!race.isArmed || !race.world || directory !== `${coordinatorBox}/new`) return
    race.skips -= 1
    if (race.skips >= 0) return
    race.isArmed = false
    // why: another listing of the read may run meanwhile, as the engine's do while the receiver's mod acknowledges the question.
    await race.world.clock.settle()
    race.world.files.set(`${coordinatorBox}/cur/q7.1.json`, race.world.files.get(`${coordinatorBox}/new/q7.1.json`) ?? '')
    race.world.files.delete(`${coordinatorBox}/new/q7.1.json`)
  } })
  race.world = world
  seedMail(world, 1, 'new', { id: 'q7', kind: 'question', from: unitAt(1), to: coordinatorAddress })
  await tickFor(world, longBoundMs)
  expect(idleReportsOf(world)).toEqual([])
  race.isArmed = true
  await tickFor(world, tickMs)
  expect(race.isArmed).toBe(false)
  expect(idleReportsOf(world)).toEqual([expect.stringContaining('awaited: question q7')])
})

// contract: a unit whose Diagnose waits for approval gets no report at two ticks and one past the long bound, naming the /flow approve command its position carries
test('a unit waiting for its diagnosis approval is reported past the long bound, naming the approve command', async (_$, on) => {
  const unit: IdleUnit = { issue: 1, branch: 'par', path: '/par', flow: 'fix', entry: { runs: diagnoseRuns },
    info: { title: 'par', labels: ['ready-for-agent'], comments: [diagnosisComment] } }
  const { report } = await expectLongBound(on, () => undefined, {}, unit)
  expect(report).toContain(`at Diagnose`)
  expect(report).toContain(`\`/flow approve ${diagnosisComment.url}\``)
})

// contract: a unit whose Verify config waits for approval after its turn ended gets no report at two ticks and one past the long bound, naming the approval command and the blob id its Verify state carries
test('a unit waiting for its Verify config approval is reported past the long bound, naming the command and the blob', async (_$, on) => {
  const unit: IdleUnit = { ...codeUnit, entry: { skips: [{ step: 'grill', reason: 'covered' }, { step: 'spec', reason: 'covered' }, { step: 'code', reason: 'covered' }] } }
  const { report } = await expectLongBound(on, () => undefined, { approvedConfig: '{}' }, unit)
  expect(report).toContain(approvalCommand())
  expect(report).toContain(verifyId())
})

// contract: a unit awaiting its escalation, two red Verifies below its coordinator's escalation target, gets no report at two ticks and one past the long bound, naming that it awaits escalation
test('a unit awaiting its escalation is reported past the long bound, naming it', async (_$, on) => {
  const reds = [1, 2].map(index => buildVerifyRun({ tree: `red${index}`, runId: `red${index}`, at: index, outcome: { kind: 'fail', code: 1, signal: null } }))
  const unit: IdleUnit = { ...codeUnit, entry: { ...codeUnit.entry, verifyRuns: reds, redVerifies: 2 } }
  const { report } = await expectLongBound(on, world => {
    world.files.set(`${records}/spawn/1.json`, JSON.stringify({ ...JSON.parse(world.files.get(`${records}/spawn/1.json`) ?? '{}') as object, model: 'haiku', effort: 'low' }))
  }, {}, unit)
  expect(report).toContain('awaiting escalation')
})

for (const [name, seed, options, cause, lateMs] of [...stopUnknowns, ...mailUnknowns]) {
  // contract: a fact the idle judgement cannot read gives the long bound, and the report says the pending work is unknown with its cause, never nothing pending and never silence
  test(`${name} gives the long bound and a report of pending work unknown`, async (_$, on) => {
    const { report } = await expectLongBound(on, seed, options, codeUnit, lateMs)
    expect(report).toContain('pending work unknown (')
    expect(report).toContain(cause)
    expect(report).not.toContain('nothing pending')
  })
}

// contract: an unreadable new/ in the unit's mailbox keeps the host's idle facts: the idle report says its unread mail is unknown, never that it holds none, and no cannot-tell report is sent
test('an unreadable new/ in the unit\'s mailbox is reported idle with its unread mail unknown', async (_$, on) => {
  const { world } = await arrangeIdle(on, [codeUnit], { listFails: path => path === `${mailBox(1)}/new` })
  await tickFor(world, longBoundMs + 2 * tickMs)
  expect(reportsOf(world)).toEqual([expect.stringContaining('with its unread mail unknown and no turn running')])
})

for (const isReloaded of [false, true]) {
  // contract: a spawn record that cannot be read proves no new session, so the idle period already reported is kept through the fault and its recovery, with or without a reload
  test(`an idle period survives an unreadable spawn record and its recovery${isReloaded ? ' across a reload' : ''}`, async (_$, on) => {
    const fault: Fault = { isOn: false }
    const { world } = await arrangeIdle(on, [codeUnit], { failRead: path => fault.isOn && path === `${records}/spawn/1.json` })
    await tickFor(world, shortBoundMs)
    expect(idleReportsOf(world)).toHaveLength(1)
    fault.isOn = true
    await tickFor(world, 2 * tickMs)
    fault.isOn = false
    if (isReloaded) reloadCoordinator()
    await tickFor(world, 3 * tickMs)
    expect(idleReportsOf(world)).toHaveLength(1)
  })
}

// contract: a report whose pending list would pass a message's body limit is cut to fit and says how much it left out, so it is still delivered; a cut never splits a character in two
test('a long cron prompt and many tasks are cut to fit one report, which arrives', async (_$, on) => {
  const emojiTask = { ...shellTask, id: 'te', description: `${'y'.repeat(299)}\u{1F600}` }
  const tasks = [emojiTask, ...Array.from({ length: 400 }, (_, index) => ({ ...shellTask, id: `t${index}`, description: `task ${index} ${'x'.repeat(40)}` }))]
  const { report } = await expectLongBound(on, world => { seedStop(world, 1, { tasks, crons: [{ ...cron, prompt: 'p'.repeat(10000) }] }) })
  expect(report.length).toBeLessThanOrEqual(8000)
  expect(report).toMatch(/and \d+ more not shown/)
  expect(report).toContain(`"${'y'.repeat(299)}…"`)
  expect(report).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
})

// contract: subagent writes after the Stop make the pending work unknown but never move the bound, which counts from the Stop, so they cannot postpone the report
test('a subagent that keeps writing after the Stop cannot postpone the report past the long bound', async (_$, on) => {
  const path = `/claude/projects/-par/${unitSessionOf(1)}/subagents/agent-a1.jsonl`
  const { world } = await arrangeIdle(on)
  await Array.from({ length: longBoundMs / tickMs + 1 }).reduce<Promise<void>>(async (before) => {
    await before
    world.files.set(path, '{}\n')
    world.modified.set(path, world.clock.now())
    await tickAfter(world, tickMs)
  }, Promise.resolve())
  expect(idleReportsOf(world)).toEqual([expect.stringContaining('after its Stop')])
})

// contract: with the Stop unknown, the period's first idle tick is kept in the idle record, so a reload neither restarts its bound nor reports it twice
test('with its Stop unknown, a reload keeps the period\'s first idle tick, and the period is reported once', async (_$, on) => {
  const { world } = await arrangeIdle(on)
  world.files.delete(stopFile(1))
  await tickFor(world, longBoundMs / 2)
  reloadCoordinator()
  await tickFor(world, longBoundMs / 2)
  expect(idleReportsOf(world)).toEqual([])
  await tickFor(world, 2 * tickMs)
  expect(idleReportsOf(world)).toHaveLength(1)
  reloadCoordinator()
  await tickFor(world, 3 * tickMs)
  expect(idleReportsOf(world)).toHaveLength(1)
})

// contract: a question the unit sent before its latest retirement, from its earlier lifetime's address, is not awaited by its new lifetime
test('a question sent from an earlier lifetime of the unit is not awaited', async (_$, on) => {
  const { world } = await arrangeIdle(on)
  seedMail(world, 1, 'cur', { id: 'q5', kind: 'question', from: unitAt(1), to: coordinatorAddress })
  const address = startNewLifetime(world, 1)
  seedMail(world, 1, 'cur', { id: 's6', kind: 'assign', from: coordinatorAddress, to: address })
  await tickFor(world, shortBoundMs)
  expect(idleReportsOf(world)).toEqual([expect.stringContaining('nothing pending')])
})

// group: One report per idle period
// contract: a second long bound in the same idle period sends nothing more
test('a long idle period gives one report, however long it lasts', async (_$, on) => {
  const { world } = await expectLongBound(on, world => { seedStop(world, 1, { tasks: [shellTask] }) })
  await tickFor(world, 2 * longBoundMs)
  expect(idleReportsOf(world)).toHaveLength(1)
})

for (const isReloaded of [false, true]) {
  // contract: an idle report, then a tick whose unreadable fact gives a cannot-tell report, then recovery, sends no second idle report, with or without a coordinator reload between them
  test(`an idle report survives a cannot-tell tick and its recovery${isReloaded ? ' across a reload' : ''}`, async (_$, on) => {
    const fault: Fault = { isOn: false }
    const { world } = await arrangeIdle(on, [codeUnit], { failRead: path => fault.isOn && path === `${records}/dhost/${unitSessionOf(1)}.json` })
    await tickFor(world, shortBoundMs)
    expect(idleReportsOf(world)).toHaveLength(1)
    fault.isOn = true
    await tickAfter(world, tickMs)
    expect(reportsOf(world)).toEqual([expect.stringContaining('is held: it is idle for'), expect.stringContaining('The mod cannot tell whether #1 is live, idle or stalled')])
    fault.isOn = false
    if (isReloaded) reloadCoordinator()
    await tickFor(world, 3 * tickMs)
    expect(idleReportsOf(world)).toHaveLength(1)
    expect(JSON.parse(world.files.get(idleFile(1)) ?? '{}')).toMatchObject({ v: 1, coordinator: 'sid', session: unitSessionOf(1), isReported: true })
  })
}

// contract: a new Stop starts a new idle period, which is reported again under its own bound
test('a new Stop starts a new idle period, reported again', async (_$, on) => {
  const { world, agents } = await arrangeIdle(on)
  await tickFor(world, shortBoundMs)
  expect(idleReportsOf(world)).toHaveLength(1)
  const agent = agents.get(1)!
  agent.status = 'working'
  world.files.set(stopFile(1), JSON.stringify({ v: 1, state: 'running', at: world.clock.now(), tasks: null, crons: null }))
  await tickAfter(world, tickMs)
  agent.status = 'idle'
  seedStop(world, 1)
  await tickAfter(world, tickMs)
  expect(idleReportsOf(world)).toHaveLength(1)
  await tickAfter(world, tickMs)
  expect(idleReportsOf(world)).toHaveLength(2)
})

// group: Held
// contract: an idle unit at a step that is not exempt, owing the done of its assignment, is reported "held" once past the bound, in the one held wording
test('an idle unit owing its done at Code is reported held once past the bound', async (_$, on) => {
  const { world } = await arrangeIdle(on)
  await tickFor(world, longBoundMs + tickMs)
  expect(reportsOf(world)).toEqual([expect.stringMatching(/^#1 is held\b/)])
})

for (const isOwing of [true, false]) {
  // contract: an idle unit whose step cannot be read is reported "held", whether or not it owes a reply
  test(`an idle unit whose step cannot be read is reported held${isOwing ? ', owing its done' : ', owing nothing'}`, async (_$, on) => {
    const { world } = await arrangeIdle(on)
    if (!isOwing) seedMail(world, 1, 'cur', { id: 'd1', kind: 'done', from: unitAt(1), to: coordinatorAddress, in_reply_to: 's1' })
    world.files.set(`${records}/s/${unitSessionOf(1)}.json`, 'not json')
    await tickFor(world, longBoundMs + tickMs)
    expect(reportsOf(world)).toEqual([expect.stringMatching(/^#1 is held\b/)])
  })
}
