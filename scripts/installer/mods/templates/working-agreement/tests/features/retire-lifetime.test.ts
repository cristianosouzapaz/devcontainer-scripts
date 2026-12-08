import { expect } from 'claude-code/testing'
import { callModTool, runFlowCommand } from '../support/helpers'
import { test } from '../support/kit'
import { coordinatorHost, records, testEpoch } from '../support/world'
import type { World } from '../support/world'
import { mailBox, startNewLifetime, unitAt } from '../support/mail'
import { branch, createScene, delegate, finishByHand, listMail, mailArchive, repository, stamp } from '../support/retire'

/**
 * Ends the scene's unit lifetime as a completed retirement and a fresh spawn leave it, with no archive record: the ended lifetime's boxes
 * are moved away, files and made directories alike, and the spawn record names the next lifetime's epoch.
 * @param world - The world.
 */
function retireAndRespawn(world: World): void {
  for (const path of [...world.files.keys()].filter(each => each.startsWith(`${mailBox(12)}/`))) world.files.delete(path)
  for (const directory of [...world.directories].filter(each => each.startsWith(`${mailBox(12)}/`))) world.directories.delete(directory)
  startNewLifetime(world, 12)
}

/**
 * Reads the mail epoch the scene's spawn record holds.
 * @param world - The world.
 * @returns The epoch, empty when none.
 */
const readEpoch = (world: World): string => String((JSON.parse(world.files.get(`${records}/spawn/12.json`) ?? '{}') as Record<string, unknown>).mailEpoch ?? '')

/**
 * Lists the messages in every unit mailbox of issue 12, read and unread, with the address each one is in.
 * @param world - The world.
 * @returns Each message's box address, kind, receiver and body.
 */
const listUnitMail = (world: World): { box: string; kind: string; to: string; body: string }[] => [...world.files.entries()]
  .filter(([path, text]) => /\/mail\/12_[0-9a-f]{16}\/(?:new|cur)\//.test(path) && text.startsWith('{'))
  .map(([path, text]) => ({ box: /\/mail\/(12_[0-9a-f]{16})\//.exec(path)?.[1] ?? '', ...JSON.parse(text) as { kind: string; to: string; body: string } }))
  .map(({ box, kind, to, body }) => ({ box, kind, to, body }))

// contract: a reply to a message of an ended unit lifetime is dead-lettered to the user's mailbox and never reaches a unit mailbox
test('an answer to a question the retired session sent is dead-lettered, not delivered to any unit', async ($, on) => {
  const { world } = await createScene(on)
  delegate(world, [12])
  world.files.set(`${records}/mail/coordinator-sid/new/q.1.json`, JSON.stringify({ v: 2, id: 'q', kind: 'question', from: unitAt(12), to: 'coordinator-sid', issue: 12,
    in_reply_to: '', seq: 1, created_at: new Date(world.clock.now()).toISOString(), expects: '', attempt: 1, body: 'A or B?', refs: [], author: 'agent', options: [] }))
  await world.clock.advance(5000)
  expect((await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })).isError).toBe(false)
  expect(await callModTool($, 'send', { kind: 'answer', in_reply_to: 'q', body: 'A.' })).toEqual({ text: expect.stringContaining('Not delivered'), isError: false })
  expect([...world.files.keys()].filter(path => /\/mail\/12_[0-9a-f]{16}\/new\//.test(path))).toEqual([])
  expect(world.files.has(`${records}/deadletters/q-re-coordinator-sid.json`)).toBe(true)
})

// contract: the user's answer to a question of an ended unit lifetime is dead-lettered, and the question no longer waits in the inbox
test('the user\'s answer to a forwarded question of a retired session is dead-lettered, not delivered, and the question leaves the inbox', async ($, on) => {
  const { world } = await createScene(on)
  delegate(world, [12])
  world.files.set(`${records}/mail/user/new/q.1.json`, JSON.stringify({ v: 2, id: 'q', kind: 'question', from: unitAt(12), to: 'user', issue: 12, in_reply_to: '', seq: 1,
    created_at: new Date(world.clock.now()).toISOString(), expects: '', attempt: 1, body: 'A or B?', refs: [], author: 'agent', options: ['A', 'B'] }))
  world.files.set(`${records}/forwards/q.json`, JSON.stringify({ v: 1, id: 'q', coordinator: 'coordinator-sid', at: new Date(world.clock.now()).toISOString(), note: 'yours' }))
  expect((await runFlowCommand($, 'inbox')).text).toContain('/flow inbox answer q ')
  await world.clock.advance(5000)
  expect((await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })).isError).toBe(false)
  expect((await runFlowCommand($, 'inbox')).text).not.toContain('/flow inbox answer q ')
  expect((await runFlowCommand($, 'inbox answer q a')).text).toContain('Not delivered')
  expect([...world.files.keys()].filter(path => /\/mail\/12_[0-9a-f]{16}\/new\//.test(path))).toEqual([])
  expect(world.files.has(`${records}/deadletters/q-re-user.json`)).toBe(true)
})

// group: The unit's mail address and lifetime
// contract: a fresh spawn after a completed retirement records a new mail epoch and addresses its start assignment to that new address, its boxes made under it
test('a spawn after a completed retirement gets a new mail address, and its start assignment is addressed there', async ($, on) => {
  const { world } = await createScene(on)
  delegate(world, [12])
  expect((await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })).isError).toBe(false)
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  const epoch = readEpoch(world)
  expect(epoch).toMatch(/^[0-9a-f]{16}$/)
  expect(epoch).not.toBe(testEpoch(12))
  expect(listUnitMail(world)).toEqual([{ box: `12_${epoch}`, kind: 'assign', to: `12_${epoch}`, body: expect.stringContaining('Work on issue #12') }])
})

// contract: spawn records the unit's mail epoch before it makes any box or writes any envelope: a box creation that fails leaves the epoch recorded and no box or mail under it
test('a spawn whose mailbox cannot be created has already recorded its epoch, and made no box and written no mail', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await createScene(on, { failRun: argv => fault.isArmed && argv[0] === 'mkdir' && argv.some(arg => /\/mail\/12_[0-9a-f]{16}\//.test(arg))
    ? { exitCode: 1, stderr: 'mkdir: cannot create directory: No space left on device' } : undefined })
  delegate(world, [12])
  expect((await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })).isError).toBe(false)
  fault.isArmed = true
  const spawned = await callModTool($, 'spawn', { number: 12 })
  const epoch = readEpoch(world)
  expect(epoch).toMatch(/^[0-9a-f]{16}$/)
  expect(spawned).toEqual({ text: expect.stringContaining(`#12's mailbox ${records}/mail/12_${epoch} could not be created`), isError: true })
  expect([...world.files.keys(), ...world.directories].filter(path => path.startsWith(`${records}/mail/12_${epoch}`))).toEqual([])
  expect(world.runs.filter(run => run.startsWith('herdr agent start'))).toEqual([])
})

// contract: a resume of a unit whose branch exists and whose record names no mail epoch records one, and its first message, the resume inform, is addressed to that new address
test('a resume whose record names no epoch records one, and its resume inform is addressed there', async ($, on) => {
  const scene = await createScene(on)
  const { world } = scene
  delegate(world, [12])
  const record = JSON.parse(world.files.get(`${records}/spawn/12.json`) ?? '{}') as Record<string, unknown>
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...record, mailEpoch: undefined, isPrompted: true, assignId: 'a1' }))
  scene.workspaces.length = 0
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('resumed'), isError: false })
  const epoch = readEpoch(world)
  expect(epoch).toMatch(/^[0-9a-f]{16}$/)
  expect(listUnitMail(world)).toEqual([{ box: `12_${epoch}`, kind: 'inform', to: `12_${epoch}`, body: expect.stringContaining('This session was resumed.') }])
})

// contract: unit_prompt of every kind and approve_unit, skip_unit and follow_up_unit on a unit a retirement marks are refused with the retirement: no unit mailbox gets a message or a box, and no decision is posted
test('mail and relays to a marked unit are refused, writing no mail, making no box and posting no decision', async ($, on) => {
  const { world, session } = await createScene(on)
  delegate(world, [12])
  // why: a relay refuses a unit whose liveness it cannot judge, so the unit runs, as its host record shows, and only the mark refuses it.
  world.files.set(`${records}/host/${session}.json`, JSON.stringify(coordinatorHost))
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...JSON.parse(world.files.get(`${records}/spawn/12.json`) ?? '{}') as object, retiring: stamp, retiringBranch: branch }))
  for (const directory of [...world.directories].filter(each => each.startsWith(`${records}/mail/12_`))) world.directories.delete(directory)
  const mail = listMail(world)
  const decision = { alternatives: '- none', reason: 'r', cost: 'low' }
  const calls: [string, Record<string, unknown>][] = [
    ['unit_prompt', { number: 12, kind: 'inform', text: 'FYI.' }], ['unit_prompt', { number: 12, kind: 'cancel', text: 'Stop.' }],
    ['unit_prompt', { number: 12, kind: 'assign', text: 'Do B.' }], ['skip_unit', { number: 12, step: 'diagnose', ...decision }],
    ['follow_up_unit', { number: 12, issue: 12, ...decision }],
    ['approve_unit', { number: 12, kind: 'approve', diagnosis: 'https://github.com/o/r/issues/12#issuecomment-1', red: './check', ...decision }],
  ]
  for (const [tool, args] of calls) {
    expect({ tool, ...await callModTool($, tool, args) }).toEqual({ tool, text: expect.stringContaining(`#12's unit is being retired (retirement ${stamp} is unfinished`), isError: true })
  }
  expect(listMail(world)).toEqual(mail)
  expect([...world.directories].filter(each => each.startsWith(`${records}/mail/12_`))).toEqual([])
  expect(world.runs.filter(run => run.startsWith('gh issue comment'))).toEqual([])
})

for (const answerer of ['coordinator', 'user'] as const) {
  // contract: an answer whose original question was found before the asker's lifetime ended, with no archive record, and sent after a fresh spawn, is dead-lettered and never reaches the new lifetime's mailbox
  test(`the ${answerer}'s answer paused after its question was found, sent after a respawn, is dead-lettered`, async ($, on) => {
    const fault = { isArmed: false }
    const holder: { world?: World } = {}
    const box = answerer === 'coordinator' ? `${records}/mail/coordinator-sid` : `${records}/mail/user`
    const { world } = await createScene(on, { failRead: path => {
      if (fault.isArmed && holder.world && path === `${box}/new/q.1.json`) {
        fault.isArmed = false
        retireAndRespawn(holder.world)
      }
      return false
    } })
    holder.world = world
    delegate(world, [12])
    world.files.set(`${box}/new/q.1.json`, JSON.stringify({ v: 2, id: 'q', kind: 'question', from: unitAt(12), to: answerer === 'coordinator' ? 'coordinator-sid' : 'user', issue: 12,
      in_reply_to: '', seq: 1, created_at: new Date(world.clock.now()).toISOString(), expects: '', attempt: 1, body: 'A or B?', refs: [], author: 'agent', options: ['A', 'B'] }))
    if (answerer === 'user') world.files.set(`${records}/forwards/q.json`, JSON.stringify({ v: 1, id: 'q', coordinator: 'coordinator-sid', at: new Date(world.clock.now()).toISOString(), note: 'yours' }))
    fault.isArmed = true
    const answered = answerer === 'coordinator' ? await callModTool($, 'send', { kind: 'answer', in_reply_to: 'q', body: 'A.' }) : await runFlowCommand($, 'inbox answer q a')
    expect(fault.isArmed).toBe(false)
    expect(answered.text).toContain('Not delivered')
    expect(listUnitMail(world)).toEqual([])
    expect(world.files.has(`${records}/deadletters/q-re-${answerer === 'coordinator' ? 'coordinator-sid' : 'user'}.json`)).toBe(true)
  })
}

// contract: a forwarded question of a unit lifetime that ended with no archive record no longer waits in the user's inbox once a fresh spawn gave the unit a new address
test('a forwarded question of an ended lifetime with no archive record leaves the user\'s inbox after a respawn', async ($, on) => {
  const { world } = await createScene(on)
  delegate(world, [12])
  world.files.set(`${records}/mail/user/new/q.1.json`, JSON.stringify({ v: 2, id: 'q', kind: 'question', from: unitAt(12), to: 'user', issue: 12, in_reply_to: '', seq: 1,
    created_at: new Date(world.clock.now()).toISOString(), expects: '', attempt: 1, body: 'A or B?', refs: [], author: 'agent', options: ['A', 'B'] }))
  world.files.set(`${records}/forwards/q.json`, JSON.stringify({ v: 1, id: 'q', coordinator: 'coordinator-sid', at: new Date(world.clock.now()).toISOString(), note: 'yours' }))
  expect((await runFlowCommand($, 'inbox')).text).toContain('/flow inbox answer q ')
  startNewLifetime(world, 12)
  expect((await runFlowCommand($, 'inbox')).text).not.toContain('/flow inbox answer q ')
})

// contract: plan shows a unit a retirement marks as that retirement unfinished, never as able to start now, also once its branch was deleted, and whichever single read of its spawn record fails then; an unreadable record shows the mark as unknown (one failed read is read again within the call, so the mark is shown unknown only when every read fails)
test('plan shows a marked unit\'s retirement as unfinished and never as able to start, also after its branch is gone', async ($, on) => {
  const fault = { failing: 0, count: 0 }
  const scene = await createScene(on, { failRead: path => {
    if (path !== `${records}/spawn/12.json`) return false
    fault.count += 1
    return fault.failing === Infinity || fault.count === fault.failing
  } })
  const { world } = scene
  delegate(world, [12])
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...JSON.parse(world.files.get(`${records}/spawn/12.json`) ?? '{}') as object, retiring: stamp, retiringBranch: branch }))
  const planned = async (): Promise<string> => (await callModTool($, 'plan')).text.split('\n').find(line => line.startsWith('#12 ')) ?? ''
  expect(await planned()).toContain(`retirement ${stamp} unfinished`)
  const graph = scene.checkout.graph
  if (graph) scene.checkout.graph = { ...graph, refs: Object.fromEntries(Object.entries(graph.refs).filter(([name]) => name !== branch)) }
  fault.count = 0
  const after = await planned()
  expect(after).toContain(`retirement ${stamp} unfinished`)
  expect(after).not.toContain('can start now')
  const lines: string[] = []
  for (const failing of [...Array(fault.count).keys()].map(index => index + 1)) {
    Object.assign(fault, { failing, count: 0 })
    lines.push(await planned())
  }
  expect(lines.filter(line => line.includes('can start now'))).toEqual([])
  Object.assign(fault, { failing: Infinity, count: 0 })
  expect(await planned()).toContain('whether a retirement marks its unit is unknown')
})

// contract: after a retirement stopped at a box move, the steps its answer lists, done by hand in order with the spawn record last, leave a unit that spawn starts fresh under a new address with no mark, spawns again unrefused, and to which no message of the old address reaches
test('a retirement stopped at a box move and finished by hand lets spawn start a fresh unit under a new address', async ($, on) => {
  const holder = { isClosed: false }
  const scene = await createScene(on, { renameFails: target => holder.isClosed && target === `${mailArchive}/${unitAt(12)}/cur` }, repository(),
    { onClose: () => { holder.isClosed = true } })
  const { world } = scene
  delegate(world, [12])
  world.files.set(`${mailBox(12)}/cur/old.1.json`, JSON.stringify({ v: 2, id: 'old', kind: 'inform', from: 'coordinator-sid', to: unitAt(12), issue: 12, in_reply_to: '', seq: 1,
    created_at: new Date(world.clock.now()).toISOString(), expects: '', attempt: 1, body: 'Old news.', refs: [], author: 'agent', options: [] }))
  const stopped = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(stopped.isError).toBe(true)
  holder.isClosed = false
  const steps = stopped.text.split('\n').flatMap(line => /^\d+\. (.*)$/.exec(line)?.slice(1) ?? [])
  expect(steps.at(-1)).toBe(`last, remove the spawn record ${records}/spawn/12.json`)
  for (const step of steps) await finishByHand(world, step)
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  const epoch = readEpoch(world)
  expect(epoch).not.toBe(testEpoch(12))
  expect(JSON.parse(world.files.get(`${records}/spawn/12.json`) ?? '{}')).not.toHaveProperty('retiring')
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(listUnitMail(world).filter(mail => mail.box === `12_${epoch}`).map(mail => mail.to)).toEqual([`12_${epoch}`])
})
