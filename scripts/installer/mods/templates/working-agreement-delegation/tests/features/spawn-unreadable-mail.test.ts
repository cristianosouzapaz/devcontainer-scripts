import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'
import { callModTool, readPromptContext } from '../support/helpers'
import type { HerdrWorkspace } from '../support/herdr'
import { test } from '../support/kit'
import { mailBox, readBox, unitAt, followEpoch } from '../support/mail'
import type { Mail } from '../support/mail'
import { rebindIssues } from '../../hooks/core/rebind'
import { closeOpenAssign } from '../../hooks/core/spawn'
import { escalateUnit } from '../../hooks/core/unit-escalate'
import { readDeclaringSession } from '../../hooks/core/unit-session'
import { readUnitSession, withSpawnLock } from '../../hooks/core/spawn-record'
import { succeed } from '../../hooks/lib/result'
import { escalateIdleUnits, escalateIdleUnitsOnTick } from '../../hooks/core/escalation'
import { closeIdleUnits } from '../../hooks/core/unit-close'
import { buildScope, createTestPort, createWorld, markSpawned, records, scopeFile, testEpoch, makeUnitBoxes } from '../support/world'
import type { Options, World } from '../support/world'
import { invalidRecord, namedAgent, runAs, serveUnit, createAgent, takeMail, repository, createSpawnWorld, herdrRuns, unitArgvs, flagValue, spawnCheap, readSpawnRecord, spawnPastHostWait, promptOf, hostWaitMs } from '../support/spawn'
import type { Agent } from '../support/spawn'

/** A read fault on a spawn record: whether it is armed, and how many reads it saw since. */
interface CountedFault { isArmed: boolean; reads: number }

/** A read fault on a spawn record, and the world option that applies it. */
interface RecordReadFault { fault: CountedFault; options: Options }
/** The fixed text of a start prompt: it names the waiting message, never its content. */
const startPrompt = /^mail [0-9a-f-]+ waiting$/

/** Each writer of a spawn record a retirement may mark: its name, the fields the record holds beside the mark, and how a test drives it. */
const markedWriters: [string, Record<string, unknown>, (world: World, agent: { isWorking: boolean }) => Promise<unknown>][] = [
  ['the close sweep closing an idle unit', { isClosing: true }, world => closeIdleUnits(createTestPort(world))],
  ['the close sweep deferring a working unit', { isClosing: true }, (world, agent) => { agent.isWorking = true; return closeIdleUnits(createTestPort(world)) }],
  ['the close sweep clearing the closing mark of an unstarted unit', { isClosing: true, isStarted: false }, world => closeIdleUnits(createTestPort(world))],
  ['the escalation sweep clearing a request', { escalation: 'r' }, world => escalateIdleUnits(createTestPort(world))],
  ['the escalation sweep sending a kept notice', { escalationUndelivered: 'kept notice' }, world => escalateIdleUnitsOnTick(createTestPort(world))],
]

/**
 * Builds a read fault on issue 12's spawn record that, once armed, lets the given number of reads through and fails every later one.
 * @param after - The reads let through once armed.
 * @returns The fault and its failRead option.
 */
function failRecordReads(after: number): RecordReadFault {
  const fault: CountedFault = { isArmed: false, reads: 0 }
  return { fault, options: { failRead: path => fault.isArmed && path === `${records}/spawn/12.json` && ++fault.reads > after } }
}

// contract: spawn on an unreadable spawn record names the record, says nothing started and writes nothing, never reading it as a unit never started
test('spawn on a spawn record that is no valid record names it, starts nothing and leaves it byte-for-byte unchanged', async ($, on) => {
  const { world } = await spawnCheap($, on)
  world.files.set(`${records}/spawn/12.json`, invalidRecord)
  const starts = herdrRuns(world, 'agent start').length
  const result = await callModTool($, 'spawn', { number: 12 })
  expect(result.isError).toBe(true)
  // why: spawn reads its own record before any other check, so the refusal names the invalid record rather than a later step.
  expect(result.text).toContain(`spawn refused: the spawn record ${records}/spawn/12.json is unreadable: not a valid spawn record: \`isStarted\` is a string`)
  expect(result.text).toContain('nothing started')
  expect(result.text).not.toContain('no unit spawn started')
  expect(world.files.get(`${records}/spawn/12.json`)).toBe(invalidRecord)
  expect(herdrRuns(world, 'agent start')).toHaveLength(starts)
})

// contract: spawn's read-modify-write of the record, on a record it cannot read, writes nothing and refuses naming the record
test('spawn whose own record read fails after the declaring check refuses naming the record and leaves it unchanged', async ($, on) => {
  const { fault, options } = failRecordReads(1)
  const { world } = await spawnCheap($, on, undefined, options)
  const before = world.files.get(`${records}/spawn/12.json`)
  fault.isArmed = true
  const result = await callModTool($, 'spawn', { number: 12 })
  expect(result.isError).toBe(true)
  expect(result.text).toContain(`the spawn record ${records}/spawn/12.json is unreadable: the read failed (`)
  expect(result.text).toContain('nothing started')
  expect(world.files.get(`${records}/spawn/12.json`)).toBe(before)
})

// contract: closing an open start assignment on an unreadable spawn record under the spawn lock refuses naming the record and writes nothing
test('closing the open start assignment of an unreadable spawn record refuses naming it and leaves it unchanged', async ($, on) => {
  const { world } = await spawnCheap($, on)
  world.files.set(`${records}/spawn/12.json`, invalidRecord)
  const port = createTestPort(world)
  const closed = await withSpawnLock(port, async (locked, _root, held) => succeed(await closeOpenAssign(port, locked, 12, held)))
  expect(closed).toEqual({ isOk: false, error: expect.stringContaining(`the spawn record ${records}/spawn/12.json is unreadable`) })
  expect(world.files.get(`${records}/spawn/12.json`)).toBe(invalidRecord)
})

// contract: an escalation's rewrite of an unreadable spawn record refuses naming it and writes nothing
test('an escalation of an unreadable spawn record refuses naming it and leaves it unchanged', async ($, on) => {
  const { world } = await spawnCheap($, on)
  world.files.set(`${records}/spawn/12.json`, invalidRecord)
  const done = await escalateUnit(createTestPort(world), 12, 'r', { model: 'default' }, true)
  expect(done.isOk).toBe(false)
  expect(done.isOk ? '' : done.error).toContain(`the spawn record ${records}/spawn/12.json is unreadable`)
  expect(world.files.get(`${records}/spawn/12.json`)).toBe(invalidRecord)
})

// contract: escalate_unit on an unreadable spawn record names it and says nothing was escalated, never that no unit spawn started
test('escalate_unit on an unreadable spawn record names it and says nothing escalated', async ($, on) => {
  const { world } = await spawnCheap($, on)
  world.files.set(`${records}/spawn/12.json`, invalidRecord)
  const result = await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })
  expect(result.isError).toBe(true)
  expect(result.text).toContain(`the spawn record ${records}/spawn/12.json is unreadable: not a valid spawn record`)
  expect(result.text).toContain('nothing escalated')
  expect(result.text).not.toContain('no unit spawn started')
  expect(world.files.get(`${records}/spawn/12.json`)).toBe(invalidRecord)
})

// contract: escalate_unit on an issue whose spawn record is proven missing keeps today's negative
test('escalate_unit on an issue never spawned still says no unit spawn started', async ($, on) => {
  const { world } = await spawnCheap($, on)
  world.files.set(scopeFile('sid'), buildScope('sid', [12, 13]))
  expect((await callModTool($, 'escalate_unit', { number: 13, reason: 'r' })).text).toContain('#13 has no unit spawn started')
})

// contract: an escalation request's rewrite of a spawn record it cannot read writes nothing and refuses naming the record
test('an escalation request whose locked read of the record fails records nothing and names the record', async ($, on) => {
  const { fault, options } = failRecordReads(2)
  const { world, agent } = await spawnCheap($, on, undefined, options)
  agent.isWorking = true
  const before = world.files.get(`${records}/spawn/12.json`)
  fault.isArmed = true
  const result = await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })
  expect(result.isError).toBe(true)
  expect(result.text).toContain(`its escalation request was not recorded: the spawn record ${records}/spawn/12.json is unreadable`)
  expect(world.files.get(`${records}/spawn/12.json`)).toBe(before)
})

// contract: an escalation clear on a spawn record it cannot read writes nothing and tells the sweep why, naming the record
test('an escalation clear whose locked read of the record fails leaves it unchanged and names the record', async ($, on) => {
  const { fault, options } = failRecordReads(1)
  const { world } = await spawnCheap($, on, undefined, options)
  const topLevel = { ...readSpawnRecord(world, 12), model: 'default', effort: 'high' }
  const before = JSON.stringify({ ...topLevel, escalation: 'r' })
  world.files.set(`${records}/spawn/12.json`, before)
  fault.isArmed = true
  const notices = await escalateIdleUnits(createTestPort(world))
  expect(notices.map(each => each.notice)).toEqual([expect.stringContaining(`its escalation request could not be cleared (the spawn record ${records}/spawn/12.json is unreadable`)])
  expect(world.files.get(`${records}/spawn/12.json`)).toBe(before)
})

// contract: the escalation sweep skips and names a unit whose spawn record it cannot read, and its notice is never written onto that record
test('the escalation sweep names an unreadable spawn record, keeps no notice on it, and leaves it unchanged', async ($, on) => {
  const { world } = await spawnCheap($, on)
  world.files.set(`${records}/spawn/12.json`, invalidRecord)
  await escalateIdleUnitsOnTick(createTestPort(world))
  const mail = [...world.files.entries()].filter(([path]) => path.startsWith(`${records}/mail/coordinator-sid/new/`)).map(([, text]) => JSON.parse(text) as { body: string })
  expect(mail.map(each => each.body)).toContainEqual(expect.stringMatching(new RegExp(`^#12: the spawn record ${records}/spawn/12\\.json is unreadable: .*; not escalated$`)))
  expect(world.files.get(`${records}/spawn/12.json`)).toBe(invalidRecord)
})

// contract: a kept escalation notice whose spawn record cannot be read once it is sent is not recorded as told on it
test('a kept escalation notice sent while its spawn record turns unreadable leaves the record unchanged', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await spawnCheap($, on, undefined, { failRead: path => fault.isArmed && path === `${records}/spawn/12.json`
    && [...world.files.keys()].some(each => each.startsWith(`${records}/mail/coordinator-sid/new/`)) })
  const topLevel = { ...readSpawnRecord(world, 12), model: 'default', effort: 'high' }
  const before = JSON.stringify({ ...topLevel, escalationUndelivered: 'kept notice' })
  world.files.set(`${records}/spawn/12.json`, before)
  fault.isArmed = true
  await escalateIdleUnitsOnTick(createTestPort(world))
  const mail = [...world.files.entries()].filter(([path]) => path.startsWith(`${records}/mail/coordinator-sid/new/`)).map(([, text]) => JSON.parse(text) as { body: string })
  expect(mail.map(each => each.body)).toContain('kept notice')
  expect(world.files.get(`${records}/spawn/12.json`)).toBe(before)
})

// contract: the close sweep tells the coordinator's prompt of a unit whose spawn record it cannot read, with the check, and closes nothing
test('a coordinator prompt says whether an unreadable unit waits to be closed is unknown, naming the check', async ($, on) => {
  const { world, workspaces } = await spawnCheap($, on)
  world.files.set(`${records}/spawn/12.json`, invalidRecord)
  const open = workspaces.length
  expect(await readPromptContext($)).toContain(`#12: whether merge_child marked its unit's session to be closed is unknown — the spawn record ${records}/spawn/12.json `
    + `is unreadable: not a valid spawn record: \`isStarted\` is a string ("yes"); check ${records}/spawn/12.json; not closed`)
  expect(workspaces).toHaveLength(open)
})

// contract: a close whose locked read of the spawn record fails writes nothing, and the sweep names the record as not closed
test('the close sweep names a spawn record its locked read cannot read as not closed, and leaves it unchanged', async ($, on) => {
  const { fault, options } = failRecordReads(2)
  const { world } = await spawnCheap($, on, undefined, options)
  const before = JSON.stringify({ ...readSpawnRecord(world, 12), isClosing: true })
  world.files.set(`${records}/spawn/12.json`, before)
  fault.isArmed = true
  expect((await closeIdleUnits(createTestPort(world))).notices.map(notice => notice.text)).toEqual([expect.stringContaining(`the spawn record ${records}/spawn/12.json is unreadable`)])
  expect(world.files.get(`${records}/spawn/12.json`)).toBe(before)
})

// contract: plan shows an unreadable spawn record with its check, never a unit that may start
test('plan shows an issue whose spawn record is unreadable as such, with the record to check', async ($, on) => {
  const { world } = await spawnCheap($, on)
  world.files.set(`${records}/spawn/12.json`, invalidRecord)
  expect((await callModTool($, 'plan')).text).toContain(`the spawn record ${records}/spawn/12.json unreadable (${records}/spawn/12.json)`)
})

// contract: a git common directory that cannot be read makes the declaring check unreadable, never an issue no session declares
test('a git common directory that cannot be read leaves whether a session declares the issue unreadable', async (_$, on) => {
  const world = createWorld(on, { branch: 'main' }, { failRun: argv => argv.includes('--git-common-dir') ? { exitCode: 128, stderr: 'fatal' } : undefined })
  await world.ready
  expect(await readDeclaringSession(createTestPort(world), 12)).toEqual({ kind: 'unreadable', failure: { what: 'the git common directory',
    error: 'fatal; the discovery walk answered: unreadable /repo/.git', check: '`git rev-parse --git-common-dir`' } })
})

// contract: a rebind whose git common directory cannot be read names which issue's spawn record it could not check
test('a rebind whose git common directory cannot be read names the issue whose spawn record it concerns', async (_$, on) => {
  const world = createWorld(on, { branch: 'main' }, { failRun: argv => argv.includes('--git-common-dir') ? { exitCode: 128, stderr: 'fatal' } : undefined })
  await world.ready
  expect(await rebindIssues(createTestPort(world), [12], 'previous', 'current')).toMatchObject([{ issue: 12, kind: 'unknown',
    path: 'spawn/12.json under working-agreement in git rev-parse --git-common-dir', failure: { what: 'the git common directory' } }])
})

// contract: a git common directory that cannot be read makes the unit-session read throw naming it, never "has no spawned unit"
test('a git common directory that cannot be read makes the unit session unreadable, never a unit never spawned', async (_$, on) => {
  const world = createWorld(on, { branch: 'main' }, { failRun: argv => argv.includes('--git-common-dir') ? { exitCode: 128, stderr: 'fatal' } : undefined })
  await world.ready
  await expect(readUnitSession(createTestPort(world), 12)).rejects.toThrow('the git common directory is unreadable: fatal; the discovery walk answered: unreadable /repo/.git')
})

/**
 * Answers every pane list as JSON without a pane list while the switch is on, as a malformed herdr answer.
 * @param malformed - The switch.
 * @returns The world's run override.
 */
const malformedPanes = (malformed: { isOn: boolean }): Options['failRun'] => argv =>
  malformed.isOn && argv.join(' ').startsWith('herdr pane list') ? { exitCode: 0, stdout: '{"result":{}}' } : undefined

// contract: an escalation whose host answers the unit's pane list as JSON without a list closes and starts nothing, raises no level, and names the read
test('an escalation that reads a malformed pane list closes nothing and raises no level', async ($, on) => {
  const malformed = { isOn: false }
  const { world } = await spawnCheap($, on, undefined, { failRun: malformedPanes(malformed) })
  const starts = herdrRuns(world, 'agent start').length
  const before = readSpawnRecord(world, 12)
  malformed.isOn = true
  const outcome = await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })
  expect(outcome).toEqual({ text: expect.stringContaining('without a pane list'), isError: true })
  expect(outcome.text).toContain('nothing escalated')
  expect(herdrRuns(world, 'workspace close')).toEqual([])
  expect(herdrRuns(world, 'agent start')).toHaveLength(starts)
  expect(readSpawnRecord(world, 12)).toEqual(before)
})

// contract: the escalation sweep skips a unit whose pane list herdr answers malformed, naming the unreadable read, and never escalates it
test('the escalation sweep names a malformed pane list and skips that unit', async ($, on) => {
  const malformed = { isOn: false }
  const { world } = await spawnCheap($, on, undefined, { failRun: malformedPanes(malformed) })
  const before = { ...readSpawnRecord(world, 12), escalation: 'r' }
  world.files.set(`${records}/spawn/12.json`, JSON.stringify(before))
  malformed.isOn = true
  const notices = await escalateIdleUnits(createTestPort(world))
  expect(notices.map(each => each.notice)).toEqual([expect.stringMatching(/^#12's herdr workspace and session are unreadable: .*without a pane list.*; not escalated$/)])
  expect(herdrRuns(world, 'workspace close')).toEqual([])
  expect(readSpawnRecord(world, 12)).toEqual(before)
})

// contract: unit_read whose host answers the workspace list as JSON without a list fails naming herdr's answer, and never reads the agent by its name
test('unit_read on a malformed workspace list fails naming herdr\'s answer and reads no agent', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: {} }, { failRun: argv => argv.join(' ') === 'herdr workspace list' ? { exitCode: 0, stdout: '{"result":{}}' } : undefined })
  markSpawned(world, [12], 'unit-12')
  expect(await callModTool($, 'unit_read', { number: 12 })).toEqual({ text: expect.stringContaining('herdr answered workspace list without a workspace list'), isError: true })
  expect(herdrRuns(world, 'agent read')).toEqual([])
})

// contract: unit_read whose host answers a pane entry it cannot read fails naming herdr's answer and the workspace's pane list as its check, and never reads the agent by its name
test('unit_read on a broken pane entry fails naming herdr\'s answer and reads no agent', async ($, on) => {
  const world = createSpawnWorld(on, [{ id: 'w1', label: 'wa-spawn:12', path: '/wt/u', agent: namedAgent(12) }], { 12: {} },
    { failRun: argv => argv.join(' ').startsWith('herdr pane list') ? { exitCode: 0, stdout: '{"result":{"panes":[{"agent":"claude"}]}}' } : undefined })
  markSpawned(world, [12], 'unit-12', () => '/wt/u')
  const read = await callModTool($, 'unit_read', { number: 12 })
  expect(read).toEqual({ text: expect.stringContaining('herdr answered pane list of workspace w1 with entry 1 malformed'), isError: true })
  expect(read.text).toContain('`herdr pane list --workspace w1`')
  expect(herdrRuns(world, 'agent read')).toEqual([])
})

// contract: unit_read of one unit reads it while another unit's spawn record cannot be read, which leaves only that other unit unlisted
test('unit_read of a unit succeeds while another unit\'s spawn record is unreadable', async ($, on) => {
  const world = createSpawnWorld(on, [{ id: 'w1', label: 'wa-spawn:12', path: '/wt/u', agent: namedAgent(12) }], { 12: {} })
  markSpawned(world, [12], 'unit-12', () => '/wt/u')
  world.files.set(`${records}/spawn/9.json`, '{not json')
  expect(await callModTool($, 'unit_read', { number: 12 })).toEqual({ text: expect.any(String), isError: false })
})

// contract: escalate_unit on a unit whose herdr workspace runs no agent never says the unit works, names spawn as the way to resume it, closes and starts nothing, and records no escalation request
test('escalate_unit on a started unit with no running session says so and records no request', async ($, on) => {
  const { world, workspaces } = await spawnCheap($, on)
  for (const workspace of workspaces) delete workspace.agent
  const before = readSpawnRecord(world, 12)
  const starts = herdrRuns(world, 'agent start').length
  const outcome = await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('#12 has no running session')
  expect(outcome.text).toContain('spawn 12 resumes it')
  expect(outcome.text).not.toContain('works')
  expect(herdrRuns(world, 'workspace close')).toEqual([])
  expect(herdrRuns(world, 'agent start')).toHaveLength(starts)
  expect(readSpawnRecord(world, 12)).toEqual(before)
})

// contract: escalate_unit whose agent state read answers a herdr error names the unreadable read, escalates nothing and records no request
test('escalate_unit on an agent state read that herdr answers agent_not_found names the read and records no request', async ($, on) => {
  const probe = { isArmed: false, fired: 0 }
  const { world } = await spawnCheap($, on, undefined, { failRun: argv => {
    if (!probe.isArmed || !argv.join(' ').startsWith('herdr agent get')) return undefined
    probe.fired++
    return { exitCode: 1, stderr: JSON.stringify({ error: { code: 'agent_not_found', message: 'agent not found' } }) }
  } })
  probe.isArmed = true
  const before = readSpawnRecord(world, 12)
  const outcome = await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })
  expect(probe.fired).toBeGreaterThan(0)
  expect(outcome).toEqual({ isError: true, text: expect.stringMatching(/#12's herdr workspace and session are unreadable: .*agent get.*nothing escalated/) })
  expect(herdrRuns(world, 'workspace close')).toEqual([])
  expect(readSpawnRecord(world, 12)).toEqual(before)
})

// contract: escalate_unit on a unit herdr reports working records the request for when it is idle
test('escalate_unit on a unit herdr reports working says the unit works and records the request', async ($, on) => {
  const { world, agent } = await spawnCheap($, on)
  agent.isWorking = true
  const outcome = await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })
  expect(outcome).toEqual({ isError: false, text: expect.stringContaining('#12\'s unit works, so the escalation is recorded') })
  expect(readSpawnRecord(world, 12)).toMatchObject({ escalation: 'r' })
})

// contract: an escalation whose locked read of the unit's workspace list fails on an idle unit names the read, says nothing escalated, and closes and starts nothing
test('the escalation sweep names a workspace list that fails inside the escalation\'s lock and escalates nothing', async ($, on) => {
  const fault = { lists: 0, isArmed: false }
  const { world } = await spawnCheap($, on, undefined, { failRun: argv => {
    if (!fault.isArmed || argv.join(' ') !== 'herdr workspace list') return undefined
    fault.lists += 1
    return fault.lists > 1 ? { exitCode: 1, stderr: 'no server' } : undefined
  } })
  const before = { ...readSpawnRecord(world, 12), escalation: 'r' }
  world.files.set(`${records}/spawn/12.json`, JSON.stringify(before))
  const starts = herdrRuns(world, 'agent start').length
  fault.isArmed = true
  const notices = await escalateIdleUnits(createTestPort(world))
  expect(notices.map(each => each.notice)).toEqual([expect.stringMatching(/herdr workspace list: exit 1: no server.*nothing escalated/)])
  expect(herdrRuns(world, 'workspace close')).toEqual([])
  expect(herdrRuns(world, 'agent start')).toHaveLength(starts)
  expect(readSpawnRecord(world, 12)).toEqual(before)
})

// contract: escalate_unit outside a unit host is refused naming the missing unit host, and records no escalation request
test('escalate_unit outside a unit host is refused and records no request', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: {} }, { herdrEnv: {} })
  await world.ready
  world.files.set(scopeFile('sid'), buildScope('sid', [12]))
  const record = { isStarted: true, isPrompted: true, mode: 'default', sessionId: 'unit-12', model: 'haiku', effort: 'low', reason: 'a typo fix' }
  world.files.set(`${records}/spawn/12.json`, JSON.stringify(record))
  const outcome = await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })
  expect(outcome).toEqual({ isError: true, text: expect.stringContaining('runs in no unit host') })
  expect(outcome.text).not.toContain('works')
  expect(readSpawnRecord(world, 12)).toEqual(record)
})

/**
 * Writes a message into issue 12's mailbox as the coordinator sent it.
 * @param world - The world.
 * @param box - The directory it waits in.
 * @param fields - The fields that differ from an unread inform.
 * @returns The message's id.
 */
function seedMail(world: World, box: 'new' | 'cur', fields: Record<string, unknown>): string {
  const envelope = { v: 2, id: crypto.randomUUID(), kind: 'inform', from: 'coordinator-sid', to: unitAt(12), issue: 12, in_reply_to: '', seq: 1, created_at: '2026-01-01T00:00:00.000Z',
    expects: '', attempt: 1, body: 'News.', refs: [], author: 'agent', options: [], ...fields }
  world.files.set(`${mailBox(12)}/${box}/${envelope.id}.1.json`, JSON.stringify(envelope))
  return envelope.id
}

/**
 * Builds issue 12's spawn world with its workspace closed and its checkout listed, its spawn record and mail seeded, ready for a resume.
 * @param on - The test's hook registration.
 * @param record - The spawn record's fields beside the started session.
 * @param options - Options for the world.
 * @param agent - The unit session herdr starts.
 * @returns The world and its workspaces.
 */
function createResumeWorld(on: On, record: Record<string, unknown>, options: Options = {}, agent = createAgent()): { world: World; workspaces: HerdrWorkspace[] } {
  const workspaces: HerdrWorkspace[] = []
  const world = createSpawnWorld(on, workspaces, { 12: {} }, options, repository({ '/wt/feat/12-spawn-a-unit': { branch: 'feat/12-spawn-a-unit' } }), agent)
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ mailEpoch: testEpoch(12), isStarted: true, mode: 'default', model: 'default', isPrompted: true, sessionId: 'unit-12', ...record }))
  makeUnitBoxes(world, 12)
  return { world, workspaces }
}

/**
 * Lists every message of issue 12's mailbox, unread or read.
 * @param world - The world.
 * @returns Each message's id, kind and body.
 */
const allMail = (world: World): Mail[] => [...readBox(world, mailBox(12), 'new'), ...readBox(world, mailBox(12), 'cur')]

// contract: a new unit's assign is recorded, then written, before its session starts; a failed write starts nothing, and the next spawn sends it once under the recorded id
test('a new unit\'s assign id is recorded before its mail, a failed mail write starts no session, and a later spawn sends exactly one assign under that id', async ($, on) => {
  const fault = { isOn: true }
  const world = createSpawnWorld(on, [], { 12: {} }, { linkFails: target => fault.isOn && /\/mail\/12_[0-9a-f]{16}\/new\//.test(target) ? 'link failed' : undefined })
  const first = await callModTool($, 'spawn', { number: 12 })
  expect(first.isError).toBe(true)
  expect(first.text).toContain('link failed')
  expect(herdrRuns(world, 'agent start')).toEqual([])
  const recorded = readSpawnRecord(world, 12).assignId
  expect(recorded).toEqual(expect.any(String))
  expect(allMail(world)).toEqual([])
  fault.isOn = false
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(allMail(world)).toEqual([expect.objectContaining({ id: recorded, kind: 'assign' })])
})

// contract: when the host start runs, the spawn record already names the session id the argv passes and the assign whose mail waits
test('when a new unit\'s agent start runs, its spawn record names the argv\'s session id and its assign, whose mail already waits', async ($, on) => {
  const seen: { record?: Record<string, unknown>; unread?: string[] } = {}
  const workspaces: HerdrWorkspace[] = []
  const agent = createAgent()
  const server = serveUnit(workspaces, agent)
  const world: World = createSpawnWorld(on, workspaces, { 12: {} }, { herdrReply: args => {
    if (args[0] === 'agent' && args[1] === 'start') Object.assign(seen, { record: readSpawnRecord(world, 12), unread: readBox(world, mailBox(12), 'new').map(mail => mail.id) })
    return server(args)
  } }, repository(), agent)
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(seen.record?.sessionId).toBe(flagValue(unitArgvs(world)[0], '--session-id'))
  expect(seen.unread).toEqual([seen.record?.assignId])
})

// contract: a new unit starts with the fixed prompt naming its assign, last in the argv, and none of the instructions' text
test('a new unit\'s agent start ends with its session id and the prompt naming its assign, carrying no instruction text', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: {} })
  expect((await callModTool($, 'spawn', { number: 12, instructions: 'Keep it small.' })).isError).toBe(false)
  const argv = unitArgvs(world)[0] ?? []
  const assign = readSpawnRecord(world, 12).assignId
  expect(argv.slice(-3)).toEqual(['--session-id', readSpawnRecord(world, 12).sessionId, `mail ${String(assign)} waiting`])
  expect(promptOf(argv)).toMatch(startPrompt)
  expect(argv.join(' ')).not.toContain('Keep it small.')
  expect(herdrRuns(world, 'agent start')[0]).toContain('--timeout 20000')
})

// contract: a recorded assign still unread is reused and named in the resume's prompt; an acknowledged one is never sent again
test('a resume whose recorded assign is unread names it in the prompt, and one already acknowledged is never sent again', async ($, on) => {
  const { world } = createResumeWorld(on, { isPrompted: false })
  const assign = seedMail(world, 'new', { kind: 'assign', body: 'Work on issue #12.' })
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...readSpawnRecord(world, 12), assignId: assign }))
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(unitArgvs(world)[0]?.slice(-3)).toEqual(['--resume', 'unit-12', `mail ${assign} waiting`])
  expect(allMail(world).map(mail => mail.id)).toEqual([assign])
})

// contract: a spawn whose unit acknowledges its recorded assign while spawn reads its state never sends a second assign
test('a spawn racing the unit\'s ack of its recorded assign sends no second assign', async ($, on) => {
  const race = { isArmed: true }
  const holder: { world?: World } = {}
  const { world } = createResumeWorld(on, { isPrompted: false }, { listFails: directory => {
    // why: the unit's own mod moves the assign to cur/ just before spawn lists new/.
    if (race.isArmed && /\/mail\/12_[0-9a-f]{16}\/new$/.test(directory) && holder.world) {
      race.isArmed = false
      for (const path of [...holder.world.files.keys()].filter(each => each.startsWith(`${directory}/`))) {
        holder.world.files.set(path.replace('/new/', '/cur/'), holder.world.files.get(path) ?? '')
        holder.world.files.delete(path)
      }
    }
    return false
  } })
  holder.world = world
  const assign = seedMail(world, 'new', { kind: 'assign', body: 'Work on issue #12.' })
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...readSpawnRecord(world, 12), assignId: assign }))
  await callModTool($, 'spawn', { number: 12 })
  expect(allMail(world).filter(mail => mail.kind === 'assign').map(mail => mail.id)).toEqual([assign])
})

// contract: a new unit whose mailbox cannot be read starts nothing and writes nothing
test('a new unit whose mailbox new/ cannot be listed starts no session and writes no mail', async ($, on) => {
  const fresh = createSpawnWorld(on, [], { 12: {} }, { listFails: directory => /\/mail\/12_[0-9a-f]{16}\/new$/.test(directory) })
  await fresh.ready
  fresh.files.set(`${records}/spawn/12.json`, JSON.stringify({ mailEpoch: testEpoch(12) }))
  makeUnitBoxes(fresh, 12)
  // why: a directory that exists but cannot be listed knows nothing, where one never created holds no mail.
  const seeded = seedMail(fresh, 'new', {})
  const outcome = await callModTool($, 'spawn', { number: 12 })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('which could not be read, so it was not sent')
  expect(outcome.text).not.toContain('not sent again')
  expect(herdrRuns(fresh, 'agent start')).toEqual([])
  expect(allMail(fresh).map(mail => mail.id)).toEqual([seeded])
})

// contract: a resume with no deliverable mail and nothing open starts the session with no prompt and waits for no ack
test('a resume whose assign is closed writes no mail and starts the session with no prompt', async ($, on) => {
  const { world } = createResumeWorld(on, { assignId: 'a1', assignClosed: 'integrated without done' })
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(promptOf(unitArgvs(world)[0])).toBeUndefined()
  expect(unitArgvs(world)[0]?.slice(-2)).toEqual(['--resume', 'unit-12'])
  expect(allMail(world)).toEqual([])
})

// contract: a recorded, unprompted assign marked closed is never sent again
test('a recorded assign marked closed is never sent, even if the unit never acknowledged it', async ($, on) => {
  const { world } = createResumeWorld(on, { isPrompted: false, assignId: 'a1', assignClosed: 'integrated without done' })
  await callModTool($, 'spawn', { number: 12 })
  expect(allMail(world).filter(mail => mail.kind === 'assign')).toEqual([])
})

// contract: a resume with an unread inform waiting names that inform in its prompt and writes no new mail
test('a resume with an unread inform in new/ names the inform in its prompt and writes nothing', async ($, on) => {
  const { world } = createResumeWorld(on, {})
  const assign = seedMail(world, 'cur', { kind: 'assign', body: 'Work on issue #12.' })
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...readSpawnRecord(world, 12), assignId: assign }))
  const inform = seedMail(world, 'new', { kind: 'inform', body: 'FYI: #13 moved.', seq: 2 })
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(promptOf(unitArgvs(world)[0])).toBe(`mail ${inform} waiting`)
  expect(allMail(world).map(mail => mail.id).sort()).toEqual([assign, inform].sort())
})

// contract: a step-bound message in new/ is never named in a prompt nor moved by spawn; the open assign's resume inform is written and named instead
test('a resume with only a step-bound message in new/ names it not, moves it not, and names a new resume inform', async ($, on) => {
  const agent: Agent = { ...createAgent(), isDeaf: true }
  const { world } = createResumeWorld(on, {}, {}, agent)
  const assign = seedMail(world, 'cur', { kind: 'assign', body: 'Work on issue #12.' })
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...readSpawnRecord(world, 12), assignId: assign }))
  const bound = seedMail(world, 'new', { kind: 'assign', body: 'Do Verify.', expects: 'step:verify', seq: 2 })
  const spawning = callModTool($, 'spawn', { number: 12 })
  await world.clock.advance(200000)
  await spawning
  const inform = readBox(world, mailBox(12), 'new').find(mail => mail.kind === 'inform')
  expect(inform?.body).toContain('This session was resumed')
  expect(promptOf(unitArgvs(world)[0])).toBe(`mail ${String(inform?.id)} waiting`)
  expect(readBox(world, mailBox(12), 'new').map(mail => mail.id)).toContain(bound)
})

// contract: a malformed file in the unit's new/ leaves what it owes unknown: spawn neither moves it nor writes a resume inform, and names the mailbox to check
test('a resume with a malformed file in new/ moves it not and writes no resume inform, naming the mailbox', async ($, on) => {
  const agent: Agent = { ...createAgent(), isDeaf: true }
  const { world } = createResumeWorld(on, {}, {}, agent)
  const assign = seedMail(world, 'cur', { kind: 'assign', body: 'Work on issue #12.' })
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...readSpawnRecord(world, 12), assignId: assign }))
  world.files.set(`${mailBox(12)}/new/broken.1.json`, 'not json')
  const spawning = callModTool($, 'spawn', { number: 12 })
  await world.clock.advance(200000)
  const answer = await spawning
  expect([...world.files.keys()].filter(path => path.startsWith(`${mailBox(12)}/new/`))).toEqual([`${mailBox(12)}/new/broken.1.json`])
  expect(world.files.get(`${mailBox(12)}/new/broken.1.json`)).toBe('not json')
  expect(answer.text).toContain(mailBox(12))
})

// contract: an open assign's resume inform still unread is reused by the next resume; one the unit took leads to a new one
test('a resume inform still unread is reused by the next resume, and one the unit took leads to a new one', async ($, on) => {
  const agent: Agent = { ...createAgent(), isDeaf: true }
  const { world, workspaces } = createResumeWorld(on, {}, {}, agent)
  const assign = seedMail(world, 'cur', { kind: 'assign', body: 'Work on issue #12.' })
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...readSpawnRecord(world, 12), assignId: assign }))
  const resume = async (): Promise<void> => {
    workspaces.length = 0
    const spawning = callModTool($, 'spawn', { number: 12 })
    await world.clock.advance(200000)
    await spawning
  }
  await resume()
  const informs = (): string[] => allMail(world).filter(mail => mail.kind === 'inform').map(mail => mail.id)
  const [first] = informs()
  expect(informs()).toHaveLength(1)
  await resume()
  expect(informs()).toEqual([first])
  expect(promptOf(unitArgvs(world)[1])).toBe(`mail ${String(first)} waiting`)
  takeMail(agent, 12)
  await resume()
  expect(informs()).toHaveLength(2)
  expect(promptOf(unitArgvs(world)[2])).toBe(`mail ${String(informs().find(id => id !== first))} waiting`)
})

// contract: a start stuck on a startup dialog whose message is still unread closes the workspace at once and names the dialog and the next step; a later spawn starts with the same message
test('agent_not_ready with the start message unread closes the workspace without an ack wait, and a later spawn sends no second assign', async ($, on) => {
  const agent: Agent = { ...createAgent(), startCode: 'agent_not_ready', isDeaf: true }
  const world = createSpawnWorld(on, [], { 12: {} }, {}, repository(), agent)
  const outcome = await callModTool($, 'spawn', { number: 12 })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('the unit host reported it not ready')
  expect(outcome.text).toContain('spawn 12')
  expect(herdrRuns(world, 'workspace close')).toHaveLength(1)
  const assign = readSpawnRecord(world, 12).assignId
  expect(readBox(world, mailBox(12), 'new')).toEqual([expect.objectContaining({ id: assign, kind: 'assign' })])
  expect(world.clock.now()).toBeLessThan(60000)
  Object.assign(agent, { startCode: undefined, isDeaf: false })
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(promptOf(unitArgvs(world)[1])).toBe(`mail ${String(assign)} waiting`)
  expect(allMail(world).filter(mail => mail.kind === 'assign')).toHaveLength(1)
})

// contract: the host's blocked state reads as working, so an ack wait that ends with the message unread and the agent blocked closes nothing and says spawn did not finish, naming unit_read
test('a timed-out start whose message stays unread while herdr reports the agent blocked keeps the workspace and names unit_read', async ($, on) => {
  const agent: Agent = { ...createAgent(), isSlow: true, isDeaf: true, isBlocked: true }
  const world = createSpawnWorld(on, [], { 12: {} }, {}, repository(), agent)
  const outcome = await spawnPastHostWait($, world)
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('did not finish')
  expect(outcome.text).toContain('unit_read 12')
  expect(herdrRuns(world, 'workspace close')).toEqual([])
  expect(readBox(world, mailBox(12), 'new')).toHaveLength(1)
})

// contract: a later spawn given other instructions whose start is stuck on a startup dialog, its waiting assignment unread, says the instructions given are neither sent nor kept
test('a respawn stuck on a startup dialog says the other instructions it was given are dropped', async ($, on) => {
  const agent: Agent = { ...createAgent(), startCode: 'agent_not_ready', isDeaf: true }
  createSpawnWorld(on, [], { 12: {} }, {}, repository(), agent)
  expect((await callModTool($, 'spawn', { number: 12, instructions: 'ask before a suite run' })).isError).toBe(true)
  expect((await callModTool($, 'spawn', { number: 12, instructions: 'no verify' })).text).toContain('the instructions given are neither sent nor kept: send them with unit_prompt')
})

// contract: a later spawn given other instructions whose ack wait ends with the agent blocked and its waiting assignment unread says the instructions given are neither sent nor kept
test('a respawn whose agent is blocked says the other instructions it was given are dropped', async ($, on) => {
  const agent: Agent = { ...createAgent(), isSlow: true, isDeaf: true, isBlocked: true }
  const world = createSpawnWorld(on, [], { 12: {} }, {}, repository(), agent)
  expect((await spawnPastHostWait($, world, { instructions: 'ask before a suite run' })).isError).toBe(true)
  expect((await spawnPastHostWait($, world, { instructions: 'no verify' })).text).toContain('the instructions given are neither sent nor kept: send them with unit_prompt')
})

// why: the fault is armed by the respawn's own host start, so its plan still reads the mailbox and only the start check meets the fault.
// contract: a later spawn given other instructions whose start is stuck on a startup dialog and whose mailbox then cannot be read says the instructions given are neither sent nor kept
test('a respawn stuck on a startup dialog with its mailbox unreadable says the other instructions it was given are dropped', async ($, on) => {
  const agent: Agent = { ...createAgent(), startCode: 'agent_not_ready', isDeaf: true }
  const fault = { isArmed: false, isOn: false }
  createSpawnWorld(on, [], { 12: {} }, {
    failRun: argv => { if (fault.isArmed && argv.join(' ').startsWith('herdr agent start')) fault.isOn = true; return undefined },
    listFails: directory => fault.isOn && /\/mail\/12_[0-9a-f]{16}\/new$/.test(directory),
  }, repository(), agent)
  expect((await callModTool($, 'spawn', { number: 12, instructions: 'ask before a suite run' })).isError).toBe(true)
  fault.isArmed = true
  const outcome = await callModTool($, 'spawn', { number: 12, instructions: 'no verify' })
  expect(outcome.text).toContain('its mailbox could not be read')
  expect(outcome.text).toContain('the instructions given are neither sent nor kept: send them with unit_prompt')
})

// contract: a later spawn given other instructions whose ack wait ends unacknowledged and whose spawn record cannot then be written says the instructions given are neither sent nor kept
test('a respawn whose spawn record cannot say the assignment was not taken says the other instructions it was given are dropped', async ($, on) => {
  const agent: Agent = { ...createAgent(), isSlow: true, isDeaf: true }
  const fault = { isOn: false }
  const world = createSpawnWorld(on, [], { 12: {} }, { renameFails: target => fault.isOn && target === `${records}/spawn/12.json` }, repository(), agent)
  expect((await spawnPastHostWait($, world, { instructions: 'ask before a suite run' })).isError).toBe(true)
  const spawning = callModTool($, 'spawn', { number: 12, instructions: 'no verify' })
  // why: the respawn reuses the live session, so the fault starts inside its ack wait, after every write made before that wait.
  await world.clock.advance(60000)
  fault.isOn = true
  await world.clock.advance(hostWaitMs + 300000)
  const outcome = await spawning
  expect(outcome.text).toContain('its spawn record could not say so')
  expect(outcome.text).toContain('the instructions given are neither sent nor kept: send them with unit_prompt')
})

// contract: a unit that took its start message is never closed, even if herdr reports it blocked
test('a unit that acknowledged its start message while herdr reports it blocked is started, never closed', async ($, on) => {
  const agent: Agent = { ...createAgent(), isSlow: true, isBlocked: true }
  const world = createSpawnWorld(on, [], { 12: {} }, {}, repository(), agent)
  expect(await spawnPastHostWait($, world)).toEqual({ text: expect.stringContaining('started'), isError: false })
  expect(herdrRuns(world, 'workspace close')).toEqual([])
})

// contract: a session spawn starts is woken by its initial prompt, never by a nudge
test('a new unit and a resume send no session nudge', async ($, on) => {
  const workspaces: HerdrWorkspace[] = []
  const checkout = repository()
  const world = createSpawnWorld(on, workspaces, { 12: {} }, {}, checkout)
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  workspaces.length = 0
  checkout.worktrees = { ...checkout.worktrees, '/wt/feat/12-spawn-a-unit': { branch: 'feat/12-spawn-a-unit' } }
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(world.sends).toEqual([])
})

// contract: a live session that never took its assign is nudged once; a refused nudge is named in the answer and the ack wait decides
test('a live never-prompted unit gets one nudge for its assign, and a refused nudge is named while the mail waits', async ($, on) => {
  const agent: Agent = { ...createAgent(), isDeaf: true }
  const world = createSpawnWorld(on, [{ id: 'w5', label: 'wa-spawn:12', path: '/wt/12-spawn-a-unit', agent: runAs(agent, 12) }], { 12: {} },
    { sendAnswer: () => ({ isDelivered: false, reason: 'no such session' }) }, repository({ '/wt/12-spawn-a-unit': { branch: '12-spawn-a-unit' } }), agent)
  await world.ready
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ mailEpoch: testEpoch(12), isStarted: true, mode: 'default', model: 'default', isPrompted: false, sessionId: 'unit-12', path: '/wt/12-spawn-a-unit' }))
  makeUnitBoxes(world, 12)
  const spawning = callModTool($, 'spawn', { number: 12 })
  await world.clock.advance(200000)
  const outcome = await spawning
  const [assign] = readBox(world, mailBox(12), 'new')
  expect(world.sends.map(sent => [sent.to, sent.text])).toEqual([['unit-12', `mail ${String(assign?.id)}.1 for ${followEpoch(world, mailBox(12)).split('/').at(-1) ?? ''}`]])
  expect(outcome.text).toContain('no such session')
})

// contract: a spawn of a live workspace with no spawn record records the permission mode at the ack, so plan reads the unit's level
test('a live unit with no spawn record gets a readable started record, mode included, once it acknowledges', async ($, on) => {
  const agent: Agent = { ...createAgent(), isLive: true, issue: 12 }
  const world = createSpawnWorld(on, [{ id: 'w5', label: 'wa-spawn:12', path: '/wt/12-spawn-a-unit', agent: runAs(agent, 12) }], { 12: {} }, {},
    repository({ '/wt/12-spawn-a-unit': { branch: '12-spawn-a-unit' } }), agent)
  await world.ready
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(readSpawnRecord(world, 12)).toMatchObject({ isStarted: true, mode: 'default' })
  expect((await callModTool($, 'plan', {})).text).toMatch(/#12 [^\n]* · unit \w+ · the account's default model/)
})

// contract: spawn writes no file into the spawn bucket but its records
test('no spawn writes a start marker', async ($, on) => {
  const written: string[] = []
  const agent: Agent = { ...createAgent(), isSlow: true }
  const world = createSpawnWorld(on, [], { 12: {} }, { afterWrite: path => { written.push(path) } }, repository(), agent)
  await world.ready
  const spawning = callModTool($, 'spawn', { number: 12 })
  await world.clock.advance(305000)
  await spawning
  // why: a record write stages its text in a `.tmp-` file beside the record, which is no file of its own.
  expect(written.filter(path => path.startsWith(`${records}/spawn/`) && !path.startsWith(`${records}/spawn/.tmp-`) && !path.endsWith('.json'))).toEqual([])
})

/**
 * Writes a retirement's mark on issue 12's spawn record, keeping every other field.
 * @param world - The world.
 * @param fields - Fields the record holds beside the mark.
 * @returns The keys a writer must keep: the mark and the mail epoch.
 */
function markRetiring(world: World, fields: Record<string, unknown> = {}): Record<string, unknown> {
  const { model, effort, ...topLevel } = readSpawnRecord(world, 12)
  const kept = { retiring: '19700101T000000Z', retiringBranch: 'feat/12-spawn-a-unit', mailEpoch: topLevel.mailEpoch }
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...topLevel, ...fields, ...kept }))
  return kept
}

for (const [name, fields, write] of markedWriters) {
  // contract: a writer of the spawn record, driven on a record a retirement marks, leaves the retiring mark, the retiring branch and the mail epoch on disk
  test(`${name} keeps a retirement's mark and the mail epoch on the spawn record`, async ($, on) => {
    const { world, agent } = await spawnCheap($, on)
    const kept = markRetiring(world, fields)
    await write(world, agent)
    expect(readSpawnRecord(world, 12)).toMatchObject(kept)
  })
}
