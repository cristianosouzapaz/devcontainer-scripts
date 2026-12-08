import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { replyDeadlineMs, tickMs } from '../../hooks/core/timing'
import { createEmptySession } from '../../hooks/domain/records'
import { coordinator } from '../support/builders'
import { callModTool, endTurn, enterOwnPrompt, inside, runFlowCommand, startSession } from '../support/helpers'
import { test } from '../support/kit'
import { become, mailBox, mailNudge, readBox, startNewLifetime, unitSession, unitAt } from '../support/mail'
import type { Mail } from '../support/mail'
import { childCheckout, parChild } from '../support/parallel-worktrees'
import { buildScope, buildStat, coordinatorHost, createWorld, markSpawned, records, root, scopeFile } from '../support/world'
import type { Options, World } from '../support/world'

const coordinatorBox = mailBox('coordinator-sid')
const unitBox = mailBox(12)
const userBox = mailBox('user')

/** Issue 12's native chain to the scope issue 99, through its container 30. */
const nestedUnder99 = { 12: 30, 30: 99 }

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
 * Reads the coordinator pane's Inbox row as a refresh draws it.
 * @param $ - The engine.
 * @param world - The world, in the coordinator's session after.
 * @returns The row's value.
 */
async function readInboxRow($: Engine, world: World): Promise<string | undefined> {
  become(world, 'sid')
  await runFlowCommand($, '')
  return world.views.at(-1)?.meta.find(row => row.key === 'Inbox')?.value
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

// contract: a failed user notice is retained, the sender told so, never that the message reached the user's mailbox; a covering coordinator's tick delivers it under its derived id, and the dead letter is then settled
test('a failed user notice is retried by a covering coordinator tick under its derived id', async ($, on) => {
  const { fault, options } = failLinkOnce(userBox)
  const world = await arrange($, on, options)
  const id = await deadLetterQuestion($, world, () => { fault.isArmed = true })
  const told = readBox(world, unitBox, 'new').find(mail => mail.body.startsWith(`Your question ${id}`))
  expect(told?.body).toContain(`retained at ${records}/deadletters/${id}.json; the user is not told yet`)
  expect(told?.body).not.toContain('dead-lettered to the user\'s mailbox')
  become(world, 'sid')
  await wait(world, tickMs)
  expect(readBox(world, userBox, 'new').map(mail => mail.id)).toEqual([`${id}-dl-user`])
  await wait(world, tickMs)
  expect(readBox(world, userBox, 'new')).toHaveLength(1)
  expect(await readInboxRow($, world)).toBe('0 open questions for you · 1 dead letter')
  expect((await runFlowCommand($, 'status')).text).not.toContain(`dead letter ${id}`)
})

// contract: a deadletters/ listing that fails while the directory is present reads as unreadable, never as zero: the pane says so and /flow status names it
test('an unreadable dead-letter listing is shown as unreadable, never as zero', async ($, on) => {
  const listing = { isFailing: false }
  const { fault, options } = failLinkOnce(userBox)
  const world = await arrange($, on, { ...options, listFails: directory => listing.isFailing && directory === `${records}/deadletters` })
  const id = await deadLetterQuestion($, world, () => { fault.isArmed = true })
  expect(world.files.has(`${records}/deadletters/${id}.json`)).toBe(true)
  listing.isFailing = true
  expect(await readInboxRow($, world)).toBe('0 open questions for you · dead letters unreadable · /flow status')
  expect((await runFlowCommand($, 'status')).text).toContain(`dead letters unreadable: ${records}/deadletters cannot be listed`)
  await wait(world, 2 * tickMs)
  expect(readBox(world, userBox, 'new')).toEqual([])
  listing.isFailing = false
  await wait(world, 2 * tickMs)
  expect(readBox(world, userBox, 'new').map(mail => mail.id)).toEqual([`${id}-dl-user`])
  expect(await readInboxRow($, world)).toBe('0 open questions for you · 1 dead letter')
})

// contract: on the stale path the dead letter's record is created before the message leaves new/: a failed record leaves it in new/, and nothing claims it was dead-lettered
test('a stale message whose record cannot be created stays in new/', async ($, on) => {
  const fault = { isArmed: false }
  const world = createWorld(on, childCheckout(), { ...parChild(), herdrEnv: inside,
    failRun: argv => fault.isArmed && argv[0] === 'ln' && (argv.at(-1) ?? '').startsWith(`${records}/deadletters/`) ? { exitCode: 1, stderr: 'read-only file system' } : undefined })
  world.files.set(scopeFile('coord'), JSON.stringify({ v: 1, sessionId: 'coord', issues: [1], coversCreated: false, host: coordinatorHost }))
  markSpawned(world, [1])
  world.files.set(`${records}/host/sid.json`, JSON.stringify(coordinatorHost))
  world.seedChat('coord', { ...createEmptySession('coord'), role: 'coordinator' })
  await startSession($)
  await endTurn($)
  become(world, 'coord')
  expect((await callModTool($, 'unit_prompt', { number: 1, text: 'Write the code.', kind: 'assign', expects: 'step:code' })).isError).toBe(false)
  become(world, 'sid')
  fault.isArmed = true
  expect(await enterOwnPrompt($, mailNudge)).not.toContain('Write the code.')
  expect(readBox(world, mailBox(1), 'new').map(mail => mail.body)).toEqual(['Write the code.'])
  expect([...readBox(world, userBox, 'new'), ...readBox(world, mailBox('coordinator-coord'), 'new')].filter(mail => mail.body.includes('dead-letter'))).toEqual([])
})

// contract: a forward whose copy to the user never landed is owed: a second forward completes the copy as the original envelope and says so
test('a second forward completes an owed copy', async ($, on) => {
  const { fault, options } = failLinkOnce(userBox)
  const world = await arrange($, on, options)
  become(world, unitSession)
  const asked = await callModTool($, 'send', { kind: 'question', body: 'Memory or disk?', options: ['Memory', 'Disk'] })
  expect(asked.text).toContain('Sent')
  const [question] = readBox(world, coordinatorBox, 'new')
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  fault.isArmed = true
  await callModTool($, 'send', { kind: 'question', to: 'user', forward: question!.id, body: 'Your call.' })
  expect(readBox(world, userBox, 'new')).toEqual([])
  const second = await callModTool($, 'send', { kind: 'question', to: 'user', forward: question!.id, body: 'Your call.' })
  expect(second.text).not.toContain('already forwarded')
  expect(second.isError).toBe(false)
  expect(readBox(world, userBox, 'new')).toMatchObject([{ id: question!.id, from: unitAt(12), kind: 'question' }])
})

// contract: a second forward of a question whose copy is in the user's new/, or in cur/ once /flow inbox acknowledged it, is refused as already forwarded and changes no mail
test('a second forward of a copy in new/ or cur/ is refused and changes no mail', async ($, on) => {
  const world = await arrange($, on)
  become(world, unitSession)
  expect((await callModTool($, 'send', { kind: 'question', body: 'Memory or disk?', options: ['Memory', 'Disk'] })).text).toContain('Sent')
  const [question] = readBox(world, coordinatorBox, 'new')
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  expect((await callModTool($, 'send', { kind: 'question', to: 'user', forward: question!.id, body: 'Your call.' })).isError).toBe(false)
  const readMail = (): [string, string][] => [...world.files.entries()].filter(([path]) => path.includes('/mail/')).sort(([a], [b]) => a.localeCompare(b))
  for (const box of ['new', 'cur'] as const) {
    if (box === 'cur') expect((await runFlowCommand($, 'inbox')).text).toContain('1 open question for you')
    expect(readBox(world, userBox, box).map(mail => mail.id)).toEqual([question!.id])
    const before = readMail()
    const second = await callModTool($, 'send', { kind: 'question', to: 'user', forward: question!.id, body: 'Your call.' })
    expect(second.isError).toBe(true)
    expect(second.text).toContain(`question ${question!.id} was already forwarded to the user`)
    expect(readMail()).toEqual(before)
  }
})

/**
 * Reads every copy of a message in a mailbox, unread or acknowledged.
 * @param world - The world.
 * @param box - The mailbox.
 * @param id - The message's id.
 * @returns The copies.
 */
const readCopies = (world: World, box: string, id: string): Mail[] => [...readBox(world, box, 'new'), ...readBox(world, box, 'cur')].filter(mail => mail.id === id)

/**
 * Reads /flow status in a session.
 * @param $ - The engine.
 * @param world - The world.
 * @param sessionId - The session.
 * @returns Its text.
 */
async function readStatus($: Engine, world: World, sessionId: string): Promise<string> {
  become(world, sessionId)
  return (await runFlowCommand($, 'status')).text ?? ''
}

// contract: with no live coordinator covering its issue a notice stays owed: /flow status in the writer's session and in an unrelated one reads not told yet; a covering coordinator's next tick then sends it exactly once
test('a notice whose issue no live scope covers stays owed until a covering coordinator\'s tick sends it once', async ($, on) => {
  const { fault, options } = failLinkOnce(userBox)
  const world = await arrange($, on, options)
  const id = await deadLetterQuestion($, world, () => {
    fault.isArmed = true
    world.files.set(scopeFile('sid'), buildScope('sid', [99]))
  })
  become(world, 'sid')
  await wait(world, 2 * tickMs)
  expect(readCopies(world, userBox, `${id}-dl-user`)).toEqual([])
  world.seedChat('other', createEmptySession('other'))
  for (const session of [unitSession, 'other']) expect(await readStatus($, world, session)).toContain(`dead letter ${id} about #12 · the user: not told yet`)
  world.files.set(scopeFile('sid'), buildScope('sid', [12]))
  become(world, 'sid')
  await wait(world, 2 * tickMs)
  expect(readCopies(world, userBox, `${id}-dl-user`)).toHaveLength(1)
})

// contract: a receiver's new/ that exists but cannot be listed makes its notice unknown: nothing is sent and /flow status says unknown with why; once readable, the next covering tick sends it exactly once
test('an unreadable mailbox at the check sends nothing and reads unknown, then the tick sends once', async ($, on) => {
  const listing = { isFailing: false }
  const world = await arrange($, on, { listFails: directory => listing.isFailing && directory === `${userBox}/new` })
  world.directories.add(`${userBox}/new`)
  const id = await deadLetterQuestion($, world, () => { listing.isFailing = true })
  expect(readCopies(world, userBox, `${id}-dl-user`)).toEqual([])
  expect(await readStatus($, world, 'sid')).toContain(`dead letter ${id} about #12 · the user: unknown (${userBox}/new cannot be listed)`)
  listing.isFailing = false
  await wait(world, 2 * tickMs)
  expect(readCopies(world, userBox, `${id}-dl-user`)).toHaveLength(1)
})

// contract: a user notice that landed before the user's mailbox became unreadable is never called not told: the sender's text and /flow status say unknown, and no second user notice goes out
test('a user notice that landed, then an unreadable mailbox, reads unknown and is never sent twice', async ($, on) => {
  const listing = { isArmed: false, isFailing: false }
  const world = await arrange($, on, {
    afterWrite: path => { if (listing.isArmed && path.startsWith(`${userBox}/new/`)) listing.isFailing = true },
    listFails: directory => listing.isFailing && directory === `${userBox}/new`,
  })
  const id = await deadLetterQuestion($, world, () => { listing.isArmed = true })
  const told = readBox(world, unitBox, 'new').find(mail => mail.body.startsWith(`Your question ${id}`))
  expect(told?.body).toContain(`whether the user was told is unknown (${userBox}/new cannot be listed)`)
  const status = await readStatus($, world, 'sid')
  expect(status).toContain(`dead letter ${id} about #12 · the user: unknown (${userBox}/new cannot be listed)`)
  expect(`${told?.body ?? ''}${status}`).not.toContain('not told')
  await wait(world, 2 * tickMs)
  expect(readCopies(world, userBox, `${id}-dl-user`)).toHaveLength(1)
})

// contract: the dead letter's record is append-only: a failed sender notice, a late reply and the sender's retirement leave it byte for byte as created; the reply and the drop are create-once siblings, the drop worded as a lifetime that ended; the covering tick writes no unit mailbox, and the dead letter settles as one, with no pending part and no status entry
test('a dead letter stays as created through a late reply and its sender\'s retirement, which become siblings', async ($, on) => {
  const { fault, options } = failLinkOnce(unitBox)
  const world = await arrange($, on, options)
  const id = await deadLetterQuestion($, world, () => { fault.isArmed = true })
  const record = world.files.get(`${records}/deadletters/${id}.json`)
  expect(record).toBeDefined()
  become(world, 'sid')
  expect((await callModTool($, 'send', { kind: 'answer', body: 'Memory.', in_reply_to: id })).isError).toBe(false)
  const unitMail = (): string[] => [...world.files.keys()].filter(path => /\/mail\/12_[0-9a-f]{16}\/(?:new|cur)\//.test(path)).sort()
  startNewLifetime(world, 12)
  const before = unitMail()
  await wait(world, 2 * tickMs)
  expect(unitMail()).toEqual(before)
  expect(world.files.get(`${records}/deadletters/${id}.json`)).toBe(record)
  expect(JSON.parse(world.files.get(`${records}/deadletters/${id}.reply-${id}-re-coordinator-sid`) ?? '{}')).toMatchObject({ id, reply: `${id}-re-coordinator-sid` })
  expect(JSON.parse(world.files.get(`${records}/deadletters/${id}.dropped`) ?? '{}')).toMatchObject({
    receiver: unitAt(12), reason: `sender ${unitAt(12)}'s lifetime ended; no further notice will be sent; prior delivery not checked` })
  expect(await readInboxRow($, world)).toBe('0 open questions for you · 1 dead letter')
  expect((await runFlowCommand($, 'status')).text).not.toContain(`dead letter ${id}`)
})

// contract: a stale message whose record exists but which is still in new/ is never delivered by the next injection, which completes its move aside; its user and sender are told once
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
  world.files.set(`${records}/host/sid.json`, JSON.stringify(coordinatorHost))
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
  expect(readCopies(world, userBox, `${stale!.id}-dl-user`)).toHaveLength(1)
  expect(readCopies(world, mailBox('coordinator-coord'), `${stale!.id}-dl-coordinator-coord`)).toHaveLength(1)
})

// contract: a message claimed stale while the unit's HEAD could not be read stays withheld once its expects holds again: a control message with the same expects is delivered, the claimed one is neither injected nor acknowledged, leaves new/ for its archive beside the record, which stays as created, and its user and sender are told once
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
  world.files.set(`${records}/host/sid.json`, JSON.stringify(coordinatorHost))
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
  expect(readCopies(world, userBox, `${claimed!.id}-dl-user`)).toHaveLength(1)
  expect(readCopies(world, mailBox('coordinator-coord'), `${claimed!.id}-dl-coordinator-coord`)).toHaveLength(1)
})

// contract: an owed forward copy with no live scope covering its issue is listed by /flow status in any session as needing a covering coordinator; a coordinator covering it completes the copy on its next tick
test('an owed forward copy with no covering scope is listed, then completed by a covering tick', async ($, on) => {
  const { fault, options } = failLinkOnce(userBox)
  const world = await arrange($, on, options)
  become(world, unitSession)
  expect((await callModTool($, 'send', { kind: 'question', body: 'Memory or disk?', options: ['Memory', 'Disk'] })).text).toContain('Sent')
  const [question] = readBox(world, coordinatorBox, 'new')
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  world.files.set(scopeFile('sid'), buildScope('sid', [99]))
  fault.isArmed = true
  await callModTool($, 'send', { kind: 'question', to: 'user', forward: question!.id, body: 'Your call.' })
  await wait(world, 2 * tickMs)
  world.seedChat('other', createEmptySession('other'))
  expect(await readStatus($, world, 'other')).toContain(`forward ${question!.id} about #12 · not in the user's mailbox · needs a coordinator whose scope covers #12`)
  world.files.set(scopeFile('sid'), buildScope('sid', [12]))
  become(world, 'sid')
  await wait(world, 2 * tickMs)
  expect(readCopies(world, userBox, question!.id)).toEqual([{ ...question!, to: 'user' }])
})

/**
 * Builds the coordinator's scope over issue 99 that admitted issue 12 through its ancestor 30, as spawn records a nested unit.
 * @returns The scope file's text.
 */
const admittedScope = (): string => JSON.stringify({ ...JSON.parse(buildScope('sid', [99])) as object, admitted: [12] })

// contract: an owed forward copy of a nested unit the scope admitted through an ancestor is completed by the coordinator's next tick
test('an owed forward copy of an admitted nested unit is completed by the covering tick', async ($, on) => {
  const { fault, options } = failLinkOnce(userBox)
  const world = await arrange($, on, { ...options, parents: nestedUnder99 })
  world.files.set(scopeFile('sid'), admittedScope())
  become(world, unitSession)
  expect((await callModTool($, 'send', { kind: 'question', body: 'Memory or disk?', options: ['Memory', 'Disk'] })).text).toContain('Sent')
  const [question] = readBox(world, coordinatorBox, 'new')
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  fault.isArmed = true
  await callModTool($, 'send', { kind: 'question', to: 'user', forward: question!.id, body: 'Your call.' })
  expect(readCopies(world, userBox, question!.id)).toEqual([])
  await wait(world, 2 * tickMs)
  expect(readCopies(world, userBox, question!.id)).toEqual([{ ...question!, to: 'user' }])
})

// contract: a dead letter of a nested unit the scope admitted through an ancestor is counted on the coordinator's pane
test('a dead letter of an admitted nested unit is counted on the coordinator\'s pane', async ($, on) => {
  const world = await arrange($, on, { parents: nestedUnder99 })
  world.files.set(scopeFile('sid'), admittedScope())
  await deadLetterQuestion($, world)
  expect(await readInboxRow($, world)).toBe('0 open questions for you · 1 dead letter')
})

// contract: a dead letter whose notice list is empty or names receivers other than the user and its sender is unreadable, never settled: /flow status names its record and the pane shows dead letters unreadable instead of its counts
test('a dead letter with an empty or foreign notice list reads unreadable, never settled', async ($, on) => {
  const world = await arrange($, on)
  const id = await deadLetterQuestion($, world)
  const path = `${records}/deadletters/${id}.json`
  expect(await readInboxRow($, world)).toBe('0 open questions for you · 1 dead letter')
  for (const notices of [[], ['user', 'coordinator-sid']]) {
    world.files.set(path, JSON.stringify({ ...JSON.parse(world.files.get(path) ?? '{}') as object, notices }))
    expect(await readInboxRow($, world)).toBe('0 open questions for you · dead letters unreadable · /flow status')
    expect((await runFlowCommand($, 'status')).text).toContain(`the dead letter ${path} is unreadable: not a valid dead letter: it is not a dead letter of ${id}`)
  }
})

// contract: a listed record that cannot be read or is malformed, in deadletters/ or forwards/, and a forwards/ listing that fails are each named by /flow status, never read as nothing owed; the pane shows dead letters unreadable while a dead-letter record cannot be read; once the forwards/ listing reads again, its owed copy is completed by the covering tick and leaves status
test('unreadable and malformed records in both inventories are named, and a recovered forwards listing completes its copy', async ($, on) => {
  const { fault: link, options } = failLinkOnce(userBox)
  const fault = { isListFailing: false, isReadFailing: false }
  const world = await arrange($, on, { ...options,
    failRead: path => fault.isReadFailing && [`${records}/deadletters/unreadable.json`, `${records}/forwards/unreadable.json`].includes(path),
    listFails: directory => fault.isListFailing && directory === `${records}/forwards` })
  become(world, unitSession)
  expect((await callModTool($, 'send', { kind: 'question', body: 'Memory or disk?', options: ['Memory', 'Disk'] })).text).toContain('Sent')
  const [question] = readBox(world, coordinatorBox, 'new')
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  link.isArmed = true
  await callModTool($, 'send', { kind: 'question', to: 'user', forward: question!.id, body: 'Your call.' })
  for (const inventory of ['deadletters', 'forwards']) {
    world.files.set(`${records}/${inventory}/malformed.json`, JSON.stringify({ v: 1, id: 'malformed' }))
    world.files.set(`${records}/${inventory}/unreadable.json`, '{}')
  }
  fault.isReadFailing = true
  expect(await readInboxRow($, world)).toContain('dead letters unreadable · /flow status')
  const status = await readStatus($, world, 'sid')
  for (const inventory of ['deadletters', 'forwards']) for (const name of ['malformed', 'unreadable']) expect(status).toContain(`${records}/${inventory}/${name}.json is unreadable`)
  expect(status).toContain(`forward ${question!.id} about #12 · not in the user's mailbox`)
  fault.isListFailing = true
  expect(await readStatus($, world, 'sid')).toContain(`forwards unreadable: ${records}/forwards cannot be listed`)
  await wait(world, 2 * tickMs)
  expect(readBox(world, userBox, 'new')).toEqual([])
  fault.isListFailing = false
  await wait(world, 2 * tickMs)
  expect(readCopies(world, userBox, question!.id)).toEqual([{ ...question!, to: 'user' }])
  const recovered = await readStatus($, world, 'sid')
  expect(recovered).not.toContain('forwards unreadable')
  expect(recovered).not.toContain(`forward ${question!.id}`)
  expect(recovered).toContain(`${records}/forwards/malformed.json is unreadable`)
})

// contract: a sender told before its lifetime ended and its boxes were archived gets no resend and no box: the covering tick only records the drop, and the dead letter settles
test('a sender told before its retirement is never sent again, and no box is made for it', async ($, on) => {
  const world = await arrange($, on)
  const id = await deadLetterQuestion($, world)
  expect(readCopies(world, unitBox, `${id}-dl-${unitAt(12)}`)).toHaveLength(1)
  startNewLifetime(world, 12)
  for (const path of [...world.files.keys()].filter(each => each.startsWith(`${unitBox}/`))) world.files.delete(path)
  for (const path of [...world.directories].filter(each => each.startsWith(unitBox))) world.directories.delete(path)
  become(world, 'sid')
  await wait(world, 2 * tickMs)
  expect([...world.files.keys(), ...world.directories].filter(each => each.startsWith(unitBox))).toEqual([])
  expect(JSON.parse(world.files.get(`${records}/deadletters/${id}.dropped`) ?? '{}')).toMatchObject({
    reason: `sender ${unitAt(12)}'s lifetime ended; no further notice will be sent; prior delivery not checked` })
  expect(await readInboxRow($, world)).toBe('0 open questions for you · 1 dead letter')
  expect((await runFlowCommand($, 'status')).text).not.toContain(`dead letter ${id}`)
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

// contract: an answer to a retired unit is dead-lettered with the user as its one notice: the caller is told the user was told, the user's notice lands once, and the pane and /flow status read it settled, never unreadable
test('an unsent reply\'s user-only dead letter is settled once its user notice lands', async ($, on) => {
  const world = await arrange($, on)
  const id = await askThenRetire($, world)
  const answered = await callModTool($, 'send', { kind: 'answer', in_reply_to: id, body: 'Disk.' })
  expect(answered.text).toContain('The user was told.')
  expect(readBox(world, userBox, 'new').filter(mail => mail.id.endsWith('-dl-user'))).toHaveLength(1)
  expect(await readInboxRow($, world)).toBe('0 open questions for you · 1 dead letter')
  const status = await readStatus($, world, 'sid')
  expect(status).not.toContain('is unreadable')
  expect(status).not.toContain('dead letters unreadable')
})

// contract: an unsent reply whose user notice fails is retained, its caller told the user is not told yet; a covering tick sends that notice once, and the dead letter is then settled, never unreadable
test('an unsent reply\'s failed user notice is sent once by a covering tick', async ($, on) => {
  const { fault, options } = failLinkOnce(userBox)
  const world = await arrange($, on, options)
  const id = await askThenRetire($, world)
  fault.isArmed = true
  const answered = await callModTool($, 'send', { kind: 'answer', in_reply_to: id, body: 'Disk.' })
  expect(answered.text).toContain('the user is not told yet, and the coordinator\'s tick retries')
  expect(readBox(world, userBox, 'new')).toEqual([])
  await wait(world, tickMs)
  expect(readBox(world, userBox, 'new').filter(mail => mail.id.endsWith('-dl-user'))).toHaveLength(1)
  await wait(world, tickMs)
  expect(readBox(world, userBox, 'new')).toHaveLength(1)
  expect(await readInboxRow($, world)).toBe('0 open questions for you · 1 dead letter')
  expect(await readStatus($, world, 'sid')).not.toContain('is unreadable')
})

// contract: a question's dead letter whose notice list was cut to the user alone reads unreadable, never settled
test('a question\'s dead letter whose list is truncated to the user reads unreadable', async ($, on) => {
  const world = await arrange($, on)
  const id = await deadLetterQuestion($, world)
  const path = `${records}/deadletters/${id}.json`
  world.files.set(path, JSON.stringify({ ...JSON.parse(world.files.get(path) ?? '{}') as object, notices: ['user'] }))
  expect(await readInboxRow($, world)).toBe('0 open questions for you · dead letters unreadable · /flow status')
})
