import { buildSavedSession, diagnosed, diagnosisComment } from '../support/builders'
import { expect } from 'claude-code/testing'

import { arrangeUnit, continuation } from '../support/auto-handoff'
import { buildOwedFailure, enterDirect, runHandoffTurnDirect, startDirectHandoff } from '../support/auto-handoff-run'
import { test } from '../support/kit'
import { advanceTicks, callModTool, endTurn, enterNudge, enterOwnPrompt, readFlowReport, runFlowCommand, startSession } from '../support/helpers'
import { freshParents, readDelegation } from '../../hooks/core/delegation-coverage'
import { readOwnAddresses, sendMail } from '../../hooks/core/mailbox'
import { createModuleHarness } from '../support/reload'
import { buildScope, createTestPort, createWorld, markSpawned, records, scopeFile, seedDelegation, testEpoch } from '../support/world'
import type { Options, World } from '../support/world'
import { become, mailBox, mailNudge, readBox, unitAt } from '../support/mail'
import { rebindCarried } from '../../hooks/core/rebind'
import type { EnginePort } from '../../hooks/core/engine-port'
import type { SessionRecord } from '../../hooks/domain/records'
import { tag } from '../../hooks/domain/plugin'
import { handleLayerPromptSubmit } from '../../hooks/handlers/delegation-prompt'

/** The spawn lock's file. */
const spawnLock = `${records}/locks/spawn`

/** The spawn record of an issue. */
const spawnFile = (issue: number): string => `${records}/spawn/${issue}.json`

/**
 * Reads the session an issue's spawn record names.
 * @param world - The world.
 * @param issue - The issue.
 * @returns The recorded session id, or undefined.
 */
const readRecordedSession = (world: World, issue: number): unknown => (JSON.parse(world.files.get(spawnFile(issue)) ?? '{}') as Record<string, unknown>).sessionId

/**
 * Reads the Mail rows of /flow report that say this session's mail could not be read.
 * @param report - The report text.
 * @returns The rows.
 */
const readMailFaults = (report: string | undefined): string[] =>
  (report ?? '').split('\n').filter(line => line.startsWith('Mail') && line.includes('could not read this session\'s mail'))

/**
 * Lists who sent each notice of the failure `turn interrupted` the coordinator was sent.
 * @param world - The world.
 * @returns The senders' addresses.
 */
const listNoticeSenders = (world: World): string[] =>
  readBox(world, mailBox('coordinator-coord'), 'new').filter(mail => mail.body.includes('handoff failed: turn interrupted')).map(mail => mail.from)

/**
 * Builds a unit at Code of a Fix, in its first chat, `sid`.
 * @param on - The test's hook registration.
 * @param options - World options added to the unit's.
 * @returns The world.
 */
function arrange(on: Parameters<typeof createWorld>[0], options: Options = {}): World {
  // why: the world keeps the options object itself, so a fault a test sets on it later reaches the world.
  return createWorld(on, { branch: 'feature' }, Object.assign(options, {
    session: { flow: 'fix' }, unit: { skills: ['diagnosing-bugs'], ...diagnosed }, issueLabels: { 1: ['ready-for-agent'] }, comments: { 1: [diagnosisComment] }, ...options,
  }))
}

/**
 * Moves the unit to a cleared chat as a handoff's /clear and the core's carry-over leave it: the mirror of the chat before still holds the
 * unit, the cleared chat's record holds it linked to that chat, and its spawn record still names that chat.
 * @param world - The world, in the chat the handoff clears.
 * @param to - The cleared chat.
 * @param left - What the handoff left on the cleared chat's record besides, such as its failure and the notice it owes.
 */
async function carryOver(world: World, to = 'next', left: Pick<SessionRecord, 'handoff' | 'handoffNotice'> = {}): Promise<void> {
  // why: the unit's declaration lands once its file's name is hashed, and a rebind reads it.
  await world.ready
  const from = world.sessions.get(world.chat.id)
  if (!from?.unit) throw new Error('the chat holds no unit to carry over')
  world.files.set(`${records}/s/${from.sessionId}.json`, JSON.stringify(from))
  world.seedChat(to, { ...buildSavedSession(to), unit: from.unit, units: [{ identity: from.unit, skills: [], verifyRuns: [], runs: [], carriedFrom: from.sessionId }],
    info: from.info, gh: from.gh, carried: `${from.sessionId}:1`, ...left })
  become(world, to)
}

// contract: a delegated unit's continuation rebinds its spawn record to the new session at the layer's intake, every other field kept, so the new session is the delegated unit, and a second handoff rebinds again
test('a delegated unit\'s handoff leaves its spawn record naming the new session, which delegation then finds, and a second handoff rebinds again', async ($, on) => {
  const world = arrange(on)
  world.files.set(scopeFile('coord'), buildScope('coord', [1]))
  const record = { isStarted: true, isPrompted: true, mode: 'default', model: 'default', sessionId: 'sid', assignId: 'a1', startedAt: '2026-01-01T00:00:00.000Z', base: 'main', future: { kept: true } }
  world.files.set(spawnFile(1), JSON.stringify(record))
  await carryOver(world)
  await enterOwnPrompt($, continuation)
  expect(JSON.parse(world.files.get(spawnFile(1)) ?? '{}')).toEqual({ ...record, sessionId: 'next', predecessors: ['sid'] })
  expect(await readDelegation(createTestPort(world), [1], freshParents(true))).toMatchObject({ kind: 'found', value: { sessionId: 'coord' } })
  await carryOver(world, 'third')
  await enterOwnPrompt($, continuation)
  expect(JSON.parse(world.files.get(spawnFile(1)) ?? '{}')).toEqual({ ...record, sessionId: 'third', predecessors: ['sid', 'next'] })
  expect(await readDelegation(createTestPort(world), [1], freshParents(true))).toMatchObject({ kind: 'found', value: { sessionId: 'coord' } })
})

// contract: a handoff's rebind of a unit whose spawn record carries a dispatched close names the new session and keeps that dispatched close unchanged
test('a handoff rebinds a unit whose close is unconfirmed, keeping its dispatched close unchanged', async ($, on) => {
  const world = arrange(on)
  world.files.set(scopeFile('coord'), buildScope('coord', [1]))
  const closeDispatched = { since: '2026-01-01T00:00:00.000Z', handle: 'workspace:w1', origin: 'merge' }
  const record = { isStarted: true, isPrompted: true, mode: 'default', model: 'default', sessionId: 'sid', closeDispatched }
  world.files.set(spawnFile(1), JSON.stringify(record))
  await carryOver(world)
  await enterOwnPrompt($, continuation)
  expect(JSON.parse(world.files.get(spawnFile(1)) ?? '{}')).toEqual({ ...record, sessionId: 'next', predecessors: ['sid'] })
})

// contract: mail waiting for a delegated unit is delivered at its handoff's continuation prompt, and mail that arrives later nudges the continued session, whose nudge prompt delivers it
test('after a delegated unit\'s handoff, waiting mail enters with the continuation prompt and later mail nudges the continued session', async ($, on) => {
  const world = arrange(on)
  seedDelegation(world, 'coord', [1])
  // why: a /clear fires no session.start, only the classic SessionStart with source clear, so the process's own start comes before it.
  await startSession($)
  await carryOver(world)
  await $.classic.SessionStart({ source: 'clear' } as never)
  // why: the coordinator's session writes the mail, so the nudge goes to the continued session.
  const port = { ...createTestPort(world), readSessionId: async () => 'coord' }
  const coordinatorMail = (body: string): Promise<unknown> => sendMail(port, { kind: 'inform', to: unitAt(1), issue: 1, body, from: 'coordinator-coord' })
  await coordinatorMail('Waiting since the handoff.')
  expect(await enterOwnPrompt($, continuation)).toContain('Waiting since the handoff.')
  await $.turn.start({ text: continuation, turnId: 'r' })
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 'r' })
  await world.clock.settle()
  await coordinatorMail('Arrived while idle.')
  expect(world.sends.at(-1)?.to).toBe(world.chat.id)
  expect(await enterNudge($, world)).toContain('Arrived while idle.')
})

// contract: a handoff of a unit no scope covers moves only its own spawn record to the new session; no delegation, no other session's mailbox and no other record changes
test('an undelegated unit\'s handoff moves only its own spawn record and gains no delegation', async ($, on) => {
  const world = arrange(on)
  markSpawned(world, [1])
  world.files.set(spawnFile(2), JSON.stringify({ isStarted: true, isPrompted: true, mode: 'default', model: 'default', sessionId: 'other' }))
  const other = world.files.get(spawnFile(2))
  await carryOver(world)
  await enterOwnPrompt($, continuation)
  expect(JSON.parse(world.files.get(spawnFile(1)) ?? '{}')).toEqual({ isStarted: true, isPrompted: true, mode: 'default', model: 'default', sessionId: 'next', mailEpoch: testEpoch(1), predecessors: ['sid'] })
  expect(world.files.get(spawnFile(2))).toBe(other)
  expect([...world.files.keys()].filter(path => path.startsWith(`${records}/delegation/`))).toEqual([])
  expect(await readDelegation(createTestPort(world), [1], freshParents(true))).toEqual({ kind: 'absent' })
})

// contract: a delegated handoff whose spawn record names a third session leaves it untouched, says at the intake that this session is not the unit with the file to check, and denies nothing; with no mailbox to send from, it sends no mail, keeps no notice owed and logs why once
test('a delegated handoff whose spawn record is naming a third session leaves it unchanged, reports it and denies nothing', async ($, on) => {
  const world = arrange(on)
  await startSession($)
  seedDelegation(world, 'coord', [1])
  markSpawned(world, [1], 'third')
  const before = world.files.get(spawnFile(1))
  await carryOver(world)
  expect(await enterOwnPrompt($, continuation)).toContain(`#1's spawn record ${spawnFile(1)} names session third, so this session is not #1's delegated unit; check that file`)
  expect(world.files.get(spawnFile(1))).toBe(before)
  expect((await $.tool.call({ tool: 'Read', file_path: '/repo/src/a.ts' } as never)).deny).toBeUndefined()
  await enterOwnPrompt($, 'again')
  expect({
    mail: [...world.files.keys()].filter(path => path.startsWith(`${records}/mail/`)),
    notices: [...world.files.keys()].filter(path => path.startsWith(`${records}/notices/`) && world.files.get(path)?.includes('rebind:')),
    logged: world.logs.filter(entry => entry.text.includes('rebind notice failed: this session has no mailbox to send from')).length,
  }).toEqual({ mail: [], notices: [], logged: 1 })
})

// contract: an undelegated handoff whose spawn record names a third session says so at the intake, sends no mail since no coordinator covers it, and denies nothing
test('an undelegated handoff whose spawn record is naming a third session reports it, sends no mail and denies nothing', async ($, on) => {
  const world = arrange(on)
  await startSession($)
  markSpawned(world, [1], 'third')
  await carryOver(world)
  expect(await enterOwnPrompt($, continuation)).toContain(`#1's spawn record ${spawnFile(1)} names session third, so this session is not #1's delegated unit; check that file`)
  expect((await $.tool.call({ tool: 'Read', file_path: '/repo/src/a.ts' } as never)).deny).toBeUndefined()
  expect([...world.files.keys()].filter(path => path.startsWith(`${records}/mail/`))).toEqual([])
})

// contract: a third-session handoff whose coordinator scope cannot be read says so at the intake, logs the rebind notice's failure naming the scope, sends no mail and denies nothing
test('a third-session handoff whose scope cannot be read logs the notice failure, sends no mail and denies nothing', async ($, on) => {
  const options: Options = {}
  const world = arrange(on, options)
  await startSession($)
  seedDelegation(world, 'coord', [1])
  markSpawned(world, [1], 'third')
  await carryOver(world)
  options.failRead = path => path === scopeFile('coord')
  expect(await enterOwnPrompt($, continuation)).toContain(`#1's spawn record ${spawnFile(1)} names session third, so this session is not #1's delegated unit; check that file`)
  expect(world.logs.some(entry => entry.text.includes('rebind notice failed: the coordinator to tell cannot be found: ') && entry.text.includes(scopeFile('coord')))).toBe(true)
  // why: the scope stays unreadable, since no guard on a Read call's path reads a scope file, so the call shows the rebind itself denies nothing.
  expect((await $.tool.call({ tool: 'Read', file_path: '/repo/src/a.ts' } as never)).deny).toBeUndefined()
  expect([...world.files.keys()].filter(path => path.startsWith(`${records}/mail/`))).toEqual([])
})

// contract: a delegated handoff of a unit no spawn record names, as one spawn never started, has nothing to rebind: no spawn record is written, and the continuation enters with no line on its carried unit
test('a delegated handoff whose spawn record is missing writes none and reports nothing', async ($, on) => {
  const world = arrange(on)
  world.files.set(scopeFile('coord'), buildScope('coord', [1]))
  await carryOver(world)
  const context = await enterOwnPrompt($, continuation)
  expect({ isWritten: world.files.has(spawnFile(1)), isReported: context.includes('carried unit') }).toEqual({ isWritten: false, isReported: false })
})

// contract: a spawn record the rebind cannot read leaves whether it names the new session unknown: the continuation enters with the layer's line naming the file and the error
test('a spawn record the rebind cannot read enters the continuation with the layer\'s unknown line', async ($, on) => {
  const world = arrange(on, { failRead: path => path === spawnFile(1) })
  seedDelegation(world, 'coord', [1])
  await carryOver(world)
  expect(await enterOwnPrompt($, continuation)).toContain(`the spawn record ${spawnFile(1)} is unreadable: the read failed (no implementation for fs.read); check ${spawnFile(1)} (this session is next)`)
})

// contract: a two-issue unit whose one record is rebound and whose other write fails enters with the layer's line naming the record not changed
test('a rebind whose second record\'s write fails enters with the layer\'s line naming that record', async ($, on) => {
  const world = arrange(on, { session: { flow: 'fix', issues: [1, 2] }, renameFails: target => target === spawnFile(2) })
  seedDelegation(world, 'coord', [1, 2])
  await carryOver(world)
  const context = await enterOwnPrompt($, continuation)
  expect(readRecordedSession(world, 1)).toBe('next')
  expect(readRecordedSession(world, 2)).toBe('sid')
  expect(context).toContain(`this session carries #1, #2 from session sid; #2's spawn record ${spawnFile(2)} was not changed (its write failed: rename failed); check that file`)
})

// contract: a spawn record that is no valid record is never rewritten by the rebind: it stays byte-for-byte unchanged, and the layer's line names it with its defect
test('a spawn record that is no valid record is left unchanged by the rebind and named by the layer\'s line', async ($, on) => {
  const invalid = JSON.stringify({ isStarted: true, sessionId: 7 })
  const world = arrange(on)
  seedDelegation(world, 'coord', [1])
  world.files.set(spawnFile(1), invalid)
  await carryOver(world)
  const context = await enterOwnPrompt($, continuation)
  expect(world.files.get(spawnFile(1))).toBe(invalid)
  expect(context).toContain('not a valid spawn record: `sessionId` is a number (7)')
  expect(context).toContain(`check ${spawnFile(1)} (this session is next)`)
})

// contract: a rebind rename the spawn lock's holder never answered is worded as an unverified write, never rebound or unchanged; a later rebind that reads the record naming this session verifies it; the turn end's unverified rebind is logged, and nothing claims the rebind or the handoff complete
test('a rebind rename the lock holder never answers is worded as an unverified write', async ($, on) => {
  const options: Options = {}
  const world = arrange(on, options)
  seedDelegation(world, 'coord', [1])
  const unbound = world.files.get(spawnFile(1)) ?? ''
  const unverified = `whether ${spawnFile(1)} names session next is unreadable: its rename was never answered, so the write is unverified`
  // why: the killed holder's rename still lands, so only its answer is lost.
  options.renameFails = target => {
    if (target === spawnFile(1) && world.chat.id === 'next') world.hostLocks.kill(spawnLock, 'next')
    return false
  }
  await carryOver(world)
  // why: a turn with no prompt intake before it, so its end runs the carried session's first rebind.
  await $.turn.start({ text: 'work', turnId: 't' })
  await endTurn($)
  await world.clock.settle()
  expect(world.logs.map(log => log.text).filter(text => text.includes(unverified))).toHaveLength(1)
  // why: nothing the mod shows or mails may claim the rebind or the handoff complete.
  const shown = [...world.logs.map(log => log.text), ...world.notifications, ...world.toasts,
    ...[...world.files.entries()].filter(([path]) => path.startsWith(`${records}/mail/coordinator-coord/`)).map(([, text]) => text)]
  expect(shown.filter(text => /continued in a new session|rebound|rebind (?:done|complete)|handoff (?:done|complete)/i.test(text))).toEqual([])
  // why: the record is set back to name the cleared session, so the test's own load rebinds it under the same fault, then once more after the write landed.
  world.files.set(spawnFile(1), unbound)
  const port = createModuleHarness(world).port
  expect(await rebindCarried(port)).toEqual({ kind: 'failed', text: expect.stringContaining(unverified) as unknown as string })
  expect(await rebindCarried(port)).toEqual({ kind: 'none' })
})

// contract: a rebind rename whose holder never answers and that never lands leaves the next tool call denied with the unverified wording
test('a rebind rename that is never answered and never lands denies the next tool call as unverified', async ($, on) => {
  const options: Options = {}
  const world = arrange(on, options)
  seedDelegation(world, 'coord', [1])
  options.renameFails = target => {
    if (target !== spawnFile(1) || world.chat.id !== 'next') return false
    world.hostLocks.kill(spawnLock, 'next')
    return true
  }
  await carryOver(world)
  expect((await $.tool.call({ tool: 'Read', file_path: '/repo/src/a.ts' } as never)).deny)
    .toContain(`whether ${spawnFile(1)} names session next is unreadable: its rename was never answered, so the write is unverified`)
  expect(readRecordedSession(world, 1)).toBe('sid')
})

// contract: a carried unit whose declaration cannot be read denies the next tool call as unknown, never as nothing carried
test('a carried unit whose declaration cannot be read denies the next tool call as unknown', async ($, on) => {
  const world = arrange(on, { failRead: path => path.startsWith(`${records}/u/`) })
  seedDelegation(world, 'coord', [1])
  await carryOver(world)
  expect((await $.tool.call({ tool: 'Read', file_path: '/repo/src/a.ts' } as never)).deny)
    .toContain('This session is not yet its carried unit\'s delegated session: the carried unit is unknown: its declaration cannot be read (')
})

// contract: a carried session whose own engine state cannot be read fails its rebind as unknown, naming that read, never as nothing carried
test('a carried session whose own state cannot be read fails its rebind, naming the state read', async (_$, on) => {
  const options: Options = {}
  const world = arrange(on, options)
  seedDelegation(world, 'coord', [1])
  await carryOver(world)
  options.failStateRead = () => true
  expect(await rebindCarried(createTestPort(world))).toEqual({ kind: 'failed',
    text: expect.stringContaining('whether this session carries a handed-off unit is unknown (this session\'s engine state is unreadable: ') as unknown as string })
})

for (const shape of [
  { name: 'the session spawn started', isCarried: false, isUnbound: false, recorded: 'sid' },
  { name: 'a carried session its rebind bound', isCarried: true, isUnbound: false, recorded: 'next' },
  { name: 'a carried session whose rebind fails', isCarried: true, isUnbound: true, recorded: 'sid' },
]) {
  // contract: a handoff failure whose notice op 1 answers as owed is sent to the coordinator once, from the unit's mailbox, over the session's start and three ticks, and settled through op 4, in the session spawn started and in a carried one alike, even while the spawn record still names the session before it
  test(`an owed handoff failure is sent to the coordinator once and settled, from ${shape.name}`, async ($, on) => {
    const owed = buildOwedFailure('turn interrupted')
    const world = arrange(on, { renameFails: target => shape.isUnbound && target === spawnFile(1), session: { flow: 'fix', ...shape.isCarried ? {} : owed } })
    seedDelegation(world, 'coord', [1])
    await startSession($)
    if (shape.isCarried) await carryOver(world, 'next', owed)
    await advanceTicks(world, 3)
    expect({ senders: listNoticeSenders(world), owed: world.sessions.get(world.chat.id)?.handoffNotice, recorded: readRecordedSession(world, 1) })
      .toEqual({ senders: [unitAt(1)], owed: undefined, recorded: shape.recorded })
  })
}

// contract: a handoff failure's owed notice is sent and settled at the session's turn end, before any tick, and the two ticks after it send nothing more
test('an owed handoff failure is sent and settled at the turn end, and later ticks send nothing more', async ($, on) => {
  const world = arrange(on)
  seedDelegation(world, 'coord', [1])
  await startSession($)
  await carryOver(world, 'next', buildOwedFailure('turn interrupted'))
  await $.turn.start({ text: 'work', turnId: 't' })
  await endTurn($)
  await world.clock.settle()
  expect({ senders: listNoticeSenders(world), owed: world.sessions.get('next')?.handoffNotice }).toEqual({ senders: [unitAt(1)], owed: undefined })
  await advanceTicks(world, 2)
  expect(listNoticeSenders(world)).toHaveLength(1)
})

for (const shape of [{ name: 'the session spawn started', isCarried: false }, { name: 'a carried session', isCarried: true }]) {
  // contract: while op 1 answers the mail frozen, as from /flow handoff on, a prompt delivers no mail and leaves it unread, in the session spawn started and in a carried one alike; once a cancel ended the handoff, the next prompt delivers it
  test(`a prompt takes no mail while a handoff holds it, and takes it once the handoff is cancelled, in ${shape.name}`, async ($, on) => {
    const world = arrange(on)
    seedDelegation(world, 'coord', [1])
    if (shape.isCarried) await carryOver(world)
    const readUnread = (): number => readBox(world, mailBox(1), 'new').length
    await runFlowCommand($, 'handoff')
    await world.clock.settle()
    await sendMail({ ...createTestPort(world), readSessionId: async () => 'coord' }, { kind: 'inform', to: unitAt(1), issue: 1, body: 'Held while a handoff runs.', from: 'coordinator-coord' })
    const held = await enterOwnPrompt($, 'go on')
    expect({ isDelivered: held.includes('Held while a handoff runs.'), unread: readUnread() }).toEqual({ isDelivered: false, unread: 1 })
    await runFlowCommand($, 'handoff cancel')
    const freed = await enterOwnPrompt($, 'go on')
    expect({ isDelivered: freed.includes('Held while a handoff runs.'), unread: readUnread() }).toEqual({ isDelivered: true, unread: 0 })
  })
}

// contract: a wake in a cleared chat that holds no unit, and so no mailbox, is told that a handoff holds any mail while op 1 answers the mail frozen, and that no mail is waiting once the run ended
test('an empty wake is told that no mail is waiting once the handoff\'s run ended, never that mail is held', async ($, on) => {
  const world = arrange(on)
  world.seedChat('next', buildSavedSession('next'))
  become(world, 'next')
  const readDoorbell = async (): Promise<string> => {
    const woken = await enterOwnPrompt($, mailNudge)
    return woken.includes('holds any mail') ? 'held' : woken.includes('No mail is waiting') ? 'empty' : 'none'
  }
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  const during = await readDoorbell()
  await runFlowCommand($, 'handoff cancel')
  expect({ during, after: await readDoorbell() }).toEqual({ during: 'held', after: 'empty' })
})

// contract: a carried unit whose declaration op 1 answers unreadable leaves the rebind failed as unknown, naming the record op 1 names; never taken for nothing carried
test('a carried unit whose declaration cannot be read is unknown, naming the record, never nothing carried', (_$, on) => {
  const world = arrange(on)
  const why = `the declaration ${records}/u/x.json is unreadable: EIO; check ${records}/u/x.json`
  // why: the unit record holds carriedFrom too, so a file fault fails that field first; op 1's answer is set to reach the declaration's branch alone.
  const port = { ...createModuleHarness(world).port, readFlow: async () => ({ carriedFrom: { kind: 'found', value: 'sid' }, 'unit.declaration': { kind: 'unreadable', why } }) } as EnginePort
  return expect(rebindCarried(port)).resolves.toEqual({ kind: 'failed', text: `the carried unit is unknown: its declaration cannot be read (${why})` })
})

// contract: a rebind write whose outcome cannot be read back leaves the record unknown, never rebound or unchanged
test('a rebind write that fails and cannot be read back enters with the layer\'s unknown line', async ($, on) => {
  const options: Options = {}
  // why: only the read-back right after each failed rename fails, so the layer's later attempts at the intake fail the same way.
  options.renameFails = target => {
    if (target !== spawnFile(1)) return false
    const readBack = { isArmed: true }
    options.failRead = path => {
      if (!readBack.isArmed || path !== spawnFile(1)) return false
      readBack.isArmed = false
      return true
    }
    return true
  }
  const world = arrange(on, options)
  seedDelegation(world, 'coord', [1])
  await carryOver(world)
  expect(await enterOwnPrompt($, continuation)).toContain(`whether ${spawnFile(1)} names session next is unreadable: its write failed (rename failed), `
    + `and reading it back failed: the read failed (no implementation for fs.read); check ${spawnFile(1)} (this session is next)`)
})

// contract: a spawn lock this process loses during the rebind leaves the record unknown or unchanged as established, never rebound
test('a spawn lock lost during the rebind enters with the layer\'s line, never rebound', async ($, on) => {
  const options: Options = {}
  const world = arrange(on, options)
  seedDelegation(world, 'coord', [1])
  // why: the lock is lost as the rebind reads the record, before its write.
  options.failRead = path => {
    if (path === spawnFile(1) && world.chat.id === 'next') world.hostLocks.kill(spawnLock, 'next')
    return false
  }
  await carryOver(world)
  expect(await enterOwnPrompt($, continuation)).toContain('this process lost the spawn lock')
})

// contract: a rebind whose spawn lock is lost between staging its write and the rename never renames over the record a competing writer wrote meanwhile, and is not completed
test('a rebind that loses the spawn lock between staging and rename leaves a competing writer\'s record in place', async ($, on) => {
  const competitor = JSON.stringify({ isStarted: true, isPrompted: true, mode: 'default', model: 'default', sessionId: 'sid', effort: 'high', reason: 'escalated: competitor' })
  // why: it acts at the rebind's staging write, before the rename.
  const world = arrange(on, { afterWrite: path => {
    if (world.chat.id === 'next' && path.startsWith(`${records}/spawn/.tmp-`) && world.hostLocks.kill(spawnLock, 'next')) world.files.set(spawnFile(1), competitor)
  } })
  seedDelegation(world, 'coord', [1])
  await carryOver(world)
  const context = await enterOwnPrompt($, continuation)
  expect(world.files.get(spawnFile(1))).toBe(competitor)
  expect(context).toMatch(new RegExp(`#1's spawn record ${spawnFile(1)} was not changed \\(this process lost the spawn lock before the write\\)`
    + `|whether ${spawnFile(1)} names session next is unreadable: its rename was never answered, so the write is unverified \\(the lock holder ended before it answered the rename`))
})

// contract: the rebind decides from the local spawn records alone, so a scope whose native parent GitHub cannot answer never stops a record that names the cleared session from being rebound
test('a handoff rebinds a record naming the cleared session even while GitHub cannot answer the scope\'s native parent', async ($, on) => {
  const world = arrange(on, { session: { flow: 'fix', issues: [31] }, comments: { 31: [diagnosisComment] },
    gh: args => args.some(arg => arg.includes('{number parent{')) ? { exitCode: 1, stderr: 'HTTP 502' } : undefined })
  world.files.set(scopeFile('coord'), buildScope('coord', [3]))
  markSpawned(world, [31])
  await carryOver(world)
  await enterOwnPrompt($, continuation)
  expect(readRecordedSession(world, 31)).toBe('next')
})

// contract: a tool call after the carry-over and before any intake rebinds the carried unit first, so it runs bound to the new session
test('a tool call after the carry-over and before any intake runs bound to the new session', async ($, on) => {
  const world = arrange(on)
  seedDelegation(world, 'coord', [1])
  await carryOver(world)
  // why: Read, since a Bash command meets the Verify-base guard, which this world's unit, with no declared base, refuses.
  expect((await $.tool.call({ tool: 'Read', file_path: '/repo/src/a.ts' } as never)).deny).toBeUndefined()
  expect(readRecordedSession(world, 1)).toBe('next')
})

// contract: with the carried unit's spawn record unwritable, the next tool call but send is denied, naming the record and why, and the continuation's intake tells the coordinator once, from the unit's mailbox
test('a carried unit whose spawn record cannot be written has its next tool call denied, naming the record', async ($, on) => {
  const world = arrange(on, { renameFails: target => target === spawnFile(1) })
  seedDelegation(world, 'coord', [1])
  await carryOver(world)
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toContain(`#1's spawn record ${spawnFile(1)} was not changed (its write failed: rename failed); check that file`)
  expect(readRecordedSession(world, 1)).toBe('sid')
  await enterOwnPrompt($, continuation)
  expect(readBox(world, mailBox('coordinator-coord'), 'new').filter(mail => mail.body.includes('rebind failed')).map(mail => mail.from)).toEqual([unitAt(1)])
})

// contract: a carried session whose rebind failed sends with send from the unit's mailbox, which speaks for the session its handoff carried, as the deny tells it to
test('a carried session whose rebind failed can still send its coordinator a question', async ($, on) => {
  const world = arrange(on, { renameFails: target => target === spawnFile(1) })
  seedDelegation(world, 'coord', [1])
  await carryOver(world)
  const sent = await callModTool($, 'send', { kind: 'question', body: 'The rebind failed: may I go on?', options: ['yes', 'no'] })
  expect(sent.isError).toBe(false)
  expect(readBox(world, mailBox('coordinator-coord'), 'new').filter(mail => mail.body === 'The rebind failed: may I go on?').map(mail => mail.from)).toEqual([unitAt(1)])
  expect(readRecordedSession(world, 1)).toBe('sid')
})

// contract: a carried session whose rebind failed reads the unit's mailbox, which speaks for the session its handoff carried, so the coordinator's answer to its question reaches it at its next intake
test('a carried session whose rebind failed receives its coordinator\'s answer at its next intake', async ($, on) => {
  const world = arrange(on, { renameFails: target => target === spawnFile(1) })
  seedDelegation(world, 'coord', [1])
  await carryOver(world)
  await enterOwnPrompt($, continuation)
  expect((await callModTool($, 'send', { kind: 'question', body: 'The rebind failed: may I go on?', options: ['yes', 'no'] })).isError).toBe(false)
  const question = readBox(world, mailBox('coordinator-coord'), 'new').find(mail => mail.body === 'The rebind failed: may I go on?')
  const id = String(question?.id)
  await sendMail({ ...createTestPort(world), readSessionId: async () => 'coord' },
    { kind: 'answer', to: unitAt(1), issue: 1, body: 'Yes: go on.', from: 'coordinator-coord', reply: { inReplyTo: id, id: `${id}-re-coordinator-coord`, from: 'coordinator-coord' } })
  expect(await enterOwnPrompt($, 'go on')).toContain('Yes: go on.')
  expect(readRecordedSession(world, 1)).toBe('sid')
})

// contract: a carried session whose rebind failed tries again, at its intake, a step claimed in the unit's mailbox, as the unit's own session does
test('a carried session whose rebind failed tries a claimed step of the unit\'s mailbox again at its intake', async ($, on) => {
  const world = arrange(on, { renameFails: target => target === spawnFile(1) })
  seedDelegation(world, 'coord', [1])
  await carryOver(world)
  world.files.set(`${mailBox(1)}/cur/claimed-step.1.json`, JSON.stringify({ v: 2, id: 'claimed-step', kind: 'step', from: 'coordinator-coord', to: unitAt(1), issue: 1,
    in_reply_to: '', seq: 1, created_at: '2026-01-01T00:00:00.000Z', expects: '', attempt: 1, body: '/flow skip diagnose because', refs: ['https://github.com/o/r/issues/1#issuecomment-1'],
    author: 'agent', options: [] }))
  expect(await enterOwnPrompt($, continuation)).toContain('claimed-step')
  expect(readRecordedSession(world, 1)).toBe('sid')
})

// contract: a carried session whose rebind failed shows again a step outcome a pending mark keeps for the unit's mailbox, never dropping the mark as another session's
test('a carried session whose rebind failed shows again a step outcome its pending mark keeps', async ($, on) => {
  const world = arrange(on, { renameFails: target => target === spawnFile(1) })
  seedDelegation(world, 'coord', [1])
  await carryOver(world)
  world.files.set(`${records}/dd/77.json`, JSON.stringify({ v: 1, url: 'https://github.com/o/r/issues/1#issuecomment-77', issue: 1, coordinatorSessionId: 'coord', bodySha256: 'x',
    at: '2026-01-01T00:00:00.000Z', pending: { session: 'next', step: 'marked-step', from: 'coordinator-coord', to: unitAt(1), issue: 1, seq: 1,
      createdAt: '2026-01-01T00:00:00.000Z', outcome: 'applied: Skipped Diagnose' } }))
  expect(await enterOwnPrompt($, continuation)).toContain('The coordinator relayed step marked-step; its outcome is shown again')
})

// contract: a carried session whose unit record cannot be read still reads its mail, since what it carries is its own state's: after a tick, while that record still cannot be read, neither the next prompt nor /flow report says the session's mail could not be read
test('neither the next prompt nor /flow report shows a Mail fault while a carried session\'s unit record cannot be read', async ($, on) => {
  const options: Options = { renameFails: target => target === spawnFile(1) }
  const world = arrange(on, options)
  seedDelegation(world, 'coord', [1])
  await startSession($)
  await carryOver(world)
  await enterOwnPrompt($, continuation)
  options.failRead = path => path.startsWith(`${records}/u/`)
  await advanceTicks(world, 1)
  const entered = await enterOwnPrompt($, 'go on')
  const report = await readFlowReport($)
  // why: the rebind's line shows that the record is unreadable at this prompt, and the Delegation row that the report ran, so either could have named the fault.
  expect(entered).toContain('the carried unit is unknown: its declaration cannot be read (')
  expect(report).toContain('Delegation')
  expect({ prompt: entered.includes('could not read this session\'s mail'), report: readMailFaults(report) }).toEqual({ prompt: false, report: [] })
})

// contract: a carried session whose own engine state cannot be read rejects its mail-address read, naming that read, never an all-clear
test('a carried session whose own state cannot be read rejects its mail-address read, naming the state read', async (_$, on) => {
  const options: Options = {}
  const world = arrange(on, options)
  seedDelegation(world, 'coord', [1])
  await carryOver(world)
  options.failStateRead = () => true
  await expect(readOwnAddresses(createTestPort(world))).rejects.toThrow('this session\'s engine state is unreadable')
})

// contract: a carried session whose own state reads but for the session it carries its unit from rejects its mail-address read, naming that one unknown, never an empty address list
test('a carried session whose carried-from answer is unreadable rejects its mail-address read, naming it', async (_$, on) => {
  const world = arrange(on)
  seedDelegation(world, 'coord', [1])
  await carryOver(world)
  const direct = createTestPort(world)
  const port: EnginePort = { ...direct, readFlow: async args => ({ ...await direct.readFlow(args), carriedFrom: { kind: 'unreadable', why: 'EIO' } }) }
  await expect(readOwnAddresses(port)).rejects.toThrow('whether this session carries a unit, by a handoff or a declaration that joined its succession, is unknown (EIO)')
})

// contract: the rebind is idempotent: a second intake of the carried session changes no spawn record and stages no write of one
test('a second intake after a rebind changes no spawn record', async ($, on) => {
  const staged: string[] = []
  const world = arrange(on, { afterWrite: path => { if (path.startsWith(`${records}/spawn/`)) staged.push(path) } })
  seedDelegation(world, 'coord', [1])
  await carryOver(world)
  await enterOwnPrompt($, continuation)
  const rebound = world.files.get(spawnFile(1))
  expect(staged).toHaveLength(1)
  await enterOwnPrompt($, 'again')
  expect({ record: world.files.get(spawnFile(1)), staged: staged.length }).toEqual({ record: rebound, staged: 1 })
  expect(readRecordedSession(world, 1)).toBe('next')
})

// contract: a handed-off unit's continuation, which the core submits through the layer's prompt hook and which then enters through the layer's intake, carries the layer's delegation lines, each once
test('a handed-off unit\'s continuation carries each of the layer\'s lines once', async (_$, on) => {
  const { world } = arrangeUnit(on)
  const direct = await startDirectHandoff(world)
  await runHandoffTurnDirect(direct)
  const prompt = world.prompts.at(-1) ?? ''
  const submitted = await handleLayerPromptSubmit(direct.harness.port, { text: prompt, wait: false, origin: { kind: 'plugin', name: 'working-agreement' } } as never,
    async event => ({ text: event.text, context: event.context }))
  const lines = [...submitted.context ?? [], ...(await enterDirect(direct.harness, prompt)).split('\n')].filter(line => line.startsWith(tag))
  const count = (text: string): number => lines.filter(line => line.startsWith(`${tag} This unit is delegated: ${text}`)).length
  expect({ prompt, steps: count('the user\'s steps'), decisions: count('never stop for a user decision'), repeated: lines.length - new Set(lines).size })
    .toEqual({ prompt: continuation, steps: 1, decisions: 1, repeated: 0 })
})

// group: A unit's mail address across a handoff
// contract: a handoff of an unmarked unit rebinds its spawn record keeping its mail epoch, so mail sent after it reaches the continuing session at the same address
test('a handoff keeps the unit\'s mail epoch, and mail sent after it reaches the continuing session', async ($, on) => {
  const world = arrange(on)
  seedDelegation(world, 'coord', [1])
  const epoch = (JSON.parse(world.files.get(spawnFile(1)) ?? '{}') as Record<string, unknown>).mailEpoch
  await startSession($)
  await carryOver(world)
  await enterOwnPrompt($, continuation)
  expect(JSON.parse(world.files.get(spawnFile(1)) ?? '{}')).toMatchObject({ sessionId: 'next', mailEpoch: epoch })
  await $.turn.start({ text: continuation, turnId: 'r' })
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 'r' })
  await world.clock.settle()
  const port = { ...createTestPort(world), readSessionId: async () => 'coord' }
  await sendMail(port, { kind: 'inform', to: unitAt(1), issue: 1, body: 'After the handoff.', from: 'coordinator-coord' })
  expect(await enterNudge($, world)).toContain('After the handoff.')
})

// contract: a handoff of a unit a retirement marks rebinds nothing: its continuation is blocked at the layer's intake naming the retirement, its next tool call but send is denied naming it, and its session makes no unit mailbox, at its opening or by a send
test('a carried-over retiring unit\'s continuation is blocked at intake and its tool call is denied', async ($, on) => {
  const world = arrange(on)
  seedDelegation(world, 'coord', [1])
  const retiring = JSON.stringify({ ...JSON.parse(world.files.get(spawnFile(1)) ?? '{}') as object, retiring: '19700101T000000Z', retiringBranch: 'feature' })
  for (const directory of [...world.directories].filter(each => each.startsWith(`${records}/mail/1_`))) world.directories.delete(directory)
  world.files.set(spawnFile(1), retiring)
  await carryOver(world)
  await $.classic.SessionStart({ source: 'clear' } as never)
  const retirement = `#1's spawn record ${spawnFile(1)} was not changed: #1's unit is being retired (retirement 19700101T000000Z is unfinished)`
  expect(JSON.stringify(await $.classic.UserPromptSubmit({ prompt: continuation, permission_mode: 'default' } as never))).toContain(retirement)
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toContain(retirement)
  expect(world.files.get(spawnFile(1))).toBe(retiring)
  await callModTool($, 'send', { kind: 'inform', body: 'Still here.' })
  expect([...world.directories, ...world.files.keys()].filter(path => path.startsWith(`${records}/mail/1_`))).toEqual([])
})
