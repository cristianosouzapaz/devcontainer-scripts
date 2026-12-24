import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { readDeadLetter as readLetter } from '../../hooks/core/mail-retry'
import { minuteMs, replyDeadlineMs, tickMs } from '../../hooks/core/timing'
import { turnStallMs } from '../../hooks/domain/liveness'
import { createEmptySession } from '../../hooks/domain/records'
import { coordinator } from '../support/builders'
import { callModTool, enterOwnPrompt, inside } from '../support/helpers'
import { createHerdr } from '../support/herdr'
import type { AgentStatus, HerdrHost } from '../support/herdr'
import { test } from '../support/kit'
import { become, mailBox, mailNudge, readBox, startNewLifetime, unitSession, unitAt } from '../support/mail'
import type { Mail } from '../support/mail'
import { buildScope, buildStat, common, coordinatorHost, createTestPort, createWorld, markSpawned, records, root, scopeFile, deleteHostRecord, seedHostRecord } from '../support/world'
import type { Options, World } from '../support/world'

/** A dead letter as its record holds it. */
interface DeadLetter { v: number; id: string; reason: string; at: string; envelope: Mail }

/** A hosted world: the world, the fake herdr holding the unit's spawn workspace and the coordinator's pane, and whether herdr's agent reads fail. */
interface Hosted { world: World; herdr: HerdrHost; fault: { isDown: boolean } }

/** The coordinator's mailbox. */
const coordinatorBox = mailBox('coordinator-sid')
/** The mailbox of issue 12's unit. */
const unitBox = mailBox(12)
/** The coordinator's pane, whose host handle its session start records in its scope. */
const coordinatorPane = inside.HERDR_PANE_ID
/** The unit's pane in its spawn workspace. */
const unitPane = 'w1:p1'
/** The unit session's process, which its host record names and /proc shows alive. */
const unitProcess = { pid: 300, pidStart: '8000' }
/** The coordinator's transcript, whose age tells whether its turn is still running. */
const coordinatorTranscript = '/claude/projects/-repo/sid.jsonl'
/** The unit's transcript in its worktree's project folder. */
const unitTranscript = `/claude/projects/-wt-12/${unitSession}.jsonl`
/** Each way the receiver's turn state cannot be read, how a test brings it about, and the world options it needs. */
const unknowns: Array<[string, (world: World, hosted: Hosted) => void, Options]> = [
  ['herdr\'s answer is unreadable', (_world, { fault }) => { fault.isDown = true }, {}],
  ['herdr reports the agent status unknown', (_world, { herdr }) => { herdr.panes![coordinatorPane]!.status = 'unknown' }, {}],
  ['the coordinator\'s scope records no host handle', world => { world.files.set(scopeFile('sid'), buildScope('sid', [12])) }, {}],
  ['no transcript is found', world => { world.files.delete(coordinatorTranscript) }, {}],
  ['the transcript cannot be read', () => undefined, { statFails: path => path.endsWith('/sid.jsonl'), listFails: directory => directory === '/claude/projects' }],
]

/**
 * Writes a session's transcript as last changed at a time.
 * @param world - The world.
 * @param path - The transcript.
 * @param at - When it last changed, in epoch ms.
 */
function writeTranscript(world: World, path: string, at: number): void {
  world.files.set(path, '{}\n')
  world.modified.set(path, at)
}

/**
 * Reads the attempts of one message waiting in a mailbox's new/.
 * @param world - The world.
 * @param box - The mailbox.
 * @param id - The message's id.
 * @returns The attempt numbers.
 */
const readAttempts = (world: World, box: string, id: string): number[] => readBox(world, box, 'new').filter(mail => mail.id === id).map(mail => mail.attempt)

/**
 * Builds a coordinator world, session sid, that delegates issue 12 to the unit session spawn started for it, with the tick registered.
 * Both receivers run inside herdr, idle, their transcripts settled long before any message.
 * @param $ - The engine.
 * @param on - The test's hook registration.
 * @param changes - Further world options.
 * @returns The world, in the coordinator's session.
 */
const arrange = async ($: Engine, on: Parameters<typeof createWorld>[0], changes: Options = {}): Promise<World> => (await arrangeHosted($, on, undefined, changes)).world

/**
 * Builds the world arrange builds, with herdr's view of the receivers set: the coordinator's process and the unit's, each with its host
 * record and a transcript last written long before any message.
 * @param $ - The engine.
 * @param on - The test's hook registration.
 * @param statuses - herdr's agent status by pane, the unit's in its spawn workspace; both receivers idle by default.
 * @param changes - Further world options.
 * @returns The world, in the coordinator's session, the fake herdr and its fault.
 */
async function arrangeHosted($: Engine, on: Parameters<typeof createWorld>[0], statuses: Record<string, AgentStatus> = { [coordinatorPane]: 'idle', [unitPane]: 'idle' },
  changes: Options = {}): Promise<Hosted> {
  const { [unitPane]: unit, ...panes } = statuses
  const herdr: HerdrHost = { workspaces: [{ id: 'w1', label: 'wa-spawn:12', path: '/wt/12', agent: { status: unit ?? 'unknown', name: 'issue-12' } }],
    panes: Object.fromEntries(Object.entries(panes).map(([pane, status]) => [pane, { status }])) }
  const fault = { isDown: false }
  const server = createHerdr(herdr)
  const herdrReply: Options['herdrReply'] = args => fault.isDown && args[0] === 'agent' && args[1] === 'get' ? { exitCode: 1, stderr: 'no server' } : server(args)
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, herdrEnv: { ...inside, CLAUDE_CONFIG_DIR: '/claude' }, herdrReply, ...changes })
  world.files.set(scopeFile('sid'), buildScope('sid', [12]))
  markSpawned(world, [12], unitSession, () => '/wt/12')
  world.seedChat(unitSession, createEmptySession(unitSession))
  // why: the retry runs on the session's tick, which session start registers.
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  world.files.set(`/proc/${coordinatorHost.pid}/stat`, buildStat(coordinatorHost.pid, coordinatorHost.pidStart))
  seedHostRecord(world, unitSession, JSON.stringify({ ...coordinatorHost, ...unitProcess }))
  world.files.set(`/proc/${unitProcess.pid}/stat`, buildStat(unitProcess.pid, unitProcess.pidStart))
  writeTranscript(world, coordinatorTranscript, world.clock.now() - 10 * minuteMs)
  writeTranscript(world, unitTranscript, world.clock.now() - 10 * minuteMs)
  return { world, herdr, fault }
}

/**
 * Lets the clock run tick by tick in the world's session.
 * @param world - The world.
 * @param ms - How long.
 */
async function wait(world: World, ms: number): Promise<void> {
  if (ms <= 0) return
  await world.clock.advance(tickMs)
  await world.clock.settle()
  await wait(world, ms - tickMs)
}

/**
 * Has the coordinator take turns of three minutes each, as other units' mail would start them, each writing its transcript at its end.
 * @param world - The world.
 * @param turns - How many turns.
 */
async function takeTurns(world: World, turns: number): Promise<void> {
  if (turns <= 0) return
  await wait(world, 3 * tickMs)
  writeTranscript(world, coordinatorTranscript, world.clock.now())
  await takeTurns(world, turns - 1)
}

/**
 * Lets a question's reply deadline pass in the unit's session, then has the coordinator read the repeat.
 * @param $ - The engine.
 * @param world - The world, in the unit's session, and again in it after.
 */
async function letRepeatArrive($: Engine, world: World): Promise<void> {
  await wait(world, replyDeadlineMs)
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  become(world, unitSession)
}

/**
 * Arms a fault that fails the link of files into a mailbox's new/, whether the session runs `ln` itself or a lock holder links it.
 * @param box - The mailbox.
 * @param times - How many links fail once armed.
 * @returns The fault, and the world options that apply it to both links.
 */
function failLinks(box: string, times = 1): { fault: { isArmed: boolean }; options: Options } {
  const fault = { isArmed: false }
  const left = { count: times }
  const isHit = (target: string): boolean => {
    if (!fault.isArmed || !target.startsWith(`${box}/new/`)) return false
    left.count -= 1
    if (left.count <= 0) fault.isArmed = false
    return true
  }
  return { fault, options: {
    beforeRun: argv => { if (argv[0] === 'ln' && isHit(argv.at(-1) ?? '')) throw new Error('disk full') },
    linkFails: target => isHit(target) ? 'No space left on device' : undefined,
  } }
}

/**
 * Reads a message's dead letter.
 * @param world - The world.
 * @param id - The message's id.
 * @returns The record, or undefined when none was written.
 */
const readDeadLetter = (world: World, id: string): DeadLetter | undefined => {
  const text = world.files.get(`${records}/deadletters/${id}.json`)
  return text === undefined ? undefined : JSON.parse(text) as DeadLetter
}

/**
 * Has the unit ask its coordinator a question, read by the coordinator; the world ends in the unit's session.
 * @param $ - The engine.
 * @param world - The world.
 * @returns The question's id.
 */
async function askAndRead($: Engine, world: World): Promise<string> {
  become(world, unitSession)
  expect((await callModTool($, 'send', { kind: 'question', body: 'Memory or disk?', options: ['Memory', 'Disk'] })).isError).toBe(false)
  const [question] = readBox(world, coordinatorBox, 'new')
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).toContain('Memory or disk?')
  become(world, unitSession)
  return question!.id
}

// contract: every conversation ends in a reply or a dead letter: a question acked and not answered gets a repeat once per reply deadline, and after attempt 3 is dead-lettered as the record { v, id, reason, at, envelope } and returned once to its sender as a mod-written inform naming the reason and carrying its text
test('an unanswered question is repeated once per deadline and returned to its sender after three attempts', async ($, on) => {
  const world = await arrange($, on)
  const id = await askAndRead($, world)
  await wait(world, replyDeadlineMs - tickMs)
  expect(readBox(world, coordinatorBox, 'new')).toEqual([])
  for (const attempt of [2, 3]) {
    await wait(world, tickMs)
    expect(readBox(world, coordinatorBox, 'new').map(mail => [mail.id, mail.attempt])).toEqual([[id, attempt]])
    become(world, 'sid')
    expect(await enterOwnPrompt($, mailNudge)).toContain(`repeat, attempt ${attempt}`)
    become(world, unitSession)
    await wait(world, replyDeadlineMs - tickMs)
  }
  expect(readDeadLetter(world, id)).toBeUndefined()
  await wait(world, tickMs)
  const letter = readDeadLetter(world, id)
  expect(Object.keys(letter ?? {}).sort()).toEqual(['at', 'envelope', 'id', 'reason', 'v'])
  expect(letter).toMatchObject({ v: 1, id, reason: 'not replied to after 3 attempts', envelope: { id, kind: 'question', attempt: 3, body: 'Memory or disk?' } })
  expect(readBox(world, unitBox, 'new')).toMatchObject([{ id: `${id}-returned`, kind: 'inform', from: unitAt(12), author: 'mod', issue: 12 }])
  expect(readBox(world, unitBox, 'new')[0]!.body).toBe(`Returned: your question ${id} to coordinator-sid about #12 was not delivered: not replied to after 3 attempts. Its text:\nMemory or disk?`)
  await wait(world, 3 * replyDeadlineMs)
  expect(readBox(world, coordinatorBox, 'new')).toEqual([])
  expect(readBox(world, unitBox, 'new')).toHaveLength(1)
})

// contract: a question acked by a coordinator whose scope's host handle herdr reports working gets no repeat past the reply deadline
test('a question to a coordinator herdr reports working is not repeated', async ($, on) => {
  const { world } = await arrangeHosted($, on, { 'c:p1': 'working' })
  world.files.set(scopeFile('sid'), JSON.stringify({ ...JSON.parse(buildScope('sid', [12])) as object, hostHandle: 'pane:c:p1' }))
  const id = await askAndRead($, world)
  await wait(world, replyDeadlineMs + tickMs)
  expect(readAttempts(world, coordinatorBox, id)).toEqual([])
})

// contract: a question to a coordinator herdr reports idle is repeated only once its transcript has settled for a tick past the reply deadline
test('a question to an idle coordinator whose turn has not settled waits for it to settle', async ($, on) => {
  const { world } = await arrangeHosted($, on)
  const id = await askAndRead($, world)
  // why: the turn the question started ends 30 s after the deadline's tick, between two ticks.
  writeTranscript(world, coordinatorTranscript, world.clock.now() + replyDeadlineMs + tickMs / 2)
  await wait(world, replyDeadlineMs + tickMs)
  expect(readAttempts(world, coordinatorBox, id)).toEqual([])
  await wait(world, tickMs)
  expect(readAttempts(world, coordinatorBox, id)).toEqual([2])
})

for (const status of ['idle', 'done'] as const) {
  // contract: a question to a coordinator herdr reports idle or done, its transcript settled before the ack, is repeated at the reply deadline
  test(`a question to a coordinator herdr reports ${status} is repeated at the reply deadline`, async ($, on) => {
    const { world } = await arrangeHosted($, on, { [coordinatorPane]: status })
    const id = await askAndRead($, world)
    await wait(world, replyDeadlineMs - tickMs)
    expect(readAttempts(world, coordinatorBox, id)).toEqual([])
    await wait(world, tickMs)
    expect(readAttempts(world, coordinatorBox, id)).toEqual([2])
  })
}

// contract: later turns never move a reply deadline: a receiver idle and settled at a tick past the deadline gets the repeat, however recent its last turn
test('a coordinator taking other turns gets the repeat once idle and settled', async ($, on) => {
  const { world, herdr } = await arrangeHosted($, on, { [coordinatorPane]: 'working' })
  const id = await askAndRead($, world)
  await takeTurns(world, 6)
  await wait(world, tickMs)
  expect(readAttempts(world, coordinatorBox, id)).toEqual([])
  herdr.panes![coordinatorPane]!.status = 'idle'
  await wait(world, tickMs)
  expect(readAttempts(world, coordinatorBox, id)).toEqual([2])
})

for (const status of ['working', 'blocked'] as const) {
  // contract: a question to a coordinator herdr reports working or blocked is never repeated nor dead-lettered, however long its turn
  test(`a question to a coordinator herdr reports ${status} is never repeated`, async ($, on) => {
    const { world } = await arrangeHosted($, on, { [coordinatorPane]: status })
    const id = await askAndRead($, world)
    await wait(world, 25 * minuteMs)
    expect(readAttempts(world, coordinatorBox, id)).toEqual([])
    expect(readDeadLetter(world, id)).toBeUndefined()
  })
}

// contract: a coordinator working with a transcript older than the turn-stall limit is still never repeated: a live but silent turn is liveness's
test('a question to a coordinator working past the turn-stall limit is never repeated', async ($, on) => {
  const { world } = await arrangeHosted($, on, { [coordinatorPane]: 'working' })
  writeTranscript(world, coordinatorTranscript, world.clock.now() - turnStallMs(30) - minuteMs)
  const id = await askAndRead($, world)
  await wait(world, 3 * replyDeadlineMs + tickMs)
  expect(readAttempts(world, coordinatorBox, id)).toEqual([])
  expect(readDeadLetter(world, id)).toBeUndefined()
})

// contract: a resumed coordinator's session start records its current pane's host handle in its scope, so its old pane is never read
test('a coordinator resumed in a new pane is judged by that pane', async ($, on) => {
  const { world } = await arrangeHosted($, on, { [coordinatorPane]: 'idle', 'old pane': 'working' })
  world.files.set(scopeFile('sid'), JSON.stringify({ ...JSON.parse(buildScope('sid', [12])) as object, hostHandle: 'pane:old pane' }))
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 'reload' })
  expect(JSON.parse(world.files.get(scopeFile('sid'))!)).toMatchObject({ hostHandle: `pane:${coordinatorPane}` })
  const id = await askAndRead($, world)
  await wait(world, replyDeadlineMs)
  expect(readAttempts(world, coordinatorBox, id)).toEqual([2])
})

// contract: a coordinator's session start inside herdr records its opaque hostHandle, through which a question's liveness read of the coordinator reaches herdr
test('a coordinator is judged through the hostHandle its session start records', async ($, on) => {
  const { world } = await arrangeHosted($, on, { [coordinatorPane]: 'idle' })
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 'reload' })
  const scope = JSON.parse(world.files.get(scopeFile('sid'))!) as Record<string, unknown>
  expect(scope).not.toHaveProperty('paneId')
  expect(typeof scope.hostHandle).toBe('string')
  const id = await askAndRead($, world)
  await wait(world, replyDeadlineMs)
  expect(world.herdrCalls.map(call => call.argv.join(' '))).toContain(`herdr agent get ${coordinatorPane}`)
  expect(readAttempts(world, coordinatorBox, id)).toEqual([2])
})

// contract: outside herdr a coordinator's session start removes the host handle from its scope, so its turn state is unknown and the deadline runs from the ack
test('a coordinator started outside herdr records no host handle', async ($, on) => {
  const world = await arrange($, on, { herdrEnv: {} })
  world.files.set(scopeFile('sid'), JSON.stringify({ ...JSON.parse(buildScope('sid', [12])) as object, hostHandle: 'pane:old pane' }))
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 'reload' })
  expect(JSON.parse(world.files.get(scopeFile('sid'))!)).not.toHaveProperty('hostHandle')
  const id = await askAndRead($, world)
  await wait(world, replyDeadlineMs)
  expect(readAttempts(world, coordinatorBox, id)).toEqual([2])
})

// contract: a receiver whose host record says its session is gone is repeated at the reply deadline, whatever its unit host reports of it
test('a question to a coordinator whose session is gone is repeated at the reply deadline', async ($, on) => {
  const { world } = await arrangeHosted($, on, { [coordinatorPane]: 'working' })
  seedHostRecord(world, 'sid', JSON.stringify({ ...coordinatorHost, pid: 999, pidStart: '1' }))
  const id = await askAndRead($, world)
  await wait(world, replyDeadlineMs)
  expect(readAttempts(world, coordinatorBox, id)).toEqual([2])
})

// contract: two transcripts of the receiver's session in different project folders: the latest write counts
test('the latest of two transcripts of the receiver counts', async ($, on) => {
  const { world } = await arrangeHosted($, on)
  const id = await askAndRead($, world)
  writeTranscript(world, '/claude/projects/-other/sid.jsonl', world.clock.now() + replyDeadlineMs + tickMs / 2)
  await wait(world, replyDeadlineMs + tickMs)
  expect(readAttempts(world, coordinatorBox, id)).toEqual([])
  await wait(world, tickMs)
  expect(readAttempts(world, coordinatorBox, id)).toEqual([2])
})

for (const [name, cause, options] of unknowns) {
  // contract: a receiver whose turn state cannot be read keeps the deadline from the ack, and a dead letter it leads to names the unknown state at the attempt that expired, in its record and in the return to its sender, never the receiver as idle
  test(`when ${name}, the deadline runs from the ack and the dead letter names the unknown turn state`, async ($, on) => {
    const hosted = await arrangeHosted($, on, undefined, options)
    const { world } = hosted
    cause(world, hosted)
    const id = await askAndRead($, world)
    await wait(world, replyDeadlineMs - tickMs)
    expect(readAttempts(world, coordinatorBox, id)).toEqual([])
    await wait(world, tickMs)
    expect(readAttempts(world, coordinatorBox, id)).toEqual([2])
    become(world, 'sid')
    await enterOwnPrompt($, mailNudge)
    become(world, unitSession)
    await letRepeatArrive($, world)
    await wait(world, replyDeadlineMs)
    const reason = readDeadLetter(world, id)?.reason ?? ''
    expect(reason).toMatch(/^not replied to after 3 attempts; the receiver's turn state was unknown at attempt 3 \(.+\)$/)
    const returned = readBox(world, unitBox, 'new').find(mail => mail.id === `${id}-returned`)
    expect(returned?.body).toContain(reason)
    expect(readBox(world, unitBox, 'new').some(mail => /\bidle\b/.test(mail.body))).toBe(false)
  })
}

// contract: a dead letter whose return to its sender fails is still recorded, never rewritten, and the return is never sent again, by the sender's ticks or a coordinator's
test('a dead letter whose return to its sender fails is kept and never returned later', async ($, on) => {
  const { fault, options } = failLinks(unitBox)
  const world = await arrange($, on, options)
  const id = await askAndRead($, world)
  await letRepeatArrive($, world)
  await letRepeatArrive($, world)
  fault.isArmed = true
  await wait(world, replyDeadlineMs)
  expect(fault.isArmed).toBe(false)
  const record = world.files.get(`${records}/deadletters/${id}.json`)
  expect(readDeadLetter(world, id)).toMatchObject({ id, reason: 'not replied to after 3 attempts' })
  await wait(world, 2 * tickMs)
  become(world, 'sid')
  await wait(world, 2 * tickMs)
  expect(readBox(world, unitBox, 'new').filter(mail => mail.id === `${id}-returned`)).toEqual([])
  expect(world.files.get(`${records}/deadletters/${id}.json`)).toBe(record)
})

// contract: a reply after its message's dead letter is delivered to the sender and recorded as a create-once sibling, never on the dead letter
test('a reply after the dead letter reaches the sender and is recorded beside the dead letter', async ($, on) => {
  const world = await arrange($, on)
  const id = await askAndRead($, world)
  await letRepeatArrive($, world)
  await letRepeatArrive($, world)
  await wait(world, replyDeadlineMs)
  const record = world.files.get(`${records}/deadletters/${id}.json`)
  expect(record).toBeDefined()
  become(world, 'sid')
  const late = await callModTool($, 'send', { kind: 'answer', body: 'Memory.', in_reply_to: id })
  expect(late.isError).toBe(false)
  expect(late.text).toContain('recorded on that dead letter')
  expect(readBox(world, unitBox, 'new').filter(mail => mail.kind === 'answer')).toMatchObject([{ in_reply_to: id, body: 'Memory.' }])
  expect(world.files.get(`${records}/deadletters/${id}.json`)).toBe(record)
  expect(JSON.parse(world.files.get(`${records}/deadletters/${id}.reply-${id}-re-coordinator-sid`) ?? '{}')).toMatchObject({ id, reply: `${id}-re-coordinator-sid` })
})

// contract: a late reply, after a deadline but before the dead letter, closes its conversation: no further attempt and no dead letter
test('a late answer after a repeat closes the question', async ($, on) => {
  const world = await arrange($, on)
  const id = await askAndRead($, world)
  await wait(world, replyDeadlineMs)
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).toContain('repeat, attempt 2')
  expect((await callModTool($, 'send', { kind: 'answer', body: 'Disk.', in_reply_to: id })).text).not.toContain('dead letter')
  become(world, unitSession)
  await wait(world, 3 * replyDeadlineMs)
  expect(readBox(world, coordinatorBox, 'new')).toEqual([])
  expect(readDeadLetter(world, id)).toBeUndefined()
})

// contract: an assign not acked waits in new/ on the receiver's liveness, never repeated nor dead-lettered however long its turn, and is delivered once
test('an unacknowledged assign to a unit in one long turn stays in new/ and is delivered once at its Stop', async ($, on) => {
  const world = await arrange($, on)
  become(world, unitSession)
  await $.turn.start({ text: 'verify', turnId: 't' })
  become(world, 'sid')
  expect((await callModTool($, 'unit_prompt', { number: 12, text: 'Then B.', kind: 'assign' })).isError).toBe(false)
  const [assign] = readBox(world, unitBox, 'new')
  await wait(world, 10 * minuteMs)
  expect(readBox(world, unitBox, 'new').map(mail => [mail.id, mail.attempt])).toEqual([[assign!.id, 1]])
  expect(readDeadLetter(world, assign!.id)).toBeUndefined()
  become(world, unitSession)
  expect((await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never)).block).toContain('Then B.')
  expect(readBox(world, unitBox, 'new')).toEqual([])
  expect(readBox(world, unitBox, 'cur').map(mail => mail.id)).toEqual([assign!.id])
})

// contract: a unit's inform, read by its coordinator and never answered, gets no new attempt and no dead letter
test('a unit\'s inform read and never answered is neither repeated nor dead-lettered', async ($, on) => {
  const world = await arrange($, on)
  become(world, unitSession)
  expect((await callModTool($, 'send', { kind: 'inform', body: 'Found a fact.' })).isError).toBe(false)
  const [inform] = readBox(world, coordinatorBox, 'new')
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).toContain('Found a fact.')
  become(world, unitSession)
  await wait(world, 4 * replyDeadlineMs)
  expect(readBox(world, coordinatorBox, 'new')).toEqual([])
  expect(readBox(world, coordinatorBox, 'cur').map(mail => [mail.id, mail.attempt])).toEqual([[inform!.id, 1]])
  expect(readDeadLetter(world, inform!.id)).toBeUndefined()
})

// contract: the retry's repeat nudges its receiver's session with the repeat's own attempt, so an idle receiver wakes for it
test('a repeat written by the retry nudges the receiver with mail <id>.2', async ($, on) => {
  const world = await arrange($, on)
  const id = await askAndRead($, world)
  await wait(world, replyDeadlineMs)
  expect(readAttempts(world, coordinatorBox, id)).toEqual([2])
  expect(world.sends.filter(sent => sent.text.startsWith(`mail ${id}.`)).map(({ to, text }) => ({ to, text }))).toEqual([
    { to: 'sid', text: `mail ${id}.1 for coordinator-sid` }, { to: 'sid', text: `mail ${id}.2 for coordinator-sid` },
  ])
})

// contract: a repeat whose write fails is never dead-lettered: its attempt is written at the next tick
test('a repeat whose write fails is not dead-lettered and is sent at the next tick', async ($, on) => {
  const fault = { isArmed: false }
  const world = await arrange($, on, { writeFails: path => {
    if (!fault.isArmed || !path.startsWith(`${coordinatorBox}/tmp/`)) return undefined
    fault.isArmed = false
    return `EIO: i/o error, write '${path}'`
  } })
  const id = await askAndRead($, world)
  fault.isArmed = true
  await wait(world, replyDeadlineMs)
  expect(fault.isArmed).toBe(false)
  expect(readAttempts(world, coordinatorBox, id)).toEqual([])
  expect(readDeadLetter(world, id)).toBeUndefined()
  await wait(world, tickMs)
  expect(readAttempts(world, coordinatorBox, id)).toEqual([2])
  expect(readDeadLetter(world, id)).toBeUndefined()
})

/**
 * Lists the reminders the world's sessions sent for one attempt of a message.
 * @param world - The world.
 * @param id - The message's id.
 * @param attempt - The attempt.
 * @returns Their texts, in order.
 */
const readReminders = (world: World, id: string, attempt: number): string[] =>
  world.sends.map(sent => sent.text).filter(text => text.startsWith(`mail ${id}.${attempt} for `) && text.includes('(reminder, process '))

// contract: an attempt unread in new/ a reply deadline after its file's time gets exactly one reminder per receiver process, with its own text; the envelope and its file stay as they are, and an unknown process allows none
test('an attempt left unread gets one reminder per receiver process, never changing its envelope', async ($, on) => {
  const world = await arrange($, on)
  seedHostRecord(world, 'sid', JSON.stringify(coordinatorHost))
  become(world, unitSession)
  expect((await callModTool($, 'send', { kind: 'question', body: 'Memory or disk?' })).isError).toBe(false)
  const [question] = readBox(world, coordinatorBox, 'new')
  const file = `${coordinatorBox}/new/${question!.id}.1.json`
  const before = world.files.get(file)
  world.modified.set(file, world.clock.now())
  await wait(world, replyDeadlineMs - tickMs)
  expect(readReminders(world, question!.id, 1)).toEqual([])
  await wait(world, 3 * tickMs)
  const [first] = readReminders(world, question!.id, 1)
  expect(readReminders(world, question!.id, 1)).toEqual([`mail ${question!.id}.1 for coordinator-sid (reminder, process ${coordinatorHost.pid}-${coordinatorHost.pidStart})`])
  expect(world.files.get(file)).toBe(before)
  expect(readAttempts(world, coordinatorBox, question!.id)).toEqual([1])
  // why: a new receiver process runs, so its record names a live process, which no prune removes.
  world.files.set('/proc/4321/stat', buildStat(4321, '9999'))
  seedHostRecord(world, 'sid', JSON.stringify({ ...coordinatorHost, pid: 4321, pidStart: '9999' }))
  await wait(world, 2 * tickMs)
  const reminders = readReminders(world, question!.id, 1)
  expect(reminders).toHaveLength(2)
  expect(reminders[1]).not.toBe(first)
  deleteHostRecord(world, 'sid')
  await wait(world, 2 * tickMs)
  expect(readReminders(world, question!.id, 1)).toHaveLength(2)
})

// contract: a repeat whose file is fresh in new/ is not reminded of before its own reply deadline from that file's time
test('a fresh repeat is not reminded of before its own deadline', async ($, on) => {
  const world = await arrange($, on)
  const id = await askAndRead($, world)
  await wait(world, replyDeadlineMs)
  const repeat = `${coordinatorBox}/new/${id}.2.json`
  expect(world.files.has(repeat)).toBe(true)
  world.modified.set(repeat, world.clock.now())
  await wait(world, replyDeadlineMs - 2 * tickMs)
  expect(readReminders(world, id, 2)).toEqual([])
  await wait(world, 3 * tickMs)
  expect(readReminders(world, id, 2)).toHaveLength(1)
})

// contract: a dead letter of a question its unit sent from a lifetime that ended is recorded and returned to no one: no unit mailbox of either lifetime gets mail
test('a dead letter of a question from an ended unit lifetime is returned to no one', async ($, on) => {
  const ending = { isArmed: false, id: '' }
  const holder: { world?: World } = {}
  const world = await arrange($, on, {
    // why: the retry has read its own attempt when the lifetime ends, as one paused there and released after a retirement and a fresh spawn is.
    failRead: path => {
      if (ending.isArmed && holder.world && path.startsWith(`${coordinatorBox}/`) && path.includes(`/${ending.id}.3.`)) {
        ending.isArmed = false
        startNewLifetime(holder.world, 12)
      }
      return false
    },
  })
  holder.world = world
  const id = await askAndRead($, world)
  ending.id = id
  await letRepeatArrive($, world)
  await letRepeatArrive($, world)
  await wait(world, replyDeadlineMs - tickMs)
  ending.isArmed = true
  await wait(world, tickMs)
  expect(ending.isArmed).toBe(false)
  expect(readDeadLetter(world, id)).toMatchObject({ id, reason: 'not replied to after 3 attempts' })
  expect([...world.files.keys()].filter(path => /\/mail\/12_[0-9a-f]{16}\/new\//.test(path))).toEqual([])
})

// contract: a dead letter's read tells a letter never written from one that cannot be read or holds another shape, never throwing or reading either as none
test('a dead letter read tells absent from unreadable and from a record of another shape', async (_$, on) => {
  const options: Options = {}
  const world = createWorld(on, { branch: 'main' }, options)
  const port = createTestPort(world)
  expect((await readLetter(port, common, 'd1')).kind).toBe('absent')
  world.files.set(`${records}/deadletters/d1.json`, '{"v":1}')
  const invalid = await readLetter(port, common, 'd1')
  expect(invalid.kind === 'unreadable' && invalid.failure.error).toContain('it is not a dead letter of d1')
  options.failRead = path => path === `${records}/deadletters/d1.json`
  expect((await readLetter(port, common, 'd1')).kind).toBe('unreadable')
})
