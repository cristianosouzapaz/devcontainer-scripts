import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { assignThenCancel, corruptText, unknownCancel } from '../support/cancel-unknown'
import { arrangeUnit, handoffRuns, turn, unitBox as handoffBox } from '../support/auto-handoff'
import { buildChangedCheckout } from '../support/builders'
import { arrange, coordinator, stopTurn, unitBox } from '../support/delegated-step'
import { callModTool, inside, releaseVerifyHolder, runFlowCommand, seedVerifyHolder } from '../support/helpers'
import { test } from '../support/kit'
import { become, mailBox } from '../support/mail'
import { createWorld, records, seedDelegation } from '../support/world'
import type { Options, World } from '../support/world'

/** What a tool call answers. */
type ToolCallResult = Awaited<ReturnType<Engine['tool']['call']>>

/** What a stopped wait must leave as it found it: the configured command's runs, and the Verify record files. */
interface Effects { runs: string[]; records: string[] }

const changed = buildChangedCheckout()
const verify = { tool: 'mcp__working-agreement__verify' } as const

/** Faults that turn the cancel state unknown and leave the names in new/, the one directory the holder watches, unchanged. */
const quietFaults = [
  ['a corrupt envelope in cur/', `${mailBox(1)}/cur/cancel-1.1.json`],
  ['a file in bad/', `${mailBox(1)}/bad/junk.1.json`],
] as const

/**
 * Writes a corrupt cancel into the mailbox of the world session's unit, issue 1, as a torn or tampered file leaves it.
 * @param world - The world.
 */
const deliverCorrupt = (world: World): void => { world.files.set(`${mailBox(1)}/new/cancel-1.1.json`, corruptText) }

/**
 * Reads what a wait that stopped must not have done.
 * @param world - The world.
 * @returns The configured command's runs, and the Verify record files.
 */
const readEffects = (world: World): Effects => ({
  runs: world.runs.filter(run => /(^|\s)check$/.test(run)),
  records: [...world.files.keys()].filter(path => path.startsWith(`${records}/verify/`)).sort(),
})

/**
 * Starts a call and records its answer once it settles, so a test can tell a wait that stopped from one that still runs.
 * @param call - The call.
 * @returns The answer, undefined while the call runs.
 */
function track(call: Promise<ToolCallResult>): { answer?: ToolCallResult } {
  const tracked: { answer?: ToolCallResult } = {}
  void call.then(answer => { tracked.answer = answer })
  return tracked
}

for (const [label, call] of [
  ['Verify', verify],
  ['a run', { tool: 'mcp__working-agreement__run', argv: ['check'] }],
] as const) {
  // group: Waits
  // contract: a wait in the Verify queue whose cancel state turns unknown stops within one poll step, naming the fault, leaves no ticket and no queued note, starts no command and writes no Verify record
  test(`${label} queued behind another session stops when the cancel state turns unknown`, async ($, on) => {
    const file = JSON.stringify({ always: [['check']] })
    const world = createWorld(on, { ...changed }, { verifyFile: file, approvedConfig: file, herdrEnv: inside })
    seedDelegation(world, 'coord', [1])
    seedVerifyHolder(world)
    const waiting = track($.tool.call(call))
    await world.clock.settle()
    const effects = readEffects(world)
    deliverCorrupt(world)
    await world.clock.advance(1000)
    await world.clock.settle()
    expect(waiting.answer?.result).toContain(unknownCancel)
    expect(waiting.answer?.result).toContain(`${mailBox(1)}/new/cancel-1.1.json`)
    expect(world.hostLocks.queues.get(`${records}/locks/verify`)?.map(ticket => ticket.id)).toEqual(['holder/0'])
    expect(world.views.at(-1)?.notes.some(note => note.key === 'Verify')).toBe(false)
    expect(readEffects(world)).toEqual(effects)
  })

  for (const [where, file] of quietFaults) {
    // contract: a wait in the Verify queue stops within the holder's one-second heartbeat when its cancel state turns unknown through a fault that leaves new/ unchanged, naming the file, starting no command and writing no Verify record
    test(`${label} queued behind another session stops on ${where}, with no poke from new/`, async ($, on) => {
      const config = JSON.stringify({ always: [['check']] })
      const world = createWorld(on, { ...changed }, { verifyFile: config, approvedConfig: config, herdrEnv: inside })
      seedDelegation(world, 'coord', [1])
      seedVerifyHolder(world)
      const waiting = track($.tool.call(call))
      await world.clock.settle()
      const effects = readEffects(world)
      world.files.set(file, corruptText)
      await world.clock.settle()
      expect(waiting.answer).toBeUndefined()
      await world.clock.advance(1000)
      await world.clock.settle()
      expect(waiting.answer?.result).toContain(unknownCancel)
      expect(waiting.answer?.result).toContain(file)
      expect(readEffects(world)).toEqual(effects)
    })

    // contract: a wait in the Verify queue reads its cancel state once more as it takes the lock, so a fault that leaves new/ unchanged, made just before the lock is free, stops it before any command starts, naming the file
    test(`${label} that takes the lock just after ${where} stops before its command starts`, async ($, on) => {
      const config = JSON.stringify({ always: [['check']] })
      const world = createWorld(on, { ...changed }, { verifyFile: config, approvedConfig: config, herdrEnv: inside })
      seedDelegation(world, 'coord', [1])
      seedVerifyHolder(world)
      const waiting = track($.tool.call(call))
      await world.clock.settle()
      const effects = readEffects(world)
      world.files.set(file, corruptText)
      releaseVerifyHolder(world)
      await world.clock.settle()
      expect(waiting.answer?.result).toContain(unknownCancel)
      expect(waiting.answer?.result).toContain(file)
      expect(readEffects(world)).toEqual(effects)
    })
  }
}

for (const [where, file] of quietFaults) {
  // contract: a Verify waiting on CI whose cancel state turns unknown through a fault that leaves new/ unchanged stops within one poll step, naming the file, starting no command and writing no Verify record
  test(`a Verify waiting on CI stops on ${where}, with no poke from new/`, async ($, on) => {
    const config = JSON.stringify({ always: [['check']], waitForCiLabels: ['home'] })
    const options: Options = { verifyFile: config, approvedConfig: config, actionsJobs: [{ status: 'in_progress', labels: ['home'] }], herdrEnv: inside }
    const world = createWorld(on, { ...changed }, options)
    seedDelegation(world, 'coord', [1])
    const waiting = track($.tool.call(verify))
    await world.clock.settle()
    const effects = readEffects(world)
    world.files.set(file, corruptText)
    await world.clock.advance(1000)
    await world.clock.settle()
    expect(waiting.answer?.result).toContain('Stopped waiting for CI')
    expect(waiting.answer?.result).toContain(file)
    expect(readEffects(world)).toEqual(effects)
  })
}

// contract: a Verify waiting on CI whose cancel state turns unknown stops within one poll step, naming the fault, releases its queue turn, starts no command, writes no Verify record, and its pane stops showing the CI wait
test('a Verify waiting on CI stops when the cancel state turns unknown', async ($, on) => {
  const config = JSON.stringify({ always: [['check']], waitForCiLabels: ['home'] })
  const options: Options = { verifyFile: config, approvedConfig: config, actionsJobs: [{ status: 'in_progress', labels: ['home'] }], herdrEnv: inside }
  const world = createWorld(on, { ...changed }, options)
  seedDelegation(world, 'coord', [1])
  const waiting = track($.tool.call(verify))
  await world.clock.settle()
  const effects = readEffects(world)
  deliverCorrupt(world)
  await world.clock.advance(1000)
  await world.clock.settle()
  expect(waiting.answer?.result).toContain(unknownCancel)
  expect(waiting.answer?.result).toContain('Stopped waiting for CI')
  expect(world.views.at(-1)?.notes.some(note => note.key === 'Verify')).toBe(false)
  expect(readEffects(world)).toEqual(effects)
  expect(world.hostLocks.queues.get(`${records}/locks/verify`) ?? []).toEqual([])
})

// group: Lift, handoff and cancel
// contract: /flow lift on an unknown cancel state refuses, naming the fault, and lifts nothing: once the envelope is repaired its cancel still gates by its id
test('/flow lift refuses while the cancel state is unknown, naming the fault', async ($, on) => {
  const { world } = await arrange(on)
  const cancelId = await assignThenCancel($, world)
  const file = `${unitBox}/new/${cancelId}.1.json`
  const valid = world.files.get(file)!
  world.files.set(file, corruptText)
  const text = (await runFlowCommand($, 'lift')).text ?? ''
  expect(text).toContain(unknownCancel)
  expect(text).toContain(file)
  world.files.set(file, valid)
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toContain(`in_reply_to ${cancelId}`)
})

// contract: an unknown cancel state counts as a cancel gating the unit, so no automatic handoff starts at its turn end; once the corrupt file is removed, the next safe turn end starts it
test('an unknown cancel state holds the automatic handoff until it is repaired', async ($, on) => {
  const { world } = arrangeUnit(on)
  world.files.set(`${handoffBox}/cur/c1.1.json`, corruptText)
  await turn($, world, 'a')
  expect(handoffRuns(world)).toBe(0)
  world.files.delete(`${handoffBox}/cur/c1.1.json`)
  await turn($, world, 'b')
  expect(handoffRuns(world)).toBe(1)
})

// contract: a coordinator's cancel to a unit whose mailbox holds a corrupt cancel refuses, naming the fault, and sends nothing
test('unit_prompt refuses a cancel while the unit\'s cancel state is unknown, and sends nothing', async ($, on) => {
  const { world } = await arrange(on)
  const cancelId = await assignThenCancel($, world)
  world.files.set(`${unitBox}/new/${cancelId}.1.json`, corruptText)
  const listNew = (): string[] => [...world.files.keys()].filter(path => path.startsWith(`${unitBox}/new/`))
  const before = listNew()
  become(world, coordinator)
  const text = (await callModTool($, 'unit_prompt', { number: 3, text: 'Stop again.', kind: 'cancel' })).text
  expect(text).toContain(`${unitBox}/new/${cancelId}.1.json`)
  expect(listNew()).toEqual(before)
})

// group: Turn end
// contract: a delegated unit whose mailbox holds a file in bad/ ends a silent turn with the block saying its mail is unknown, naming the file
test('a silent turn end with a file in bad/ says the owed mail is unknown, naming it', async ($, on) => {
  const { world } = await arrange(on)
  world.files.set(`${unitBox}/bad/junk.1.json`, corruptText)
  await $.turn.start({ text: 'work', turnId: 't' })
  const block = await stopTurn($, world, false)
  expect(block).toContain('is unknown')
  expect(block).toContain(`found junk.1.json quarantined in ${unitBox}/bad`)
})
