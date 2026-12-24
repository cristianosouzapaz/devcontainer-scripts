import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { retryOwnMail } from '../../hooks/core/mail-retry'
import { replyDeadlineMs } from '../../hooks/core/timing'
import { createEmptySession } from '../../hooks/domain/records'
import { coordinator } from '../support/builders'
import { inside } from '../support/helpers'
import { test } from '../support/kit'
import { become, mailBox, readBox, unitSession, unitAt } from '../support/mail'
import type { Mail } from '../support/mail'
import { createModuleHarness, reloadModule } from '../support/reload'
import type { ModuleHarness } from '../support/reload'
import { buildScope, buildStat, coordinatorHost, createWorld, markSpawned, records, root, scopeFile } from '../support/world'
import type { Options, World } from '../support/world'

/** The world, the writer's harness in the unit's session, and the covering coordinator's harness, its tick registered. */
interface Scene { world: World; writer: ModuleHarness; covering: ModuleHarness }

const coordinatorBox = mailBox('coordinator-sid')
const unitBox = mailBox(12)
/** The question the unit asked, read and never answered, whose third attempt's deadline passed. */
const questionId = 'q1'
/** How many settle rounds a test waits for work before it fails by assertion. */
const settleRounds = 200
/** The id the question's return to its sender carries. */
const returnId = `${questionId}-returned`

/**
 * Builds a world whose coordinator sid covers issue 12, with the unit's question at its third attempt past its reply deadline, a writer
 * harness and a covering coordinator harness over that one world.
 * @param $ - The engine.
 * @param on - The test's hook registration.
 * @param changes - Further world options.
 * @returns The scene, in the unit's session.
 */
async function arrange($: Engine, on: Parameters<typeof createWorld>[0], changes: Options = {}): Promise<Scene> {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, herdrEnv: inside, ...changes })
  world.files.set(scopeFile('sid'), buildScope('sid', [12]))
  markSpawned(world, [12], unitSession)
  world.seedChat(unitSession, createEmptySession(unitSession))
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  world.files.set(`/proc/${coordinatorHost.pid}/stat`, buildStat(coordinatorHost.pid, coordinatorHost.pidStart))
  const path = `${coordinatorBox}/cur/${questionId}.3.json`
  world.files.set(path, JSON.stringify({ v: 2, id: questionId, kind: 'question', from: unitAt(12), to: 'coordinator-sid', issue: 12, in_reply_to: '', seq: 1,
    created_at: new Date(0).toISOString(), expects: '', attempt: 3, body: 'Memory or disk?', refs: [], author: 'agent', options: ['Memory', 'Disk'] }))
  world.modified.set(path, world.clock.now() - 2 * replyDeadlineMs)
  const covering = createModuleHarness(world)
  become(world, 'sid')
  await reloadModule(covering)
  const writer = createModuleHarness(world)
  become(world, unitSession)
  return { world, writer, covering }
}

/**
 * Settles the world until a check holds, a bounded number of rounds.
 * @param world - The world.
 * @param check - The condition.
 * @param left - The rounds left.
 * @returns Whether it holds.
 */
async function settleUntil(world: World, check: () => boolean, left = settleRounds): Promise<boolean> {
  if (check() || !left) return check()
  await world.clock.settle()
  return settleUntil(world, check, left - 1)
}

/**
 * Settles the world until work finishes, since work that waits on a lock moves only as the world settles.
 * @param world - The world.
 * @param work - The work.
 * @returns The work's value.
 */
async function drive<T>(world: World, work: Promise<T>): Promise<T> {
  const box = { isDone: false }
  void work.then(() => { box.isDone = true }, () => { box.isDone = true })
  expect(await settleUntil(world, () => box.isDone)).toBe(true)
  return work
}

/**
 * Reads every copy of a message in a mailbox, unread or acknowledged.
 * @param world - The world.
 * @param box - The mailbox.
 * @param id - The message's id.
 * @returns The copies.
 */
const readCopies = (world: World, box: string, id: string): Mail[] => [...readBox(world, box, 'new'), ...readBox(world, box, 'cur')].filter(mail => mail.id === id)

// contract: a dead letter's return is sent once, by the session that dead-lettered it, as a mod-written inform to its sender; neither a covering coordinator's ticks nor the writer's next tick send it again
test('a dead letter\'s return is sent once by its writer, never again by any tick', async ($, on) => {
  const { world, writer, covering } = await arrange($, on)
  await drive(world, retryOwnMail(writer.port))
  expect(world.files.has(`${records}/deadletters/${questionId}.json`)).toBe(true)
  expect(readCopies(world, unitBox, returnId)).toMatchObject([{ kind: 'inform', author: 'mod', from: unitAt(12), to: unitAt(12) }])
  become(world, 'sid')
  await drive(world, covering.tick())
  await drive(world, covering.tick())
  become(world, unitSession)
  await drive(world, retryOwnMail(writer.port))
  expect(readCopies(world, unitBox, returnId)).toHaveLength(1)
})
