import { describe, expect } from 'claude-code/testing'
import type { Next } from 'claude-code'

import type { EnginePort } from '../../hooks/core/engine-port'
import { createFeaturePort } from '../../hooks/core/feature-port'
import { noteToolCall } from '../../hooks/core/turn-state'
import {
  endHandoffTurn, handoffResumeLead, recordHandoffDocument, startHandoff,
} from '../../hooks/features/handoff'
import { handleTurnComplete, handleTurnStart } from '../../hooks/handlers/turn'
import { handleStop } from '../../hooks/handlers/worktree'
import { arrangeUnit } from '../support/auto-handoff'
import { writeHandoffDocument } from '../support/auto-handoff-run'
import { buildChangedCheckout, buildVerifyRun, verifyFile } from '../support/builders'
import { failRootRead, runFlowCommand, become } from '../support/helpers'
import { test } from '../support/kit'
import { createModuleHarness, newProcess, nextTurnId, reloadModule } from '../support/reload'
import type { ModuleHarness } from '../support/reload'
import { createTestPort, createWorld, handoffTurnText, root } from '../support/world'
import type { Options, World } from '../support/world'
import { handleOwnPromptEntry } from '../../hooks/handlers/prompt'
import type { WorkingAgreementHandoff } from '../../types'

/** What a test's harness saw of the engine: the /handoff arguments, and a reload to run at the next /clear. */
interface Seen { args: string; reloadAtClear: boolean }

/** What op 1 answers another plugin of a chat's handoff to hold its mail by: whether the mail is frozen, and the /handoff turn. */
type Hold = Pick<WorkingAgreementHandoff, 'mailFrozen' | 'handoffTurnId'>

/** The document a /handoff turn writes in these tests. */
const documentPath = '/tmp/handoff.md'

/** The environments the document's directory is read from, and the directory each gives. */
const tempDirs: { name: string; env: Record<string, string>; directory: string }[] = [
  { name: '$TMPDIR', env: { TMPDIR: '/var/tmp/' }, directory: '/var/tmp' }, { name: 'the /tmp default', env: {}, directory: '/tmp' },
]

/**
 * Builds the continuation prompt for a document.
 * @param path - The document.
 * @returns The prompt.
 */
const continuationFor = (path: string): string => `${handoffResumeLead}${path}. Read it first, then follow its suggested skills.`

/**
 * Starts the main loop's turn, as the engine does after a prompt entered.
 * @param harness - The direct-dispatch harness.
 * @param turnId - The turn.
 * @param text - The turn's text: a /handoff turn's names its document, as the engine's command envelope does.
 * @returns Once the turn start settled.
 */
const startTurn = (harness: ModuleHarness, turnId = nextTurnId(harness), text = 'go'): Promise<unknown> =>
  handleTurnStart(harness.port, { text, turnId } as never, (async () => ({ turnId })) as unknown as Next<'turn.start'>)

/**
 * Ends the main loop's turn with an answer, as the engine does.
 * @param harness - The direct-dispatch harness.
 * @param turnId - The turn.
 * @returns Once the turn's end settled.
 */
async function completeTurn(harness: ModuleHarness, turnId = harness.turns.last): Promise<void> {
  await handleTurnComplete(harness.port, { reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId } as never, (async () => ({ text: '' })) as unknown as Next<'turn.complete'>)
  await harness.world.clock.settle()
}

/**
 * Raises the main agent's Stop, which carries no turn id, and reads its block.
 * @param harness - The direct-dispatch harness.
 * @returns The block's text, empty when the Stop goes through.
 */
async function stop(harness: ModuleHarness): Promise<string> {
  const result = await handleStop(harness.port, { stop_hook_active: false, background_tasks: [], session_crons: [] } as never, (async () => ({})) as unknown as Next<'classic.Stop'>)
  return (result as { block?: string }).block ?? ''
}

/**
 * Builds a unit at Code whose tree moved past its passing Verify, which blocks the Stop of a turn that called a tool, but for the /handoff turn's.
 * @param on - The test's hook registration.
 * @returns The world.
 */
const createStaleUnit = (on: Parameters<typeof createWorld>[0]): World =>
  createWorld(on, buildChangedCheckout(), { verifyFile, approvedConfig: verifyFile, unit: { verifyRuns: [buildVerifyRun({ tree: 'zero' })] } })

/**
 * Reads how the chat's handoff holds its mail, as op 1 answers it.
 * @param harness - The direct-dispatch harness.
 * @returns The hold, null when op 1 answered none.
 */
async function readHold(harness: ModuleHarness): Promise<Hold | null> {
  const read = (await harness.port.readFlow({ form: 'session', fields: ['handoff'] })).handoff
  return read?.kind === 'found' ? { mailFrozen: read.value.mailFrozen, handoffTurnId: read.value.handoffTurnId } : null
}

/**
 * Enters a prompt, as the engine does when one is submitted, and reads the context the mod added to it.
 * @param harness - The direct-dispatch harness.
 * @param prompt - The prompt.
 * @returns The added context, joined.
 */
async function enterPrompt(harness: ModuleHarness, prompt: string): Promise<string> {
  const result = await handleOwnPromptEntry(harness.port, { prompt, permission_mode: 'default' } as never, (async () => ({})) as unknown as Next<'classic.UserPromptSubmit'>)
  return (result.additionalContext ?? []).join('\n')
}

/**
 * Builds a direct-dispatch harness whose /clear moves the chat to `next`, and which keeps the /handoff arguments.
 * @param world - The world.
 * @param overrides - Engine calls the test replaces.
 * @returns The harness and what it saw.
 */
function arrange(world: World, overrides: Partial<EnginePort> = {}): { harness: ModuleHarness; seen: Seen } {
  const seen: Seen = { args: '', reloadAtClear: false }
  const harness: ModuleHarness = createModuleHarness(world, {
    runSlashCommand: async (command, args) => {
      world.commands.push(command)
      if (command === 'handoff') seen.args = args ?? ''
      if (command !== 'clear') return
      become(world, 'next')
      if (seen.reloadAtClear) await reloadModule(harness)
    },
    ...overrides,
  })
  return { harness, seen }
}

/**
 * Lets a waiting handoff's grace period run out, as the idle ticks after its turn end do.
 * @param harness - The harness whose latest load ticks.
 */
async function runOutGrace(harness: ModuleHarness): Promise<void> {
  await harness.tick()
  await harness.tick()
  await harness.tick()
}

/**
 * Starts a handoff in a new process and runs it up to its bound /handoff turn.
 * @param harness - The direct-dispatch harness.
 * @param isAutomatic - Whether the mod starts it by itself.
 * @returns Once the turn is bound.
 */
async function bindHandoff(harness: ModuleHarness, isAutomatic = false): Promise<void> {
  await newProcess(harness)
  await startHandoff(createFeaturePort(harness.port), isAutomatic)
  await harness.world.clock.settle()
  await startTurn(harness, undefined, handoffTurnText(harness.world))
}

/**
 * Reads the path the /handoff arguments ask the document to be written at.
 * @param seen - What the harness saw.
 * @returns The path.
 */
const expectedPath = (seen: Seen): string => /at (\/\S+\.md)\.$/.exec(seen.args)?.[1] ?? ''

/**
 * Reads a chat's handoff failure.
 * @param world - The world.
 * @param chat - The chat's session id.
 * @returns The reason, empty when none.
 */
function readReason(world: World, chat = 'sid'): string {
  const handoff = world.sessions.get(chat)?.handoff
  return handoff?.state === 'failed' ? handoff.reason : ''
}

/**
 * Lists the continuation prompts the mod submitted.
 * @param world - The world.
 * @returns The prompts.
 */
const continuations = (world: World): string[] => world.prompts.filter(text => text.startsWith(handoffResumeLead))

// group: The /handoff turn a reload interrupts
// contract: a reload during the /handoff turn, once its turn is bound and its document written, lets the new load complete the handoff: one /clear and the continuation naming the document
test('a reload after the handoff document is written still clears and continues from it', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat', isDirty: true })
  const harness = createModuleHarness(world)
  await newProcess(harness)
  await startHandoff(createFeaturePort(harness.port))
  await world.clock.settle()
  await startTurn(harness, undefined, handoffTurnText(world))
  await writeHandoffDocument(harness, documentPath)
  world.files.set(documentPath, 'Continue.')
  await reloadModule(harness)
  await completeTurn(harness)
  expect({ commands: world.commands, prompts: continuations(world) }).toEqual({ commands: ['handoff', 'clear'], prompts: [continuationFor(documentPath)] })
})

// contract: an automatic handoff a reload interrupted after its document was written completes, with one /clear and one continuation, and owes the notice that it continued from that document
test('an automatic handoff adopted after a reload completes and owes the notice that it continued', async (_$, on) => {
  const { world } = arrangeUnit(on)
  const { harness } = arrange(world)
  await bindHandoff(harness, true)
  await writeHandoffDocument(harness, documentPath)
  world.files.set(documentPath, 'Continue.')
  await reloadModule(harness)
  await completeTurn(harness)
  expect({ commands: world.commands, prompts: continuations(world), notice: world.sessions.get('next')?.handoffNotice }).toEqual({
    commands: ['handoff', 'clear'], prompts: [continuationFor(documentPath)], notice: { kind: 'continued', key: world.sessions.get('sid')?.claim?.key, document: documentPath },
  })
})

// contract: a document written at the path the /handoff arguments name, a Write no load heard, completes a handoff adopted after a reload
test('an unheard document at the path the /handoff arguments name completes an adopted handoff', async (_$, on) => {
  const { harness, seen } = arrange(createWorld(on, { branch: 'feat', isDirty: true }))
  await bindHandoff(harness)
  const path = expectedPath(seen)
  harness.world.files.set(path, 'Continue.')
  await reloadModule(harness)
  await completeTurn(harness)
  expect({ path: path.startsWith('/tmp/handoff-sid-'), commands: harness.world.commands, prompts: continuations(harness.world) })
    .toEqual({ path: true, commands: ['handoff', 'clear'], prompts: [continuationFor(path)] })
})

// contract: with no reload, a document at the path the /handoff arguments name that no Write named completes the handoff
test('an unheard document at the named path completes a handoff with no reload', async (_$, on) => {
  const { harness, seen } = arrange(createWorld(on, { branch: 'feat', isDirty: true }))
  await bindHandoff(harness)
  const path = expectedPath(seen)
  harness.world.files.set(path, 'Continue.')
  await completeTurn(harness)
  expect({ commands: harness.world.commands, prompts: continuations(harness.world) }).toEqual({ commands: ['handoff', 'clear'], prompts: [continuationFor(path)] })
})

// contract: a Write the replaced load hears after a reload names the document the adopted handoff judges at its turn end, since the record holds the one path
test('an adopted handoff takes the document a Write heard by the replaced load names', async (_$, on) => {
  const { harness } = arrange(createWorld(on, { branch: 'feat', isDirty: true }))
  await bindHandoff(harness)
  await reloadModule(harness)
  await harness.asOldModule(() => writeHandoffDocument(harness, documentPath))
  harness.world.files.set(documentPath, 'Continue.')
  await completeTurn(harness)
  expect({ commands: harness.world.commands, prompts: continuations(harness.world) }).toEqual({ commands: ['handoff', 'clear'], prompts: [continuationFor(documentPath)] })
})

for (const variant of [{ name: 'no file', isStale: false }, { name: 'a file older than the handoff', isStale: true }]) {
  // contract: an adopted handoff with no file at its expected path, or one older than its start, fails once its grace period ends, naming that path and /flow handoff, never saying a document exists
  test(`an adopted handoff with ${variant.name} at its expected path fails naming the path`, async (_$, on) => {
    const { harness, seen } = arrange(createWorld(on, { branch: 'feat', isDirty: true }))
    const startedAt = harness.world.clock.now()
    await bindHandoff(harness)
    const path = expectedPath(seen)
    if (variant.isStale) {
      harness.world.files.set(path, 'Old.')
      harness.world.modified.set(path, startedAt - 1)
    }
    await reloadModule(harness)
    await completeTurn(harness)
    await runOutGrace(harness)
    const reason = readReason(harness.world)
    expect({ path: reason.includes(path), command: reason.includes('/flow handoff'), claimsDocument: /document (is|exists|was written)/.test(reason), commands: harness.world.commands })
      .toEqual({ path: true, command: true, claimsDocument: false, commands: ['handoff'] })
  })
}

// contract: an adopted handoff whose expected path is there but cannot be stat'ed fails once its grace period ends, naming that path and /flow handoff, never saying a document exists
test('an adopted handoff whose expected path cannot be read fails naming the path', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat', isDirty: true })
  const base = createTestPort(world)
  const denied = { path: '' }
  const { harness, seen } = arrange(world, {
    files: { ...base.files, stat: path => path === denied.path ? Promise.reject(new Error('EACCES')) : base.files.stat(path) },
  })
  await bindHandoff(harness)
  denied.path = expectedPath(seen)
  world.files.set(denied.path, 'Continue.')
  await reloadModule(harness)
  await completeTurn(harness)
  await runOutGrace(harness)
  const reason = readReason(world)
  expect({ path: reason.includes(`${denied.path}, where`), unread: reason.includes('could not be read'), command: reason.includes('/flow handoff'),
    claimsDocument: /document (is|exists|was written)/.test(reason), commands: world.commands })
    .toEqual({ path: true, unread: true, command: true, claimsDocument: false, commands: ['handoff'] })
})

// contract: a reload while the handoff is queued, its turn not bound, fails it naming /flow handoff, and a later turn end neither clears nor continues
test('a reload while the handoff is queued fails it naming /flow handoff', async (_$, on) => {
  const { harness } = arrange(createWorld(on, { branch: 'feat', isDirty: true }))
  await newProcess(harness)
  await startHandoff(createFeaturePort(harness.port))
  await harness.world.clock.settle()
  await reloadModule(harness)
  await startTurn(harness)
  await completeTurn(harness)
  expect({ reason: readReason(harness.world).includes('/flow handoff'), commands: harness.world.commands }).toEqual({ reason: true, commands: ['handoff'] })
})

// contract: a reload after the /handoff turn is bound and before its Write completes the handoff once the new load hears the Write, with no stat of a heard document
test('a reload before the document\'s Write completes once the new load hears the Write', async (_$, on) => {
  const { harness } = arrange(createWorld(on, { branch: 'feat', isDirty: true }))
  await bindHandoff(harness)
  await reloadModule(harness)
  await writeHandoffDocument(harness, documentPath)
  await completeTurn(harness)
  expect({ commands: harness.world.commands, prompts: continuations(harness.world) }).toEqual({ commands: ['handoff', 'clear'], prompts: [continuationFor(documentPath)] })
})

// contract: an adopted /handoff turn's Stop, dispatched through handleStop with no turn start heard since the reload, is not blocked though the unit's Verify is stale, while a later turn's is; op 1 answers the mail frozen from the adoption, with the /handoff turn's id until that turn's end, until the continuation enters
test('an adopted /handoff turn\'s Stop is not blocked, and op 1 answers its mail frozen until the continuation enters', async (_$, on) => {
  const { harness } = arrange(createStaleUnit(on))
  await bindHandoff(harness)
  await reloadModule(harness)
  const turnId = harness.turns.last
  // why: the core holds a Stop for a stale Verify only once the turn called a tool, as the /handoff turn does to write its document.
  noteToolCall({ tool: 'Write' })
  const block = await stop(harness)
  const adopted = await readHold(harness)
  await writeHandoffDocument(harness, documentPath)
  await completeTurn(harness)
  const ended = await readHold(harness)
  await enterPrompt(harness, continuations(harness.world)[0] ?? '')
  const entered = await readHold(harness)
  await startTurn(harness)
  noteToolCall({ tool: 'Read' })
  expect({ block, adopted, ended, entered, isLaterHeld: (await stop(harness)).includes('Verify is stale') }).toEqual({
    block: '', adopted: { mailFrozen: true, handoffTurnId: turnId }, ended: { mailFrozen: true, handoffTurnId: null }, entered: { mailFrozen: false, handoffTurnId: null }, isLaterHeld: true,
  })
})

// contract: a Stop the new load hears while its session start still runs finds the adopted handoff, so it is not blocked though the unit's Verify is stale, and op 1 already answers the mail frozen with the /handoff turn's id
test('a Stop heard before the reloaded session start completes is not blocked, and op 1 already answers the adopted turn', async (_$, on) => {
  const world = createStaleUnit(on)
  const base = createTestPort(world)
  const early = { isArmed: false, block: 'not heard', hold: null as Hold | null }
  const { harness } = arrange(world, {
    updateProcessState: async change => {
      if (early.isArmed) {
        early.isArmed = false
        noteToolCall({ tool: 'Write' })
        early.block = await stop(harness)
        early.hold = await readHold(harness)
      }
      return base.updateProcessState(change)
    },
  })
  await bindHandoff(harness)
  early.isArmed = true
  await reloadModule(harness)
  expect({ block: early.block, hold: early.hold, afterStart: await stop(harness) })
    .toEqual({ block: '', hold: { mailFrozen: true, handoffTurnId: harness.turns.last }, afterStart: '' })
})

for (const event of ['start', 'end'] as const) {
  // contract: when no load hears the adopted /handoff turn's end, the next turn start or turn end with another id fails the handoff naming the document, and op 1 then answers the mail not frozen and no /handoff turn
  test(`a turn ${event} with another id fails an adopted handoff whose end went unheard, and frees its mail`, async (_$, on) => {
    const { harness } = arrange(arrangeUnit(on).world)
    await bindHandoff(harness)
    await writeHandoffDocument(harness, documentPath)
    await reloadModule(harness)
    const adopted = await readHold(harness)
    if (event === 'start') await startTurn(harness)
    else await completeTurn(harness, 'other')
    expect({ isFrozen: adopted?.mailFrozen, document: readReason(harness.world).includes(documentPath), freed: await readHold(harness), commands: harness.world.commands })
      .toEqual({ isFrozen: true, document: true, freed: { mailFrozen: false, handoffTurnId: null }, commands: ['handoff'] })
  })
}

// group: The claim and the carry-over a reload interrupts
// contract: a reload after the record's claim and before /clear leaves a visible failure naming the document, and the replaced load that resumes runs neither /clear nor the continuation
test('a reload between the claim and /clear fails the handoff naming its document, and nothing is cleared', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat', isDirty: true })
  const base = createTestPort(world)
  const armed = { isOn: false }
  const { harness } = arrange(world, {
    updateProcessState: async change => {
      const written = await base.updateProcessState(change)
      if (armed.isOn && written.handoffCarry) {
        armed.isOn = false
        await reloadModule(harness)
      }
      return written
    },
  })
  await bindHandoff(harness)
  await writeHandoffDocument(harness, documentPath)
  armed.isOn = true
  await completeTurn(harness)
  expect({ document: readReason(world).includes(documentPath), commands: world.commands, prompts: continuations(world) })
    .toEqual({ document: true, commands: ['handoff'], prompts: [] })
})

// contract: a reload after /clear and before the continuation leaves a visible failure naming the document, and the replaced load submits no continuation
test('a reload between /clear and the continuation fails the handoff naming its document', async (_$, on) => {
  const { harness, seen } = arrange(createWorld(on, { branch: 'feat', isDirty: true }))
  await bindHandoff(harness)
  await writeHandoffDocument(harness, documentPath)
  seen.reloadAtClear = true
  await completeTurn(harness)
  expect({ document: readReason(harness.world, 'next').includes(documentPath), commands: harness.world.commands, prompts: continuations(harness.world) })
    .toEqual({ document: true, commands: ['handoff', 'clear'], prompts: [] })
})

// contract: a carry-over cleanup that fails after the continuation was submitted leaves no handoff failure on either chat
test('a failed cleanup after the continuation leaves no failure', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat', isDirty: true })
  const base = createTestPort(world)
  const { harness } = arrange(world, {
    updateProcessState: async change => {
      if (continuations(world).length) throw new Error('the host write failed')
      return base.updateProcessState(change)
    },
  })
  await bindHandoff(harness)
  await writeHandoffDocument(harness, documentPath)
  await completeTurn(harness)
  expect({ prompts: continuations(world), sid: readReason(world), next: readReason(world, 'next') }).toEqual({ prompts: [continuationFor(documentPath)], sid: '', next: '' })
})

// contract: when both the replaced and the new load hear the /handoff turn's end, exactly one /clear and one continuation run
test('both loads hearing the /handoff turn\'s end clear once', async (_$, on) => {
  const { harness } = arrange(createWorld(on, { branch: 'feat', isDirty: true }))
  await bindHandoff(harness)
  await writeHandoffDocument(harness, documentPath)
  harness.world.files.set(documentPath, 'Continue.')
  await reloadModule(harness)
  await completeTurn(harness)
  await harness.asOldModule(async () => {
    endHandoffTurn(harness.turns.last, 'answer')
    await harness.world.clock.settle()
  })
  await harness.world.clock.settle()
  expect({ commands: harness.world.commands, prompts: continuations(harness.world) }).toEqual({ commands: ['handoff', 'clear'], prompts: [continuationFor(documentPath)] })
})

// contract: when the replaced load hears the /handoff turn's end before the new load, exactly one /clear and one continuation run
test('the replaced load hearing the /handoff turn\'s end first still clears once', async (_$, on) => {
  const { harness } = arrange(createWorld(on, { branch: 'feat', isDirty: true }))
  await bindHandoff(harness)
  await writeHandoffDocument(harness, documentPath)
  harness.world.files.set(documentPath, 'Continue.')
  const turnId = harness.turns.last
  await reloadModule(harness)
  await harness.asOldModule(async () => {
    endHandoffTurn(turnId, 'answer')
    await harness.world.clock.settle()
  })
  await completeTurn(harness, turnId)
  expect({ commands: harness.world.commands, prompts: continuations(harness.world) }).toEqual({ commands: ['handoff', 'clear'], prompts: [continuationFor(documentPath)] })
})

// contract: a reload after the record's claim and before the carry-over intent is written fails the handoff naming its document, and the replaced load that resumes neither clears nor continues
test('a reload between the claim and the carry-over intent fails the handoff, and nothing is cleared', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat', isDirty: true })
  const base = createTestPort(world)
  const armed = { isOn: false }
  const { harness } = arrange(world, {
    updateProcessState: async change => {
      if (armed.isOn && change(world.processState.value).handoffCarry) {
        armed.isOn = false
        await reloadModule(harness)
      }
      return base.updateProcessState(change)
    },
  })
  await bindHandoff(harness)
  await writeHandoffDocument(harness, documentPath)
  armed.isOn = true
  await completeTurn(harness)
  const reason = readReason(world)
  expect({ claimed: reason.includes('claimed'), document: reason.includes(documentPath), commands: world.commands, prompts: continuations(world) })
    .toEqual({ claimed: true, document: true, commands: ['handoff'], prompts: [] })
})

// contract: a new process, not a reload, never adopts a handoff whose /handoff turn was bound: it fails naming its cause, and the turn's end neither clears nor continues
test('a new process fails a bound handoff instead of adopting it', async (_$, on) => {
  const { harness } = arrange(createWorld(on, { branch: 'feat', isDirty: true }))
  await bindHandoff(harness)
  await writeHandoffDocument(harness, documentPath)
  harness.world.files.set(documentPath, 'Continue.')
  await newProcess(harness)
  await completeTurn(harness)
  expect({ cause: readReason(harness.world).includes('previous process ended'), commands: harness.world.commands, prompts: continuations(harness.world) })
    .toEqual({ cause: true, commands: ['handoff'], prompts: [] })
})

// contract: after a completed handoff, a new process on the cleared session shows no handoff failure, since no carry intent stays in its record
test('a new process on the cleared session after a completed handoff shows no failure', async (_$, on) => {
  const { harness } = arrange(createWorld(on, { branch: 'feat', isDirty: true }))
  await bindHandoff(harness)
  await writeHandoffDocument(harness, documentPath)
  await completeTurn(harness)
  become(harness.world, 'sid')
  await newProcess(harness)
  const cleared = harness.world.sessions.get('sid')
  expect({ prompts: continuations(harness.world).length, handoff: cleared?.handoff, notice: cleared?.handoffNotice?.kind }).toEqual({ prompts: 1, handoff: undefined, notice: undefined })
})

// group: The document's place, judged after the turn end
describe("The document's place, judged after the turn end", () => {
  for (const variant of [{ name: 'readable', isUnreadableAtWrite: false, reason: 'no handoff document was taken: looked for' }, { name: 'unreadable', isUnreadableAtWrite: true, reason: 'no handoff document was taken: looked for' }]) {
    // contract: a heard Write to a path inside the repository is never taken as the handoff document, and the run fails once its grace period ends, whether the root read at the Write was readable or not, and nothing is cleared
    test(`a heard Write inside the repository, the root ${variant.name} at the Write, fails the handoff`, async (_$, on) => {
      const flag = { isUnreadable: false }
      const options: Options = { failRun: argv => flag.isUnreadable ? failRootRead(argv) : undefined }
      const { harness } = arrange(createWorld(on, { branch: 'feat', isDirty: true }, options))
      await bindHandoff(harness)
      flag.isUnreadable = variant.isUnreadableAtWrite
      await recordHandoffDocument(createFeaturePort(harness.port), 'Write', `${root}/handoff.md`, false)
      flag.isUnreadable = false
      await completeTurn(harness)
      await runOutGrace(harness)
      expect({ reason: readReason(harness.world).includes(variant.reason), commands: harness.world.commands }).toEqual({ reason: true, commands: ['handoff'] })
    })
  }
})

// group: Where the document is expected
describe('Where the document is expected', () => {
  for (const variant of tempDirs) {
    // contract: the /handoff arguments name a document of this session and start under $TMPDIR, or /tmp when the environment names none
    test(`the /handoff arguments name the document under ${variant.name}`, async ($, on) => {
      const world = createWorld(on, { branch: 'feat', isDirty: true }, { herdrEnv: variant.env })
      await runFlowCommand($, 'handoff')
      await world.clock.settle()
      expect(world.commandArgs.at(-1) ?? '').toMatch(new RegExp(`at ${variant.directory}/handoff-sid-\\d+\\.md\\.$`))
    })
  }
})
