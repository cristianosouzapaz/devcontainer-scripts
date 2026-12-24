import type { SessionContextBreakdown, SessionContextUsage, Next } from 'claude-code'
import { handoffResumeLead, isLongSession, startHandoff } from '../../hooks/features/handoff'
import { rowKinds } from '../../hooks/domain/rows'
import { writeHandoffDocument } from '../support/auto-handoff-run'
import { createFeaturePort } from '../../hooks/core/feature-port'
import { handleTurnComplete, handleTurnStart } from '../../hooks/handlers/turn'
import { diagnosed, diagnosisComment, pushedCloseOut } from '../support/builders'
import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { test } from '../support/kit'
import { advanceTicks, endTurn, enterOwnPrompt, failRootRead, readCurrentStep, readFlowStatus, readPromptContext, rootUnreadable, runFlowCommand, startSession, startSkill } from '../support/helpers'
import { callNoun, nounCaller } from '../support/noun-caller'
import { createModuleHarness, newProcess } from '../support/reload'
import { createGate, createWorld, records, root, handoffTurnText } from '../support/world'
import type { Options, World } from '../support/world'
import type { WorkingAgreementFlow } from '../../types'

// contract: /flow handoff whose /handoff turn writes one document clears, then submits exactly one prompt of the mod, the continuation
test('a handoff whose /handoff turn leaves one document clears and continues from it in a new session', async ($, on) => {
  const world = createWorld(on, { branch: 'feat', isDirty: true })
  const { commands, prompts, clock } = world
  await runFlowCommand($, 'handoff')
  await clock.settle()
  await startSkill($, 'handoff')
  await $.turn.start({ text: handoffTurnText(world), turnId: 't' })
  await $.tool.call({ tool: 'Write', file_path: '/tmp/handoff.md', content: 'Continue.' })
  await endTurn($)
  await clock.settle()
  expect(commands).toEqual(['handoff', 'clear'])
  expect(prompts).toEqual([`${handoffResumeLead}/tmp/handoff.md. Read it first, then follow its suggested skills.`])
})

// contract: the pane's c starts the same handoff: once its /handoff turn writes one document, the mod runs /clear and only then submits its one prompt, the continuation
test('the pane\'s c continues in a new session with exactly one prompt, the continuation, after its /clear', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat', isDirty: true })
  const atClear = { prompts: -1 }
  const harness = createModuleHarness(world, { runSlashCommand: async command => {
    world.commands.push(command)
    if (command === 'clear') atClear.prompts = world.prompts.length
  } })
  await newProcess(harness)
  await startHandoff(createFeaturePort(harness.port))
  await world.clock.settle()
  await handleTurnStart(harness.port, { text: handoffTurnText(harness.world), turnId: 'h1' } as never, (async () => ({ turnId: 'h1' })) as unknown as Next<'turn.start'>)
  await writeHandoffDocument(harness)
  await handleTurnComplete(harness.port, { reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 'h1' } as never, (async () => ({ text: '' })) as unknown as Next<'turn.complete'>)
  await world.clock.settle()
  expect({ commands: world.commands, atClear: atClear.prompts, prompts: world.prompts })
    .toEqual({ commands: ['handoff', 'clear'], atClear: 0, prompts: [`${handoffResumeLead}/tmp/handoff.md. Read it first, then follow its suggested skills.`] })
})

test('a handoff cancelled with /flow handoff cancel runs no /clear', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, {})
  const { commands, clock } = world
  await runFlowCommand($, 'handoff')
  await clock.settle()
  expect((await runFlowCommand($, 'handoff cancel')).text).toContain('Handoff reset')
  await startSkill($, 'handoff')
  await $.turn.start({ text: handoffTurnText(world), turnId: 't' })
  await endTurn($)
  await clock.settle()
  expect(commands).toEqual(['handoff'])
})

// contract: a handoff typed while a turn runs is refused and starts nothing; run once the turn ends, it starts and completes on its own /handoff turn
test('a handoff typed mid-turn is refused, and run after the turn ends it starts and completes on its own turn', async ($, on) => {
  const world = createWorld(on, { branch: 'feat', isDirty: true })
  const { commands, prompts, clock, sessions } = world
  await $.turn.start({ text: 'work', turnId: 'w' })
  expect((await runFlowCommand($, 'handoff')).text).toContain('Run it again once the turn ends.')
  await clock.settle()
  expect({ handoff: sessions.get('sid')?.handoff, commands: [...commands] }).toEqual({ handoff: undefined, commands: [] })
  await $.tool.call({ tool: 'Write', file_path: '/tmp/notes.md', content: 'Not the handoff.' })
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 'w' })
  await clock.settle()
  await runFlowCommand($, 'handoff')
  await clock.settle()
  expect(sessions.get('sid')?.handoff?.state).toBe('running')
  expect(commands).toEqual(['handoff'])
  await startSkill($, 'handoff')
  await $.turn.start({ text: handoffTurnText(world), turnId: 't' })
  await $.tool.call({ tool: 'Write', file_path: '/tmp/handoff.md', content: 'Continue.' })
  await endTurn($)
  await clock.settle()
  expect(commands).toEqual(['handoff', 'clear'])
  expect(prompts.join('\n')).toContain('Continue from the handoff document at /tmp/handoff.md')
})

/**
 * Runs `/flow handoff` up to its /handoff turn, in a world whose repository-root read fails while the flag says so.
 * @param $ - The engine.
 * @param on - The test's hook registration.
 * @returns The world and the flag that arms the root failure.
 */
async function startRootHandoff($: Engine, on: Parameters<typeof createWorld>[0]): Promise<{ world: World; root: { isUnreadable: boolean } }> {
  const flag = { isUnreadable: false }
  const world = createWorld(on, { branch: 'feat', isDirty: true }, { failRun: argv => flag.isUnreadable ? failRootRead(argv) : undefined })
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  await startSkill($, 'handoff')
  await $.turn.start({ text: handoffTurnText(world), turnId: 't' })
  return { world, root: flag }
}

// contract: regression: a handoff document observed while the repository root is unreadable fails the handoff naming the read, with no /clear and no continuation
test('a handoff whose only document was written while the repository root is unreadable fails naming the read, without clearing', async ($, on) => {
  const { world, root } = await startRootHandoff($, on)
  root.isUnreadable = true
  await $.tool.call({ tool: 'Write', file_path: '/tmp/handoff.md', content: 'Continue.' })
  await endTurn($)
  await world.clock.settle()
  expect(world.commands).toEqual(['handoff'])
  expect(world.prompts.some(text => text.startsWith(handoffResumeLead))).toBe(false)
  expect(readHandoffReason(world, 'sid')).toContain(rootUnreadable)
  expect(readHandoffReason(world, 'sid')).toContain('check git rev-parse --show-toplevel')
})

// contract: regression: a document accepted earlier never outweighs a later observation whose repository-root read failed, so the handoff fails without clearing
test('a handoff document accepted before a later observation with the repository root unreadable fails naming the read, without clearing', async ($, on) => {
  const { world, root } = await startRootHandoff($, on)
  await $.tool.call({ tool: 'Write', file_path: '/tmp/handoff.md', content: 'Continue.' })
  root.isUnreadable = true
  await $.tool.call({ tool: 'Write', file_path: '/tmp/later.md', content: 'Continue.' })
  await endTurn($)
  await world.clock.settle()
  expect(world.commands).toEqual(['handoff'])
  expect(world.prompts.some(text => text.startsWith(handoffResumeLead))).toBe(false)
  expect(readHandoffReason(world, 'sid')).toContain(rootUnreadable)
})

// contract: new contract: a later observation whose repository-root read succeeds clears an earlier failed one and its document is taken
test('a handoff document written once the repository root reads again is taken after an earlier failed observation', async ($, on) => {
  const { world, root } = await startRootHandoff($, on)
  root.isUnreadable = true
  await $.tool.call({ tool: 'Write', file_path: '/tmp/first.md', content: 'Continue.' })
  root.isUnreadable = false
  await $.tool.call({ tool: 'Write', file_path: '/tmp/handoff.md', content: 'Continue.' })
  await endTurn($)
  await world.clock.settle()
  expect(world.commands).toEqual(['handoff', 'clear'])
  expect(world.prompts).toEqual([`${handoffResumeLead}/tmp/handoff.md. Read it first, then follow its suggested skills.`])
})

// contract: a /handoff run the engine rejects fails the handoff, so a later turn end neither clears nor continues
test('a handoff whose /handoff run fails is failed and leaves the next turn end alone', async ($, on) => {
  const world = createWorld(on, { branch: 'feat', isDirty: true }, { failedCommand: 'handoff' })
  const { commands, prompts, clock, sessions } = world
  await runFlowCommand($, 'handoff')
  await clock.settle()
  await startSkill($, 'handoff')
  await $.turn.start({ text: handoffTurnText(world), turnId: 't' })
  await $.tool.call({ tool: 'Write', file_path: '/tmp/handoff.md', content: 'Continue.' })
  await endTurn($)
  await clock.settle()
  expect(commands).toEqual([])
  expect(prompts.some(text => text.startsWith('Continue from the handoff'))).toBe(false)
  expect(sessions.get('sid')?.handoff?.state).toBe('failed')
})

// why: the handoff reads the checkout before it records itself; an issue sync landing meanwhile must survive that write.
test('labels an issue sync stores while a handoff starts survive the handoff\'s own write', async ($, on) => {
  const options: Options = { issueLabels: { 1: ['ready-for-agent'] } }
  const { clock } = createWorld(on, { branch: 'feat', isDirty: true }, options)
  const release = createGate()
  options.statusGate = release.promise
  const starting = runFlowCommand($, 'handoff')
  await clock.settle()
  options.issueLabels = { 1: ['ready-for-agent', 'bug'] }
  await clock.advance(61000)
  await readPromptContext($)
  release.open()
  await starting
  expect(await readFlowStatus($)).toContain('bug')
})

test('handoff continues the previous identity and its mirror evidence in the new chat without copying it', async ($, on) => {
  // why: this probe precedes the world, whose command handler ends the chain.
  on('command.run', { command: 'clear' }, (_$, event, next) => { chat.id = 'next'; return next(event) })
  const world = createWorld(on, { branch: 'feature' }, {
    session: { flow: 'fix' }, unit: { skills: ['diagnosing-bugs'], ...diagnosed }, issueLabels: { 1: ['ready-for-agent'] }, comments: { 1: [diagnosisComment] },
  })
  const { chat, clock, sessions, prompts } = world
  await runFlowCommand($, 'handoff')
  await clock.settle()
  await startSkill($, 'handoff')
  await $.turn.start({ text: handoffTurnText(world), turnId: 't' })
  await $.tool.call({ tool: 'Write', file_path: '/tmp/handoff.md', content: 'Continue.' })
  await endTurn($)
  await clock.settle()
  expect(sessions.get('next')?.unit).toEqual({ branch: 'feature', issues: [1] })
  expect(sessions.get('next')?.sessionId).toBe('next')
  expect(sessions.get('next')?.units).toEqual([{ identity: { branch: 'feature', issues: [1] }, skills: [], verifyRuns: [], runs: [], carriedFrom: 'sid' }])
  expect(await readFlowStatus($)).toContain('Fix')
  expect(await readCurrentStep($)).toBe('Code')
  const resume = prompts.find(text => text.startsWith('Continue from the handoff document'))!
  expect(await enterOwnPrompt($, resume)).toContain('current step: Code')
})

/**
 * Builds a unit at Code of a Fix whose handoff clears into the chat ids given, one per `/clear`.
 * @param on - The test's hook registration.
 * @param ids - The chat id each `/clear` moves to.
 * @param options - World options added to the unit's.
 * @returns The world, in the unit's first chat, `sid`.
 */
function arrangeHandoff(on: Parameters<typeof createWorld>[0], ids: string[] = ['next'], options: Options = {}): World {
  const queue = [...ids]
  // why: this probe precedes the world, whose command handler ends the chain.
  on('command.run', { command: 'clear' }, (_$, event, next) => { world.chat.id = queue.shift() ?? world.chat.id; return next(event) })
  // why: the world keeps the options object itself, so a fault a test sets on it later reaches the world.
  const world = createWorld(on, { branch: 'feature' }, Object.assign(options, {
    session: { flow: 'fix' }, unit: { skills: ['diagnosing-bugs'], ...diagnosed }, issueLabels: { 1: ['ready-for-agent'] }, comments: { 1: [diagnosisComment] }, ...options,
  }))
  return world
}

/**
 * Builds a unit whose cleared chat starts blank and stays so, as every write of it that carries the unit or a handoff misses until the
 * fault is disarmed.
 * @param on - The test's hook registration.
 * @param fault - Whether those writes miss.
 * @returns The world.
 */
const arrangeBlankChat = (on: Parameters<typeof createWorld>[0], fault: { isArmed: boolean }): World =>
  arrangeHandoff(on, ['next'], { missSessionWrite: value => fault.isArmed && value.sessionId === 'next' && !!(value.unit ?? value.handoff) })

/**
 * Runs `/flow handoff` through its /handoff turn, its `/clear` and the carry-over.
 * @param $ - The engine.
 * @param world - The world.
 */
async function handOff($: Engine, world: World): Promise<void> {
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  await startSkill($, 'handoff')
  await $.turn.start({ text: handoffTurnText(world), turnId: 't' })
  await $.tool.call({ tool: 'Write', file_path: '/tmp/handoff.md', content: 'Continue.' })
  await endTurn($)
  await world.clock.settle()
}

/**
 * Reads the reason the Handoff row shows after `not completed · `.
 * @param world - The world.
 * @param id - The chat.
 * @returns The reason, or undefined when the handoff is not failed.
 */
const readHandoffReason = (world: World, id = 'next'): string | undefined => {
  const handoff = world.sessions.get(id)?.handoff
  return handoff?.state === 'failed' ? handoff.reason : undefined
}

/**
 * Enters the handoff's continuation, as the engine enters the mod's own prompt, after which mail flows again.
 * @param $ - The engine.
 * @param world - The world.
 * @returns The context it entered with, joined.
 */
const enterContinuation = ($: Engine, world: World): Promise<string> => enterOwnPrompt($, world.prompts.findLast(text => text.startsWith(handoffResumeLead)) ?? '')

/**
 * Reads this chat's handoff as op 1 answers it to another plugin. The test loads `nounCaller`.
 * @param $ - The engine.
 * @returns The answer's `handoff` field.
 */
const askHandoff = async ($: Engine): Promise<WorkingAgreementFlow['handoff']> =>
  (await callNoun($, 'flow', { form: 'session', fields: ['handoff'] }) as WorkingAgreementFlow).handoff

/**
 * Expects the chat to owe its failure's notice once: op 4 settles it, as another plugin does once it told whom the notice is for, and two
 * ticks later none is owed again. The test loads `nounCaller`.
 * @param $ - The engine.
 * @param world - The world.
 * @param key - The failed handoff's key.
 */
async function expectOwedOnce($: Engine, world: World, key: string): Promise<void> {
  const readNotice = (): unknown => world.sessions.get(world.chat.id)?.handoffNotice
  expect(readNotice()).toEqual({ kind: 'failed', key, reason: readHandoffReason(world, world.chat.id) })
  expect(await callNoun($, 'step', { form: 'settle', notice: key })).toEqual({ kind: 'settled' })
  await advanceTicks(world, 2)
  expect(readNotice()).toBeUndefined()
}

// contract: a handoff failure the cleared chat cannot record, as when its unit's declaration cannot be read there, leaves the record showing no failure and is logged with both errors, and no rejection goes unhandled
test('a handoff failure the cleared chat cannot record is logged with both errors', async ($, on) => {
  const options: Options = {}
  const world = arrangeHandoff(on, ['next'], options)
  // why: armed in the cleared chat only, so the handoff reads its unit record and what follows its /clear meets the fault.
  options.failRead = path => path.startsWith(`${records}/u/`) && world.chat.id === 'next'
  await handOff($, world)
  expect(readHandoffReason(world)).toBeUndefined()
  expect(world.logs.some(entry => /the handoff failed \(.+\), and recording that failure failed too \(.+\)/s.test(entry.text))).toBe(true)
})

// contract: a handoff failure whose writes all failed is recorded by the first tick after the fault clears, and its notice is owed once under the handoff's key
test('a handoff failure that could not be recorded is recorded by the next tick once the fault clears, owing one notice', { plugins: [nounCaller] }, async ($, on) => {
  const options: Options = {}
  const world = arrangeHandoff(on, ['next'], options)
  await startSession($)
  options.failRead = path => path.startsWith(`${records}/u/`) && world.chat.id === 'next'
  await handOff($, world)
  expect(world.logs.some(entry => entry.text.includes('and recording that failure failed too ('))).toBe(true)
  options.failRead = () => false
  await advanceTicks(world, 1)
  await expectOwedOnce($, world, world.sessions.get('sid')?.claim?.key ?? '')
})

// contract: a carry-over whose cleared chat stays blank while its write, the takeover's and the takeover's retry all fail keeps the takeover, so the first tick after the fault clears leaves the chat with the unit, the failure in its carry-over wording and its notice, owed once
test('a takeover that cannot be written after /clear is taken over by the tick once the fault clears, owing one notice', { plugins: [nounCaller] }, async ($, on) => {
  const fault = { isArmed: true }
  const world = arrangeBlankChat(on, fault)
  await startSession($)
  await handOff($, world)
  expect(world.sessions.get('next')?.unit ?? null).toBeNull()
  fault.isArmed = false
  await advanceTicks(world, 1)
  expect({ unit: world.sessions.get('next')?.unit, reason: readHandoffReason(world)?.startsWith('the carry-over failed after /clear (') })
    .toEqual({ unit: { branch: 'feature', issues: [1] }, reason: true })
  await expectOwedOnce($, world, world.sessions.get('sid')?.claim?.key ?? '')
})

// contract: a handoff failure kept because its write failed is dropped, logged, at /flow handoff cancel, so the next handoff's tick leaves that run running, and op 1 answers its mail frozen
test('a kept handoff failure is dropped at cancel, and the tick leaves the next handoff running with mail frozen', { plugins: [nounCaller] }, async ($, on) => {
  const fault = { isArmed: true }
  // why: a missed write reaches the mod as a write that keeps losing, while a throwing store hook is skipped by the engine.
  const world = arrangeHandoff(on, ['next'], { missSessionWrite: value => fault.isArmed && value.handoff?.state === 'failed' })
  await startSession($)
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  await startSkill($, 'handoff')
  await $.turn.start({ text: handoffTurnText(world), turnId: 't' })
  await $.turn.complete({ reason: 'aborted', answer: '', durationMs: 0, isAborted: true, turnId: 't' })
  await world.clock.settle()
  expect(world.logs.some(entry => entry.text.includes('and recording that failure failed too ('))).toBe(true)
  fault.isArmed = false
  await runFlowCommand($, 'handoff cancel')
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  await advanceTicks(world, 1)
  expect(world.sessions.get('sid')?.handoff?.state).toBe('running')
  expect(await askHandoff($)).toMatchObject({ kind: 'found', value: { mailFrozen: true } })
  expect(world.logs.filter(entry => entry.text.includes('is dropped unrecorded: the handoff was cancelled'))).toHaveLength(1)
})

for (const shape of [{ name: 'in the session that started the unit', isCarried: false }, { name: 'in a session an earlier handoff carried here', isCarried: true }]) {
  // contract: a handoff failure whose write missed is recorded by the next tick with the trail its first write had, in the session that started the unit and in one an earlier handoff carried here alike, whose own origin is no other handoff, and its notice is owed once
  test(`a missed handoff failure is recorded by the next tick with its trail, ${shape.name}, owing one notice`, { plugins: [nounCaller] }, async ($, on) => {
    const chat = shape.isCarried ? 'next' : 'sid'
    const fault = { isArmed: false }
    const world = arrangeHandoff(on, ['next'], { missSessionWrite: value => fault.isArmed && value.sessionId === chat && value.handoff?.state === 'failed' })
    await startSession($)
    if (shape.isCarried) {
      await handOff($, world)
      await enterContinuation($, world)
    }
    fault.isArmed = true
    await runFlowCommand($, 'handoff')
    await world.clock.settle()
    await startSkill($, 'handoff')
    await $.turn.start({ text: handoffTurnText(world), turnId: 't2' })
    await $.tool.call({ tool: 'Write', file_path: '/tmp/draft.md', content: 'Draft.' })
    await $.turn.complete({ reason: 'aborted', answer: '', durationMs: 0, isAborted: true, turnId: 't2' })
    await world.clock.settle()
    const missed = world.sessions.get(chat)?.handoff
    expect(missed?.state).toBe('running')
    fault.isArmed = false
    await advanceTicks(world, 1)
    expect(readHandoffReason(world, chat)).toMatch(/^turn interrupted; trail: .*heard Write \/tmp\/draft\.md/)
    await expectOwedOnce($, world, missed?.key ?? '')
  })
}

// contract: a takeover kept because its write failed is dropped, logged, once a carry-over landed first in its chat and submitted its continuation, whose record the tick leaves as it is
test('a kept takeover meets a carry-over that landed first, and the tick drops it, leaving the record', async ($, on) => {
  const fault = { isArmed: true }
  const world = arrangeBlankChat(on, fault)
  await startSession($)
  await handOff($, world)
  fault.isArmed = false
  const key = world.sessions.get('sid')?.claim?.key ?? ''
  const landed = { ...world.sessions.get('next')!, unit: { branch: 'feature', issues: [1] }, carried: key,
    handoffNotice: { kind: 'pending' as const, key, document: '/tmp/handoff.md', isAutomatic: false, isSubmitted: true as const } }
  world.seedChat('next', landed)
  await advanceTicks(world, 1)
  expect({ handoff: world.sessions.get('next')?.handoff, notice: world.sessions.get('next')?.handoffNotice })
    .toEqual({ handoff: undefined, notice: landed.handoffNotice })
  expect(world.logs.filter(entry => entry.text.includes(`the kept failure of handoff ${key} is dropped unrecorded: the chat's record no longer allows the takeover`))).toHaveLength(1)
})

// contract: a handoff failure kept in its chat is dropped, logged, once the chat's record shows another handoff with its own key, which keeps its run, its record and the mail freeze op 1 answers, and that handoff's own failure is then recorded, its notice in place of the older handoff's pending one
test('a kept handoff failure meets another handoff on its chat, and the tick drops it, leaving that handoff running with mail frozen', { plugins: [nounCaller] }, async ($, on) => {
  const fault = { isArmed: true }
  const world = arrangeHandoff(on, ['next'], {
    missSessionWrite: value => fault.isArmed && value.sessionId === 'next' && value.handoff?.state === 'failed',
    beforePromptSubmit: text => {
      if (text.startsWith(handoffResumeLead)) throw new Error('prompt failed')
    },
  })
  await startSession($)
  await handOff($, world)
  const first = world.sessions.get('next')?.handoffNotice?.key ?? ''
  expect(world.sessions.get('next')?.handoffNotice?.kind).toBe('pending')
  fault.isArmed = false
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  const running = world.sessions.get('next')?.handoff
  expect(running?.state === 'running' && running.key !== first).toBe(true)
  await advanceTicks(world, 1)
  expect(world.sessions.get('next')?.handoff).toEqual(running)
  expect(await askHandoff($)).toMatchObject({ kind: 'found', value: { mailFrozen: true } })
  expect(world.logs.filter(entry => entry.text.includes(`the kept failure of handoff ${first} is dropped unrecorded: `))).toHaveLength(1)
  await startSkill($, 'handoff')
  await $.turn.start({ text: handoffTurnText(world), turnId: 'tb' })
  await $.turn.complete({ reason: 'aborted', answer: '', durationMs: 0, isAborted: true, turnId: 'tb' })
  await world.clock.settle()
  expect(readHandoffReason(world)).toMatch(/^turn interrupted/)
  expect(world.sessions.get('next')?.handoffNotice).toMatchObject({ kind: 'failed', key: running?.key })
})

/**
 * Builds a unit whose carry-over into `next` lands and submits its continuation, while the settle of its pending notice right after
 * misses until the fault is disarmed.
 * @param on - The test's hook registration.
 * @param fault - Whether the settle's write misses; armed by the continuation's submit.
 * @returns The world.
 */
function arrangeMissedSettle(on: Parameters<typeof createWorld>[0], fault: { isArmed: boolean }): World {
  // why: a manual handoff's settle is the first write of the cleared chat that leaves it with no notice.
  return arrangeHandoff(on, ['next'], {
    missSessionWrite: value => fault.isArmed && value.sessionId === 'next' && !value.handoffNotice,
    beforePromptSubmit: text => {
      if (text.startsWith(handoffResumeLead)) fault.isArmed = true
    },
  })
}

// contract: a carried chat whose pending notice the carry-over could not settle has it settled by the next tick, logged, never only at the next session start
test('a carried chat whose settle misses once has its pending notice settled by the next tick', async ($, on) => {
  const fault = { isArmed: false }
  const world = arrangeMissedSettle(on, fault)
  await startSession($)
  await handOff($, world)
  const notice = world.sessions.get('next')?.handoffNotice
  expect(notice?.kind === 'pending' && notice.isSubmitted).toBe(true)
  fault.isArmed = false
  await advanceTicks(world, 1)
  expect(world.sessions.get('next')?.handoffNotice).toBeUndefined()
  expect(world.logs.filter(entry => entry.text.includes(`the pending notice of handoff ${notice?.key ?? ''} is not settled (`))).toHaveLength(1)
})

// contract: a session id read that fails once after the continuation was submitted never fails the handoff: its pending notice is settled, and op 1 answers no failure, no notice and no correction, so nothing is owed to a coordinator
test('a session id read that fails once after the continuation is submitted fails nothing, and nothing is owed', { plugins: [nounCaller] }, async ($, on) => {
  const fault = { isArmed: false }
  const world = arrangeHandoff(on, ['next'], {
    beforeSessionId: () => {
      if (!fault.isArmed) return
      fault.isArmed = false
      throw new Error('session id lost')
    },
    beforePromptSubmit: text => {
      if (text.startsWith(handoffResumeLead)) fault.isArmed = true
    },
  })
  await startSession($)
  await handOff($, world)
  await advanceTicks(world, 2)
  const saved = world.sessions.get('next')
  expect({ isReadLost: !fault.isArmed, handoff: saved?.handoff?.state, notice: saved?.handoffNotice }).toEqual({ isReadLost: true, handoff: undefined, notice: undefined })
  expect(await askHandoff($)).toMatchObject({ kind: 'found', value: { state: null, notice: null, correction: null } })
})

// contract: a carried chat whose pending notice is still unsettled records a later handoff's failure at once, and that failure's own notice, in place of the pending one, is owed once
test('a carried chat whose settle missed records a later interrupted handoff at once, owing its notice alone', { plugins: [nounCaller] }, async ($, on) => {
  const fault = { isArmed: false }
  const world = arrangeMissedSettle(on, fault)
  await startSession($)
  await handOff($, world)
  fault.isArmed = false
  expect(world.sessions.get('next')?.handoffNotice?.kind).toBe('pending')
  await enterContinuation($, world)
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  const key = world.sessions.get('next')?.handoff?.key ?? ''
  await startSkill($, 'handoff')
  await $.turn.start({ text: handoffTurnText(world), turnId: 'ta' })
  await $.turn.complete({ reason: 'aborted', answer: '', durationMs: 0, isAborted: true, turnId: 'ta' })
  await world.clock.settle()
  expect(readHandoffReason(world)).toMatch(/^turn interrupted/)
  await expectOwedOnce($, world, key)
})

// contract: a handoff failure kept in its carried chat is dropped, logged, once that chat started a newer handoff whose own failure was recorded and its notice settled through op 4 before any tick; that failure stays, and no notice is owed again
test('a kept handoff failure meets a newer handoff\'s failure already settled, and the tick drops it, leaving that failure', { plugins: [nounCaller] }, async ($, on) => {
  const fault = { isArmed: true }
  const world = arrangeHandoff(on, ['next'], {
    missSessionWrite: value => fault.isArmed && value.sessionId === 'next' && value.handoff?.state === 'failed',
    beforePromptSubmit: text => {
      if (text.startsWith(handoffResumeLead)) throw new Error('prompt failed')
    },
  })
  await startSession($)
  await handOff($, world)
  const first = world.sessions.get('next')?.handoffNotice?.key ?? ''
  fault.isArmed = false
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  await startSkill($, 'handoff')
  await $.turn.start({ text: handoffTurnText(world), turnId: 'tb' })
  await $.turn.complete({ reason: 'aborted', answer: '', durationMs: 0, isAborted: true, turnId: 'tb' })
  await world.clock.settle()
  const failed = world.sessions.get('next')?.handoff
  expect(readHandoffReason(world)).toMatch(/^turn interrupted/)
  await expectOwedOnce($, world, failed?.key ?? '')
  expect(world.sessions.get('next')?.handoff).toEqual(failed)
  expect(world.logs.filter(entry => entry.text.includes(`the kept failure of handoff ${first} is dropped unrecorded: `))).toHaveLength(1)
})

// contract: a carry-over the lock-up starts whose handoff failure cannot be recorded, as when the cleared chat's session store refuses the unit and the handoff alike, ends the run all the same: op 1 answers mail not frozen, /flow handoff cancel resets the run and /flow handoff starts another
test('a lock-up carry-over whose failure cannot be recorded ends the run, so mail flows, cancel resets it and a new handoff starts', { plugins: [nounCaller] }, async ($, on) => {
  const fault = { isArmed: true }
  const world = arrangeBlankChat(on, fault)
  await startSession($)
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  const running = world.sessions.get('sid')?.handoff
  await startSkill($, 'handoff')
  await $.turn.start({ text: handoffTurnText(world), turnId: 't' })
  await endTurn($)
  await world.clock.settle()
  // why: the document lands after the /handoff turn ended, so the lock-up, not that turn's end, carries the handoff over.
  world.files.set(running?.state === 'running' ? running.document : '', 'Continue.')
  await advanceTicks(world, 3)
  fault.isArmed = false
  expect(await askHandoff($)).toMatchObject({ kind: 'found', value: { mailFrozen: false } })
  const cancelled = (await runFlowCommand($, 'handoff cancel')).text ?? ''
  const started = (await runFlowCommand($, 'handoff')).text ?? ''
  expect({ cleared: world.commands.includes('clear'), cancelled, started, record: world.sessions.get(world.chat.id)?.handoff?.state })
    .toEqual({ cleared: true, cancelled: 'Handoff reset. Nothing was cleared.', started: expect.stringContaining('Continuing in a new session'), record: 'running' })
})

// contract: /flow handoff cancel while this load carries a claimed handoff into the cleared chat is refused, saying so, and resets nothing: the continuation is still submitted
test('/flow handoff cancel during a carry-over is refused and resets nothing', async ($, on) => {
  const answer = { text: '' }
  const world = arrangeHandoff(on, ['next'], { beforePromptSubmit: async text => {
    if (text.startsWith(handoffResumeLead)) answer.text = (await runFlowCommand($, 'handoff cancel')).text ?? ''
  } })
  await startSession($)
  await handOff($, world)
  expect({ refused: answer.text.includes('A handoff is being carried into the cleared chat'), commands: world.commands,
    continued: world.prompts.filter(text => text.startsWith(handoffResumeLead)).length }).toEqual({ refused: true, commands: ['handoff', 'clear'], continued: 1 })
})

// contract: /flow handoff after a plain /clear while a handoff waits for its document is refused, naming cancel, and starts nothing: the run this load holds is still under way
test('/flow handoff after a plain /clear while a handoff waits for its document is refused', async ($, on) => {
  const world = arrangeHandoff(on, ['next'])
  await startSession($)
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  await startSkill($, 'handoff')
  await $.turn.start({ text: handoffTurnText(world), turnId: 't' })
  await endTurn($)
  await world.clock.settle()
  world.chat.id = 'next'
  const answer = (await runFlowCommand($, 'handoff')).text ?? ''
  expect({ answer, commands: world.commands }).toEqual({ answer: expect.stringContaining('/flow handoff cancel resets it'), commands: ['handoff'] })
})

// contract: /flow handoff while this load carries a claimed handoff into the cleared chat is refused, saying so, and starts nothing
test('/flow handoff during a carry-over is refused and starts nothing', async ($, on) => {
  const answer = { text: '' }
  const world = arrangeHandoff(on, ['next'], { beforePromptSubmit: async text => {
    if (text.startsWith(handoffResumeLead)) answer.text = (await runFlowCommand($, 'handoff')).text ?? ''
  } })
  await startSession($)
  await handOff($, world)
  expect({ refused: answer.text.includes('A handoff is being carried into the cleared chat'), handoff: world.sessions.get('next')?.handoff, commands: world.commands })
    .toEqual({ refused: true, handoff: undefined, commands: ['handoff', 'clear'] })
})

// contract: a handoff cancelled and started again in the same millisecond gets a key of its own, though the cancel left no key on the record
test('a handoff started again after a cancel in the same millisecond gets another key', async ($, on) => {
  const world = arrangeHandoff(on)
  await startSession($)
  await runFlowCommand($, 'handoff')
  const first = world.sessions.get('sid')?.handoff
  await runFlowCommand($, 'handoff cancel')
  await runFlowCommand($, 'handoff')
  const second = world.sessions.get('sid')?.handoff
  expect(first?.state === 'running' && second?.state === 'running' && first.key !== second.key).toBe(true)
})

// contract: a takeover kept because its write failed takes the chat over once the fault clears while the chat holds only its own carry-over not yet submitted, as a carry-over write that landed though it reported a failure leaves it: the unit stays, and the failure in its carry-over wording and its notice, owed once, replace the pending one
test('a kept takeover meets its own carry-over not yet submitted, and the tick takes the chat over, owing one notice', { plugins: [nounCaller] }, async ($, on) => {
  const fault = { isArmed: true }
  const world = arrangeBlankChat(on, fault)
  await startSession($)
  await handOff($, world)
  fault.isArmed = false
  const key = world.sessions.get('sid')?.claim?.key ?? ''
  world.seedChat('next', { ...world.sessions.get('next')!, unit: { branch: 'feature', issues: [1] }, carried: key,
    handoffNotice: { kind: 'pending', key, document: '/tmp/handoff.md', isAutomatic: false } })
  await advanceTicks(world, 1)
  expect({ unit: world.sessions.get('next')?.unit?.branch, reason: readHandoffReason(world)?.startsWith('the carry-over failed after /clear (') })
    .toEqual({ unit: 'feature', reason: true })
  await expectOwedOnce($, world, key)
})

for (const failure of ['carry-over', 'prompt'] as const) {
  test(`handoff ${failure} failure after clear is visible in the new session pane and status`, async ($, on) => {
    on('command.run', { command: 'clear' }, (_$, event, next) => {
      chat.id = 'next'
      return next(event)
    })
    const world = createWorld(on, { branch: 'feature' }, {
      missSessionWrite: value => failure === 'carry-over' && value.sessionId === 'next' && value.unit !== null,
      beforePromptSubmit: text => {
        if (failure === 'prompt' && text.startsWith('Continue from the handoff')) throw new Error('prompt failed')
      },
    })
    const { chat, clock, sessions, views, commands, prompts } = world
    await runFlowCommand($, 'handoff')
    await clock.settle()
    await startSkill($, 'handoff')
    await $.turn.start({ text: handoffTurnText(world), turnId: 't' })
    await $.tool.call({ tool: 'Write', file_path: '/tmp/handoff.md', content: 'Continue.' })
    await endTurn($)
    await clock.settle()
    expect(commands).toEqual(['handoff', 'clear'])
    expect(prompts.some(text => text.startsWith('Continue from the handoff'))).toBe(false)
    const handoff = sessions.get('next')?.handoff
    expect(handoff?.state).toBe('failed')
    const reason = handoff?.state === 'failed' ? handoff.reason : ''
    expect(reason.length).toBeGreaterThan(0)
    // why: the row shows its action itself, so the reason's action tail is not shown twice.
    const shown = reason.replace(`; ${rowKinds.handoff.action}`, '')
    expect(views.at(-1)?.notes.find(note => note.key === 'Handoff')?.value).toBe(`not completed · ${shown}`)
    // why: one wording, shown once: the pane's note and the status row are the same fact.
    expect(((await readFlowStatus($)) ?? '').split('\n').filter(line => line.startsWith('Handoff'))).toEqual([`Handoff     not completed · ${shown}`])
  })
}

function context(window: number, tokens: number | undefined, totalTokens: number, free: number, threshold?: number): SessionContextUsage {
  const breakdown: SessionContextBreakdown = {
    categories: [{ kind: 'free', name: 'arbitrary label', tokens: free, color: 'inactive', isDeferred: false }],
    totalTokens, maxTokens: window, rawMaxTokens: window, autocompactSource: 'auto', percentage: 0,
    gridRows: [], model: 'test', memoryFiles: [], mcpTools: [], agents: [],
    autoCompactThreshold: threshold, isAutoCompactEnabled: threshold !== undefined, apiUsage: null,
  }
  return { window, tokens, breakdown }
}

for (const [name, usage, expected] of [
  ['200k room boundary without buffer', context(200000, 100000, 142000, 58000, 167000), true],
  ['200k one token above room boundary', context(200000, 100000, 141999, 58001, 167000), false],
  ['200k absent API tokens still uses room', context(200000, undefined, 142000, 58000, 167000), true],
  ['200k past compaction threshold', context(200000, 100000, 168000, 32000, 167000), true],
  ['1M used token boundary', context(1000000, 150000, 150000, 817000, 967000), true],
  ['1M below used token boundary', context(1000000, 149999, 149999, 817001, 967000), false],
  ['auto-compact off free boundary', context(200000, 100000, 100000, 25000), true],
  ['auto-compact off above free boundary', context(200000, 100000, 100000, 25001), false],
  ['no breakdown used boundary', { window: 200000, tokens: 150000 }, true],
  ['no breakdown below used boundary', { window: 200000, tokens: 149999 }, false],
  ['no breakdown absent tokens', { window: 200000 }, false],
] as [string, SessionContextUsage, boolean][]) {
  test(`session length: ${name}`, () => { expect(isLongSession(usage, 150000)).toBe(expected) })
}

test('the configured used-token threshold remains effective', () => {
  expect(isLongSession({ window: 1000000, tokens: 49999 }, 50000)).toBe(false)
  expect(isLongSession({ window: 1000000, tokens: 50000 }, 50000)).toBe(true)
})

test('session start applies a lowered handoff threshold before any turn completes', { options: { handoffTokens: 50000 } }, async ($, on) => {
  createWorld(on, { branch: 'feature' }, { contextUsage: () => ({ window: 200000, tokens: 50001 }) })

  await $.session.start({ cwd: root, surface: null, isInteractive: false })

  expect(await readFlowStatus($)).toContain('Continue in new session: /flow handoff')
})

test('summary context room marks the session long and offers continuation', async ($, on) => {
  const { clock } = createWorld(on, { branch: 'feature' }, {
    contextUsage: args => {
      expect(args.breakdown).toBe('summary')
      return context(200000, 100000, 142000, 58000, 167000)
    },
  })
  await endTurn($)
  await clock.settle()
  expect(await readFlowStatus($)).toContain('Continue in new session: /flow handoff')
})

for (const issues of [[], [1], [1, 2]]) {
  test(`handoff brief continues ${issues.length ? 'the finished unit' : 'work without a flow'} (${issues.length} issues)`, async ($, on) => {
    const briefs: string[] = []
    on('command.run', { command: 'handoff' }, (_$, event, next) => { briefs.push(event.args); return next(event) })
    const { clock } = createWorld(on, { branch: 'feat', ahead: 1 }, { ...pushedCloseOut, session: { ...pushedCloseOut.session, flow: issues.length ? 'close-out' : null, issues } })
    await runFlowCommand($, 'handoff')
    await clock.settle()
    expect(briefs.join('\n')).toContain(issues.length ? 'The next session continues this unit.' : 'The next session continues this work.')
    expect(briefs.join('\n')).not.toContain('follow-up on')
  })
}
