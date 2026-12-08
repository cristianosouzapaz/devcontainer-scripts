import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { sendNudged } from '../../hooks/core/mailbox'
import { describeNudge } from '../../hooks/core/nudge'
import { createEmptySession } from '../../hooks/domain/records'
import { coordinator } from '../support/builders'
import { callModTool, enterOwnPrompt, inside, startSession } from '../support/helpers'
import { test } from '../support/kit'
import { become, mailBox, mailNudge, readBox, unitSession, unitAt } from '../support/mail'
import { buildScope, buildStat, coordinatorHost, createTestPort, createWorld, markSpawned, records, root, scopeFile } from '../support/world'
import type { Options, World } from '../support/world'

/** The coordinator's mailbox. */
const coordinatorBox = mailBox('coordinator-sid')
/** The mailbox of issue 12's unit. */
const unitBox = mailBox(12)

/**
 * Builds a coordinator world, session sid, that delegates issue 12 to the unit session spawn started for it.
 * @param on - The test's hook registration.
 * @param changes - Further world options.
 * @returns The world, still in the coordinator's session.
 */
function arrange(on: Parameters<typeof createWorld>[0], changes: Options = {}): World {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, herdrEnv: inside, ...changes })
  world.files.set(scopeFile('sid'), buildScope('sid', [12]))
  markSpawned(world, [12], unitSession)
  world.seedChat(unitSession, createEmptySession(unitSession))
  return world
}

/**
 * Sends a message with the mod's send tool.
 * @param $ - The engine.
 * @param args - The call's arguments.
 * @returns The tool's answer.
 */
const send = ($: Engine, args: Record<string, unknown>): ReturnType<typeof callModTool> => callModTool($, 'send', args)

/**
 * Has the coordinator assign work to the unit and returns the assign's id, read by the unit.
 * @param $ - The engine.
 * @param world - The world.
 * @returns The assign's id.
 */
async function assign($: Engine, world: World): Promise<string> {
  await callModTool($, 'unit_prompt', { number: 12, text: 'Build the store.', kind: 'assign' })
  const [message] = readBox(world, unitBox, 'new')
  become(world, unitSession)
  await enterOwnPrompt($, mailNudge)
  return message!.id
}

// contract: a unit's question and blocked reach the coordinator's mailbox from the unit's own address, each nudging the session id of the coordinator-<session> address once; the nudge's prompt delivers them
test('a unit\'s question and blocked reach its coordinator, nudge its session, and its nudge prompt delivers them', async ($, on) => {
  const world = arrange(on)
  become(world, unitSession)
  const asked = await send($, { kind: 'question', body: 'Store A or B? I propose A.' })
  expect(asked.isError).toBe(false)
  expect(asked.text).toContain('queued')
  expect((await send($, { kind: 'blocked', body: 'Needs /to-spec from the user.', refs: ['https://example.test/1'] })).isError).toBe(false)
  const sent = readBox(world, coordinatorBox, 'new')
  expect(sent.map(({ kind, from, to, issue, in_reply_to: reply }) => ({ kind, from, to, issue, reply })).sort((a, b) => a.kind.localeCompare(b.kind))).toEqual([
    { kind: 'blocked', from: unitAt(12), to: 'coordinator-sid', issue: 12, reply: '' },
    { kind: 'question', from: unitAt(12), to: 'coordinator-sid', issue: 12, reply: '' },
  ])
  expect(world.sends.map(({ to, text }) => ({ to, text })).sort((a, b) => a.text.localeCompare(b.text))).toEqual(sent.map(({ id }) => ({ to: 'sid', text: `mail ${id}.1 for coordinator-sid` }))
    .sort((a, b) => a.text.localeCompare(b.text)))
  become(world, 'sid')
  await startSession($)
  const block = await enterOwnPrompt($, mailNudge)
  expect(block).toContain('Store A or B?')
  expect(block).toContain('Needs /to-spec')
  expect(readBox(world, coordinatorBox, 'new')).toEqual([])
})

// contract: the coordinator's answer goes back to the unit's mailbox with in_reply_to and an id derived from the question and its sender
test('the coordinator\'s answer reaches the unit, in reply to its question, under a derived id', async ($, on) => {
  const world = arrange(on)
  become(world, unitSession)
  await send($, { kind: 'question', body: 'Store A or B?' })
  const [question] = readBox(world, coordinatorBox, 'new')
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  expect((await send($, { kind: 'answer', body: 'Take A.', in_reply_to: question!.id })).isError).toBe(false)
  const [answer] = readBox(world, unitBox, 'new')
  expect(answer).toMatchObject({ kind: 'answer', from: 'coordinator-sid', to: unitAt(12), issue: 12, in_reply_to: question!.id, id: `${question!.id}-re-coordinator-sid` })
  become(world, unitSession)
  expect(await enterOwnPrompt($, mailNudge)).toContain('Take A.')
})

// contract: a second reply to one message collides on its derived id and is refused, even after the first one was read
test('a message is replied to once: a second reply is refused, even once the first was read', async ($, on) => {
  const world = arrange(on)
  become(world, unitSession)
  await send($, { kind: 'question', body: 'Store A or B?' })
  const [question] = readBox(world, coordinatorBox, 'new')
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  await send($, { kind: 'answer', body: 'Take A.', in_reply_to: question!.id })
  become(world, unitSession)
  await enterOwnPrompt($, mailNudge)
  become(world, 'sid')
  const second = await send($, { kind: 'answer', body: 'No, B.', in_reply_to: question!.id })
  expect(second.isError).toBe(true)
  expect(second.text).toContain('replied to once')
  expect(readBox(world, unitBox, 'new')).toEqual([])
})

// contract: send refuses every reply the legal-reply map forbids, including a reply to an inform, an answer or a done, and a blocked or question sent as a reply
test('send refuses a reply the legal-reply map forbids', async ($, on) => {
  const world = arrange(on)
  const assignId = await assign($, world)
  become(world, 'sid')
  await callModTool($, 'unit_prompt', { number: 12, text: 'FYI.' })
  const inform = readBox(world, unitBox, 'new')[0]!.id
  become(world, unitSession)
  await enterOwnPrompt($, mailNudge)
  expect((await send($, { kind: 'answer', body: 'x', in_reply_to: assignId })).text).toContain('an assign is replied to only with done')
  expect((await send($, { kind: 'done', body: 'x', in_reply_to: inform })).text).toContain('an inform takes no reply')
  expect((await send($, { kind: 'blocked', body: 'x', in_reply_to: assignId })).text).toContain('never a reply')
  expect((await send($, { kind: 'question', body: 'x', in_reply_to: assignId })).text).toContain('never a reply')
  expect((await send($, { kind: 'done', body: 'x' })).text).toContain('in_reply_to must be the id')
  expect((await send($, { kind: 'done', body: 'x', in_reply_to: 'nothing-here' })).text).toContain('no message nothing-here')
  await send($, { kind: 'question', body: 'Store A or B?' })
  const question = readBox(world, coordinatorBox, 'new')[0]!.id
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  expect((await send($, { kind: 'done', body: 'x', in_reply_to: question })).text).toContain('a question is replied to only with answer')
  await send($, { kind: 'answer', body: 'A.', in_reply_to: question })
  const answer = readBox(world, unitBox, 'new')[0]!.id
  become(world, unitSession)
  await enterOwnPrompt($, mailNudge)
  expect((await send($, { kind: 'answer', body: 'x', in_reply_to: answer })).text).toContain('an answer takes no reply')
  expect(readBox(world, coordinatorBox, 'new')).toEqual([])
})

// contract: a send from a session whose spawn records cannot be read is refused with the read's error, sends nothing, and never says the session has no mailbox
test('a send whose own mailbox addresses cannot be read is refused, naming the error, and sends nothing', async ($, on) => {
  const world = arrange(on, { listFails: directory => directory === `${records}/spawn` })
  become(world, unitSession)
  const sent = await send($, { kind: 'inform', body: 'Found: the parser also drops tabs.' })
  expect(sent).toEqual({ isError: true, text: expect.stringMatching(/^\[working-agreement\] send refused: this session's mailbox addresses could not be read \(.+\), so nothing was sent; retry the send/) })
  expect(readBox(world, coordinatorBox, 'new')).toEqual([])
})

// contract: regression: a send with an unreadable git common directory was refused as "not inside a git repository", hiding the failed read
test('a send whose git common directory is unreadable is refused naming the read and its check, and sends nothing', async ($, on) => {
  const fault = { isArmed: false }
  const world = arrange(on, { failRun: argv => fault.isArmed && argv.filter(arg => arg !== '--no-optional-locks').join(' ') === 'git rev-parse --path-format=absolute --git-common-dir'
    ? { exitCode: 128, stderr: 'fatal: not a git repository (or any of the parent directories): .git' } : undefined })
  become(world, unitSession)
  fault.isArmed = true
  const sent = await send($, { kind: 'inform', body: 'Found: the parser also drops tabs.' })
  expect(sent.isError).toBe(true)
  expect(sent.text).toContain('the git common directory is unreadable: fatal: not a git repository')
  expect(sent.text).toContain('check `git rev-parse --git-common-dir`')
  expect(sent.text).not.toContain('not inside a git repository')
  fault.isArmed = false
  expect(readBox(world, coordinatorBox, 'new')).toEqual([])
})

// contract: preservation: outside a repository a send is still refused as not inside a git repository
test('a send outside a repository is refused as not inside a git repository', async ($, on) => {
  createWorld(on, { branch: 'main' }, { isOutsideRepo: true })
  const sent = await send($, { kind: 'inform', body: 'Found: the parser also drops tabs.' })
  expect(sent.isError).toBe(true)
  expect(sent.text).toContain('not inside a git repository')
})

// contract: a unit that owes nothing reports with an inform: it reaches the live coordinator's new/ as the agent's, opens no conversation, and a reply to it is refused
test('a unit that owes nothing sends its coordinator an inform, which takes no reply', async ($, on) => {
  const world = arrange(on)
  become(world, unitSession)
  const sent = await send($, { kind: 'inform', body: 'Found: the parser also drops tabs.' })
  const [inform] = readBox(world, coordinatorBox, 'new')
  expect(inform).toMatchObject({ kind: 'inform', from: unitAt(12), to: 'coordinator-sid', issue: 12, in_reply_to: '', author: 'agent' })
  expect(sent.isError).toBe(false)
  expect(sent.text).toContain(`Sent inform ${inform!.id} to the coordinator (coordinator-sid); it takes no reply.`)
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).toContain('the parser also drops tabs')
  expect((await send($, { kind: 'answer', body: 'Thanks.', in_reply_to: inform!.id })).text).toContain('an inform takes no reply')
  expect(readBox(world, unitBox, 'new')).toEqual([])
})

// contract: an inform is refused, with nothing written, while the unit owes an assign its done, as a reply, and from a coordinator
test('an inform is refused while an assign is owed, as a reply, and from a coordinator', async ($, on) => {
  const world = arrange(on)
  expect((await send($, { kind: 'inform', body: 'x' })).text).toContain('a coordinator messages a unit with unit_prompt')
  const assignId = await assign($, world)
  const owed = await send($, { kind: 'inform', body: 'Found a fact.' })
  expect(owed).toMatchObject({ isError: true })
  expect(owed.text).toContain(`assign ${assignId} is open: put this in its done`)
  expect((await send($, { kind: 'inform', body: 'x', in_reply_to: assignId })).text).toContain('an inform opens no conversation and is never a reply')
  expect(readBox(world, coordinatorBox, 'new')).toEqual([])
})

// contract: an open cancel is the one an inform's refusal names, since its done closes the assign it stopped too
test('an inform is refused while a cancel is owed, naming the cancel', async ($, on) => {
  const world = arrange(on)
  await assign($, world)
  become(world, 'sid')
  expect((await callModTool($, 'unit_prompt', { number: 12, text: 'Stop.', kind: 'cancel' })).isError).toBe(false)
  const [cancel] = readBox(world, unitBox, 'new')
  become(world, unitSession)
  await enterOwnPrompt($, mailNudge)
  const refused = await send($, { kind: 'inform', body: 'Found a fact.' })
  expect(refused).toMatchObject({ isError: true })
  expect(refused.text).toContain(`cancel ${cancel!.id} is open: put this in its done`)
  expect(readBox(world, coordinatorBox, 'new')).toEqual([])
})

// contract: a unit mailbox that cannot be listed leaves whether an assign is open unknown: the inform is refused as unknown, with how to check, and nothing is written
test('an inform is refused as unknown when the unit\'s mailbox cannot be listed', async ($, on) => {
  const fault = { isArmed: false }
  const world = arrange(on, { listFails: directory => fault.isArmed && directory === `${unitBox}/cur` })
  await assign($, world)
  fault.isArmed = true
  const refused = await send($, { kind: 'inform', body: 'Found a fact.' })
  expect(refused).toMatchObject({ isError: true })
  expect(refused.text).toContain('whether an assign or cancel is open is unknown')
  expect(refused.text).toContain(`the mod could not list ${unitBox}/cur, which this unit's owed mail is read from. Nothing was sent; check with ls ${unitBox}/cur, then send the inform again`)
  expect(readBox(world, coordinatorBox, 'new')).toEqual([])
})

// contract: a coordinator whose liveness cannot be established leaves the receiver unknown: an inform or question is refused as unknown, with how to check, never sent to the recorded address
test('a unit\'s inform or question is refused as unknown while its coordinator\'s liveness cannot be read', async ($, on) => {
  const world = arrange(on)
  world.files.set(scopeFile('sid'), buildScope('sid', [12], null))
  become(world, unitSession)
  for (const kind of ['inform', 'question']) {
    const refused = await send($, { kind, body: 'Found a fact.' })
    expect(refused).toMatchObject({ isError: true })
    expect(refused.text).toContain('whether a running coordinator delegates #12 is unknown: the process of coordinator-sid')
    expect(refused.text).toContain(`Nothing was sent, never to a recorded address; check that session sid still runs in its herdr pane, then send the ${kind} again`)
  }
  expect([...world.files.keys()].filter(path => path.includes('/new/'))).toEqual([])
})

// contract: a coordinator whose process record is present but cannot be read is not judged ended: the inform is refused as unknown, with how to check, and nothing is written
test('a unit\'s question or inform is refused as unknown, never as no running coordinator, while its coordinator\'s process cannot be read', async ($, on) => {
  const world = arrange(on, { failRead: path => path === `/proc/${coordinatorHost.pid}/stat` })
  become(world, unitSession)
  for (const kind of ['question', 'inform']) {
    const refused = await send($, { kind, body: 'Found a fact.' })
    expect(refused.isError).toBe(true)
    expect(refused.text).not.toContain('no running coordinator delegates')
    expect(refused.text).toContain('whether a running coordinator delegates #12 is unknown: the process of coordinator-sid')
    expect(refused.text).toContain(`check that session sid still runs in its herdr pane, then send the ${kind} again`)
  }
  expect([...world.files.keys()].filter(path => path.includes('/new/'))).toEqual([])
})

// contract: a coordinator whose process record cannot be read and whose existence check rejects is not judged ended: the send is refused as unknown, nothing written
test('a unit\'s question is refused as unknown while its coordinator\'s process cannot be read and its existence check rejects', async ($, on) => {
  const stat = `/proc/${coordinatorHost.pid}/stat`
  const world = arrange(on, { failRead: path => path === stat, existsFault: path => path === stat ? 'reject' : undefined })
  become(world, unitSession)
  const refused = await send($, { kind: 'question', body: 'Store A or B?' })
  expect(refused.isError).toBe(true)
  expect(refused.text).not.toContain('no running coordinator delegates')
  expect(refused.text).toContain('whether a running coordinator delegates #12 is unknown: the process of coordinator-sid')
  expect([...world.files.keys()].filter(path => path.includes('/new/'))).toEqual([])
})

// contract: a coordinator whose process record cannot be read is judged ended only when no stat finds it: an exists that says absent while a stat finds it leaves it unknown
test('a unit\'s question is refused as unknown while its coordinator\'s unreadable process record is missed by exists but found by stat', async ($, on) => {
  const stat = `/proc/${coordinatorHost.pid}/stat`
  const world = arrange(on, { failRead: path => path === stat, existsFault: path => path === stat ? 'absent' : undefined })
  become(world, unitSession)
  const refused = await send($, { kind: 'question', body: 'Store A or B?' })
  expect(refused.isError).toBe(true)
  expect(refused.text).not.toContain('no running coordinator delegates')
  expect(refused.text).toContain('whether a running coordinator delegates #12 is unknown: the process of coordinator-sid')
  expect([...world.files.keys()].filter(path => path.includes('/new/'))).toEqual([])
})

// contract: a step whose done the mod still owes never blocks the unit's inform
test('a unit owing only a step sends its inform', async ($, on) => {
  const world = arrange(on)
  world.files.set(`${unitBox}/cur/st.1.json`, JSON.stringify({ v: 2, id: 'st', kind: 'step', from: 'coordinator-sid', to: unitAt(12), issue: 12, in_reply_to: '', seq: 1,
    created_at: '2026-11-03T00:00:00.000Z', expects: '', attempt: 1, body: '/flow approve x', refs: [], author: 'agent', options: [] }))
  become(world, unitSession)
  expect((await send($, { kind: 'inform', body: 'Found a fact.' })).isError).toBe(false)
  expect(readBox(world, coordinatorBox, 'new')).toMatchObject([{ kind: 'inform', from: unitAt(12), body: 'Found a fact.' }])
})

// contract: an assign stays open through a blocked: the blocked is answered on its own, and the assign still takes its done
test('an assign stays open through a blocked until its done', async ($, on) => {
  const world = arrange(on)
  const assignId = await assign($, world)
  await send($, { kind: 'blocked', body: 'Needs the user.' })
  const blocked = readBox(world, coordinatorBox, 'new')[0]!.id
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  expect((await send($, { kind: 'answer', body: 'Lifted.', in_reply_to: blocked })).isError).toBe(false)
  become(world, unitSession)
  await enterOwnPrompt($, mailNudge)
  expect((await send($, { kind: 'done', body: 'Built.', in_reply_to: assignId })).isError).toBe(false)
  expect(readBox(world, coordinatorBox, 'new')).toMatchObject([{ kind: 'done', in_reply_to: assignId, from: unitAt(12), issue: 12 }])
})

// contract: only a delegated unit opens a conversation with send: a coordinator, and a unit whose coordinator no longer runs, are refused
test('a coordinator opens no conversation with send, and a unit with no running coordinator is refused', async ($, on) => {
  const world = arrange(on)
  expect((await send($, { kind: 'question', body: 'x' })).text).toContain('a coordinator messages a unit with unit_prompt')
  world.files.delete(scopeFile('sid'))
  become(world, unitSession)
  expect((await send($, { kind: 'question', body: 'x' })).text).toContain('no running coordinator delegates #12')
  expect([...world.files.keys()].filter(path => path.includes('/new/'))).toEqual([])
})

/**
 * Replaces the coordinator's process, as a restart or a resume of its session does: the old process ends and a new one runs.
 * @param world - The world.
 * @param pid - The new process.
 * @param start - Its start time in clock ticks.
 */
function replaceProcess(world: World, pid: number, start: string): void {
  world.files.delete(`/proc/${coordinatorHost.pid}/stat`)
  world.files.set(`/proc/${pid}/stat`, buildStat(pid, start))
  world.files.set('/proc/self/stat', buildStat(pid, start))
}

// contract: a coordinator's start or resume records its new process at once, so a unit's send right after it, with no tick in between, reaches the coordinator
test('a unit\'s send right after its coordinator resumes reaches the coordinator', async ($, on) => {
  const world = arrange(on)
  replaceProcess(world, 321, '4500')
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  become(world, unitSession)
  expect((await send($, { kind: 'question', body: 'Store A or B?' })).isError).toBe(false)
  expect(readBox(world, coordinatorBox, 'new')).toMatchObject([{ kind: 'question', from: unitAt(12) }])
})

// contract: a coordinator whose process ended and that was not resumed is still judged gone, and a unit's send is refused
test('a unit\'s send is refused while its ended coordinator is not resumed', async ($, on) => {
  const world = arrange(on)
  world.files.delete(`/proc/${coordinatorHost.pid}/stat`)
  become(world, unitSession)
  expect((await send($, { kind: 'question', body: 'x' })).text).toContain('no running coordinator delegates #12')
  expect(readBox(world, coordinatorBox, 'new')).toEqual([])
})

// contract: a coordinator with a scope nudges its live unit with one send to the unit's spawn-record session id, text mail <id>.1 for <issue>, and the nudge's SendMessage passes the coordinator's tool.call and tool.check guards
test('a coordinator\'s unit_prompt nudges the unit\'s session, and the nudge passes the coordinator\'s guards', async ($, on) => {
  const world = arrange(on)
  world.guards.engine = $
  const answer = await callModTool($, 'unit_prompt', { number: 12, text: 'Build the store.', kind: 'assign' })
  const [message] = readBox(world, unitBox, 'new')
  expect(world.sends.map(({ to, text, deny }) => ({ to, text, deny }))).toEqual([{ to: unitSession, text: `mail ${message!.id}.1 for ${unitAt(12)}`, deny: undefined }])
  expect(world.sends[0]?.decision).not.toBe('deny')
  expect(answer.text).toContain('queued')
  expect(answer.text).not.toContain('starts a turn')
})

// contract: a refused nudge (receiver gone) is named with the engine's reason in the tool's answer, never read as delivered, and the mail stays in the receiver's new/
test('a nudge the engine refuses is named with its reason, and the mail waits in new/', async ($, on) => {
  const world = arrange(on, { sendAnswer: () => ({ isDelivered: false, reason: 'no live session on this machine has id unit-12' }) })
  const answer = await callModTool($, 'unit_prompt', { number: 12, text: 'Build the store.', kind: 'assign' })
  expect(answer.isError).toBe(false)
  expect(answer.text).toContain('was refused (no live session on this machine has id unit-12)')
  expect(answer.text).toContain('waits in its new/')
  expect(answer.text).not.toContain('queued')
  expect(readBox(world, unitBox, 'new')).toHaveLength(1)
})

// contract: a receiver session id that cannot be read sends no nudge, says so, and leaves the mail in new/; mail to the user's mailbox sends no nudge and says nothing of one
test('an unreadable receiver session id sends no nudge and says so; mail to the user sends none', async (_$, on) => {
  const failing = { isOn: true }
  const world = arrange(on, { failRead: path => failing.isOn && path === `${records}/spawn/12.json` })
  const port = createTestPort(world)
  const sent = await sendNudged(port, { kind: 'inform', to: unitAt(12), issue: 12, body: 'Unaddressed.' })
  expect(sent.isOk && sent.value.nudge.kind).toBe('unaddressed')
  expect(sent.isOk ? describeNudge(sent.value.nudge) : '').toContain('No nudge was sent, since the receiver\'s session id cannot be read')
  failing.isOn = false
  const toUser = await sendNudged(port, { kind: 'inform', author: 'mod', to: 'user', issue: 12, body: 'For you.' })
  expect(toUser.isOk && describeNudge(toUser.value.nudge)).toBe('')
  expect(world.sends).toEqual([])
  expect(readBox(world, unitBox, 'new').map(mail => mail.body)).toEqual(['Unaddressed.'])
})
