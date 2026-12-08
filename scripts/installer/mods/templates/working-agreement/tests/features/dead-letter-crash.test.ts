import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { deadLetterReply, retryOwnMail } from '../../hooks/core/mail-retry'
import { replyDeadlineMs } from '../../hooks/core/timing'
import { forwardToUser } from '../../hooks/core/user-inbox'
import { createEmptySession } from '../../hooks/domain/records'
import type { Result } from '../../hooks/lib/result'
import { coordinator } from '../support/builders'
import { inside, runFlowCommand } from '../support/helpers'
import { test } from '../support/kit'
import { become, mailBox, readBox, unitSession, unitAt } from '../support/mail'
import type { Mail } from '../support/mail'
import { createModuleHarness, reloadModule, unloadModule } from '../support/reload'
import type { ModuleHarness } from '../support/reload'
import { buildScope, buildStat, common, coordinatorHost, createGate, createWorld, markSpawned, root, scopeFile } from '../support/world'
import type { Gate, Options, World } from '../support/world'

/**
 * A pause on one harness's process runs, the boundary where a link or a lock starts: armed with a match, it holds the first run that
 * matches until opened.
 */
interface ProcessGate {
  /**
   * Holds the next run that matches.
   * @param match - Which argv to hold.
   */
  arm: (match: (argv: readonly string[]) => boolean) => void
  /** Whether a run is held. */
  isHeld: () => boolean
  /** Lets the held run go on, and disarms the gate. */
  open: () => void
}

/** The world, the writer's harness in the unit's session and the covering coordinator's harness, its tick registered, each with its process gate. */
interface Scene { world: World; writer: ModuleHarness; covering: ModuleHarness; writerGate: ProcessGate; coveringGate: ProcessGate }

const coordinatorBox = mailBox('coordinator-sid')
const unitBox = mailBox(12)
const userBox = mailBox('user')
/** The question the unit asked, read and never answered, whose third attempt's deadline passed. */
const questionId = 'q1'
/** The lock every dead-letter notice and forward copy is sent under. */
const noticeLock = 'mail-notices'
/** How many settle rounds a test waits for a held request before it fails by assertion. */
const settleRounds = 200
/** The sender notice's id. */
const senderNotice = `${questionId}-dl-${unitAt(12)}`
/** The sender notice's text once the user was told. */
const told = `Your question ${questionId} to coordinator-sid about #12 was dead-lettered: not replied to after 3 attempts. The user was told. `
  + 'A reply that still comes reaches this mailbox and is recorded beside the dead letter.'

/**
 * Puts a process gate on a harness's runs, before anything it registers captures its port.
 * @param harness - The harness.
 * @returns The gate.
 */
function gateProcesses(harness: ModuleHarness): ProcessGate {
  const state: { match: ((argv: readonly string[]) => boolean) | null; held: Gate | null } = { match: null, held: null }
  const { run } = harness.port.processes
  harness.port.processes = { ...harness.port.processes, run: async (argv, options) => {
    if (state.match?.(argv)) {
      state.match = null
      state.held = createGate()
      await state.held.promise
    }
    return run(argv, options)
  } }
  return {
    arm: match => { state.match = match },
    isHeld: () => state.held !== null,
    open: () => {
      state.match = null
      state.held?.open()
      state.held = null
    },
  }
}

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
  const coveringGate = gateProcesses(covering)
  become(world, 'sid')
  await reloadModule(covering)
  const writer = createModuleHarness(world)
  const writerGate = gateProcesses(writer)
  become(world, unitSession)
  return { world, writer, covering, writerGate, coveringGate }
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
 * Settles the world until work finishes, since work that waits on a lock holder moves only as the world settles.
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
 * Tells whether a fenced link request is waiting for a lock holder that does not take it.
 * @param world - The world.
 * @returns Whether one waits.
 */
const isLinkHeld = (world: World): boolean => [...world.files.keys()].some(path => path.includes(`/locks/${noticeLock}.q/`) && path.endsWith('.ln'))

/**
 * Tells whether an argv links a file into a mailbox's new/ itself, with no lock holder.
 * @param box - The mailbox.
 * @returns The match.
 */
const linksInto = (box: string) => (argv: readonly string[]): boolean => argv[0] === 'ln' && (argv.at(-1) ?? '').startsWith(`${box}/new/`)

/**
 * Starts work whose next link into a mailbox is held, whether a stalled notice-lock holder or the work's own `ln` would make it, and
 * waits for the work to ask it.
 * @param world - The world.
 * @param gate - The process gate of the harness the work runs in.
 * @param box - The mailbox.
 * @param start - The work.
 * @returns The work, still running, wrapped so awaiting this never awaits it, and whether its link is held.
 */
async function holdLink<T>(world: World, gate: ProcessGate, box: string, start: () => Promise<T>): Promise<{ running: Promise<T>; isHeld: boolean }> {
  world.hostLocks.nextFor[noticeLock] = { isTaking: false }
  gate.arm(linksInto(box))
  const running = start()
  const isHeld = await settleUntil(world, () => isLinkHeld(world) || gate.isHeld())
  world.hostLocks.nextFor[noticeLock] = {}
  return { running, isHeld }
}

/**
 * Lets every stalled holder take its request, and a held run go on.
 * @param world - The world.
 * @param gate - The process gate that may hold a run.
 */
function releaseLinks(world: World, gate: ProcessGate): void {
  for (const holder of world.hostLocks.holders.filter(each => each.lock.endsWith(`/${noticeLock}`))) holder.controls.isTaking = true
  world.hostLocks.wake()
  gate.open()
}

/**
 * Reads every copy of a message in a mailbox, unread or acknowledged.
 * @param world - The world.
 * @param box - The mailbox.
 * @param id - The message's id.
 * @returns The copies.
 */
const readCopies = (world: World, box: string, id: string): Mail[] => [...readBox(world, box, 'new'), ...readBox(world, box, 'cur')].filter(mail => mail.id === id)

/**
 * Checks, in the coordinator's session, that the dead letter is settled: the pane counts it with no notice pending, and /flow status
 * lists nothing owed about it.
 * @param $ - The engine.
 * @param world - The world.
 */
async function expectSettled($: Engine, world: World): Promise<void> {
  become(world, 'sid')
  await runFlowCommand($, '')
  expect(world.views.at(-1)?.meta.find(row => row.key === 'Inbox')?.value).toBe('0 open questions for you · 1 dead letter')
  expect((await runFlowCommand($, 'status')).text).not.toContain(`dead letter ${questionId}`)
}

/**
 * Has the user read their inbox, as /flow inbox shows it and moves its mail from new/ to cur/.
 * @param $ - The engine.
 * @param world - The world.
 * @returns The inbox's text.
 */
async function readInbox($: Engine, world: World): Promise<string> {
  become(world, 'sid')
  return (await runFlowCommand($, 'inbox')).text ?? ''
}

/**
 * Holds a harness's next listing of a directory until opened, the boundary where a fresh read of a mailbox starts.
 * @param harness - The harness.
 * @param directory - The directory.
 * @returns Whether the listing is held, and how to let it go on.
 */
function holdNextListing(harness: ModuleHarness, directory: string): { isHeld: () => boolean; open: () => void } {
  const state: { held: Gate | null; isArmed: boolean } = { held: null, isArmed: true }
  const { list } = harness.port.files
  harness.port.files = { ...harness.port.files, list: async path => {
    if (state.isArmed && path === directory) {
      state.isArmed = false
      state.held = createGate()
      await state.held.promise
    }
    return list(path)
  } }
  return { isHeld: () => state.held !== null, open: () => state.held?.open() }
}

/**
 * Reads a result's text, its value or its error.
 * @param result - The result.
 * @returns The text.
 */
const textOf = (result: Result<string>): string => result.isOk ? result.value : result.error


// contract: a writer that crashes while its user notice's link is held lands nothing after: a covering coordinator's tick sends the user notice once under its derived id, then the sender notice saying the user was told; a second tick adds nothing, and the pane and /flow status read it settled
test('a crash before the user notice leaves both notices to a covering tick, each sent once', async ($, on) => {
  const { world, writer, covering, writerGate } = await arrange($, on)
  const { isHeld, running: writing } = await holdLink(world, writerGate, userBox, () => retryOwnMail(writer.port))
  expect(isHeld).toBe(true)
  await drive(world, unloadModule(writer))
  releaseLinks(world, writerGate)
  await drive(world, writing)
  expect([...readBox(world, userBox, 'new'), ...readBox(world, unitBox, 'new')]).toEqual([])
  become(world, 'sid')
  await drive(world, covering.tick())
  expect(readCopies(world, userBox, `${questionId}-dl-user`)).toMatchObject([{ from: 'coordinator-sid', author: 'mod' }])
  expect(readCopies(world, unitBox, senderNotice).map(mail => mail.body)).toEqual([told])
  await drive(world, covering.tick())
  expect(readCopies(world, userBox, `${questionId}-dl-user`)).toHaveLength(1)
  expect(readCopies(world, unitBox, senderNotice)).toHaveLength(1)
  await expectSettled($, world)
})

// contract: a writer that crashes after its user notice landed, before the sender notice, leaves only the sender notice owed: the covering tick sends no second user notice and the sender notice once, saying the user was told; the pane and /flow status read it settled
test('a crash after the user notice landed leaves only the sender notice to the tick', async ($, on) => {
  const { world, writer, covering, writerGate } = await arrange($, on)
  world.hostLocks.nextFor[noticeLock] = { answerAt: null }
  writerGate.arm(linksInto(unitBox))
  const writing = retryOwnMail(writer.port)
  expect(await settleUntil(world, () => readBox(world, userBox, 'new').length === 1)).toBe(true)
  world.hostLocks.nextFor[noticeLock] = {}
  await drive(world, unloadModule(writer))
  releaseLinks(world, writerGate)
  await drive(world, writing)
  expect(readBox(world, unitBox, 'new')).toEqual([])
  become(world, 'sid')
  await drive(world, covering.tick())
  expect(readCopies(world, userBox, `${questionId}-dl-user`)).toMatchObject([{ from: unitAt(12) }])
  expect(readCopies(world, unitBox, senderNotice)).toMatchObject([{ from: 'coordinator-sid', body: told }])
  await expectSettled($, world)
})

// contract: while the writer's user notice holds the mail-notices lock, a covering tick sends nothing; once the writer's link lands and the user acknowledges it through /flow inbox, the next tick finds the one copy in cur/ and adds nothing to new/
test('a tick that meets the writer\'s held lock sends nothing, and an acknowledged notice is never sent again', async ($, on) => {
  const { world, writer, covering, writerGate } = await arrange($, on)
  // why: the writer is held where it makes the user's mailbox, inside its notice attempt and before the per-load record lock both harnesses share.
  writerGate.arm(argv => argv[0] === 'mkdir' && argv.includes(`${userBox}/new`))
  const writing = retryOwnMail(writer.port)
  expect(await settleUntil(world, () => writerGate.isHeld())).toBe(true)
  become(world, 'sid')
  await drive(world, covering.tick())
  expect(readBox(world, userBox, 'new')).toEqual([])
  writerGate.open()
  become(world, unitSession)
  await drive(world, writing)
  expect(readCopies(world, userBox, `${questionId}-dl-user`)).toMatchObject([{ from: unitAt(12) }])
  expect(await readInbox($, world)).toContain(`Dead letter: a question ${questionId} from ${unitAt(12)} to coordinator-sid about #12`)
  expect(readBox(world, userBox, 'cur').map(mail => mail.id)).toEqual([`${questionId}-dl-user`])
  await drive(world, covering.tick())
  expect(readCopies(world, userBox, `${questionId}-dl-user`)).toHaveLength(1)
  expect(readBox(world, userBox, 'new')).toEqual([])
  expect(readCopies(world, unitBox, senderNotice).map(mail => mail.body)).toEqual([told])
})

// contract: when a covering tick holds the lock for the user notice, the writer's own user attempt sends nothing; once the tick's link lands, the writer's sender notice, composed after it, reads that the user was told, and no second user notice exists
test('a writer that misses the lock to the tick still tells its sender the user was told', async ($, on) => {
  const { world, writer, covering, writerGate, coveringGate } = await arrange($, on)
  const isLockStart = (argv: readonly string[]): boolean => argv[0] === 'mkdir' && (argv.at(-1) ?? '').endsWith('/locks')
  const names = (box: string) => (argv: readonly string[]): boolean => argv.some(each => each.startsWith(`${box}/`))
  writerGate.arm(argv => isLockStart(argv) || names(userBox)(argv))
  const writing = retryOwnMail(writer.port)
  expect(await settleUntil(world, () => writerGate.isHeld())).toBe(true)
  become(world, 'sid')
  const { running: ticking, isHeld: isTickHeld } = await holdLink(world, coveringGate, userBox, () => covering.tick())
  become(world, unitSession)
  writerGate.open()
  writerGate.arm(argv => isLockStart(argv) || linksInto(unitBox)(argv))
  expect(await settleUntil(world, () => writerGate.isHeld())).toBe(true)
  expect(readBox(world, userBox, 'new')).toEqual([])
  expect(isTickHeld).toBe(true)
  releaseLinks(world, coveringGate)
  coveringGate.arm(isLockStart)
  expect(await settleUntil(world, () => coveringGate.isHeld())).toBe(true)
  expect(readCopies(world, userBox, `${questionId}-dl-user`)).toMatchObject([{ from: 'coordinator-sid' }])
  writerGate.open()
  await drive(world, writing)
  expect(readCopies(world, unitBox, senderNotice)).toMatchObject([{ from: unitAt(12), body: told }])
  coveringGate.open()
  become(world, 'sid')
  await drive(world, ticking)
  expect(readCopies(world, userBox, `${questionId}-dl-user`)).toHaveLength(1)
  expect(readCopies(world, unitBox, senderNotice)).toHaveLength(1)
  await expectSettled($, world)
})

// contract: a coordinator that stops after the forward record, before its copy, leaves the copy owed: the next covering tick puts exactly one copy, the original envelope, in the user's new/, and /flow inbox shows it open
test('a forward stopped before its copy is completed once by the next covering tick', async ($, on) => {
  const { world, covering, coveringGate } = await arrange($, on)
  const question = readBox(world, coordinatorBox, 'cur').find(mail => mail.id === questionId)!
  become(world, 'sid')
  const { isHeld, running: forwarding } = await holdLink(world, coveringGate, userBox, () => forwardToUser(covering.port, 'coordinator-sid', question.id, 'Your call.'))
  expect(isHeld).toBe(true)
  await drive(world, unloadModule(covering))
  releaseLinks(world, coveringGate)
  await drive(world, forwarding)
  expect(readBox(world, userBox, 'new')).toEqual([])
  await drive(world, covering.tick())
  expect(readBox(world, userBox, 'new')).toEqual([{ ...question, to: 'user' }])
  const inbox = await readInbox($, world)
  expect(inbox).toContain('1 open question for you')
  expect(inbox).toContain(`/flow inbox answer ${question.id} <letter|no> [words]`)
})

// contract: a second forward on an owed copy and a covering tick contend for the one lock: the tick meets the held lock and sends nothing, the second forward's copy lands, and after the user's acknowledgement through /flow inbox the next tick adds nothing; the one copy keeps the question's id and the unit as sender
test('a second forward and the tick put exactly one forward copy, kept through the user\'s acknowledgement', async ($, on) => {
  const fault = { isArmed: false }
  const isHit = (target: string): boolean => {
    if (!fault.isArmed || !target.startsWith(`${userBox}/new/`)) return false
    fault.isArmed = false
    return true
  }
  const { world, writer, covering, writerGate } = await arrange($, on, {
    beforeRun: argv => { if (argv[0] === 'ln' && isHit(argv.at(-1) ?? '')) throw new Error('disk full') },
    linkFails: target => isHit(target) ? 'No space left on device' : undefined,
  })
  const question = readBox(world, coordinatorBox, 'cur').find(mail => mail.id === questionId)!
  become(world, 'sid')
  fault.isArmed = true
  expect(await drive(world, forwardToUser(covering.port, 'coordinator-sid', question.id, 'Your call.').then(textOf, (error: unknown) => String(error)))).toContain('is recorded, but its copy is not in the user\'s mailbox yet')
  const { isHeld, running: second } = await holdLink(world, writerGate, userBox, () => forwardToUser(writer.port, 'coordinator-sid', question.id, 'Your call.'))
  expect(isHeld).toBe(true)
  await drive(world, covering.tick())
  expect(readBox(world, userBox, 'new')).toEqual([])
  releaseLinks(world, writerGate)
  expect(textOf(await drive(world, second))).toContain(`Completed the forward of question ${question.id}`)
  expect(await readInbox($, world)).toContain('1 open question for you')
  expect(readBox(world, userBox, 'cur').map(mail => mail.id)).toEqual([question.id])
  await drive(world, covering.tick())
  expect(readBox(world, userBox, 'new')).toEqual([])
  expect(readCopies(world, userBox, question.id)).toEqual([{ ...question, to: 'user' }])
})

// contract: an unsent reply's writer that misses the lock to a covering tick, whose link lands before the writer's final read, answers its caller that the user was told, with no failure retained, and exactly one user notice exists
test('an unsent reply\'s writer that misses the lock to the tick answers that the user was told', async ($, on) => {
  const { world, writer, covering, writerGate, coveringGate } = await arrange($, on)
  const isLockStart = (argv: readonly string[]): boolean => argv[0] === 'mkdir' && (argv.at(-1) ?? '').endsWith('/locks')
  const reply = { kind: 'answer' as const, id: 'a1', from: 'coordinator-sid', to: unitAt(12), issue: 12, in_reply_to: questionId, body: 'Disk.', refs: [], author: 'agent' as const }
  become(world, 'sid')
  writerGate.arm(isLockStart)
  const writing = deadLetterReply(writer.port, common, reply, `${unitAt(12)}'s unit lifetime ended, as a retirement ends it`)
  expect(await settleUntil(world, () => writerGate.isHeld())).toBe(true)
  const { running: ticking, isHeld: isTickHeld } = await holdLink(world, coveringGate, userBox, () => covering.tick())
  expect(isTickHeld).toBe(true)
  const finalRead = holdNextListing(writer, `${userBox}/new`)
  writerGate.open()
  expect(await settleUntil(world, () => finalRead.isHeld())).toBe(true)
  expect(readBox(world, userBox, 'new')).toEqual([])
  releaseLinks(world, coveringGate)
  expect(await settleUntil(world, () => readCopies(world, userBox, 'a1-dl-user').length === 1)).toBe(true)
  finalRead.open()
  const answered = await drive(world, writing)
  expect(textOf(answered)).toContain('The user was told.')
  expect(textOf(answered)).not.toContain('not told yet')
  expect(answered.isOk).toBe(true)
  await drive(world, ticking)
  expect(readCopies(world, userBox, 'a1-dl-user')).toMatchObject([{ from: 'coordinator-sid' }])
})
