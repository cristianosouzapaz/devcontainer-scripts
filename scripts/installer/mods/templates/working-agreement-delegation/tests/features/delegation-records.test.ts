import { expect } from 'claude-code/testing'
import type { HookFailure } from 'claude-code'

import { logLayerGuardTimeout } from '../../hooks/core/delegation-log'
import { answerLayerVerifyFailure, noteVerifyStarted } from '../../hooks/handlers/delegation'
import { temporaryExpiryMs, tickMs } from '../../hooks/core/timing'
import { renewModuleState } from '../../hooks/lib/module-state'
import { coordinator, noFlow } from '../support/builders'
import { declareFlow, enterOwnPrompt, readFlowReport, runFlowCommand, startSession } from '../support/helpers'
import { test } from '../support/kit'
import { buildScope, coordinatorHost, createTestPort, createWorld, declarationFile, records, scopeFile } from '../support/world'
import type { World } from '../support/world'

/** The session's host record in the delegation layer's bucket. */
const layerHost = `${records}/dhost/sid.json`

/**
 * Lists the parsed lines of every log in a bucket.
 * @param world - The world.
 * @param bucket - The bucket, `log` for the core's or `dlog` for the layer's.
 * @returns The lines' events and fields.
 */
const readEvents = (world: World, bucket: string): Record<string, unknown>[] => [...world.files.entries()].filter(([path]) => path.startsWith(`${records}/${bucket}/`))
  .flatMap(([, text]) => text.trimEnd().split('\n')).map(line => JSON.parse(line) as Record<string, unknown>)

/**
 * Stands for the core's Verify beneath a call that must never reach it.
 * @returns Nothing.
 * @throws Always.
 */
const unreachedVerify = async (): Promise<never> => { throw new Error('the call reached the core\'s Verify') }

// group: The layer's host record
// contract: after a reload of the mod that hears no session start, the first layer hook of the new load records the session's process in the layer's host bucket, dhost/
test('after a reload with no session start, the first layer hook records the session\'s host in dhost/', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator })
  await startSession($)
  world.files.delete(layerHost)
  renewModuleState()
  await runFlowCommand($, 'status')
  expect(JSON.parse(world.files.get(layerHost) ?? 'null')).toEqual(coordinatorHost)
})

// contract: the layer's tick refreshes the session's host record in dhost/ when it no longer names this process
test('the layer\'s tick refreshes a host record in dhost/ that names another process', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator })
  await startSession($)
  world.files.set(layerHost, JSON.stringify({ ...coordinatorHost, pid: 999, pidStart: '1' }))
  await world.clock.advance(tickMs)
  expect(JSON.parse(world.files.get(layerHost) ?? 'null')).toEqual(coordinatorHost)
})

// contract: a host record in dhost/ that already names this process is left as it is: two ticks write nothing to it
test('two ticks with an unchanged host record in dhost/ write nothing to it', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator })
  await startSession($)
  expect(JSON.parse(world.files.get(layerHost) ?? 'null')).toEqual(coordinatorHost)
  const renames = (): number => world.runs.filter(run => run.startsWith('mv ') && run.endsWith(` ${layerHost}`)).length
  const before = renames()
  await world.clock.advance(tickMs * 2)
  expect(renames()).toBe(before)
  expect(JSON.parse(world.files.get(layerHost) ?? 'null')).toEqual(coordinatorHost)
})

// group: The layer's log
// contract: a layer guard's timeout is logged as guard-timeout in the unit's layer log, dlog/, and never in the core's log/
test('a layer guard timeout lands in dlog/, not in log/', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] } })
  await declareFlow($, 'small-feature', [1])
  await world.clock.settle()
  // why: a real overrun cannot reach the log in the test world, whose own hooks are skipped past the budget, so the logger is called at its port seam.
  logLayerGuardTimeout(createTestPort(world), { guard: 'tool.check', isRecovered: false })
  await world.clock.settle()
  expect(readEvents(world, 'dlog')).toEqual([expect.objectContaining({ event: 'guard-timeout', guard: 'tool.check', isRecovered: false, branch: 'feat', issues: [1] })])
  expect(readEvents(world, 'log').filter(line => line.event === 'guard-timeout')).toEqual([])
})

// group: The layer's pruning
// contract: the layer's tick removes a mailbox staging file once it has expired
test('the layer\'s tick removes an expired mail staging file', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator })
  await startSession($)
  const staged = `${records}/mail/unit-12-x/tmp/.tmp-crashed-1`
  world.files.set(staged, '{}')
  world.modified.set(staged, world.clock.now() - 2 * temporaryExpiryMs)
  await world.clock.advance(tickMs)
  expect(world.files.has(staged)).toBe(false)
})

// contract: the layer's tick keeps the host record in dhost/ of a coordinator whose process ended while a scope file names it, since its units' mail retry judges it gone by that record
test('the layer\'s tick keeps the dhost/ record of a gone coordinator whose scope stands', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator })
  await startSession($)
  const gone = `${records}/dhost/coord.json`
  world.files.set(scopeFile('coord'), buildScope('coord', [12], { ...coordinatorHost, pid: 999, pidStart: '1' }))
  world.files.set(gone, JSON.stringify({ ...coordinatorHost, pid: 999, pidStart: '1' }))
  await world.clock.advance(tickMs)
  expect(world.files.has(gone)).toBe(true)
})

// contract: once a gone coordinator's scope file is removed, the layer's next tick prunes its host record in dhost/
test('the layer\'s tick prunes a gone coordinator\'s dhost/ record once its scope is removed', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator })
  await startSession($)
  const gone = `${records}/dhost/coord.json`
  world.files.set(scopeFile('coord'), buildScope('coord', [12], { ...coordinatorHost, pid: 999, pidStart: '1' }))
  world.files.set(gone, JSON.stringify({ ...coordinatorHost, pid: 999, pidStart: '1' }))
  await world.clock.advance(tickMs)
  world.files.delete(scopeFile('coord'))
  await world.clock.advance(tickMs)
  expect(world.files.has(gone)).toBe(false)
})

// contract: a layer record write that fails is said at the prompt and shown in /flow report, naming the record, so a layer write failure held apart from the core's never goes unseen
test('a failed layer record write shows at the prompt and in /flow report, naming the record', async ($, on) => {
  createWorld(on, { branch: 'main' }, { session: coordinator, renameFails: target => target === layerHost })
  await startSession($)
  expect(await readFlowReport($)).toContain('dhost/sid.json')
  expect(await enterOwnPrompt($, 'go on')).toMatch(/The delegation layer has a fault: Records: .*dhost\/sid\.json/)
})

// contract: a failed layer record write leaves the prompt and /flow report once a later layer record write succeeds
test('a failed layer record write leaves the prompt and /flow report once the next layer write succeeds', async ($, on) => {
  const fault = { isOn: true }
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, renameFails: target => fault.isOn && target === layerHost })
  await startSession($)
  expect(await readFlowReport($)).toContain('dhost/sid.json')
  expect(await enterOwnPrompt($, 'go on')).toContain('dhost/sid.json')
  fault.isOn = false
  await world.clock.advance(tickMs)
  expect(await readFlowReport($)).not.toContain('dhost/sid.json')
  expect(await enterOwnPrompt($, 'go on')).not.toContain('dhost/sid.json')
})

// contract: the layer's tick removes a unit's layer log in dlog/ once that unit has no declaration, and keeps the log of a unit still declared
test('the layer\'s tick prunes the dlog/ log of a unit no longer declared and keeps a declared unit\'s', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' })
  await world.ready
  await startSession($)
  const declared = `${records}/dlog/aaaa.jsonl`
  const gone = `${records}/dlog/bbbb.jsonl`
  world.files.set(declared, `${JSON.stringify({ at: 0, session: 'sid', branch: 'feat', issues: [1], event: 'x' })}\n`)
  world.files.set(gone, `${JSON.stringify({ at: 0, session: 'sid', branch: 'old', issues: [7], event: 'x' })}\n`)
  await world.clock.advance(tickMs)
  expect({ declared: world.files.has(declared), gone: world.files.has(gone) }).toEqual({ declared: true, gone: false })
})

// contract: the layer's tick keeps a dlog/ log it cannot judge: a log it cannot read, and a log whose unit's declaration cannot be read
test('the layer\'s tick keeps a dlog/ log it cannot read, and one whose unit\'s declaration it cannot read', async ($, on) => {
  const unreadable = `${records}/dlog/cccc.jsonl`
  const undecided = `${records}/dlog/dddd.jsonl`
  const gone = { branch: 'old', issues: [7] }
  const declaration = await declarationFile(gone)
  const world = createWorld(on, { branch: 'feat' }, { failRead: path => path === unreadable || path === declaration })
  await world.ready
  await startSession($)
  const line = `${JSON.stringify({ at: 0, session: 'sid', ...gone, event: 'x' })}\n`
  world.files.set(unreadable, line)
  world.files.set(undecided, line)
  world.files.set(declaration, JSON.stringify({ v: 1, identity: gone, flow: 'small-feature' }))
  await world.clock.advance(tickMs)
  expect({ unreadable: world.files.has(unreadable), undecided: world.files.has(undecided) }).toEqual({ unreadable: true, undecided: true })
})

// contract: while a spawn record cannot be read, the layer's tick keeps the host record in dhost/ of every gone session, since that record may name it
test('the layer\'s tick keeps a gone session\'s dhost/ record while a spawn record cannot be read', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator })
  await startSession($)
  const gone = `${records}/dhost/unit.json`
  world.files.set(`${records}/spawn/12.json`, '{ not json')
  world.files.set(gone, JSON.stringify({ ...coordinatorHost, pid: 999, pidStart: '1' }))
  await world.clock.advance(tickMs)
  expect(world.files.has(gone)).toBe(true)
})

// group: The layer's Verify wrapper
// contract: a failure of the layer's Verify wrapper before it passed the call on answers that nothing ran and never asks the core's Verify; after it, the call gets what the core's Verify answers, a copy of the call with the same tool use id included
test('the layer\'s Verify wrapper says nothing ran when it failed before the core\'s Verify, and gives that Verify\'s answer when it failed after', async () => {
  const failure: HookFailure = { kind: 'throw', message: 'boom', budget: 10_000 }
  expect(await answerLayerVerifyFailure({ tool: 'verify', tool_use_id: 'u1' }, failure, unreachedVerify))
    .toMatchObject({ isError: true, result: expect.stringContaining('refused before Verify ran; nothing ran') })
  const call = { tool: 'verify', tool_use_id: 'u2' }
  noteVerifyStarted(call)
  for (const event of [call, { ...call }]) {
    expect(await answerLayerVerifyFailure(event, failure, async () => ({ result: 'Verify passed.' }))).toEqual({ result: 'Verify passed.' })
  }
})

// contract: once the layer's Verify wrapper timed out and its failure answered that nothing ran, the wrapper's settle refuses to pass that call, by its event or a copy with its tool use id, on to the core's Verify, and its answer still says nothing ran; pinned on the settle functions, since the hooks the engine runs hold their own module instance, which a test's state never reaches
test('a Verify call answered as nothing ran is never passed on to the core\'s Verify afterwards', async () => {
  const failure: HookFailure = { kind: 'timeout', budget: 10_000 }
  const call = { tool: 'verify', tool_use_id: 'u3' }
  expect(await answerLayerVerifyFailure(call, failure, unreachedVerify)).toMatchObject({ isError: true, result: expect.stringContaining('refused before Verify ran; nothing ran') })
  expect(noteVerifyStarted({ ...call })).toBe(false)
  expect(await answerLayerVerifyFailure(call, failure, unreachedVerify)).toMatchObject({ isError: true, result: expect.stringContaining('refused before Verify ran; nothing ran') })
})
