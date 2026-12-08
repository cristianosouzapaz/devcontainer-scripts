import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { denyCancelledCall, readWatch } from '../../hooks/core/cancel-gate'
import { readFault } from '../../hooks/core/fault-registry'
import { createEmptySession } from '../../hooks/domain/records'
import { buildChangedCheckout, coordinator } from '../support/builders'
import { callModTool, enterOwnPrompt, inside, runFlowCommand, seedVerifyHolder } from '../support/helpers'
import { test } from '../support/kit'
import { become, mailBox, mailNudge, readBox, unitSession, unitAt } from '../support/mail'
import { buildScope, createGate, createTestPort, createWorld, markSpawned, records, root, scopeFile, seedDelegation } from '../support/world'
import type { Options, World } from '../support/world'

/** A failure a test arms once its world is set up, so no setup step reads the failed common directory. */
interface Fault { isArmed: boolean }

const coordinatorBox = mailBox('coordinator-sid')
const unitBox = mailBox(12)
const verify = { tool: 'mcp__working-agreement__verify' } as const
const changed = buildChangedCheckout()

/** What git answers in a corrupt repository, which the discovery script cannot prove absent. */
const corrupt = 'fatal: not a git repository (or any of the parent directories): .git'

/**
 * Fails the git common-directory read as a corrupt repository does, once armed.
 * @param fault - Whether the read fails yet.
 * @returns The world's failRun.
 */
const failCommonDir = (fault: Fault): NonNullable<Options['failRun']> => argv =>
  fault.isArmed && argv.filter(arg => arg !== '--no-optional-locks').join(' ') === 'git rev-parse --path-format=absolute --git-common-dir'
    ? { exitCode: 128, stderr: corrupt } : undefined

/**
 * Builds a coordinator world, session sid, that delegates issue 12 to the unit session spawn started for it.
 * @param on - The test's hook registration.
 * @param changes - Further world options.
 * @returns The world, still in the coordinator's session.
 */
function arrange(on: Parameters<typeof createWorld>[0], changes: Options = {}): World {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, herdrEnv: inside, ...changes })
  world.files.set(scopeFile('sid'), buildScope('sid', [12]))
  markSpawned(world, [12], unitSession)
  world.seedChat(unitSession, { ...createEmptySession(unitSession), unit: { branch: 'fix/12-bug', issues: [12] } })
  return world
}

/**
 * Has the coordinator assign work to the unit, the unit read it, then the coordinator cancel it; the world ends in the unit's session.
 * @param $ - The engine.
 * @param world - The world.
 * @returns The assign's and the cancel's ids.
 */
async function assignThenCancel($: Engine, world: World): Promise<{ assignId: string; cancelId: string }> {
  await callModTool($, 'unit_prompt', { number: 12, text: 'Build the store.', kind: 'assign' })
  const assignId = readBox(world, unitBox, 'new')[0]!.id
  become(world, unitSession)
  await enterOwnPrompt($, mailNudge)
  become(world, 'sid')
  expect((await callModTool($, 'unit_prompt', { number: 12, text: 'Stop: the store moved to #13.', kind: 'cancel' })).isError).toBe(false)
  const cancelId = readBox(world, unitBox, 'new')[0]!.id
  become(world, unitSession)
  return { assignId, cancelId }
}

/**
 * Writes a cancel into the mailbox of the world session's unit, issue 1, as a coordinator's unit_prompt leaves it.
 * @param world - The world.
 * @param id - The cancel's id.
 */
function deliverCancel(world: World, id: string): void {
  world.files.set(`${mailBox(1)}/new/${id}.1.json`, JSON.stringify({ v: 2, id, kind: 'cancel', from: 'coordinator-coord', to: unitAt(1), issue: 1, in_reply_to: '', seq: 1,
    created_at: '2026-01-01T00:00:00.000Z', expects: '', attempt: 1, body: 'Stop.', refs: [], author: 'agent', options: [] }))
}

// contract: with an unanswered cancel, every tool but send is denied on the main thread, and the deny names send, done and the cancel's in_reply_to
test('a cancel denies every tool but send until the unit replies done', async ($, on) => {
  const world = arrange(on)
  const { cancelId } = await assignThenCancel($, world)
  const denied = (await $.tool.call({ tool: 'Bash', command: 'ls' })).deny ?? ''
  expect(denied).toContain(`send with kind done and in_reply_to ${cancelId}`)
  expect((await $.tool.call(verify)).deny).toContain(cancelId)
  expect((await $.tool.call({ tool: 'Write', file_path: '/repo/a.txt', content: 'x' })).deny).toContain(cancelId)
  expect((await callModTool($, 'send', { kind: 'done', body: 'Stopped before the store.', in_reply_to: cancelId })).isError).toBe(false)
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toBeUndefined()
})

// contract: the cancel gate never throws: a failed session-state or repository read is an unknown cancel state it denies, naming it; a failed spawn/ listing never affects it, since it reads only its own declared issues' records, while delivery's address read still raises the Mail fault
test('the cancel gate denies a failed session or repository read as unknown, and a failed spawn/ listing leaves it gating by the cancel', async ($, on) => {
  const options: Options = {}
  const world = createWorld(on, { branch: 'main' }, Object.assign(options, { session: coordinator, herdrEnv: inside }))
  world.files.set(scopeFile('sid'), buildScope('sid', [12]))
  markSpawned(world, [12], unitSession)
  world.seedChat(unitSession, { ...createEmptySession(unitSession), unit: { branch: 'fix/12-bug', issues: [12] } })
  const { cancelId } = await assignThenCancel($, world)
  const port = createTestPort(world)
  const failedSession = { ...port, readSessionState: async () => { throw new Error('state read failed') } }
  expect(await denyCancelledCall(failedSession, 'Bash', undefined)).toContain('state read failed')
  // why: a new cwd reader misses the repository memo, so the gate reads the common directory again.
  const failedRepository = { ...port, readCwd: async () => root, processes: { ...port.processes, run: async (argv: string[], init: Parameters<typeof port.processes.run>[1]) => {
    if (argv.includes('--git-common-dir')) throw new Error('git failed')
    return port.processes.run(argv, init)
  } } }
  expect(await denyCancelledCall(failedRepository, 'Bash', undefined)).toContain('git failed')
  options.listFails = directory => directory === `${records}/spawn`
  expect(await denyCancelledCall(port, 'Bash', undefined)).toContain(`in_reply_to ${cancelId}`)
  await enterOwnPrompt($, mailNudge)
  expect(readFault('mail-addresses')).toContain('listing failed')
})

// contract: guard: a failure outside the address read, the repository's common directory, still fails the cancel watch, never taken for no watch
test('the cancel watch rejects on a failed common-directory read and does not return no watch', async (_$, on) => {
  const armed = { isOn: false }
  // why: armed before any port resolves the common directory, since every test port of a world shares one memo of its successes.
  const world = createWorld(on, { branch: 'main' }, { herdrEnv: inside,
    beforeRun: argv => { if (armed.isOn && argv.includes('--git-common-dir')) throw new Error('git failed') } })
  seedDelegation(world, 'coord', [1])
  armed.isOn = true
  await expect(readWatch(createTestPort(world))).rejects.toThrow('git failed')
})

// contract: regression: an owed cancel behind an unreadable git common directory read as no cancel, then threw to the doubt path; the gate returns the unknown-cancel deny naming the cause and its check, and never throws
test('a non-exempt tool under an owed cancel gets the unknown-cancel deny naming the failed common-directory read', async ($, on) => {
  const fault: Fault = { isArmed: false }
  const world = arrange(on, { failRun: failCommonDir(fault) })
  await assignThenCancel($, world)
  fault.isArmed = true
  // why: other tool.call guards read the common directory too and may refuse first, so the gate is judged on its own as well.
  const denied = await denyCancelledCall(createTestPort(world), 'Bash', undefined)
  expect(denied).toContain('whether this unit owes a cancel is unknown')
  expect(denied).toContain(`the git common directory is unreadable: ${corrupt}`)
  expect(denied).toContain('check `git rev-parse --git-common-dir`')
  expect((await $.tool.call({ tool: 'Write', file_path: '/repo/a.txt', content: 'x' })).deny).toContain('the git common directory is unreadable')
})

// contract: preservation: send and a subagent's handback pass the cancel gate before any read, so an unreadable common directory never denies them; a failed address read stays covered by 'the cancel gate surfaces a failed session or repository read, ...'
test('send and a subagent\'s handback still pass the cancel gate when the common directory is unreadable', async ($, on) => {
  const fault: Fault = { isArmed: false }
  const world = arrange(on, { failRun: failCommonDir(fault) })
  await assignThenCancel($, world)
  fault.isArmed = true
  const port = createTestPort(world)
  expect(await denyCancelledCall(port, 'mcp__working-agreement__send', undefined)).toBeUndefined()
  expect(await denyCancelledCall(port, 'SubagentHandback', 'helper')).toBeUndefined()
})

// contract: a main-thread deny is an injection point: it delivers the unread mail in its text and acks it, so the next deny and prompt deliver it no more
test('a main-thread deny delivers and acks the unread mail exactly once', async ($, on) => {
  const world = arrange(on)
  const { cancelId } = await assignThenCancel($, world)
  const first = (await $.tool.call({ tool: 'Bash', command: 'ls' })).deny ?? ''
  expect(first).toContain('Stop: the store moved to #13.')
  expect(readBox(world, unitBox, 'new')).toEqual([])
  expect(readBox(world, unitBox, 'cur').map(mail => mail.id)).toContain(cancelId)
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).not.toContain('Stop: the store moved')
  expect(await enterOwnPrompt($, mailNudge)).not.toContain('Stop: the store moved')
})

// contract: a subagent's tool call is denied too, without acking the unread mail, since the subagent's context is not the session's turn
test('a subagent deny acks nothing', async ($, on) => {
  const world = arrange(on)
  const { cancelId } = await assignThenCancel($, world)
  const denied = (await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'helper' })).deny ?? ''
  expect(denied).toContain(cancelId)
  expect(denied).not.toContain('Stop: the store moved')
  expect(readBox(world, unitBox, 'new').map(mail => mail.id)).toEqual([cancelId])
})

// contract: a subagent's deny tells it to hand its report back with SubagentHandback, and that handback goes through
test('a cancelled subagent hands its report back', async ($, on) => {
  const world = arrange(on)
  const { cancelId } = await assignThenCancel($, world)
  expect((await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'helper' })).deny).toContain('hand your report back with SubagentHandback')
  expect((await $.tool.call({ tool: 'SubagentHandback', message: 'Stopped at step 3.', agentId: 'helper' } as never)).deny).toBeUndefined()
  expect(readBox(world, unitBox, 'new').map(mail => mail.id)).toEqual([cancelId])
})

// contract: the handback allowance is a subagent's only: the same call from the main thread is denied with the cancel
test('the main thread\'s SubagentHandback stays denied under a cancel', async ($, on) => {
  const world = arrange(on)
  const { cancelId } = await assignThenCancel($, world)
  expect((await $.tool.call({ tool: 'SubagentHandback', message: 'Report.' } as never)).deny).toContain(cancelId)
})

// contract: a done to a cancel closes the assigns received before it: the unit owes none, so a further cancel is refused for lack of work
test('a done to a cancel also closes the assign it cancelled', async ($, on) => {
  const world = arrange(on)
  const { cancelId } = await assignThenCancel($, world)
  await callModTool($, 'send', { kind: 'done', body: 'Stopped.', in_reply_to: cancelId })
  become(world, 'sid')
  expect((await callModTool($, 'unit_prompt', { number: 12, text: 'Stop again.', kind: 'cancel' })).text).toContain('owes no assign')
})

// contract: unit_prompt refuses a cancel to a unit that owes no assign, and a second cancel while one is unanswered
test('unit_prompt sends one cancel at a time, and only against an open assign', async ($, on) => {
  const world = arrange(on)
  expect((await callModTool($, 'unit_prompt', { number: 12, text: 'Stop.', kind: 'cancel' })).text).toContain('owes no assign')
  await assignThenCancel($, world)
  become(world, 'sid')
  expect((await callModTool($, 'unit_prompt', { number: 12, text: 'Stop now.', kind: 'cancel' })).text).toContain('still unanswered')
  expect(readBox(world, unitBox, 'new')).toHaveLength(1)
})

// contract: the user's /flow lift in the unit's terminal lifts the gate, tells the coordinator with a mod-written inform, and leaves the cancel owed
test('the user\'s /flow lift lifts the gate and tells the coordinator', async ($, on) => {
  const world = arrange(on)
  const { cancelId } = await assignThenCancel($, world)
  expect((await runFlowCommand($, 'lift')).text).toContain(`Lifted the tool gate of cancel ${cancelId}`)
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toBeUndefined()
  expect(readBox(world, coordinatorBox, 'new')).toMatchObject([{ kind: 'inform', author: 'mod' }])
  expect(readBox(world, coordinatorBox, 'new')[0]!.body).toContain(cancelId)
  expect((await callModTool($, 'send', { kind: 'done', body: 'Stopped.', in_reply_to: cancelId })).isError).toBe(false)
})

// contract: /flow lift is the user's alone: refused from a non-prompt origin and with no gating cancel, and an agent typing it through herdr is denied
test('/flow lift is refused unless the user types it against an open cancel', async ($, on) => {
  const world = arrange(on)
  become(world, unitSession)
  expect((await runFlowCommand($, 'lift')).text).toContain('nothing to lift')
  become(world, 'sid')
  await assignThenCancel($, world)
  expect((await runFlowCommand($, 'lift', { kind: 'model' } as never)).text).toContain('the user\'s to run at the local terminal')
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toBeDefined()
  become(world, 'sid')
  expect((await $.tool.call({ tool: 'Bash', command: 'herdr agent prompt issue-12 "/flow lift"' })).deny).toContain('/flow lift is the user\'s alone')
})

// contract: a lift is recorded by the cancel's id: a later cancel gates again
test('a new cancel gates again after a lift', async ($, on) => {
  const world = arrange(on)
  const { cancelId } = await assignThenCancel($, world)
  await runFlowCommand($, 'lift')
  await callModTool($, 'send', { kind: 'done', body: 'Stopped.', in_reply_to: cancelId })
  become(world, 'sid')
  await callModTool($, 'unit_prompt', { number: 12, text: 'Restart the store.', kind: 'assign' })
  await callModTool($, 'unit_prompt', { number: 12, text: 'Stop once more.', kind: 'cancel' })
  become(world, unitSession)
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toContain('in_reply_to')
})

for (const [label, call] of [
  ['Verify', verify],
  ['a run', { tool: 'mcp__working-agreement__run', argv: ['check'] }],
] as const) {
  // contract: a unit queued behind another session's Verify stops waiting within one poll step of a cancel, leaving no ticket, and its pane stops showing it queued as soon as the ticket leaves
  test(`${label} queued behind another session stops waiting when a cancel arrives`, async ($, on) => {
    const file = JSON.stringify({ always: [['check']] })
    const world = createWorld(on, { ...changed }, { verifyFile: file, approvedConfig: file, herdrEnv: inside })
    seedDelegation(world, 'coord', [1])
    seedVerifyHolder(world)
    const waiting = $.tool.call(call)
    await world.clock.settle()
    deliverCancel(world, 'cancel-1')
    await world.clock.advance(1000)
    expect((await waiting).result).toContain('Stopped waiting for the Verify queue: cancel cancel-1')
    expect(world.hostLocks.queues.get(`${records}/locks/verify`)?.map(ticket => ticket.id)).toEqual(['holder/0'])
    expect(world.views.at(-1)?.notes.some(note => note.key === 'Verify')).toBe(false)
  })
}

// contract: a Verify waiting for a CI job on its runner stops waiting within one poll step of a cancel, and its pane stops showing the CI wait
test('a Verify waiting on CI stops waiting when a cancel arrives', async ($, on) => {
  const config = JSON.stringify({ always: [['check']], waitForCiLabels: ['home'] })
  const options: Options = { verifyFile: config, approvedConfig: config, actionsJobs: [{ status: 'in_progress', labels: ['home'] }], herdrEnv: inside }
  const world = createWorld(on, { ...changed }, options)
  seedDelegation(world, 'coord', [1])
  const waiting = $.tool.call(verify)
  await world.clock.settle()
  deliverCancel(world, 'cancel-1')
  await world.clock.advance(1000)
  expect((await waiting).result).toContain('Stopped waiting for CI: cancel cancel-1')
  expect(world.views.at(-1)?.notes.some(note => note.key === 'Verify')).toBe(false)
})

// contract: a cancel arriving while a Verify command already runs lets it finish and record its result
test('a command already running finishes after a cancel', async ($, on) => {
  const gate = createGate()
  const file = JSON.stringify({ always: [['check']] })
  const world = createWorld(on, { ...changed }, { verifyFile: file, approvedConfig: file, herdrEnv: inside,
    spawnGate: gate.promise })
  seedDelegation(world, 'coord', [1])
  const running = $.tool.call(verify)
  await world.clock.settle()
  deliverCancel(world, 'cancel-1')
  gate.open()
  expect((await running).result).toContain('Verify passed')
})

// contract: a unit owing a cancel replies done with send: the nudge's SendMessage passes the cancel gate, and that call takes and acknowledges no mail
test('the done\'s nudge passes the cancel gate and takes no mail', async ($, on) => {
  const world = arrange(on)
  world.guards.engine = $
  const { cancelId } = await assignThenCancel($, world)
  world.files.set(`${unitBox}/new/fyi.1.json`, JSON.stringify({ v: 2, id: 'fyi', kind: 'inform', from: 'coordinator-sid', to: unitAt(12), issue: 12, in_reply_to: '', seq: 9,
    created_at: '2026-01-01T00:00:00.000Z', expects: '', attempt: 1, body: 'Unread news.', refs: [], author: 'agent', options: [] }))
  expect((await callModTool($, 'send', { kind: 'done', body: 'Stopped before the store.', in_reply_to: cancelId })).isError).toBe(false)
  const done = readBox(world, coordinatorBox, 'new').find(mail => mail.kind === 'done')
  const nudged = world.sends.at(-1)
  expect({ to: nudged?.to, text: nudged?.text, deny: nudged?.deny }).toEqual({ to: 'sid', text: `mail ${done!.id}.1 for coordinator-sid`, deny: undefined })
  expect(nudged?.decision).not.toBe('deny')
  expect(readBox(world, unitBox, 'new').map(mail => mail.id).sort()).toEqual([cancelId, 'fyi'].sort())
})

// contract: M11 — a model-typed SendMessage whose text only looks like a nudge gets no exception: the cancel gate denies it, and so does the coordinator's check
test('a model-typed SendMessage that looks like a nudge is denied by the cancel gate and the coordinator\'s check', async ($, on) => {
  const world = arrange(on)
  const { cancelId } = await assignThenCancel($, world)
  const forged = { to: 'sid', message: `mail ${cancelId}.1 for coordinator-sid` }
  expect((await $.tool.call({ tool: 'SendMessage', ...forged } as never)).deny).toContain(cancelId)
  become(world, 'sid')
  expect((await $.tool.check({ tool: 'SendMessage', input: { to: unitSession, message: `mail ${cancelId}.1 for ${unitAt(12)}` } })).decision).toBe('deny')
})
