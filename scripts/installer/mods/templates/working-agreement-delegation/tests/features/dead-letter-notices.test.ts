import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { replyDeadlineMs, tickMs } from '../../hooks/core/timing'
import { createEmptySession } from '../../hooks/domain/records'
import { coordinator } from '../support/builders'
import { callModTool, endTurn, enterOwnPrompt, inside, startSession } from '../support/helpers'
import { test } from '../support/kit'
import { become, mailBox, mailNudge, readBox, startNewLifetime, unitSession } from '../support/mail'
import type { Mail } from '../support/mail'
import { childCheckout, parChild, seedUnit } from '../support/parallel-worktrees'
import { buildScope, buildStat, coordinatorHost, createWorld, markSpawned, records, root, scopeFile, seedHostRecord } from '../support/world'
import type { Options, World } from '../support/world'

const coordinatorBox = mailBox('coordinator-sid')
const unitBox = mailBox(12)

/**
 * Builds a coordinator world, session sid, whose scope covers issue 12, delegated to the unit session spawn started for it, with the tick registered.
 * @param $ - The engine.
 * @param on - The test's hook registration.
 * @param changes - Further world options.
 * @returns The world, in the coordinator's session.
 */
async function arrange($: Engine, on: Parameters<typeof createWorld>[0], changes: Options = {}): Promise<World> {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, herdrEnv: inside, ...changes })
  world.files.set(scopeFile('sid'), buildScope('sid', [12]))
  markSpawned(world, [12], unitSession)
  world.seedChat(unitSession, createEmptySession(unitSession))
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  world.files.set(`/proc/${coordinatorHost.pid}/stat`, buildStat(coordinatorHost.pid, coordinatorHost.pidStart))
  return world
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
 * Has the unit ask a question the coordinator reads and never answers, until the unit's tick dead-letters it at its third deadline.
 * @param $ - The engine.
 * @param world - The world, in the unit's session after.
 * @param beforeLast - Runs just before the deadline that dead-letters it.
 * @returns The question's id.
 */
async function deadLetterQuestion($: Engine, world: World, beforeLast: () => void = () => undefined): Promise<string> {
  become(world, unitSession)
  const asked = await callModTool($, 'send', { kind: 'question', body: 'Memory or disk?', options: ['Memory', 'Disk'] })
  expect(asked.text).toContain('Sent')
  const [question] = readBox(world, coordinatorBox, 'new')
  for (const attempt of [1, 2, 3]) {
    become(world, 'sid')
    await enterOwnPrompt($, mailNudge)
    become(world, unitSession)
    if (attempt === 3) beforeLast()
    await wait(world, replyDeadlineMs)
  }
  return question!.id
}

/**
 * Arms a fault that fails once the link of a file into a mailbox's new/, whether the session runs `ln` itself or a lock holder links it.
 * @param box - The mailbox.
 * @returns The fault, and the world options that apply it to both links.
 */
function failLinkOnce(box: string): { fault: { isArmed: boolean }; options: Options } {
  const fault = { isArmed: false }
  const isHit = (target: string): boolean => {
    if (!fault.isArmed || !target.startsWith(`${box}/new/`)) return false
    fault.isArmed = false
    return true
  }
  return { fault, options: {
    beforeRun: argv => { if (argv[0] === 'ln' && isHit(argv.at(-1) ?? '')) throw new Error('disk full') },
    linkFails: target => isHit(target) ? 'No space left on device' : undefined,
  } }
}

/**
 * Reads every copy of a message in a mailbox, unread or acknowledged.
 * @param world - The world.
 * @param box - The mailbox.
 * @param id - The message's id.
 * @returns The copies.
 */
const readCopies = (world: World, box: string, id: string): Mail[] => [...readBox(world, box, 'new'), ...readBox(world, box, 'cur')].filter(mail => mail.id === id)

// contract: on the stale path the dead letter's record is created before the message leaves new/: a failed record leaves it in new/, and nothing is returned to its sender
test('a stale message whose record cannot be created stays in new/', async ($, on) => {
  const fault = { isArmed: false }
  const world = createWorld(on, childCheckout(), { ...parChild(), herdrEnv: inside,
    failRun: argv => fault.isArmed && argv[0] === 'ln' && (argv.at(-1) ?? '').startsWith(`${records}/deadletters/`) ? { exitCode: 1, stderr: 'read-only file system' } : undefined })
  world.files.set(scopeFile('coord'), JSON.stringify({ v: 1, sessionId: 'coord', issues: [1], coversCreated: false, host: coordinatorHost }))
  markSpawned(world, [1])
  await seedUnit(world, 'sid', { branch: 'a', issues: [1] })
  seedHostRecord(world, 'sid', JSON.stringify(coordinatorHost))
  world.seedChat('coord', { ...createEmptySession('coord'), role: 'coordinator' })
  await startSession($)
  await endTurn($)
  become(world, 'coord')
  expect((await callModTool($, 'unit_prompt', { number: 1, text: 'Write the code.', kind: 'assign', expects: 'step:code' })).isError).toBe(false)
  const [stale] = readBox(world, mailBox(1), 'new')
  become(world, 'sid')
  fault.isArmed = true
  expect(await enterOwnPrompt($, mailNudge)).not.toContain('Write the code.')
  expect(readBox(world, mailBox(1), 'new').map(mail => mail.body)).toEqual(['Write the code.'])
  expect(readCopies(world, mailBox('coordinator-coord'), `${stale!.id}-returned`)).toEqual([])
})

// contract: a dead letter's record is created once as { v, id, reason, at, envelope } and never rewritten: its sender gets it back once, and a late reply and the sender's retirement leave the record byte for byte as created, the reply recorded as a create-once sibling; later ticks write no unit mailbox
test('a dead letter stays as created through a late reply and its sender\'s retirement', async ($, on) => {
  const world = await arrange($, on)
  const id = await deadLetterQuestion($, world)
  const path = `${records}/deadletters/${id}.json`
  const record = world.files.get(path)
  const letter = JSON.parse(record ?? '{}') as { reason?: string }
  expect(Object.keys(letter).sort()).toEqual(['at', 'envelope', 'id', 'reason', 'v'])
  expect(letter).toMatchObject({ v: 1, id, envelope: { id, kind: 'question', body: 'Memory or disk?' } })
  expect(letter.reason).toContain('not replied to after 3 attempts')
  expect(readCopies(world, unitBox, `${id}-returned`)).toHaveLength(1)
  become(world, 'sid')
  expect((await callModTool($, 'send', { kind: 'answer', body: 'Memory.', in_reply_to: id })).isError).toBe(false)
  const unitMail = (): string[] => [...world.files.keys()].filter(each => /\/mail\/12_[0-9a-f]{16}\/(?:new|cur)\//.test(each)).sort()
  startNewLifetime(world, 12)
  const before = unitMail()
  await wait(world, 2 * tickMs)
  expect(unitMail()).toEqual(before)
  expect(world.files.get(path)).toBe(record)
  const sibling = `${records}/deadletters/${id}.reply-${id}-re-coordinator-sid`
  expect(JSON.parse(world.files.get(sibling) ?? '{}')).toMatchObject({ id, reply: `${id}-re-coordinator-sid` })
  expect([...world.files.keys()].filter(each => each.startsWith(`${records}/deadletters/${id}.`)).sort()).toEqual([path, sibling].sort())
})

// contract: a stale message whose record exists but which is still in new/ is never delivered by the next injection, which completes its move aside; its sender gets it back once
test('a stale message left in new/ after its record is moved aside by the next injection, never delivered', async ($, on) => {
  const fault = { isArmed: false }
  const world = createWorld(on, childCheckout(), { ...parChild(), herdrEnv: inside,
    failRun: argv => {
      if (!fault.isArmed || argv[0] !== 'mv' || !(argv.at(-1) ?? '').startsWith(`${records}/deadletters/`)) return undefined
      fault.isArmed = false
      return { exitCode: 1, stderr: 'interrupted' }
    } })
  world.files.set(scopeFile('coord'), JSON.stringify({ v: 1, sessionId: 'coord', issues: [1], coversCreated: false, host: coordinatorHost }))
  markSpawned(world, [1])
  await seedUnit(world, 'sid', { branch: 'a', issues: [1] })
  seedHostRecord(world, 'sid', JSON.stringify(coordinatorHost))
  world.seedChat('coord', { ...createEmptySession('coord'), role: 'coordinator' })
  await startSession($)
  await endTurn($)
  become(world, 'coord')
  expect((await callModTool($, 'unit_prompt', { number: 1, text: 'Write the code.', kind: 'assign', expects: 'step:code' })).isError).toBe(false)
  const [stale] = readBox(world, mailBox(1), 'new')
  become(world, 'sid')
  fault.isArmed = true
  expect(await enterOwnPrompt($, mailNudge)).not.toContain('Write the code.')
  expect(world.files.has(`${records}/deadletters/${stale!.id}.json`)).toBe(true)
  expect(readBox(world, mailBox(1), 'new').map(mail => mail.id)).toEqual([stale!.id])
  expect(await enterOwnPrompt($, mailNudge)).not.toContain('Write the code.')
  expect(readBox(world, mailBox(1), 'new')).toEqual([])
  expect(readCopies(world, mailBox('coordinator-coord'), `${stale!.id}-returned`)).toMatchObject([{ kind: 'inform', author: 'mod' }])
})

// contract: a message claimed stale while the unit's HEAD could not be read stays withheld once its expects holds again: a control message with the same expects is delivered, the claimed one is neither injected nor acknowledged, leaves new/ for its archive beside the record, which stays as created, and its sender gets it back once
test('a claimed stale message is withheld even once its expects holds again', async ($, on) => {
  const fault = { isMoveFailing: false, isHeadUnreadable: false }
  const world = createWorld(on, childCheckout(), { ...parChild(), herdrEnv: inside,
    failRun: argv => {
      if (fault.isHeadUnreadable && argv.includes('symbolic-ref')) return { exitCode: 128, stderr: 'fatal: unable to read HEAD' }
      if (!fault.isMoveFailing || argv[0] !== 'mv' || !(argv.at(-1) ?? '').startsWith(`${records}/deadletters/`)) return undefined
      fault.isMoveFailing = false
      return { exitCode: 1, stderr: 'interrupted' }
    } })
  world.files.set(scopeFile('coord'), JSON.stringify({ v: 1, sessionId: 'coord', issues: [1], coversCreated: false, host: coordinatorHost }))
  markSpawned(world, [1])
  await seedUnit(world, 'sid', { branch: 'a', issues: [1] })
  seedHostRecord(world, 'sid', JSON.stringify(coordinatorHost))
  world.seedChat('coord', { ...createEmptySession('coord'), role: 'coordinator' })
  await startSession($)
  await endTurn($)
  become(world, 'coord')
  expect((await callModTool($, 'unit_prompt', { number: 1, text: 'Merge the parent.', kind: 'assign', expects: 'step:integrate' })).isError).toBe(false)
  const [claimed] = readBox(world, mailBox(1), 'new')
  become(world, 'sid')
  Object.assign(fault, { isMoveFailing: true, isHeadUnreadable: true })
  expect(await enterOwnPrompt($, mailNudge)).not.toContain('Merge the parent.')
  const record = world.files.get(`${records}/deadletters/${claimed!.id}.json`)
  expect(record).toContain('stale: written for step:integrate, the unit was at step:commit')
  expect(readBox(world, mailBox(1), 'new').map(mail => mail.id)).toEqual([claimed!.id])
  fault.isHeadUnreadable = false
  become(world, 'coord')
  expect((await callModTool($, 'unit_prompt', { number: 1, text: 'Run Verify.', kind: 'assign', expects: 'step:integrate' })).isError).toBe(false)
  const control = readBox(world, mailBox(1), 'new').find(mail => mail.id !== claimed!.id)
  become(world, 'sid')
  const injected = await enterOwnPrompt($, mailNudge)
  expect(injected).toContain('Run Verify.')
  expect(injected).not.toContain('Merge the parent.')
  expect(readBox(world, mailBox(1), 'cur').map(mail => mail.id)).toEqual([control!.id])
  expect(readBox(world, mailBox(1), 'new')).toEqual([])
  expect(JSON.parse(world.files.get(`${records}/deadletters/${claimed!.id}.1.mail`) ?? '{}')).toMatchObject({ id: claimed!.id, body: 'Merge the parent.' })
  expect(world.files.get(`${records}/deadletters/${claimed!.id}.json`)).toBe(record)
  expect(readCopies(world, mailBox('coordinator-coord'), `${claimed!.id}-returned`)).toHaveLength(1)
})

// contract: a sender that got its dead letter back before its lifetime ended and its boxes were archived gets no second return and no box at later ticks
test('a sender returned to before its retirement is never sent again, and no box is made for it', async ($, on) => {
  const world = await arrange($, on)
  const id = await deadLetterQuestion($, world)
  expect(readCopies(world, unitBox, `${id}-returned`)).toHaveLength(1)
  startNewLifetime(world, 12)
  for (const path of [...world.files.keys()].filter(each => each.startsWith(`${unitBox}/`))) world.files.delete(path)
  for (const path of [...world.directories].filter(each => each.startsWith(unitBox))) world.directories.delete(path)
  become(world, 'sid')
  await wait(world, 2 * tickMs)
  expect([...world.files.keys(), ...world.directories].filter(each => each.startsWith(unitBox))).toEqual([])
})

/**
 * Has the unit ask a question the coordinator reads, then ends the unit's lifetime, as a retirement does.
 * @param $ - The engine.
 * @param world - The world, in the coordinator's session after.
 * @returns The question's id.
 */
async function askThenRetire($: Engine, world: World): Promise<string> {
  become(world, unitSession)
  expect((await callModTool($, 'send', { kind: 'question', body: 'Memory or disk?', options: ['Memory', 'Disk'] })).text).toContain('Sent')
  const [question] = readBox(world, coordinatorBox, 'new')
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  startNewLifetime(world, 12)
  return question!.id
}

// contract: an answer to a retired unit comes back to its sender once, as an inform the mod writes
test('an answer to a retired unit comes back to its sender once as a mod-written inform', async ($, on) => {
  const world = await arrange($, on)
  const id = await askThenRetire($, world)
  expect((await callModTool($, 'send', { kind: 'answer', in_reply_to: id, body: 'Disk.' })).isError).toBe(false)
  await wait(world, 3 * tickMs)
  const returned = readBox(world, coordinatorBox, 'new').filter(mail => mail.kind === 'inform' && mail.author === 'mod')
  expect(returned).toHaveLength(1)
})

// contract: an answer to a retired unit is dead-lettered as the record { v, id, reason, at, envelope } under the answer's id, and its caller is told it was returned to it
test('an unsent reply is dead-lettered under its own id and its caller told it was returned', async ($, on) => {
  const world = await arrange($, on)
  const id = await askThenRetire($, world)
  const answered = await callModTool($, 'send', { kind: 'answer', in_reply_to: id, body: 'Disk.' })
  expect(answered.isError).toBe(false)
  expect(answered.text).toContain(`so the answer to message ${id} was dead-lettered. It was returned to coordinator-sid.`)
  const letter = JSON.parse(world.files.get(`${records}/deadletters/${id}-re-coordinator-sid.json`) ?? '{}') as object
  expect(Object.keys(letter).sort()).toEqual(['at', 'envelope', 'id', 'reason', 'v'])
  expect(letter).toMatchObject({ v: 1, id: `${id}-re-coordinator-sid`, envelope: { kind: 'answer', in_reply_to: id, body: 'Disk.' } })
  expect(readCopies(world, coordinatorBox, `${id}-re-coordinator-sid-returned`)).toMatchObject([{ kind: 'inform', author: 'mod' }])
})

// contract: a return that fails is never retried: the caller is told it failed and where the dead letter is retained, and later ticks send no return
test('an unsent reply whose return fails is retained and never returned later', async ($, on) => {
  const { fault, options } = failLinkOnce(coordinatorBox)
  const world = await arrange($, on, options)
  const id = await askThenRetire($, world)
  fault.isArmed = true
  const answered = await callModTool($, 'send', { kind: 'answer', in_reply_to: id, body: 'Disk.' })
  expect(answered.text).toContain('Returning it to coordinator-sid failed')
  expect(answered.text).toContain(`it is retained at ${records}/deadletters/${id}-re-coordinator-sid.json`)
  await wait(world, 2 * tickMs)
  expect(readCopies(world, coordinatorBox, `${id}-re-coordinator-sid-returned`)).toEqual([])
})
