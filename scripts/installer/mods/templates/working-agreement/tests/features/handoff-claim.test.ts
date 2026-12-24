import { expect } from 'claude-code/testing'
import type { Next } from 'claude-code'

import type { EnginePort } from '../../hooks/core/engine-port'
import { createFeaturePort } from '../../hooks/core/feature-port'
import { handoffCarryingRefusal, handoffResumeLead, runHandoffCommand, startHandoff } from '../../hooks/features/handoff'
import { applyUserStep } from '../../hooks/core/noun-step'
import { handleSessionStart } from '../../hooks/handlers/session'
import { handleTurnComplete, handleTurnStart } from '../../hooks/handlers/turn'
import { arrangeUnit } from '../support/auto-handoff'
import { writeHandoffDocument } from '../support/auto-handoff-run'
import { test } from '../support/kit'
import { become } from '../support/helpers'
import { answerStart, createModuleHarness, newProcess, nextTurnId, reloadModule } from '../support/reload'
import type { ModuleHarness } from '../support/reload'
import { buildStat, createTestPort, createWorld, declarationFile, handoffTurnText, records, root } from '../support/world'
import type { World } from '../support/world'
import type { WorkingAgreementStep } from '../../types'

/** What runs once a /clear moved the chat: given the harness and how many /clear calls came before this one. */
type AtClear = (harness: ModuleHarness, earlier: number) => Promise<void>

/** A handoff notice a chat's record owes: the chat, the notice's kind, and the failure's reason or the document it continued from. */
interface OwedNotice { chat: string; kind: string; text: unknown }

/** The document a /handoff turn writes in these tests. */
const documentPath = '/tmp/handoff.md'

/**
 * Lists the handoff notices the chats' records owe, a pending one included.
 * @param world - The world.
 * @returns The notices, in the order their chats first got a record.
 */
const listOwed = (world: World): OwedNotice[] => [...world.sessions].flatMap(([chat, { handoffNotice: notice }]) =>
  notice ? [{ chat, kind: notice.kind, text: notice.kind === 'failed' ? notice.reason : notice.document }] : [])

/**
 * Builds the failure notice, naming the document, a chat is expected to owe.
 * @param chat - The chat.
 * @returns The notice.
 */
const owedFailure = (chat: string): OwedNotice => ({ chat, kind: 'failed', text: expect.stringContaining(documentPath) })

/**
 * Builds the notice a chat an automatic handoff continued in is expected to owe.
 * @param chat - The chat.
 * @returns The notice.
 */
const owedContinuation = (chat: string): OwedNotice => ({ chat, kind: 'continued', text: documentPath })

/**
 * Lists the continuation prompts the engine was asked to submit.
 * @param world - The world.
 * @returns The prompts.
 */
const continuations = (world: World): string[] => world.prompts.filter(text => text.startsWith(handoffResumeLead))

/**
 * Counts the /clear calls the engine was asked for.
 * @param world - The world.
 * @returns The count.
 */
const clears = (world: World): number => world.commands.filter(command => command === 'clear').length

/**
 * Reads a chat's handoff failure.
 * @param world - The world.
 * @param chat - The chat's session id.
 * @returns The reason, empty when none.
 */
function readReason(world: World, chat: string): string {
  const handoff = world.sessions.get(chat)?.handoff
  return handoff?.state === 'failed' ? handoff.reason : ''
}

/**
 * Builds a direct-dispatch harness whose each /clear moves the chat to the next of `ids`, then runs `atClear` in it.
 * @param world - The world.
 * @param atClear - What happens once the chat moved, before the /clear call returns.
 * @param overrides - Engine calls the test replaces.
 * @param ids - The chats the /clear calls move to, in order.
 * @returns The harness.
 */
function arrange(world: World, atClear: AtClear, overrides: Partial<EnginePort> = {}, ids = ['next', 'third']): ModuleHarness {
  const queue = [...ids]
  const harness: ModuleHarness = createModuleHarness(world, {
    runSlashCommand: async command => {
      world.commands.push(command)
      if (command !== 'clear') return
      const earlier = clears(world) - 1
      become(world, queue.shift() ?? world.chat.id)
      await atClear(harness, earlier)
    },
    ...overrides,
  })
  return harness
}

/**
 * Binds the queued /handoff turn of the chat now running, writes its document and ends that turn.
 * @param harness - The harness.
 * @returns Once the turn's end settled.
 */
async function completeHandoffTurn(harness: ModuleHarness): Promise<void> {
  await harness.world.clock.settle()
  const turnId = nextTurnId(harness)
  await handleTurnStart(harness.port, { text: handoffTurnText(harness.world), turnId } as never, (async () => ({ turnId })) as unknown as Next<'turn.start'>)
  await writeHandoffDocument(harness, documentPath)
  await handleTurnComplete(harness.port, { reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId } as never, (async () => ({ text: '' })) as unknown as Next<'turn.complete'>)
  await harness.world.clock.settle()
}

/**
 * Starts a handoff in a new process and runs its /handoff turn to its end.
 * @param harness - The harness.
 * @param isAutomatic - Whether the mod starts it by itself.
 * @returns Once the turn's end settled.
 */
async function runHandoff(harness: ModuleHarness, isAutomatic = true): Promise<void> {
  await newProcess(harness)
  await startHandoff(createFeaturePort(harness.port), isAutomatic)
  await completeHandoffTurn(harness)
}

/**
 * Settles the notice the current chat owes through op 4, as another plugin does once it told whom the notice is for.
 * @param harness - The harness.
 * @returns Once op 4 answered that it settled one.
 */
async function settleNotice(harness: ModuleHarness): Promise<void> {
  const key = harness.world.sessions.get(harness.world.chat.id)?.handoffNotice?.key ?? ''
  expect(await applyUserStep(harness.port, { form: 'settle', notice: key })).toEqual({ kind: 'settled' })
}

/**
 * Never returns, as the replaced load's /clear after a worker respawn or a process end.
 * @returns Never.
 */
const hang = (): Promise<void> => new Promise<never>(() => undefined)

/**
 * Reloads the mod in the cleared chat, and never returns, as the replaced load's /clear after a worker respawn.
 * @param harness - The harness.
 * @returns Never.
 */
async function reloadAndHang(harness: ModuleHarness): Promise<void> {
  await reloadModule(harness)
  await hang()
}

/**
 * Starts a session in the chat a later /clear moves to, in the process that ran the handoff, as a reload there does.
 * @param harness - The harness.
 * @returns Once its start settled.
 */
async function clearAndReload(harness: ModuleHarness): Promise<void> {
  become(harness.world, 'later')
  await reloadModule(harness)
  await harness.tick()
}

// group: A handoff a reload loses after /clear
// contract: an automatic handoff that a reload loses in the cleared chat before the carried record's write, its replaced load never resuming, is recovered there exactly once: that chat's record holds the unit and the failure naming the document, two ticks later its failure notice is still the only one any chat owes, and no continuation is submitted
test('a handoff a reload loses after /clear is recovered once in the cleared chat', async (_$, on) => {
  const world = arrangeUnit(on).world
  const harness = arrange(world, reloadAndHang)
  await runHandoff(harness)
  await harness.tick()
  await harness.tick()
  expect({ owed: listOwed(world), issues: world.sessions.get('next')?.unit?.issues, document: readReason(world, 'next').includes(documentPath), prompts: continuations(world) })
    .toEqual({ owed: [owedFailure('next')], issues: [1], document: true, prompts: [] })
})

// contract: once the cleared chat recovered a lost handoff, /flow handoff there completes a handoff with one more /clear and one continuation, though the loss's notice is still owed
test('a chat that recovered a lost handoff can hand off again', async (_$, on) => {
  const world = arrangeUnit(on).world
  const harness = arrange(world, async (each, earlier) => earlier === 0 ? reloadAndHang(each) : undefined)
  await runHandoff(harness)
  await runHandoffCommand(createFeaturePort(harness.port), '')
  await completeHandoffTurn(harness)
  expect({ clears: clears(world), prompts: continuations(world).length }).toEqual({ clears: 2, prompts: 1 })
})

// contract: when the replaced load resumes after the cleared chat's new load recovered the handoff, the engine is asked for exactly one /clear, no continuation is submitted, and the recovery's failure notice stays the only one owed
test('a replaced load that resumes after the recovery neither clears again nor continues', async (_$, on) => {
  const world = arrangeUnit(on).world
  const harness = arrange(world, each => reloadModule(each))
  await runHandoff(harness)
  await harness.tick()
  expect({ owed: listOwed(world), clears: clears(world), prompts: continuations(world) }).toEqual({ owed: [owedFailure('next')], clears: 1, prompts: [] })
})

// contract: two reloads in the cleared chat, one after the other, before any carried record is written, leave one failure on that chat's record and the one notice the first reload owed, under the same key
test('two reloads in the cleared chat recover the lost handoff once', async (_$, on) => {
  const world = arrangeUnit(on).world
  const first: { key?: string } = {}
  const harness = arrange(world, async each => {
    await reloadModule(each)
    first.key = world.sessions.get('next')?.handoffNotice?.key
    await reloadModule(each)
    await hang()
  })
  await runHandoff(harness)
  await harness.tick()
  expect(first.key).toBeDefined()
  expect({ owed: listOwed(world), key: world.sessions.get('next')?.handoffNotice?.key, document: readReason(world, 'next').includes(documentPath) })
    .toEqual({ owed: [owedFailure('next')], key: first.key, document: true })
})

for (const after of [{ name: 'a further /clear and a reload', run: clearAndReload },
  { name: 'a resume of the previous session in a new process', run: async (harness: ModuleHarness) => { become(harness.world, 'sid'); await newProcess(harness); await harness.tick() } }]) {
  // contract: a recovered loss whose notice was settled is not recovered again: neither a further /clear in that chat followed by a reload nor a resume of the previous session in a new process shows the failure or owes a notice
  test(`a recovered loss is not reported again after ${after.name}`, async (_$, on) => {
    const world = arrangeUnit(on).world
    const harness = arrange(world, reloadAndHang)
    await runHandoff(harness)
    await settleNotice(harness)
    await after.run(harness)
    expect({ owed: listOwed(world), later: readReason(world, 'later'), previous: readReason(world, 'sid') }).toEqual({ owed: [], later: '', previous: '' })
  })

  // contract: a recovered loss whose notice is still owed is not reported twice: neither a further /clear in that chat followed by a reload nor a resume of the previous session in a new process shows the failure, and the recovery's notice stays the only one owed
  test(`a recovered loss whose notice is still owed is not reported twice after ${after.name}`, async (_$, on) => {
    const world = arrangeUnit(on).world
    const harness = arrange(world, reloadAndHang)
    await runHandoff(harness)
    await after.run(harness)
    expect({ owed: listOwed(world), later: readReason(world, 'later'), previous: readReason(world, 'sid') }).toEqual({ owed: [owedFailure('next')], later: '', previous: '' })
  })
}

for (const after of [{ name: 'a later /clear and a reload', run: clearAndReload },
  { name: 'a resume of the previous session in a new process', run: async (harness: ModuleHarness) => { become(harness.world, 'sid'); await newProcess(harness); await harness.tick() } }]) {
  // contract: an automatic handoff that completed with no reload leaves nothing to recover: neither a later /clear followed by a reload in the same process nor a resume of the previous session in a new process shows a failure, and the notice that it continued stays the only one owed
  test(`a completed handoff shows nothing after ${after.name}`, async (_$, on) => {
    const world = arrangeUnit(on).world
    const harness = arrange(world, async () => {})
    await runHandoff(harness)
    await after.run(harness)
    expect({ owed: listOwed(world), later: readReason(world, 'later'), previous: readReason(world, 'sid'), prompts: continuations(world).length })
      .toEqual({ owed: [owedContinuation('next')], later: '', previous: '', prompts: 1 })
  })
}

// why: the engine fires no session.start in a chat cleared by /clear (https://github.com/cristianosouzapaz/devcontainer-git-starter/issues/958#issuecomment-7596362537), so this guards the module flag only for a session start a reload dispatches.
// contract: the cleared chat's session start in the load that carries the handoff on, with no reload, leaves the carry-over to that load: one continuation, no failure, and only the notice that it continued owed
test('a session start in the cleared chat during a normal carry-over recovers nothing', async (_$, on) => {
  const world = arrangeUnit(on).world
  const harness = arrange(world, async each => {
    await handleSessionStart(each.port, { cwd: root, surface: null, isInteractive: false }, answerStart as unknown as Next<'session.start'>)
  })
  await runHandoff(harness)
  await harness.tick()
  expect({ prompts: continuations(world).length, next: readReason(world, 'next'), owed: listOwed(world) }).toEqual({ prompts: 1, next: '', owed: [owedContinuation('next')] })
})

// contract: a claiming session resumed in the same process after its handoff completed, its own process state still holding the carry-over intent, shows no failure and owes no notice
test('a claiming session resumed in the same process does not report its completed handoff', async (_$, on) => {
  const world = arrangeUnit(on).world
  const harness = arrange(world, async () => {})
  await runHandoff(harness)
  become(world, 'sid')
  await reloadModule(harness)
  await harness.tick()
  expect({ previous: readReason(world, 'sid'), owed: listOwed(world) }).toEqual({ previous: '', owed: [owedContinuation('next')] })
})

// contract: a claiming session resumed in the same process after its handoff completed, its own process state still holding the carry-over intent, judges nothing while a session file cannot be read: it shows no failure and owes no notice
test('a claiming session resumed in the same process with an unreadable session file does not report its completed handoff', async (_$, on) => {
  const world = arrangeUnit(on).world
  const harness = arrange(world, async () => {})
  await runHandoff(harness)
  become(world, 'sid')
  world.files.set(`${records}/s/spoiled.json`, '{')
  await reloadModule(harness)
  await harness.tick()
  expect({ previous: readReason(world, 'sid'), owed: listOwed(world) }).toEqual({ previous: '', owed: [owedContinuation('next')] })
})

// contract: a later handoff of a resumed claiming session whose process state still holds the earlier handoff's carry-over intent survives a reload during its /handoff turn: the new load adopts it and it completes, and the earlier handoff's failure is never written over it nor owed
test('a resumed claiming session\'s later handoff survives a reload during its turn', async (_$, on) => {
  const world = arrangeUnit(on).world
  const harness = arrange(world, async () => {})
  await runHandoff(harness)
  // why: a resume that starts no session leaves the earlier handoff's carry-over intent in this session's process state.
  become(world, 'sid')
  await startHandoff(createFeaturePort(harness.port), true)
  await world.clock.settle()
  const turnId = nextTurnId(harness)
  await handleTurnStart(harness.port, { text: handoffTurnText(world), turnId } as never, (async () => ({ turnId })) as unknown as Next<'turn.start'>)
  await reloadModule(harness)
  await writeHandoffDocument(harness, documentPath)
  await handleTurnComplete(harness.port, { reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId } as never, (async () => ({ text: '' })) as unknown as Next<'turn.complete'>)
  await world.clock.settle()
  expect({ previous: readReason(world, 'sid'), clears: clears(world), continued: continuations(world).length, owed: listOwed(world) })
    .toEqual({ previous: '', clears: 2, continued: 2, owed: [owedContinuation('next'), owedContinuation('third')] })
})

// contract: a carried handoff's pending notice whose settle failed stays owed to the chat holding it across a /clear: a tick in the next chat leaves it, and a tick back in that chat settles it
test('a pending notice whose settle failed is settled by a tick back in its chat after a /clear', async (_$, on) => {
  const fault = { isArmed: true }
  const world = arrangeUnit(on).world
  const harness = arrange(world, async () => {}, { writeSessionState: async (value, version) => {
    if (fault.isArmed && value.handoffNotice?.kind === 'continued') throw new Error('EIO: session store')
    return world.directSessionState.writeSessionState(value, version)
  } })
  await runHandoff(harness)
  fault.isArmed = false
  become(world, 'later')
  await harness.tick()
  become(world, 'next')
  await harness.tick()
  expect(world.sessions.get('next')?.handoffNotice?.kind).not.toBe('pending')
})

// contract: op 4's handoff while this load carries a claimed handoff into the cleared chat answers refused, naming the carry-over, and starts nothing
test('op 4 refuses a handoff during a carry-over', async (_$, on) => {
  const world = arrangeUnit(on).world
  const answer: { step: WorkingAgreementStep | null } = { step: null }
  const harness = arrange(world, async () => {}, { submitPrompt: async text => {
    answer.step = await applyUserStep(harness.port, { form: 'apply', step: 'handoff', args: '' })
    world.prompts.push(text)
  } })
  await runHandoff(harness)
  expect({ answer: answer.step, clears: clears(world), continued: continuations(world).length })
    .toEqual({ answer: { kind: 'refused', why: handoffCarryingRefusal }, clears: 1, continued: 1 })
})

// group: Every ended handoff is marked or unclaimed
// contract: a person's own handoff that completed leaves nothing to recover, neither by a reload in the cleared chat itself nor by a later /clear followed by a reload
test('a person\'s completed handoff is not recovered by a reload in the cleared chat or after a later /clear', async (_$, on) => {
  const world = createWorld(on, { branch: 'feature' }, { session: { flow: 'fix' } })
  const harness = arrange(world, async () => {})
  await runHandoff(harness, false)
  await reloadModule(harness)
  await clearAndReload(harness)
  expect({ next: readReason(world, 'next'), later: readReason(world, 'later'), prompts: continuations(world).length }).toEqual({ next: '', later: '', prompts: 1 })
})

// contract: a carry-over that throws after /clear fails the handoff once in the cleared chat, whose notice is the only one owed; once that is settled, a later /clear followed by a reload shows and owes nothing
test('a carry-over that throws after /clear owes one failure notice', async (_$, on) => {
  const world = arrangeUnit(on).world
  const harness = arrange(world, async () => {}, { submitPrompt: async () => { throw new Error('submit refused') } })
  await runHandoff(harness)
  const owed = listOwed(world)
  await settleNotice(harness)
  await clearAndReload(harness)
  expect({ owed, later: readReason(world, 'later'), left: listOwed(world) })
    .toEqual({ owed: [{ chat: 'next', kind: 'failed', text: expect.stringContaining('submit refused') }], later: '', left: [] })
})

// contract: a carry-over that throws once /clear moved the chat, before the cleared chat's record holds the handoff, is taken over there: that record holds the unit, shows the failure naming the document and owes its one notice, and no continuation is submitted
test('a carry-over that throws after /clear before the carried write is taken over in the cleared chat', async (_$, on) => {
  const world = arrangeUnit(on).world
  const harness = arrange(world, async () => { throw new Error('clear interrupted') })
  await runHandoff(harness)
  await harness.tick()
  expect({ owed: listOwed(world), issues: world.sessions.get('next')?.unit?.issues, document: readReason(world, 'next').includes(documentPath), prompts: continuations(world) })
    .toEqual({ owed: [owedFailure('next')], issues: [1], document: true, prompts: [] })
})

// contract: a handoff whose /clear throws fails before /clear in the claiming chat, whose notice is the only one owed; once that is settled, a later /clear followed by a reload shows and owes nothing
test('a handoff that failed before /clear is not recovered after a later /clear', async (_$, on) => {
  const world = arrangeUnit(on).world
  const harness = arrange(world, async () => { become(world, 'sid'); throw new Error('clear refused') })
  await runHandoff(harness)
  const owed = listOwed(world)
  await settleNotice(harness)
  await clearAndReload(harness)
  expect({ owed, claiming: readReason(world, 'sid').includes('clear refused'), later: readReason(world, 'later'), left: listOwed(world) })
    .toEqual({ owed: [{ chat: 'sid', kind: 'failed', text: expect.stringContaining('clear refused') }], claiming: true, later: '', left: [] })
})

// contract: after a completed handoff, the previous session resumed in a new process shows no running handoff, and /flow handoff there starts one
test('a resumed previous session shows no running handoff and can hand off again', async (_$, on) => {
  const world = arrangeUnit(on).world
  const harness = arrange(world, async () => {})
  await runHandoff(harness)
  become(world, 'sid')
  await newProcess(harness)
  const before = world.sessions.get('sid')?.handoff?.state
  const answer = await runHandoffCommand(createFeaturePort(harness.port), '')
  expect({ before, answer, after: world.sessions.get('sid')?.handoff?.state }).toEqual({ before: undefined, answer: expect.stringContaining('Continuing in a new session'), after: 'running' })
})

for (const stamp of [{ name: 'gone', isReported: true, before: (_world: World, _pid: number) => {} },
  { name: 'live', isReported: false, before: (world: World, pid: number) => { world.files.set(`/proc/${pid}/stat`, buildStat(pid, String(pid * 10))) } },
  { name: 'from another boot', isReported: false, before: (world: World, _pid: number) => { world.files.set('/proc/sys/kernel/random/boot_id', 'another-boot\n') } }]) {
  // group: The previous session's own claim
  // contract: a handoff whose process ended after /clear, before the carried record's write, is failed by the previous session once it is resumed in a new process, only once the stamped process is gone: it shows the failure naming the document and owes its one notice, unchanged by a further load; a stamped process live or one that cannot be judged shows and owes nothing
  test(`the previous session judges its claim whose process is ${stamp.name}`, async (_$, on) => {
    const world = arrangeUnit(on).world
    const cleared = { reach: () => {} }
    const isCleared = new Promise<void>(resolve => { cleared.reach = resolve })
    const harness = arrange(world, () => { cleared.reach(); return hang() })
    void runHandoff(harness)
    await isCleared
    become(world, 'sid')
    stamp.before(world, harness.pid)
    await newProcess(harness)
    await harness.tick()
    await reloadModule(harness)
    await harness.tick()
    expect({ clears: clears(world), owed: listOwed(world), document: readReason(world, 'sid').includes(documentPath) })
      .toEqual({ clears: 1, owed: stamp.isReported ? [owedFailure('sid')] : [], document: stamp.isReported })
  })
}

// contract: a previous session whose claiming process is judged gone just as the cleared chat's record carrying the handoff lands reads the session files again before it reports, and shows and owes nothing
test('the previous session reports nothing when the carried record lands while its claim is judged', async (_$, on) => {
  const seen = { stat: '' }
  const unit = arrangeUnit(on, ['next'], {
    beforeRead: path => {
      if (path !== seen.stat) return
      seen.stat = ''
      const { claim, ...rest } = JSON.parse(unit.world.files.get(`${records}/s/sid.json`) ?? '{}') as { claim?: { key: string } }
      unit.world.files.set(`${records}/s/next.json`, JSON.stringify({ ...rest, sessionId: 'next', carried: claim?.key }))
    },
  })
  const world = unit.world
  const cleared = { reach: () => {} }
  const isCleared = new Promise<void>(resolve => { cleared.reach = resolve })
  const harness = arrange(world, () => { cleared.reach(); return hang() })
  void runHandoff(harness)
  await isCleared
  become(world, 'sid')
  seen.stat = `/proc/${harness.pid}/stat`
  await newProcess(harness)
  await harness.tick()
  expect({ owed: listOwed(world), reason: readReason(world, 'sid'), isJudged: seen.stat === '' }).toEqual({ owed: [], reason: '', isJudged: true })
})

// group: What recovers nothing
// contract: a session in another process started on the unit's checkout while the handoff is between /clear and the carried record's write recovers nothing: its record gets no unit, no failure notice is owed, and the handoff continues in the cleared chat once the replaced load resumes
test('a session of another process on the checkout does not take the handoff over', async (_$, on) => {
  const world = arrangeUnit(on).world
  const harness = arrange(world, async each => {
    const own = world.files.get('/proc/self/stat') ?? ''
    world.files.set('/proc/self/stat', buildStat(999, '9990'))
    world.ownPid.value = 999
    become(world, 'other')
    await reloadModule(each)
    world.files.set('/proc/self/stat', own)
    world.ownPid.value = each.pid
    become(world, 'next')
  })
  await runHandoff(harness)
  expect({ unit: world.sessions.get('other')?.unit ?? null, owed: listOwed(world), prompts: continuations(world).length })
    .toEqual({ unit: null, owed: [owedContinuation('next')], prompts: 1 })
})

for (const moment of [{ name: 'before' }, { name: 'after' }]) {
  // contract: a reload between the claim and /clear, before or after the claim's write, fails the handoff once in the claiming chat naming its document, whose notice is the only one owed, and clears nothing; once that is settled, a later /clear followed by a reload shows and owes nothing
  test(`a reload ${moment.name} the claim's write fails the handoff once and clears nothing`, async (_$, on) => {
    const world = arrangeUnit(on).world
    const base = createTestPort(world)
    const armed = { isOn: true }
    const harness: ModuleHarness = arrange(world, async () => {}, {
      updateProcessState: async change => {
        const written = await base.updateProcessState(change)
        if (moment.name === 'before' && armed.isOn && written.handoffCarry) {
          armed.isOn = false
          await reloadModule(harness)
        }
        return written
      },
      writeSessionState: async (value, version) => {
        const written = await base.writeSessionState(value, version)
        if (moment.name === 'after' && armed.isOn && written && value.sessionId === 'sid' && value.claim) {
          armed.isOn = false
          await reloadModule(harness)
        }
        return written
      },
    })
    await runHandoff(harness)
    await harness.tick()
    const failed = { owed: listOwed(world), document: readReason(world, 'sid').includes(documentPath) }
    await settleNotice(harness)
    await clearAndReload(harness)
    expect({ isArmed: armed.isOn, ...failed, clears: clears(world), later: readReason(world, 'later'), left: listOwed(world) })
      .toEqual({ isArmed: false, owed: [owedFailure('sid')], document: true, clears: 0, later: '', left: [] })
  })
}

// contract: a claim write that lands but does not reach the session mirror clears nothing, and the claiming chat shows one failure naming the document and owes its one notice
test('a claim whose mirror fails clears nothing and fails the handoff once', async (_$, on) => {
  const { world, options } = arrangeUnit(on)
  const base = createTestPort(world)
  const harness = arrange(world, async () => {}, {
    writeSessionState: async (value, version) => {
      if (value.claim) options.renameFails = target => target === `${records}/s/sid.json`
      return base.writeSessionState(value, version)
    },
  })
  await runHandoff(harness)
  await harness.tick()
  expect({ clears: clears(world), owed: listOwed(world), document: readReason(world, 'sid').includes(documentPath) }).toEqual({ clears: 0, owed: [owedFailure('sid')], document: true })
})

for (const input of [{ name: 'this process\'s identity', spoil: (world: World) => { world.files.delete('/proc/sys/kernel/random/boot_id') } },
  { name: 'another session file', spoil: (world: World) => { world.files.set(`${records}/s/spoiled.json`, '{') } }]) {
  // contract: a load in the cleared chat that cannot read this process's identity, or any session file, recovers nothing: its record gets no unit, shows no failure and owes no notice
  test(`a cleared chat that cannot read ${input.name} recovers nothing`, async (_$, on) => {
    const world = arrangeUnit(on).world
    const harness = arrange(world, async each => {
      input.spoil(world)
      await reloadAndHang(each)
    })
    await runHandoff(harness)
    await harness.tick()
    expect({ unit: world.sessions.get('next')?.unit ?? null, reason: readReason(world, 'next'), owed: listOwed(world) }).toEqual({ unit: null, reason: '', owed: [] })
  })
}

// contract: a handoff a person started, lost the same way, is recovered too: the cleared chat shows the failure naming the document and owes its one notice, whoever that is for
test('a person\'s own handoff lost after /clear is shown and owed in the cleared chat', async (_$, on) => {
  const world = arrangeUnit(on).world
  const harness = arrange(world, reloadAndHang)
  await runHandoff(harness, false)
  await harness.tick()
  expect({ owed: listOwed(world), document: readReason(world, 'next').includes(documentPath) }).toEqual({ owed: [owedFailure('next')], document: true })
})

// group: Retired units
// contract: a unit whose declaration is gone was retired, so its lost handoff gets no recovery: the cleared chat's record holds no unit, shows no failure and owes no notice
test('a retired unit\'s lost handoff is not recovered', async (_$, on) => {
  const world = arrangeUnit(on).world
  const harness = arrange(world, async each => {
    world.files.delete(await declarationFile({ branch: 'feature', issues: [1] }))
    await reloadAndHang(each)
  })
  await runHandoff(harness)
  await harness.tick()
  expect({ next: world.sessions.get('next')?.unit ?? null, reason: readReason(world, 'next'), owed: listOwed(world) }).toEqual({ next: null, reason: '', owed: [] })
})
