import { expect } from 'claude-code/testing'

import { noticeToolsFailure } from '../../hooks/core/coordinator-notice'
import { registrationBoundMs } from '../../hooks/core/timing'
import { noFlow } from '../support/builders'
import { advanceTicks, callModTool, inside } from '../support/helpers'
import { test } from '../support/kit'
import { childCheckout, parChild } from '../support/parallel-worktrees'
import { coordinatorHost, createGate, createTestPort, createWorld, markSpawned, records, scopeFile } from '../support/world'
import type { Options, World } from '../support/world'

/** The tools notice's words, whatever the registration's cause. */
const toolsNotice = /^#1's mod tools did not register in its session \(.+\), so it can neither send nor run Verify; /

/**
 * Builds child `a` as a unit inside herdr whose mod tools fail to register, delegated by coordinator `coord`.
 * @param on - The test's engine hooks.
 * @param changes - Further world options.
 * @returns The world and its options, which a test may change while the world runs.
 */
function createUnit(on: Parameters<typeof createWorld>[0], changes: Options = {}): { world: World; options: Options } {
  const options: Options = { ...parChild(), herdrEnv: inside, beforeToolRegister: () => { throw new Error('registry closed') }, ...changes }
  const world = createWorld(on, childCheckout(), options)
  world.files.set(scopeFile('coord'), JSON.stringify({ v: 1, sessionId: 'coord', issues: [1], coversCreated: false, host: coordinatorHost }))
  markSpawned(world, [1])
  return { world, options }
}

/**
 * Reads the bodies of the messages delivered to the coordinator's mailbox.
 * @param world - The world.
 * @returns The bodies.
 */
const coordinatorMail = (world: World): string[] =>
  [...world.files.entries()].filter(([path]) => path.startsWith(`${records}/mail/coordinator-coord/new/`)).map(([, text]) => (JSON.parse(text) as { body: string }).body)

for (const [name, session] of [['a fresh start, no flow declared yet', noFlow], ['a resume with no prompt', undefined]] as const) {
  // contract: a delegated unit whose registration ends in tools-failed tells its coordinator once its registration settles, with no turn running, exactly once across ticks
  test(`a failed registration tells the coordinator with no turn, on ${name}`, async ($, on) => {
    const { world } = createUnit(on, session ? { session } : {})
    await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
    expect(coordinatorMail(world)).toEqual([expect.stringMatching(toolsNotice)])
    await advanceTicks(world, 3)
    expect(coordinatorMail(world)).toHaveLength(1)
  })
}

// contract: a tools notice whose first send fails is sent by a later tick
test('a tools notice whose send failed is sent by the tick', async ($, on) => {
  const { world, options } = createUnit(on, { failing: `mkdir -p -- ${records}/mail/coordinator-coord` })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  expect(coordinatorMail(world)).toEqual([])
  delete options.failing
  await advanceTicks(world, 2)
  expect(coordinatorMail(world)).toEqual([expect.stringMatching(toolsNotice)])
})

// contract: a turn that ends while the registration is late, followed by a successful registration, sends no tools-failure notice from any path
test('a late registration that then succeeds sends no tools notice', async ($, on) => {
  const gate = createGate()
  const { world } = createUnit(on, { beforeToolRegister: () => gate.promise })
  const started = $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await world.clock.advance(registrationBoundMs + 1)
  await started
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 't' })
  gate.open()
  await world.clock.settle()
  await advanceTicks(world, 2)
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 't2' })
  expect(coordinatorMail(world).filter(body => toolsNotice.test(body))).toEqual([])
})

// contract: a fresh unit with no branch declared is told apart by its spawn address, so its tools notice, a later declaration and turn end share one record and one notice
test('a branchless unit\'s tools notice is sent once across its start, its declaration, its ticks and its turn end', async ($, on) => {
  const { world } = createUnit(on, { session: noFlow })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  expect(await callModTool($, 'declare_flow', { flow: 'fix', issues: [1] })).toMatchObject({ isError: false })
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 't' })
  await advanceTicks(world, 2)
  await $.turn.complete({ reason: 'error', answer: '', durationMs: 0, isAborted: false, turnId: 't2' })
  expect(coordinatorMail(world).filter(body => toolsNotice.test(body))).toHaveLength(1)
})

// contract: a registration that answers with a failure after its bound tells the coordinator once that failure settles, and never while it was only late
test('a registration that fails after its bound sends one tools notice once it fails', async ($, on) => {
  const answer = { reject: (_error: Error): void => {} }
  const { world } = createUnit(on, { beforeToolRegister: () => new Promise<void>((_resolve, reject) => { answer.reject = reject }) })
  const started = $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await world.clock.advance(registrationBoundMs + 1)
  await started
  await advanceTicks(world, 1)
  expect(coordinatorMail(world)).toEqual([])
  answer.reject(new Error('registry closed'))
  await world.clock.settle()
  await advanceTicks(world, 2)
  expect(coordinatorMail(world)).toEqual([expect.stringMatching(toolsNotice)])
})

// contract: sends of the tools notice that overlap, as the start's retry and the tick's, give one notice
test('overlapping tools notice sends give one notice', async ($, on) => {
  const { world, options } = createUnit(on, { failing: `mkdir -p -- ${records}/mail/coordinator-coord` })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  delete options.failing
  const port = createTestPort(world)
  await Promise.all([noticeToolsFailure(port), noticeToolsFailure(port), advanceTicks(world, 1)])
  await advanceTicks(world, 1)
  expect(coordinatorMail(world)).toEqual([expect.stringMatching(toolsNotice)])
})

// contract: a tools notice delivered whose record of it could not be written is sent again only under its recorded id, so the coordinator gets it once
test('a tools notice whose sent record fails to land is delivered once', async ($, on) => {
  const renames = { count: 0, isFailing: true }
  const { world } = createUnit(on, { renameFails: target => target.includes('/notices/tools-') && renames.isFailing && (renames.count += 1) > 1 })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await advanceTicks(world, 2)
  renames.isFailing = false
  await advanceTicks(world, 2)
  expect(coordinatorMail(world)).toEqual([expect.stringMatching(toolsNotice)])
})
