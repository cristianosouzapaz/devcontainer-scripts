import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { seedUnit } from '../support/parallel-worktrees'
import { callModTool, holdSpawnLock, readPromptContext, releaseSpawnLock, runFlowCommand } from '../support/helpers'
import type { HerdrWorkspace } from '../support/herdr'
import { test } from '../support/kit'
import { mailBox, readBox, followEpoch } from '../support/mail'
import { tickMs } from '../../hooks/core/timing'
import { describeEscalationStop } from '../../hooks/core/escalation'
import { createModuleHarness, reloadModule } from '../support/reload'
import { common, coordinatorHost, createTestPort, records, root, scopeFile, testEpoch, makeUnitBoxes } from '../support/world'
import { deriveSessionId } from '../../hooks/core/spawn-record'
import type { Options, World } from '../support/world'
import { hostWaitMs, spawnLockFile, createdCut, keptCut, reflogCheck, createAgent, repository, createSpawnWorld, herdrRuns, unitArgvs, flagValue, seedVerifies, spawnCheap, readSpawnRecord, wroteAhead, unreadableCur, closeWorkspace, unreadMailbox, listFailsAfterLevelWrite, readCoordinatorBox, runTick } from '../support/spawn'
import type { Agent } from '../support/spawn'

/**
 * Reads the session settings a unit's claude arguments carry.
 * @param argv - The claude arguments.
 * @returns The parsed `--settings` JSON.
 */
const readSettings = (argv: string[] = []): unknown => JSON.parse(argv[argv.indexOf('--settings') + 1] ?? 'null') as unknown

/**
 * Judges the unit's own next Verify, as its session would, from the records on disk: its two red Verifies are seeded in its session first.
 * @param world - The world, left in the coordinator's chat.
 * @returns `runs` when Verify runs unnoted, `refused` with the target it names, or the note's text.
 */
async function judgeUnitVerify(world: World): Promise<string> {
  await seedVerifies(world, ['fail', 'fail'])
  const unit = String(readSpawnRecord(world, 12).sessionId)
  world.seedChat(unit, JSON.parse(world.files.get(`${records}/s/${unit}.json`) ?? '{}') as Parameters<World['seedChat']>[1])
  // why: a test process records no host of its own, so the coordinator's scope is given the world's live coordinator process, its target untouched.
  world.files.set(scopeFile('sid'), JSON.stringify({ ...JSON.parse(world.files.get(scopeFile('sid')) ?? '{}'), host: coordinatorHost }))
  const was = world.chat.id
  world.chat.id = unit
  try {
    const stop = await describeEscalationStop(createTestPort(world))
    if (!stop) return 'runs'
    return stop.kind === 'refused' ? `refused: ${/below the escalation target \(([^)]*)\)/.exec(stop.text)?.[1] ?? stop.text}` : [...stop.leading, ...stop.trailing].join('\n')
  } finally {
    world.chat.id = was
  }
}

/**
 * Starts issue 12 with no level given, so spawn pins the coordinator's model and passes no effort override, its agent idle after the start prompt.
 * @param $ - The test's engine.
 * @param on - The test's hook registration.
 * @param options - Further world options.
 * @returns The world.
 */
async function spawnUnpinned($: Engine, on: On, options: Options = {}): Promise<World> {
  const agent = createAgent()
  const world = createSpawnWorld(on, [], { 12: {} }, options, repository(), agent)
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  agent.isWorking = false
  return world
}

test('two consecutive red Verifies resume the idle unit on the default model with effort high and tell the coordinator', async ($, on) => {
  const { world } = await spawnCheap($, on)
  await seedVerifies(world, ['fail', 'fail'])
  expect(await readPromptContext($)).toContain('#12 escalated: two consecutive red Verifies')
  expect(herdrRuns(world, 'workspace close')).toHaveLength(1)
  expect(herdrRuns(world, 'agent prompt')).toEqual([])
  expect(readBox(world, mailBox(12), 'cur').at(-1)).toMatchObject({ kind: 'inform', body: expect.stringMatching(/^This session was resumed\. Go on with issue #12 /) })
  const restart = unitArgvs(world)[1]
  expect(flagValue(restart, '--effort')).toBe('high')
  expect(restart).toContain('--resume')
  expect(flagValue(restart, '--model')).toBe('default')
  expect((await callModTool($, 'plan')).text).toContain('the account\'s default model, effort high (escalated: two consecutive red Verifies)')
  expect(await readPromptContext($)).not.toContain('escalated')
  expect(herdrRuns(world, 'agent start')).toHaveLength(2)
})

// contract: the two-red escalation reads the spawned unit's Verify runs, never a stale mirror of an earlier session that named the issue and sorts first
test('two red Verifies of the spawned unit escalate it past a stale mirror naming the issue', async ($, on) => {
  const { world } = await spawnCheap($, on)
  await seedUnit(world, '0-stale-triage', { branch: 'main', issues: [12] })
  await seedVerifies(world, ['fail', 'fail'])
  expect(await readPromptContext($)).toContain('#12 escalated: two consecutive red Verifies')
})

test('a red Verify after a green one, or a unit on the user\'s defaults, is not escalated', async ($, on) => {
  const { world } = await spawnCheap($, on)
  await seedVerifies(world, ['fail', 'pass'])
  expect(await readPromptContext($)).not.toContain('escalated')
  expect(herdrRuns(world, 'workspace close')).toEqual([])
  expect(await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).toMatchObject({ isError: false })
  expect(await callModTool($, 'escalate_unit', { number: 12, reason: 'again' })).toEqual({ text: expect.stringContaining('not escalated'), isError: true })
  expect(herdrRuns(world, 'agent start')).toHaveLength(2)
})

// contract: escalate_unit never acts on one of two units the host lists for the issue: it is refused naming both, and nothing is closed or started
test('escalate_unit on a unit the host lists twice is refused, naming both, and nothing is closed or started', async ($, on) => {
  const { world, workspaces } = await spawnCheap($, on)
  const [first] = workspaces
  if (!first) throw new Error('spawn listed no workspace')
  workspaces.push({ ...first, id: 'w99' })
  const refused = await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })
  expect(refused).toEqual({ text: expect.stringContaining(`two units of #12 are listed: \`herdr workspace close ${first.id}\`, \`herdr workspace close w99\`; close the stray one`), isError: true })
  expect(refused.text).toContain('nothing escalated')
  expect(herdrRuns(world, 'workspace close')).toEqual([])
  expect(herdrRuns(world, 'agent start')).toHaveLength(1)
})

test('a coordinator request escalates an idle unit now, and a working one only once it is idle', async ($, on) => {
  const { world, agent } = await spawnCheap($, on)
  agent.isWorking = true
  expect((await callModTool($, 'escalate_unit', { number: 12, reason: 'an unexpected design decision' })).text).toContain('applied once it is idle')
  expect(await readPromptContext($)).not.toContain('escalated')
  expect(herdrRuns(world, 'workspace close')).toEqual([])
  agent.isWorking = false
  expect(await readPromptContext($)).toContain('#12 escalated: coordinator request: an unexpected design decision')
  expect(flagValue(unitArgvs(world)[1], '--effort')).toBe('high')
  expect(await readPromptContext($)).not.toContain('escalated')
  expect(unitArgvs(world)).toHaveLength(2)
})

// contract: an escalation recorded on a working unit is applied at the coordinator's next tick once the unit is idle, without waiting for a prompt
test('a coordinator request on a working unit is applied at the coordinator\'s tick once it is idle, with no prompt', async ($, on) => {
  const { world, agent } = await spawnCheap($, on)
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  agent.isWorking = true
  expect((await callModTool($, 'escalate_unit', { number: 12, reason: 'a design decision' })).text).toContain('applied once it is idle')
  agent.isWorking = false
  await world.clock.advance(tickMs)
  await world.clock.settle()
  expect(flagValue(unitArgvs(world)[1], '--effort')).toBe('high')
})

// contract: an escalation that fails at the coordinator's tick is told to the coordinator's own mailbox as an inform from the mod
test('an escalation that fails at the coordinator\'s tick reaches the coordinator\'s mailbox', async ($, on) => {
  const { world, agent } = await spawnCheap($, on)
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  agent.isWorking = true
  await callModTool($, 'escalate_unit', { number: 12, reason: 'a design decision' })
  agent.isWorking = false
  holdSpawnLock(world)
  await world.clock.advance(tickMs)
  await world.clock.advance(31000)
  await world.clock.settle()
  await world.clock.advance(tickMs)
  await world.clock.advance(31000)
  await world.clock.settle()
  const mail = [...world.files.entries()].filter(([path]) => path.startsWith(`${records}/mail/coordinator-sid/new/`)).map(([, text]) => JSON.parse(text) as unknown)
  expect(mail).toEqual([expect.objectContaining({ kind: 'inform', author: 'mod', issue: 12, body: expect.stringContaining('#12 not escalated: another spawn holds the lock') })])
  expect(unitArgvs(world)).toHaveLength(1)
})

// contract: a sweep outside herdr that finds a red unit below the top level tells the coordinator's mailbox it was not escalated, never skips it
test('a red unit whose coordinator runs outside herdr is told not escalated in the coordinator\'s mailbox at its tick', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: {} }, { herdrEnv: {} })
  await world.ready
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ mailEpoch: testEpoch(12), isStarted: true, isPrompted: true, mode: 'default', sessionId: 'unit-12', model: 'haiku', effort: 'low',
    reason: 'a typo fix' }))
  await seedVerifies(world, ['fail', 'fail'])
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  await world.clock.advance(tickMs)
  await world.clock.settle()
  const mail = [...world.files.entries()].filter(([path]) => path.startsWith(`${records}/mail/coordinator-sid/new/`)).map(([, text]) => JSON.parse(text) as unknown)
  expect(mail).toEqual([expect.objectContaining({ kind: 'inform', author: 'mod', issue: 12,
    body: expect.stringContaining('#12 not escalated (two consecutive red Verifies): this session runs in no unit host, which every unit session needs') })])
})

// contract: a sweep whose escalation close is refused before any change tells the coordinator not escalated once, never repeating it
test('a sweep whose close cannot record its dispatched close says not escalated once', async ($, on) => {
  const fault = { isOn: false }
  const { world } = await spawnCheap($, on, undefined, { renameFails: target => fault.isOn && target === `${records}/spawn/12.json` })
  fault.isOn = true
  await seedVerifies(world, ['fail', 'fail'])
  const context = await readPromptContext($)
  expect(context).toContain('#12 not escalated')
  expect(context.match(/not escalated/g)).toHaveLength(1)
  expect(herdrRuns(world, 'workspace close')).toEqual([])
})

// contract: an escalation another sweep completed while this one waited for the spawn lock is no failure: nothing is told
test('a sweep that finds the unit already raised once it holds the spawn lock tells no failure', async ($, on) => {
  const { world, agent } = await spawnCheap($, on)
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  agent.isWorking = true
  await callModTool($, 'escalate_unit', { number: 12, reason: 'a design decision' })
  agent.isWorking = false
  holdSpawnLock(world)
  await world.clock.advance(tickMs)
  const { model, effort, escalation, ...raised } = readSpawnRecord(world, 12)
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...raised, model: 'default', effort: 'high' }))
  releaseSpawnLock(world)
  await world.clock.advance(31000)
  await world.clock.settle()
  expect([...world.files.keys()].filter(path => path.startsWith(`${records}/mail/coordinator-sid/new/`))).toEqual([])
  expect(await readPromptContext($)).not.toContain('not escalated')
  expect(unitArgvs(world)).toHaveLength(1)
})

for (const [name, configModel, model, words] of [
  ['the model the engine reports', 'opus', 'opus', 'model opus'],
  ['the account\'s default model when the engine reports none', undefined, 'default', 'the account\'s default model'],
] as const) {
  // contract: an escalated resume passes the coordinator's model explicitly with effort high from low, records it, and the answer and the spawn's success text name that recorded level
  test(`an escalated resume runs on ${name} with effort high, and the answer names it`, async ($, on) => {
    const { world } = await spawnCheap($, on, undefined, configModel ? { configModel } : {})
    const escalated = await callModTool($, 'escalate_unit', { number: 12, reason: 'a design decision' })
    expect(escalated).toEqual({ text: expect.stringContaining(`#12 escalated: coordinator request: a design decision. It resumed on ${words}, effort high;`), isError: false })
    expect(escalated.text).toContain(`, ${words}, effort high (escalated: coordinator request: a design decision) (session `)
    expect([flagValue(unitArgvs(world)[1], '--model'), flagValue(unitArgvs(world)[1], '--effort')]).toEqual([model, 'high'])
    expect(readSpawnRecord(world, 12)).toMatchObject({ model, effort: 'high' })
  })
}

for (const [configModel, target] of [['opus', 'opus'], [undefined, 'default']] as const) {
  // contract: an escalation whose resume fails after its level write leaves the target model on the record, which the next spawn passes
  test(`a spawn after an escalation whose resume failed passes the escalation's model ${target} with effort high`, async ($, on) => {
    const fault = { isOn: false }
    const { world } = await spawnCheap($, on, undefined, { ...listFailsAfterLevelWrite(fault), ...configModel ? { configModel } : {} })
    expect((await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).isError).toBe(true)
    fault.isOn = false
    expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
    const argv = unitArgvs(world).at(-1)
    expect([flagValue(argv, '--model'), flagValue(argv, '--effort')]).toEqual([target, 'high'])
    expect(readSpawnRecord(world, 12)).toMatchObject({ model: target, effort: 'high' })
  })
}

// contract: a start whose host could not list the workspace it had just opened leaves it open with no session, and the next spawn starts the session in that workspace rather than opening another
test('a spawn after a start that could not list its new workspace starts the session in that workspace', async ($, on) => {
  const fault = { isOn: false, hasFired: false }
  const world = createSpawnWorld(on, [], { 12: {} }, { failRun: argv => {
    if (!fault.hasFired && argv.join(' ').startsWith('herdr worktree ')) Object.assign(fault, { isOn: true, hasFired: true })
    return fault.isOn && argv.join(' ').startsWith('herdr workspace list') ? { exitCode: 1, stderr: 'workspace list failed' } : undefined
  } })
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('workspace list failed'), isError: true })
  fault.isOn = false
  expect(herdrRuns(world, 'agent start')).toHaveLength(0)
  const opened = herdrRuns(world, 'worktree ').length
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('#12'), isError: false })
  expect(herdrRuns(world, 'worktree ')).toHaveLength(opened)
  expect(herdrRuns(world, 'agent start')).toHaveLength(1)
})

// contract: a start whose read-back lists no workspace for it records the checkout herdr named, so its workspace is never left beside a second one for the unit
test('a spawn after a start whose read-back listed no workspace for it leaves the unit one workspace', async ($, on) => {
  const fault = { isArmed: false, isSpent: false }
  const workspaces: HerdrWorkspace[] = []
  const world = createSpawnWorld(on, workspaces, { 12: {} }, { failRun: argv => {
    if (argv.join(' ').startsWith('herdr worktree ')) fault.isArmed = true
    if (!fault.isArmed || fault.isSpent || !argv.join(' ').startsWith('herdr workspace list')) return undefined
    fault.isSpent = true
    return { exitCode: 0, stdout: JSON.stringify({ result: { workspaces: [] } }) }
  } })
  const spawning = callModTool($, 'spawn', { number: 12 })
  await world.clock.advance(121000)
  expect((await spawning).isError).toBe(true)
  expect(fault.isSpent).toBe(true)
  expect(readSpawnRecord(world, 12).path).toBe('/wt/feat/12-spawn-a-unit')
  expect(herdrRuns(world, 'agent start')).toHaveLength(0)
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('#12'), isError: false })
  expect(workspaces.filter(workspace => workspace.label === 'wa-spawn:12')).toHaveLength(1)
  expect(herdrRuns(world, 'agent start')).toHaveLength(1)
})

for (const [configModel, model, words] of [['sonnet', 'sonnet', 'model sonnet'], [undefined, 'default', 'the account\'s default model']] as const) {
  // contract: a spawn given no model or effort pins the coordinator's model, records it, passes no effort override, and every surface names that level
  test(`a spawn given no level pins ${model} and passes no effort override`, async ($, on) => {
    const world = createSpawnWorld(on, [], { 12: {} }, configModel ? { configModel } : {})
    const spawned = await callModTool($, 'spawn', { number: 12 })
    expect(spawned.text).toContain(`${words}, no effort override`)
    const argv = unitArgvs(world)[0]
    expect([flagValue(argv, '--model'), argv?.includes('--effort')]).toEqual([model, false])
    expect(readSpawnRecord(world, 12)).toMatchObject({ model })
    expect(readSpawnRecord(world, 12)).not.toHaveProperty('effort')
    expect(world.runs.some(line => line.startsWith('claude '))).toBe(false)
    expect((await callModTool($, 'plan')).text).toContain(`${words}, no effort override`)
    expect((await runFlowCommand($, 'report')).text).toContain(`${words}, no effort override`)
  })
}

// contract: an escalation's notice names the resume message it sent and never says it told the unit its level, which no reusable message names
test('an escalation that sends a resume message names it in its notice, and the message names no level', async ($, on) => {
  const { world } = await spawnCheap($, on)
  const escalated = (await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).text
  const inform = readBox(world, mailBox(12), 'cur').find(mail => mail.kind === 'inform')
  expect(escalated).toContain(`effort high; its resume message (message ${inform?.id}) was sent, which does not name the escalation.`)
  expect(inform?.body).not.toMatch(/model|effort/)
})

// contract: an escalation of a unit whose start assignment is closed sends it nothing, and its notice says so
test('an escalation of a unit whose start assignment is closed says no message was sent', async ($, on) => {
  const { world } = await spawnCheap($, on)
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...readSpawnRecord(world, 12), assignClosed: 'integrated without done' }))
  const escalated = (await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).text
  expect(escalated).toContain('effort high; its start assignment is closed, so no message was sent.')
  expect(readBox(world, mailBox(12), 'cur').map(mail => mail.kind)).toEqual(['assign'])
})

// contract: an escalation of a unit whose acknowledged start assignment its record never marked taken sends no second assignment, only a resume message
test('an escalation of a unit whose taken assignment was never recorded as taken sends a resume message, never a second assignment', async ($, on) => {
  const { world } = await spawnCheap($, on)
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...readSpawnRecord(world, 12), isPrompted: false }))
  const escalated = (await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).text
  const inform = readBox(world, mailBox(12), 'cur').find(mail => mail.kind === 'inform')
  expect(escalated).toContain(`effort high; its resume message (message ${inform?.id}) was sent, which does not name the escalation.`)
  expect(readBox(world, mailBox(12), 'cur').map(mail => mail.kind).sort()).toEqual(['assign', 'inform'])
})

// contract: an escalation of a unit whose recorded start assignment its mailbox no longer holds sends it under that id, and its notice does not claim it named the escalation
test('an escalation that sends a start assignment says it does not name the escalation', async ($, on) => {
  const { world } = await spawnCheap($, on)
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...readSpawnRecord(world, 12), isPrompted: false }))
  for (const path of [...world.files.keys()].filter(each => each.startsWith(`${followEpoch(world, mailBox(12))}/cur/`))) world.files.delete(path)
  const escalated = (await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).text
  const assign = readBox(world, mailBox(12), 'cur').filter(mail => mail.kind === 'assign').at(-1)
  expect(escalated).toContain(`effort high; its start assignment (message ${assign?.id}) was sent, which does not name the escalation.`)
})

// contract: a spawn that cannot read the unit's mailbox sends no second start assignment, starts no session, and says the mailbox state is unknown
test('a spawn whose mailbox listing fails sends nothing and says whether its assignment is there is unknown', async ($, on) => {
  const workspaces: HerdrWorkspace[] = [{ id: 'w5', label: 'wa-spawn:12', path: '/wt/feat/12-spawn-a-unit' }]
  const world = createSpawnWorld(on, workspaces, { 12: {} }, { listFails: directory => /\/mail\/12_[0-9a-f]{16}(\/|$)/.test(directory) },
    repository({ '/wt/feat/12-spawn-a-unit': { branch: 'feat/12-spawn-a-unit' } }))
  await world.ready
  world.files.set(`${mailBox(12)}/cur/a1.1.json`, JSON.stringify({ v: 1, id: 'a1', kind: 'assign' }))
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ mailEpoch: testEpoch(12), isStarted: true, mode: 'default', model: 'default', sessionId: await deriveSessionId(common, 12), isPrompted: false, assignId: 'a1', path: '/wt/feat/12-spawn-a-unit' }))
  makeUnitBoxes(world, 12)
  const spawned = await callModTool($, 'spawn', { number: 12 })
  expect(spawned).toEqual({ text: expect.stringContaining('#12\'s session was not started: its mailbox could not be read, so whether its start assignment is in it (message a1) is unknown, and no message was sent'), isError: true })
  expect([...world.files.keys()].filter(path => path.startsWith(`${mailBox(12)}/`))).toEqual([`${mailBox(12)}/cur/a1.1.json`])
  expect(herdrRuns(world, 'agent start')).toEqual([])
})

// contract: a resume that cannot read whether the start assignment was answered sends no inform claiming it is open, starts no session, and says the state is unknown with where to check
test('a resumed unit whose read mail cannot be listed is sent no inform, and the answer says whether its assignment was answered is unknown', async ($, on) => {
  const workspaces: HerdrWorkspace[] = []
  const checkout = repository()
  const fault = { isOn: false }
  const world = createSpawnWorld(on, workspaces, { 12: {} }, unreadableCur(fault), checkout)
  await callModTool($, 'spawn', { number: 12 })
  closeWorkspace(workspaces, checkout)
  fault.isOn = true
  const assign = readBox(world, mailBox(12), 'cur')[0]?.id
  const resumed = await callModTool($, 'spawn', { number: 12 })
  fault.isOn = false
  expect(resumed).toEqual({ text: `[working-agreement-delegation] spawn refused: #12's session was not started: ${unreadMailbox(world, `was answered (message ${assign})`)}`, isError: true })
  expect(readBox(world, mailBox(12), 'cur').map(mail => mail.kind)).toEqual(['assign'])
  expect(herdrRuns(world, 'agent start')).toHaveLength(1)
})

// contract: a start whose ack poll cannot read the mailbox says whether the unit took its message is unknown, never that it took no mail
test('a start whose mailbox cannot be read when the ack wait ends says whether the unit took its message is unknown', async ($, on) => {
  const fault = { isOn: false }
  // why: the fault starts once the start message is linked into new/ and stays on, so only the ack poll meets it.
  const world = createSpawnWorld(on, [], { 12: {} }, {
    linkFails: target => {
      fault.isOn ||= /\/mail\/12_[0-9a-f]{16}\/new\//.test(target)
      return undefined
    },
    listFails: directory => fault.isOn && /\/mail\/12_[0-9a-f]{16}\/cur$/.test(directory),
  })
  const spawning = callModTool($, 'spawn', { number: 12 })
  await world.clock.advance(121000)
  const spawned = await spawning
  const assign = [...readBox(world, mailBox(12), 'new'), ...readBox(world, mailBox(12), 'cur')][0]?.id
  expect(spawned).toEqual({ text: `[working-agreement-delegation] spawn stopped: #12's start assignment (message ${assign}) waits, but its mailbox could not be read when the 120 s `
    + `ack wait ended, so whether the unit took it is unknown; check ${followEpoch(world, mailBox(12))} and unit_read; a later spawn waits for this same message and never sends a second one; `
    + `before that, this spawn ${createdCut}, then started #12's session; check it with ${reflogCheck}, then spawn again once the cause is fixed`, isError: true })
})

for (const [unread, base] of [['reply to its start assignment', 'coordinator-sid'], ['start assignment', '12']] as const) {
  // contract: a resume that cannot read a message its start assignment's state depends on sends nothing, starts nothing, and says the state is unknown with where to check
  test(`a resumed unit whose ${unread} cannot be read is sent nothing, and the answer says whether its assignment was answered is unknown`, async ($, on) => {
    const workspaces: HerdrWorkspace[] = []
    const checkout = repository()
    const fault = { isOn: false }
    const world = createSpawnWorld(on, workspaces, { 12: {} }, { failRead: path => fault.isOn && new RegExp(`/mail/${base}(?:_[0-9a-f]{16})?/cur/`).test(path) }, checkout)
    await callModTool($, 'spawn', { number: 12 })
    const assign = readBox(world, mailBox(12), 'cur')[0]?.id ?? ''
    if (base === 'coordinator-sid') {
      world.files.set(`${records}/mail/coordinator-sid/cur/d1.1.json`, JSON.stringify({ v: 2, id: 'd1', kind: 'done', from: followEpoch(world, mailBox(12)).split('/').at(-1), to: 'coordinator-sid', issue: 12, in_reply_to: assign,
        seq: 1, created_at: '2026-01-01T00:00:00.000Z', expects: '', attempt: 1, body: 'Finished.', refs: [], author: 'agent', options: [] }))
    }
    closeWorkspace(workspaces, checkout)
    fault.isOn = true
    const resumed = await callModTool($, 'spawn', { number: 12 })
    fault.isOn = false
    expect(resumed).toEqual({ text: `[working-agreement-delegation] spawn refused: #12's session was not started: ${unreadMailbox(world, `was answered (message ${assign})`)}`, isError: true })
    expect(readBox(world, mailBox(12), 'cur').map(mail => mail.kind)).toEqual(['assign'])
    expect(herdrRuns(world, 'agent start')).toHaveLength(1)
  })
}

// contract: escalate_unit whose resume cannot read the unit's mailbox answers stopped, never refused, with the escalation and what is unknown
test('escalate_unit whose resume cannot read the mailbox answers stopped with the escalation and what is unknown', async ($, on) => {
  const fault = { isOn: false }
  const { world } = await spawnCheap($, on, undefined, unreadableCur(fault))
  const assign = readBox(world, mailBox(12), 'cur')[0]?.id
  fault.isOn = true
  expect(await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).toEqual({ text: '[working-agreement-delegation] escalate_unit stopped: #12\'s escalation to the account\'s '
    + `default model, effort high was recorded (coordinator request: r), but its session was closed: #12's session was not started: ${unreadMailbox(world, `was answered (message ${assign})`)}. `
    + '`spawn 12` restarts it on the account\'s default model, effort high.', isError: true })
})

// contract: an escalation whose resume message's ack poll cannot read the mailbox after the session starts says whether the unit took it is unknown, and never promises a later spawn waits for that message
test('an escalation whose mailbox cannot be read during the resume message\'s ack wait promises no later wait for it', async ($, on) => {
  const started = { isArmed: false, isOn: false }
  const { world } = await spawnCheap($, on, undefined, {
    failRun: argv => { if (started.isArmed && argv.join(' ').startsWith('herdr agent start')) started.isOn = true; return undefined },
    listFails: directory => started.isOn && /\/mail\/12_[0-9a-f]{16}\//.test(`${directory}/`) })
  started.isArmed = true
  const escalating = callModTool($, 'escalate_unit', { number: 12, reason: 'r' })
  await world.clock.advance(121000)
  const escalated = (await escalating).text
  expect(escalated).toContain('its resume started a session with --model default')
  expect(escalated).toMatch(/resume message \(message [^)]+\) waits, but its mailbox could not be read when the 120 s ack wait ended, so whether the unit took it is unknown/)
  expect(escalated.toLowerCase()).not.toContain('a later spawn waits for this same message')
})

// contract: an escalation whose resume cannot read the unit's mailbox says the escalation was recorded, that its session was not started, and what is unknown, never that it was not escalated
test('an escalation whose resume cannot read the mailbox says it escalated and what is unknown', async ($, on) => {
  const fault = { isOn: false }
  const { world } = await spawnCheap($, on, undefined, unreadableCur(fault))
  fault.isOn = true
  await seedVerifies(world, ['fail', 'fail'])
  const context = await readPromptContext($)
  expect(context).toContain('#12\'s escalation to the account\'s default model, effort high was recorded (two consecutive red Verifies), but its session was closed: '
    + '#12\'s session was not started: its mailbox could not be read')
  expect(context).not.toContain('not escalated')
})

// contract: a spawn of a live unit already past its start assignment sends it nothing, and its answer says so
test('a spawn of a live unit already prompted says no message was sent', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: {} })
  await callModTool($, 'spawn', { number: 12 })
  expect((await callModTool($, 'spawn', { number: 12 })).text).toContain('; its session is live, so no message was sent.')
  expect(readBox(world, mailBox(12), 'cur')).toHaveLength(1)
})

test('a pending escalation request is cleared when the sweep finds the unit at the top level', async ($, on) => {
  const { world, agent } = await spawnCheap($, on)
  agent.isWorking = true
  expect((await callModTool($, 'escalate_unit', { number: 12, reason: 'a design decision' })).text).toContain('applied once it is idle')
  const topLevel = { ...readSpawnRecord(world, 12), model: 'default', effort: 'high' }
  world.files.set(`${records}/spawn/12.json`, JSON.stringify(topLevel))
  agent.isWorking = false
  expect(await readPromptContext($)).not.toContain('escalated')
  expect(unitArgvs(world)).toHaveLength(1)
})

// contract: a spawn carries a stale escalation request on a unit at the target unchanged, and the sweep clears it without escalating
test('a spawn of a unit at the top level keeps a stale escalation request, which the sweep clears without escalating', async ($, on) => {
  const { world, workspaces } = await spawnCheap($, on)
  const topLevel = { ...readSpawnRecord(world, 12), model: 'default', effort: 'high' }
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...topLevel, escalation: 'stale' }))
  workspaces.length = 0
  expect((await callModTool($, 'spawn', { number: 12, reason: 'r' })).isError).toBe(false)
  expect(readSpawnRecord(world, 12)).toMatchObject({ escalation: 'stale' })
  expect(await readPromptContext($)).not.toContain('escalated')
  expect(readSpawnRecord(world, 12)).not.toHaveProperty('escalation')
  expect(unitArgvs(world)).toHaveLength(2)
})

/**
 * Names the session settings every unit starts with while the user leaves continueAtUsageLimit off.
 * @param mode - The unit's permission mode.
 * @returns The settings object.
 */
const unitSettings = (mode: string): Record<string, unknown> => ({
  skillOverrides: { 'auto-mode-setup': 'off' }, permissions: { defaultMode: mode }, promptSuggestionEnabled: false, spinnerTipsEnabled: false,
  feedbackSurveyRate: 0, env: { CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1' }, tui: 'fullscreen',
})

test('a first start, an escalation restart and a resume each carry the same session settings and remove AskUserQuestion', async ($, on) => {
  const { world, workspaces } = await spawnCheap($, on)
  expect((await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).isError).toBe(false)
  workspaces.length = 0
  expect((await callModTool($, 'spawn', { number: 12 })).text).toContain('resumed')
  const argvs = unitArgvs(world)
  expect(argvs).toHaveLength(3)
  for (const argv of argvs) {
    expect(readSettings(argv)).toEqual(unitSettings('default'))
    expect(argv.slice(argv.indexOf('--disallowedTools'), argv.indexOf('--disallowedTools') + 2)).toEqual(['--disallowedTools', 'AskUserQuestion'])
  }
  expect(argvs.map(argv => argv[argv.indexOf('--settings') + 1])).toEqual(Array(3).fill(argvs[0]?.[argvs[0].indexOf('--settings') + 1]))
})

test('the settings\' default mode is the --permission-mode a unit starts in', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: {} })
  await $.classic.UserPromptSubmit({ prompt: 'spawn #12', permission_mode: 'auto' } as never)
  await callModTool($, 'spawn', { number: 12 })
  const argv = unitArgvs(world)[0] ?? []
  expect(argv[argv.indexOf('--permission-mode') + 1]).toBe('auto')
  expect(readSettings(argv)).toEqual(unitSettings('auto'))
})

test('with continueAtUsageLimit on, the settings also continue at a usage limit', { options: { continueAtUsageLimit: true } }, async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: {} })
  await callModTool($, 'spawn', { number: 12 })
  expect(readSettings(unitArgvs(world)[0])).toEqual({ ...unitSettings('default'), autoContinueAtUsageLimit: true })
})

/**
 * Fails herdr's workspace listing once herdr ran a command starting with these words, and while the fault stays on.
 * @param after - The leading words of the herdr command that turns the fault on, such as `agent start`.
 * @param fault - Whether the fault is on, switched on by that command and off by the test.
 * @returns The world's failing runs.
 */
const listFailsAfter = (after: string, fault: { isOn: boolean }): Options => ({ failRun: argv => {
  if (argv.join(' ').startsWith(`herdr ${after}`)) fault.isOn = true
  return fault.isOn && argv.join(' ').startsWith('herdr workspace list') ? { exitCode: 1, stderr: 'workspace list failed' } : undefined
} })

// contract: a spawn that fails after its host start began answers that it did not finish, never refused
test('a spawn whose host listing fails after its host start did not finish', async ($, on) => {
  const fault = { isOn: false }
  const agent: Agent = { ...createAgent(), isSlow: true }
  const world = createSpawnWorld(on, [], { 12: {} }, listFailsAfter('agent start', fault), repository(), agent)
  await world.ready
  const spawning = callModTool($, 'spawn', { number: 12 })
  await world.clock.advance(hostWaitMs + 1000)
  expect(await spawning).toEqual({ text: '[working-agreement-delegation] spawn did not finish (#12\'s session start was under way when it failed: herdr workspace list: exit 1: '
    + `workspace list failed; ${keptCut}, then ${wroteAhead(world)}): it may have done part of its work; `
    + 'check unit_read 12 and plan, and `git reflog show feat/12-spawn-a-unit | tail -1` before retrying', isError: true })
})

/**
 * Steps the world's clock, settling before and after each step, so a workspace close's wait on herdr's listing runs out while its call is pending.
 * @param world - The world.
 * @param count - How many steps.
 * @param ms - Each step's length.
 */
async function stepClock(world: World, count: number, ms = 1000): Promise<void> {
  if (!count) return
  await world.clock.settle()
  await world.clock.advance(ms)
  await world.clock.settle()
  await stepClock(world, count - 1, ms)
}

/**
 * Runs the coordinator's tick a number of times, each followed by the escalation sweep's wait for the spawn lock.
 * @param world - The world.
 * @param count - How many ticks.
 */
async function runTicks(world: World, count: number): Promise<void> {
  if (!count) return
  await runTick(world)
  await runTicks(world, count - 1)
}

/**
 * Makes herdr answer `workspace close` without closing anything while the switch is on, as a close herdr has not finished leaves the workspace listed.
 * @param ignored - Whether closes are ignored, changed by the test.
 * @param closes - Collects issue 12's dispatched close as its record holds it when each close is asked.
 * @param box - Holds the world once it exists.
 * @param box.world - The world.
 * @returns The world's failing runs.
 */
const ignoreCloses = (ignored: { isOn: boolean }, closes: unknown[], box: { world?: World }): Options => ({ failRun: argv => {
  if (!argv.join(' ').startsWith('herdr workspace close')) return undefined
  closes.push(box.world ? readSpawnRecord(box.world, 12).closeDispatched : undefined)
  return ignored.isOn ? { exitCode: 0, stdout: '{}' } : undefined
} })

/**
 * Spawns issue 12 and records a coordinator escalation request while it works, then leaves it idle under a running coordinator tick.
 * @param $ - The test's engine.
 * @param on - The test's hook registration.
 * @param options - The world options.
 * @returns The world and the unit's workspaces.
 */
async function requestEscalation($: Engine, on: On, options: Options = {}): Promise<{ world: World; workspaces: HerdrWorkspace[] }> {
  const { world, agent, workspaces } = await spawnCheap($, on, undefined, options)
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  agent.isWorking = true
  expect((await callModTool($, 'escalate_unit', { number: 12, reason: 'a design decision' })).text).toContain('applied once it is idle')
  agent.isWorking = false
  return { world, workspaces }
}

/**
 * Lists the bodies of the coordinator's unread mail that tell an unconfirmed close.
 * @param world - The world.
 * @returns Each such body.
 */
const readUnconfirmedNotices = (world: World): string[] => readCoordinatorBox(world).map(mail => String((mail as { body?: unknown }).body))
  .filter(body => body.includes('close unconfirmed'))

// contract: escalate_unit records its dispatched close before herdr's workspace close, resumes only once the workspace left the listing, raises the level and leaves no dispatched close
test('an escalation whose close is confirmed resumes the unit on the raised level and clears its dispatched close', async ($, on) => {
  const box: { world?: World; atStart: unknown[] } = { atStart: [] }
  const closes: unknown[] = []
  const closing = ignoreCloses({ isOn: false }, closes, box)
  const { world } = await spawnCheap($, on, undefined, { failRun: argv => {
    if (box.world && argv.join(' ').startsWith('herdr agent start')) box.atStart.push(readSpawnRecord(box.world, 12).closeDispatched ?? 'none')
    return closing.failRun?.(argv)
  } })
  box.world = world
  expect(await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).toEqual({ text: expect.stringContaining('#12 escalated: coordinator request: r.'), isError: false })
  expect(closes).toEqual([{ since: expect.any(String), handle: expect.any(String), origin: 'escalate' }])
  expect(box.atStart).toEqual(['none'])
  expect(herdrRuns(world, 'agent start')).toHaveLength(2)
  expect(readSpawnRecord(world, 12)).toMatchObject({ model: 'default', effort: 'high' })
  expect(readSpawnRecord(world, 12)).not.toHaveProperty('closeDispatched')
})

// contract: escalate_unit whose workspace stays listed past the close's deadline stops with the close unconfirmed, names escalate_unit as its retry, starts nothing and keeps the level and the dispatched close; escalate_unit again retries that close under the same since and resumes once it is confirmed
test('an escalation whose workspace stays listed stops unconfirmed, and escalate_unit again retries the close and resumes', async ($, on) => {
  const ignored = { isOn: true }
  const closes: unknown[] = []
  const box: { world?: World } = {}
  const { world } = await spawnCheap($, on, undefined, ignoreCloses(ignored, closes, box))
  box.world = world
  const answer: { text?: string; isError?: boolean } = {}
  const escalating = callModTool($, 'escalate_unit', { number: 12, reason: 'r' }).then(outcome => { Object.assign(answer, outcome) })
  await stepClock(world, 40)
  await escalating
  const dispatched = readSpawnRecord(world, 12).closeDispatched as { since?: string } | undefined
  expect(dispatched).toEqual({ since: expect.any(String), handle: expect.any(String), origin: 'escalate' })
  expect(answer.isError).toBe(true)
  expect(answer.text).toContain(`escalate_unit stopped: #12's close unconfirmed since ${dispatched?.since ?? ''}`)
  expect(answer.text).toContain('was still listed 30 s after')
  expect(answer.text).toContain('escalate_unit 12 retries it')
  expect(herdrRuns(world, 'agent start')).toHaveLength(1)
  expect(readSpawnRecord(world, 12)).toMatchObject({ model: 'haiku', effort: 'low' })
  ignored.isOn = false
  expect(await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).toEqual({ text: expect.stringContaining('#12 escalated: coordinator request: r.'), isError: false })
  expect(closes).toEqual([dispatched, dispatched])
  expect(herdrRuns(world, 'agent start')).toHaveLength(2)
  expect(readSpawnRecord(world, 12)).toMatchObject({ model: 'default', effort: 'high' })
  expect(readSpawnRecord(world, 12)).not.toHaveProperty('closeDispatched')
})

// contract: escalate_unit whose listing cannot be read after its close did not finish, names the listing to check and escalate_unit as its retry, starts nothing and keeps the level and the dispatched close
test('an escalation whose listing becomes unreadable after its close did not finish and keeps its dispatched close', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await spawnCheap($, on, undefined, { failRun: argv => {
    const line = argv.join(' ')
    if (line.startsWith('herdr workspace close')) {
      fault.isArmed = true
      return { exitCode: 0, stdout: '{}' }
    }
    return fault.isArmed && line.startsWith('herdr workspace list') ? { exitCode: 1, stderr: 'herdr: socket closed' } : undefined
  } })
  const answer: { text?: string; isError?: boolean } = {}
  const escalating = callModTool($, 'escalate_unit', { number: 12, reason: 'r' }).then(outcome => { Object.assign(answer, outcome) })
  await stepClock(world, 40)
  await escalating
  expect(answer.isError).toBe(true)
  expect(answer.text).toContain('escalate_unit did not finish (#12\'s close unconfirmed: ')
  expect(answer.text).toContain('escalate_unit 12 retries it')
  expect(answer.text).toContain('`herdr workspace list`')
  expect(herdrRuns(world, 'agent start')).toHaveLength(1)
  expect(readSpawnRecord(world, 12)).toMatchObject({ model: 'haiku', effort: 'low', closeDispatched: { since: expect.any(String), handle: expect.any(String), origin: 'escalate' } })
})

// contract: the tick's sweep whose close stays unconfirmed keeps its notice and tells it to the coordinator once, never again after a reload, naming escalate_unit and never spawn, beside the watchdog's one unjudged-run notice; the notice's writes keep the dispatched close and the request
test('an escalation sweep whose close stays unconfirmed tells the coordinator once, never after a reload, and never names spawn', async ($, on) => {
  const box: { world?: World } = {}
  const { world } = await requestEscalation($, on, ignoreCloses({ isOn: true }, [], box))
  box.world = world
  await runTick(world)
  await stepClock(world, 40)
  await runTicks(world, 2)
  const dispatched = readSpawnRecord(world, 12).closeDispatched as { since?: string } | undefined
  expect(dispatched).toEqual({ since: expect.any(String), handle: expect.any(String), origin: 'escalate' })
  expect(readUnconfirmedNotices(world)).toEqual([expect.stringContaining(`close unconfirmed since ${dispatched?.since ?? ''}`)])
  expect(readUnconfirmedNotices(world)[0]).toContain('escalate_unit 12 retries it')
  await reloadModule(createModuleHarness(world))
  await runTicks(world, 2)
  expect(readUnconfirmedNotices(world).filter(body => body.includes('escalation stopped'))).toHaveLength(1)
  // why: the liveness watchdog counts the standing close's sweeps as unjudged and tells their run once, a notice of its own.
  expect(readUnconfirmedNotices(world).filter(body => body.includes('cannot tell: unjudged since'))).toEqual([expect.stringContaining('close unconfirmed; escalate_unit 12')])
  expect(readUnconfirmedNotices(world)).toHaveLength(2)
  const bodies = readCoordinatorBox(world).map(mail => String((mail as { body?: unknown }).body)).join('\n')
  expect(bodies).not.toContain('spawn 12')
  expect(herdrRuns(world, 'workspace close')).toHaveLength(1)
  expect(herdrRuns(world, 'agent start')).toHaveLength(1)
  expect(readSpawnRecord(world, 12)).toMatchObject({ escalation: 'a design decision', model: 'haiku', effort: 'low', closeDispatched: dispatched,
    escalationFailure: expect.stringContaining('close unconfirmed') })
})

// contract: the sweep's kept notice of an unconfirmed close whose delivery fails stays on the record beside the dispatched close and reaches the coordinator at the next tick, once
test('an unconfirmed escalation notice whose delivery fails is kept and delivered at the next tick', async ($, on) => {
  const mailFault = { isOn: false }
  const box: { world?: World } = {}
  const { world } = await requestEscalation($, on, { ...ignoreCloses({ isOn: true }, [], box),
    renameFails: target => mailFault.isOn && target.startsWith(`${records}/mail/coordinator-sid/`) })
  box.world = world
  // why: the spawn and the request before it write the coordinator's mailbox too, so the fault starts with the sweep.
  mailFault.isOn = true
  await runTick(world)
  await stepClock(world, 40)
  await runTick(world)
  const dispatched = readSpawnRecord(world, 12).closeDispatched as { since?: string } | undefined
  expect(readUnconfirmedNotices(world)).toEqual([])
  expect(readSpawnRecord(world, 12)).toMatchObject({ closeDispatched: { since: expect.any(String), handle: expect.any(String), origin: 'escalate' },
    escalationUndelivered: expect.stringContaining(`close unconfirmed since ${dispatched?.since ?? ''}`) })
  mailFault.isOn = false
  await runTicks(world, 2)
  expect(readUnconfirmedNotices(world)).toEqual([expect.stringContaining('escalate_unit 12 retries it')])
  expect(readSpawnRecord(world, 12)).toMatchObject({ closeDispatched: dispatched })
  expect(herdrRuns(world, 'workspace close')).toHaveLength(1)
})

// contract: the escalation sweep never escalates a unit whose dispatched close stands, at ticks or prompts: no close, no start, and its request and dispatched close stay
test('the escalation sweep leaves a unit whose dispatched close stands across ticks and prompts', async ($, on) => {
  const { world, workspaces } = await requestEscalation($, on)
  const closeDispatched = { since: '2026-01-01T00:00:00.000Z', handle: `workspace:${workspaces[0]?.id ?? ''}`, origin: 'escalate' }
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...readSpawnRecord(world, 12), closeDispatched }))
  await runTicks(world, 5)
  const contexts = [await readPromptContext($), await readPromptContext($), await readPromptContext($)]
  expect(contexts.join('\n')).not.toContain('escalated')
  expect(herdrRuns(world, 'workspace close')).toEqual([])
  expect(herdrRuns(world, 'agent start')).toHaveLength(1)
  expect(readSpawnRecord(world, 12)).toMatchObject({ escalation: 'a design decision', model: 'haiku', effort: 'low', closeDispatched })
})

// contract: the escalation sweep leaves a unit at the escalation target whose dispatched close stands, keeping its request, its level and its dispatched close
test('the escalation sweep leaves a unit at the target whose dispatched close stands, its request kept', async ($, on) => {
  const { world, workspaces } = await requestEscalation($, on)
  const closeDispatched = { since: '2026-01-01T00:00:00.000Z', handle: `workspace:${workspaces[0]?.id ?? ''}`, origin: 'escalate' }
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...readSpawnRecord(world, 12), model: 'default', effort: 'high', closeDispatched }))
  await runTicks(world, 3)
  expect(await readPromptContext($)).not.toContain('escalated')
  expect(herdrRuns(world, 'workspace close')).toEqual([])
  expect(readSpawnRecord(world, 12)).toMatchObject({ escalation: 'a design decision', model: 'default', effort: 'high', closeDispatched })
})

// contract: escalate_unit's retry of its unconfirmed close matches the workspace by the id its record names, so another listed workspace of the same issue is never closed
test('escalate_unit\'s retry never closes another listed workspace of the same issue', async ($, on) => {
  const { world, workspaces } = await spawnCheap($, on)
  const listed = workspaces.map(each => each.id)
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...readSpawnRecord(world, 12),
    closeDispatched: { since: '2026-01-01T00:00:00.000Z', handle: 'workspace:w-gone', origin: 'escalate' } }))
  await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })
  expect(herdrRuns(world, 'workspace close')).toEqual([])
  expect(workspaces.map(each => each.id)).toEqual(listed)
  expect(readSpawnRecord(world, 12)).not.toHaveProperty('closeDispatched')
})

// contract: an escalation whose resume start fails and whose cleanup close stays unconfirmed keeps the raised level recorded, keeps the cleanup's dispatched close, and names spawn as its retry
test('an escalation whose resume\'s cleanup close stays unconfirmed keeps the raised level and names spawn as its retry', async ($, on) => {
  const closes = { count: 0 }
  // why: herdr confirms the escalation's own close, then keeps listing the workspace the resume's cleanup asks it to close.
  const { world, agent } = await spawnCheap($, on, undefined, { failRun: argv => {
    if (!argv.join(' ').startsWith('herdr workspace close')) return undefined
    closes.count += 1
    return closes.count > 1 ? { exitCode: 0, stdout: '{}' } : undefined
  } })
  agent.isAbsent = true
  const answer: { text?: string; isError?: boolean } = {}
  const escalating = callModTool($, 'escalate_unit', { number: 12, reason: 'r' }).then(outcome => { Object.assign(answer, outcome) })
  await world.clock.advance(hostWaitMs + 300000)
  await stepClock(world, 40)
  await escalating
  expect(answer.isError).toBe(true)
  expect(answer.text).toContain('#12\'s escalation to the account\'s default model, effort high was recorded (coordinator request: r)')
  expect(answer.text).toContain('its cleanup close is unconfirmed since')
  expect(answer.text).toContain('spawn 12 retries it')
  expect(herdrRuns(world, 'workspace close')).toHaveLength(2)
  expect(readSpawnRecord(world, 12)).toMatchObject({ model: 'default', effort: 'high', closeDispatched: { since: expect.any(String), handle: expect.any(String), origin: 'spawn' } })
})

// contract: a kept escalation notice delivered at the tick on a unit whose dispatched close stands leaves that dispatched close unchanged
test('a kept escalation notice delivered at the tick leaves a standing dispatched close unchanged', async ($, on) => {
  const { world, workspaces } = await spawnCheap($, on)
  const closeDispatched = { since: '2026-01-01T00:00:00.000Z', handle: `workspace:${workspaces[0]?.id ?? ''}`, origin: 'escalate' }
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...readSpawnRecord(world, 12), closeDispatched, escalationUndelivered: 'kept notice' }))
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  await runTick(world)
  expect(readCoordinatorBox(world)).toContainEqual(expect.objectContaining({ kind: 'inform', author: 'mod', issue: 12, body: 'kept notice' }))
  expect(readSpawnRecord(world, 12)).toMatchObject({ closeDispatched, escalationFailure: 'kept notice' })
  expect(readSpawnRecord(world, 12)).not.toHaveProperty('escalationUndelivered')
})

// contract: an escalation whose new level cannot be recorded after its session was closed stops, says the session was closed, and that spawn N resumes it on its old level
test('an escalation whose level write fails after the close says the session was closed and that spawn keeps the old level', async ($, on) => {
  const fault = { isOn: false, renames: 0 }
  // why: after the close, the record's first rename clears its dispatched close and its second writes the level; only the level write fails.
  const { world } = await spawnCheap($, on, undefined, { renameFails: target => fault.isOn && target === `${records}/spawn/12.json` && ++fault.renames >= 2,
    failRun: argv => { if (argv.join(' ').startsWith('herdr workspace close')) fault.isOn = true; return undefined } })
  expect(await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).toEqual({ text: '[working-agreement-delegation] escalate_unit stopped: #12\'s session was closed for its escalation '
    + '(coordinator request: r), but its new level could not be recorded: rename failed. `spawn 12` resumes it on its old level; run escalate_unit for #12 again to raise it.', isError: true })
  expect(herdrRuns(world, 'workspace close')).toHaveLength(1)
})

// contract: an escalation whose resume fails after the level was written stops, says the level was recorded and the session closed, and names spawn N
test('an escalation whose resume fails after the level write says the level was recorded, the session closed, and to run spawn', async ($, on) => {
  const fault = { isOn: false }
  await spawnCheap($, on, undefined, listFailsAfterLevelWrite(fault))
  expect(await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).toEqual({ text: '[working-agreement-delegation] escalate_unit stopped: #12\'s escalation to the account\'s default model, '
    + 'effort high was recorded (coordinator request: r), but its session was closed: running units unknown: herdr workspace list: exit 1: workspace list failed; '
    + 'check with `herdr workspace list`; nothing started. `spawn 12` restarts it on the account\'s default model, effort high.', isError: true })
})

// contract: an escalation whose reopened session never acknowledges its resume message names the model its resume passed, unit_read, and that spawn N reuses the live session, which it then does
test('an escalation whose reopened session does not acknowledge says it runs and that spawn reuses it', async ($, on) => {
  const { world, agent } = await spawnCheap($, on)
  agent.isDeaf = true
  const escalating = callModTool($, 'escalate_unit', { number: 12, reason: 'r' })
  await world.clock.advance(300000)
  const text = (await escalating).text
  expect(text).toMatch(new RegExp('^\\[working-agreement-delegation\\] escalate_unit stopped: #12\'s escalation to the account\'s default model, effort high was recorded '
    + '\\(coordinator request: r\\), but its resume started a session with --model default, but the start did not finish: #12 did not acknowledge its resume message .* '
    + 'Check unit_read 12; `spawn 12` reuses the live session and does not restart it\\.$'))
  expect(text).not.toMatch(/Run `spawn 12` to resume it|acknowledg\w* within|waits for/)
  const starts = unitArgvs(world).length
  expect((await callModTool($, 'spawn', { number: 12 })).text).toContain('already runs')
  expect(unitArgvs(world)).toHaveLength(starts)
})

// contract: a resume whose host start failed while a session is then seen running names the model it attempted, that its start is unproven, and that spawn N reuses the live session
test('an escalation whose host start failed with a session seen running says its start is unproven and that spawn reuses it', async ($, on) => {
  const { world, agent } = await spawnCheap($, on)
  Object.assign(agent, { isSlow: true, isDeaf: true })
  const escalating = callModTool($, 'escalate_unit', { number: 12, reason: 'r' })
  await world.clock.advance(300000)
  const text = (await escalating).text
  expect(text).toContain('#12\'s escalation to the account\'s default model, effort high was recorded (coordinator request: r), but its resume attempted --model default; '
    + 'a session is seen running, but its start is unproven: ')
  expect(text).toContain('Check unit_read 12; `spawn 12` reuses the live session and does not restart it.')
  expect(text).not.toMatch(/Run `spawn 12` to resume it|acknowledg\w* within|waits for/)
  Object.assign(agent, { isSlow: false })
  const starts = unitArgvs(world).length
  expect((await callModTool($, 'spawn', { number: 12 })).text).toContain('already runs')
  expect(unitArgvs(world)).toHaveLength(starts)
})

// contract: a resume whose host start failed while whether a session runs cannot be read names the read and gives both conditional next steps
test('an escalation whose host start failed with its session unreadable gives the conditional next steps', async ($, on) => {
  const starts = { count: 0 }
  const { world, agent } = await spawnCheap($, on, undefined, { failRun: argv => {
    if (argv[0] === 'herdr' && argv[1] === 'agent' && argv[2] === 'start') starts.count += 1
    return starts.count > 1 && argv[0] === 'herdr' && argv[1] === 'workspace' && argv[2] === 'list' ? { exitCode: 1, stderr: 'herdr: server not running' } : undefined
  } })
  Object.assign(agent, { isSlow: true, isDeaf: true })
  const escalating = callModTool($, 'escalate_unit', { number: 12, reason: 'r' })
  await world.clock.advance(300000)
  const text = (await escalating).text
  expect(text).toContain('#12\'s escalation to the account\'s default model, effort high was recorded (coordinator request: r), but whether a session runs is unknown (')
  expect(text).toContain('Check unit_read 12: if none runs, `spawn 12` restarts it on the account\'s default model, effort high; '
    + 'if one runs, `spawn 12` reuses it and does not restart it.')
  expect(text).not.toMatch(/Run `spawn 12` to resume it|acknowledg\w* within|waits for/)
})

// contract: an escalation whose host start failed and whose session read then fails past the workspace listing names that workspace's pane list as the check
test('an escalation whose host start failed with its pane list unreadable names the workspace it found', async ($, on) => {
  const starts = { count: 0 }
  const { world, agent } = await spawnCheap($, on, undefined, { failRun: argv => {
    if (argv[0] === 'herdr' && argv[1] === 'agent' && argv[2] === 'start') starts.count += 1
    return starts.count > 1 && argv[0] === 'herdr' && argv[1] === 'pane' && argv[2] === 'list' ? { exitCode: 1, stderr: 'herdr: server not running' } : undefined
  } })
  Object.assign(agent, { isSlow: true, isDeaf: true })
  const escalating = callModTool($, 'escalate_unit', { number: 12, reason: 'r' })
  await world.clock.advance(300000)
  const text = (await escalating).text
  expect(text).toContain('whether a session runs is unknown (')
  expect(text).toMatch(/`herdr pane list --workspace w\d+`/)
})

// contract: a level written by an escalation that stops right after the write, before its resume starts anything, is passed by the next spawn
test('a spawn after an escalation stopped right after its level write passes the escalated level', async ($, on) => {
  const box: { world?: World } = {}
  const closed = { isOn: false, renames: 0 }
  const { world } = await spawnCheap($, on, undefined, { configModel: 'opus',
    failRun: argv => { if (argv.join(' ').startsWith('herdr workspace close')) closed.isOn = true; return undefined },
    // why: the process loses its lock right after the level write, the record's second rename after the close (its first clears the dispatched close), so its resume starts nothing, as one that ended there would.
    renameFails: target => {
      if (closed.isOn && target === `${records}/spawn/12.json` && ++closed.renames === 2) { closed.isOn = false; box.world?.hostLocks.kill(spawnLockFile, 'sid') }
      return false
    } })
  box.world = world
  expect((await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).isError).toBe(true)
  expect(unitArgvs(world)).toHaveLength(1)
  expect(readSpawnRecord(world, 12)).toMatchObject({ model: 'opus', effort: 'high' })
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect([flagValue(unitArgvs(world).at(-1), '--model'), flagValue(unitArgvs(world).at(-1), '--effort')]).toEqual(['opus', 'high'])
})

// contract: a unit spawned on the coordinator's model escalates to the coordinator's new model once it changes, at effort high, the escalation effort row's default
test('a unit pinned to the old default escalates to the new one with effort high', async ($, on) => {
  const config = { model: 'sonnet' }
  const workspaces: HerdrWorkspace[] = []
  const agent = createAgent()
  const world = createSpawnWorld(on, workspaces, { 12: {} }, { configModel: () => config.model }, repository(), agent)
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  agent.isWorking = false
  expect(readSpawnRecord(world, 12)).toMatchObject({ model: 'sonnet' })
  config.model = 'opus'
  const escalated = await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })
  expect(escalated).toEqual({ text: expect.stringContaining('#12 escalated: coordinator request: r. It resumed on model opus, effort high;'), isError: false })
  expect(herdrRuns(world, 'workspace close')).toHaveLength(1)
  const argv = unitArgvs(world)[1]
  expect([flagValue(argv, '--model'), flagValue(argv, '--effort')]).toEqual(['opus', 'high'])
  expect(readSpawnRecord(world, 12)).toMatchObject({ model: 'opus', effort: 'high' })
  expect((await callModTool($, 'plan')).text).toContain('model opus, effort high')
  expect(JSON.parse(world.files.get(scopeFile('sid')) ?? '{}')).toMatchObject({ target: { model: 'opus' } })
})

// contract: a unit whose recorded model is the target, at the target's effort high, is already raised: escalate_unit names its level and closes nothing, and the sweep leaves it
test('escalate_unit on a unit at the target answers already raised, and the sweep does not escalate it', async ($, on) => {
  const { world } = await spawnCheap($, on, { model: 'default', effort: 'high', reason: 'hard' })
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  expect(await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).toEqual({ text: '[working-agreement-delegation] escalate_unit refused: #12\'s recorded level (the account\'s '
    + 'default model, effort high (hard)) is already the escalation target, which every start of it passes, so it is not escalated', isError: true })
  await seedVerifies(world, ['fail', 'fail'])
  await runTick(world)
  expect(herdrRuns(world, 'workspace close')).toEqual([])
  expect(unitArgvs(world)).toHaveLength(1)
  expect(readCoordinatorBox(world)).toEqual([])
})

// contract: escalate_unit on an idle unit at the target model with no effort override resumes it with --effort high, records effort high, and the notice names that level
test('escalate_unit on a unit at the target model with no effort override resumes it at effort high', async ($, on) => {
  const world = await spawnUnpinned($, on)
  const escalated = await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })
  expect(escalated).toEqual({ text: expect.stringContaining('#12 escalated: coordinator request: r. It resumed on the account\'s default model, effort high'), isError: false })
  const argv = unitArgvs(world)[1]
  expect([flagValue(argv, '--model'), flagValue(argv, '--effort')]).toEqual(['default', 'high'])
  expect(argv).toContain('--resume')
  expect(readSpawnRecord(world, 12)).toMatchObject({ model: 'default', effort: 'high' })
})

// contract: a unit at the target model with no effort override and two red Verifies has its next Verify refused, and the coordinator's tick escalates it at effort high
test('a unit at the target model with no effort override is refused Verify after two reds, and the tick escalates it', async ($, on) => {
  const world = await spawnUnpinned($, on)
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  expect(await judgeUnitVerify(world)).toBe('refused: the account\'s default model, effort high')
  await runTick(world)
  expect(flagValue(unitArgvs(world)[1], '--effort')).toBe('high')
  expect(readSpawnRecord(world, 12)).toMatchObject({ model: 'default', effort: 'high' })
  expect(await judgeUnitVerify(world)).toBe('runs')
})

// contract: with the escalation effort row at max, the target carries effort max: a unit with no effort override escalates with --effort max, then is refused as already raised
test('with the escalation effort row at max, a unit with no effort override escalates to max, then is already raised', async ($, on) => {
  const world = await spawnUnpinned($, on, { escalationEffort: 'max' })
  expect((await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).isError).toBe(false)
  expect(JSON.parse(world.files.get(scopeFile('sid')) ?? '{}')).toMatchObject({ target: { model: 'default', effort: 'max' } })
  expect([flagValue(unitArgvs(world)[1], '--model'), flagValue(unitArgvs(world)[1], '--effort')]).toEqual(['default', 'max'])
  expect(readSpawnRecord(world, 12)).toMatchObject({ model: 'default', effort: 'max' })
  expect(await callModTool($, 'escalate_unit', { number: 12, reason: 'again' })).toEqual({ text: '[working-agreement-delegation] escalate_unit refused: #12\'s recorded level (the account\'s '
    + 'default model, effort max (escalated: coordinator request: r)) is already the escalation target, which every start of it passes, so it is not escalated', isError: true })
  expect(unitArgvs(world)).toHaveLength(2)
})

// contract: an escalation effort row holding a value the mod does not know makes the published target unknown, naming the value, and escalate_unit escalates nothing
test('an escalation effort row holding an unknown value makes the target unknown, and nothing is escalated', async ($, on) => {
  const world = await spawnUnpinned($, on, { escalationEffort: 'low' as never })
  expect((await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).isError).toBe(true)
  expect(JSON.parse(world.files.get(scopeFile('sid')) ?? '{}')).toMatchObject({ target: { unknown: expect.stringContaining('"low"') } })
  expect(herdrRuns(world, 'workspace close')).toEqual([])
  expect(unitArgvs(world)).toHaveLength(1)
})

// contract: a target that cannot be read stops escalate_unit naming the read and its publication of unknown, closing nothing and leaving the record, and the sweep says not escalated, never already raised
test('an unreadable target stops escalate_unit, names its publication of unknown, and the sweep tells the coordinator not escalated', async ($, on) => {
  const fault = { isOn: false }
  const { world } = await spawnCheap($, on, undefined, { configFails: () => fault.isOn })
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  const before = world.files.get(`${records}/spawn/12.json`)
  fault.isOn = true
  expect(await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).toEqual({ text: '[working-agreement-delegation] escalate_unit stopped: the escalation target could not be '
    + 'read (no implementation for config.list), so whether #12 is below the escalation target is unknown; nothing escalated; before that, escalate_unit '
    + `published the escalation target unknown (no implementation for config.list) in this coordinator's delegation scope ${scopeFile('sid')}`, isError: true })
  expect(herdrRuns(world, 'workspace close')).toEqual([])
  expect(world.files.get(`${records}/spawn/12.json`)).toBe(before)
  expect(JSON.parse(world.files.get(scopeFile('sid')) ?? '{}')).toMatchObject({ target: { unknown: 'no implementation for config.list' } })
  await seedVerifies(world, ['fail', 'fail'])
  await runTick(world)
  const bodies = readCoordinatorBox(world).map(mail => (mail as { body: string }).body)
  expect(bodies).toEqual([expect.stringContaining('#12 not escalated (two consecutive red Verifies): the escalation target could not be read (no implementation for config.list)')])
  expect(bodies.join('\n')).not.toContain('already')
  expect(unitArgvs(world)).toHaveLength(1)
})

// contract: a good stamp is replaced by unknown at the next tick once the target read fails, never kept, and the sweep says not escalated naming the read
test('a stamped target is replaced with unknown at the tick once its read fails', async ($, on) => {
  const fault = { isOn: false }
  const { world } = await spawnCheap($, on, undefined, { configModel: 'opus', configFails: () => fault.isOn })
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  await runTick(world)
  expect(JSON.parse(world.files.get(scopeFile('sid')) ?? '{}')).toMatchObject({ target: { model: 'opus' } })
  fault.isOn = true
  await seedVerifies(world, ['fail', 'fail'])
  await runTick(world)
  expect(JSON.parse(world.files.get(scopeFile('sid')) ?? '{}')).toMatchObject({ target: { unknown: 'no implementation for config.list' } })
  expect(readCoordinatorBox(world)).toEqual([expect.objectContaining({ body: expect.stringContaining('#12 not escalated (two consecutive red Verifies): the escalation target could not be read') })])
  expect(unitArgvs(world)).toHaveLength(1)
})

for (const [name, change, after, sweep] of [
  ['a model', (state: { model: string; fails: boolean }) => { state.model = 'sonnet' }, 'refused: model sonnet', 'escalates'],
  ['unknown', (state: { model: string; fails: boolean }) => { state.fails = true }, 'the escalation target could not be read (no implementation for config.list)', 'tells'],
] as const) {
  // contract: a judgement whose scope write fails escalates nothing and names the failed write, the scope keeps its old stamp, and the next tick's publication lands; the unit's Verify judges each persisted stamp as the coordinator does
  test(`escalate_unit whose publication of ${name} fails escalates nothing, the next tick publishes it, and the unit's Verify agrees at each step`, async ($, on) => {
    const state = { model: 'opus', fails: false }
    const scopeFault = { isOn: false }
    const { world, agent } = await spawnCheap($, on, { model: 'opus', effort: 'high', reason: 'hard' }, { configModel: () => state.model, configFails: () => state.fails,
      renameFails: target => scopeFault.isOn && target === scopeFile('sid') })
    await $.session.start({ cwd: root, surface: null, isInteractive: false })
    expect((await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).text).toContain('is already the escalation target')
    expect(await judgeUnitVerify(world)).toBe('runs')
    const stamped = world.files.get(scopeFile('sid'))
    expect(JSON.parse(stamped ?? '{}')).toMatchObject({ target: { model: 'opus' } })
    change(state)
    scopeFault.isOn = true
    expect(await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).toEqual({ text: '[working-agreement-delegation] escalate_unit refused: the escalation target could not be '
      + 'published in this coordinator\'s delegation scope (rename failed), so whether #12 is below the escalation target is unknown; nothing escalated', isError: true })
    expect(world.files.get(scopeFile('sid'))).toBe(stamped)
    expect(herdrRuns(world, 'workspace close')).toEqual([])
    // why: the scope still holds the old stamp, at which the unit is raised, so it awaits no escalation, as the coordinator escalates none.
    expect(await judgeUnitVerify(world)).toBe('runs')
    scopeFault.isOn = false
    // why: a working unit is never escalated, so this tick only publishes, and both sides judge the stamp it lands.
    agent.isWorking = true
    await runTick(world)
    expect(JSON.parse(world.files.get(scopeFile('sid')) ?? '{}')).toMatchObject({ target: state.fails ? { unknown: 'no implementation for config.list' } : { model: 'sonnet' } })
    expect(herdrRuns(world, 'workspace close')).toEqual([])
    expect(await judgeUnitVerify(world)).toContain(after)
    agent.isWorking = false
    await runTick(world)
    if (sweep === 'escalates') {
      expect(readSpawnRecord(world, 12)).toMatchObject({ model: 'sonnet', effort: 'high' })
      expect(await judgeUnitVerify(world)).toBe('runs')
    } else {
      // why: the seeded unit session also draws the stall check's notice, which this test does not judge.
      expect(readCoordinatorBox(world).map(mail => (mail as { body: string }).body).filter(body => body.includes('not escalated')))
        .toEqual([expect.stringContaining(`#12 not escalated (two consecutive red Verifies): ${after}`)])
      expect(herdrRuns(world, 'workspace close')).toEqual([])
    }
  })
}

// contract: an escalation's resume keeps the unit's mail address, and its resume inform is delivered there
test('an escalation keeps the unit\'s mail epoch, and its resume inform is addressed to that address', async ($, on) => {
  const { world } = await spawnCheap($, on)
  const epoch = readSpawnRecord(world, 12).mailEpoch
  expect((await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).isError).toBe(false)
  expect(readSpawnRecord(world, 12).mailEpoch).toBe(epoch)
  const inform = readBox(world, mailBox(12), 'cur').find(mail => mail.kind === 'inform')
  expect(inform?.to).toBe(`12_${String(epoch)}`)
})
