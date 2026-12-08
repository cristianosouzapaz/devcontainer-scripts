import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { coordinator, diagnosed, diagnosisComment, noFlow } from '../support/builders'
import { test } from '../support/kit'
import { advanceTicks, readFlowStatus, startSession, startSkill } from '../support/helpers'
import { createModuleHarness, newProcess, reloadModule } from '../support/reload'
import { createWorld, markSpawned, records, seedDelegation } from '../support/world'
import type { Options, World } from '../support/world'
import { handoffTurnText } from '../support/world'

/** What the fake herdr answers a call with: its standard output, or a failure. */
type Answer = string | { exitCode: number; stderr: string }

/** The fake herdr's answers to the repair's two calls, which a test may change while the world runs. */
interface Herdr { get: () => Answer; rename: () => Answer }

/** A unit session's world and its herdr. */
interface Unit { world: World; herdr: Herdr; options: Options }

/** The unit session's own pane. */
const ownPane = 'w1:p1'

/** The unit's spawn record. */
const spawnFile = `${records}/spawn/1.json`

/** The words of the naming fault. */
const faultWords = 'herdr agent name could not be restored'

/** A herdr failure. */
const failure = { exitCode: 1, stderr: JSON.stringify({ error: { code: 'server_error', message: 'herdr is down' } }) }

/** The mod's own mail-wake monitor as the engine lists it in a Stop's background tasks. */
const modMonitor = { id: 'bpoccfvvm', type: 'monitor', status: 'running', description: 'working-agreement mail wake', command: 'perl "/root/.claude/skills/working-agreement"/scripts/coordinator-monitor.pl' }

/**
 * Builds herdr's `agent get` answer for the own pane.
 * @param fields - The agent's fields beside its pane, which replace the defaults.
 * @param session - The Claude session herdr binds the agent to.
 * @returns The answer.
 */
const agentInfo = (fields: Record<string, unknown> = {}, session = 'sid'): string =>
  JSON.stringify({ result: { type: 'agent_info', agent: { pane_id: ownPane, agent_status: 'idle', agent_session: { value: session }, ...fields } } })

/**
 * Builds a delegated unit of issue 1 at Diagnose of a Fix, its session `sid` in herdr pane `w1:p1`; a `/clear` moves it to the chats given.
 * @param on - The test's hook registration.
 * @param herdr - The repair calls' answers; an unnamed agent of this session and a successful rename by default.
 * @param changes - World options added to the unit's.
 * @param ids - The chat id each `/clear` moves to.
 * @returns The unit.
 */
function arrangeUnit(on: Parameters<typeof createWorld>[0], herdr: Partial<Herdr> = {}, changes: Options = {}, ids: string[] = ['next']): Unit {
  const queue = [...ids]
  const answers: Herdr = { get: () => agentInfo(), rename: () => '{}', ...herdr }
  // why: this probe precedes the world, whose command handler ends the chain.
  on('command.run', { command: 'clear' }, (_$, event, next) => { world.chat.id = queue.shift() ?? world.chat.id; return next(event) })
  const options: Options = Object.assign({
    session: { flow: 'fix' }, unit: { skills: ['diagnosing-bugs'], ...diagnosed }, issueLabels: { 1: ['ready-for-agent'] }, comments: { 1: [diagnosisComment] },
    herdrEnv: { HERDR_ENV: '1', HERDR_PANE_ID: ownPane },
    herdrReply: (args: string[]) => args[0] === 'agent' && args[1] === 'get' ? answers.get() : args[0] === 'agent' && args[1] === 'rename' ? answers.rename()
      : args[0] === 'workspace' && args[1] === 'list' ? JSON.stringify({ result: { workspaces: [] } }) : '',
  }, changes)
  const world = createWorld(on, { branch: 'fix/1-bug' }, options)
  seedDelegation(world, 'coord', [1])
  return { world, herdr: answers, options }
}

/**
 * Lists the repair's herdr calls, `get <pane>` or `rename <pane> <name>`.
 * @param world - The world.
 * @returns The calls.
 */
const repairCalls = (world: World): string[] =>
  world.herdrCalls.filter(call => call.argv[1] === 'agent' && ['get', 'rename'].includes(call.argv[2] ?? '')).map(call => call.argv.slice(2).join(' '))

/**
 * Lists the renames herdr was asked for.
 * @param world - The world.
 * @returns Each rename's pane and name.
 */
const renames = (world: World): string[] => repairCalls(world).filter(call => call.startsWith('rename '))

/**
 * Reads the naming fault `/flow status` shows.
 * @param $ - The engine.
 * @returns The row, or '' when none shows.
 */
const nameRow = async ($: Engine): Promise<string> => (await readFlowStatus($) ?? '').split('\n').find(line => line.includes(faultWords)) ?? ''

/**
 * Counts the naming fault rows the latest pane view holds.
 * @param world - The world.
 * @returns The count.
 */
const paneFaults = (world: World): number => (JSON.stringify(world.views.at(-1) ?? null).match(new RegExp(faultWords, 'g')) ?? []).length

/**
 * Runs one main-agent turn that ends with an answer after a Stop listing only the mod's monitor.
 * @param $ - The engine.
 * @param world - The world.
 * @param turnId - The turn.
 */
async function turn($: Engine, world: World, turnId: string): Promise<void> {
  await $.turn.start({ text: 'work', turnId })
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [modMonitor], session_crons: [] } as never)
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId })
  await world.clock.settle()
}

/**
 * Runs the /handoff turn the engine starts once the handoff skill expands: it writes the document and ends.
 * @param $ - The engine.
 * @param world - The world.
 */
async function handoffTurn($: Engine, world: World): Promise<void> {
  await startSkill($, 'handoff')
  await $.turn.start({ text: handoffTurnText(world), turnId: 'h' })
  await $.tool.call({ tool: 'Write', file_path: '/tmp/handoff.md', content: 'Continue.' })
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [modMonitor], session_crons: [] } as never)
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 'h' })
  await world.clock.settle()
}

/**
 * Builds a long unit whose turn end hands it off by itself.
 * @param on - The test's hook registration.
 * @param herdr - The repair calls' answers.
 * @param changes - World options added to the unit's.
 * @returns The unit.
 */
const arrangeLongUnit = (on: Parameters<typeof createWorld>[0], herdr: Partial<Herdr> = {}, changes: Options = {}): Unit =>
  arrangeUnit(on, herdr, { contextUsage: () => ({ window: 1000000, tokens: 160000 }), ...changes })

for (const [name, fields] of [['no name key', {}], ['a null name', { name: null }], ['another name', { name: 'issue-7' }], ['a name the user set by hand', { name: 'my unit' }]] as const) {
  // contract: a unit session whose agent get answers no name, null, another name or a hand-set one, with this session's identity, gets agent rename <own pane> issue-<n> at its next tick
  test(`a unit session whose agent has ${name} is renamed at its next tick`, async ($, on) => {
    const { world } = arrangeUnit(on, { get: () => agentInfo(fields) })
    await startSession($)
    await advanceTicks(world, 1)
    expect(repairCalls(world)).toEqual([`get ${ownPane}`, `rename ${ownPane} issue-1`])
  })
}

// contract: a unit session already named issue-<n> gets no agent rename, whatever session herdr binds the agent to
test('a unit session already named for its unit is not renamed, whatever its identity', async ($, on) => {
  const { world } = arrangeUnit(on, { get: () => agentInfo({ name: 'issue-1' }, 'someone-else') })
  await startSession($)
  await advanceTicks(world, 2)
  expect(renames(world)).toEqual([])
  expect(await nameRow($)).toBe('')
})

for (const [name, answer] of [['herdr fails', failure], ['no result.agent', '{"result":{}}'], ['a name that is a number', agentInfo({ name: 5 })], ['no JSON', 'oops']] as const) {
  // contract: an unreadable or malformed agent get gets no rename, and the next tick retries and renames
  test(`an agent get with ${name} renames nothing, and the next tick retries`, async ($, on) => {
    const unit = arrangeUnit(on, { get: () => answer })
    await startSession($)
    await advanceTicks(unit.world, 1)
    expect(renames(unit.world)).toEqual([])
    unit.herdr.get = () => agentInfo()
    await advanceTicks(unit.world, 1)
    expect(renames(unit.world)).toEqual([`rename ${ownPane} issue-1`])
  })
}

// contract: a failed agent rename is retried at the next tick, which names the agent
test('a failed rename is retried at the next tick', async ($, on) => {
  const unit = arrangeUnit(on, { rename: () => failure })
  await startSession($)
  await advanceTicks(unit.world, 1)
  unit.herdr.rename = () => '{}'
  await advanceTicks(unit.world, 1)
  expect(renames(unit.world)).toEqual([`rename ${ownPane} issue-1`, `rename ${ownPane} issue-1`])
})

// group: The repair in an automatic handoff
// contract: a real automatic handoff renames the new session's pane in its own call right after the rebind, before any tick
test('an automatic handoff renames the new session\'s pane right after the rebind', async ($, on) => {
  const { world } = arrangeLongUnit(on, { get: () => agentInfo({}, 'next') })
  await turn($, world, 'w')
  await handoffTurn($, world)
  expect((JSON.parse(world.files.get(spawnFile) ?? '{}') as { sessionId?: string }).sessionId).toBe('next')
  expect(repairCalls(world)).toEqual([`get ${ownPane}`, `rename ${ownPane} issue-1`])
})

// contract: when herdr still binds the pane to the old session at the handoff's call there is no rename then, and the next tick renames
test('a handoff whose herdr identity lags renames nothing, and the next tick renames', async ($, on) => {
  const unit = arrangeLongUnit(on, { get: () => agentInfo({}, 'sid') })
  await startSession($)
  await turn($, unit.world, 'w')
  await handoffTurn($, unit.world)
  expect(renames(unit.world)).toEqual([])
  unit.herdr.get = () => agentInfo({}, 'next')
  await advanceTicks(unit.world, 1)
  expect(renames(unit.world)).toEqual([`rename ${ownPane} issue-1`])
})

// contract: the handoff's call and a tick never run the repair at the same time: a tick while the handoff's agent get is in flight makes no repair call
test('a tick during the handoff\'s repair runs no second repair', async ($, on) => {
  const active = { now: 0, most: 0 }
  const isRepair = (args: string[]): boolean => args[0] === 'agent' && ['get', 'rename'].includes(args[1] ?? '')
  const unit = arrangeLongUnit(on, {}, {
    herdrDelayMs: args => {
      if (isRepair(args)) { active.now += 1; active.most = Math.max(active.most, active.now) }
      return args[0] === 'agent' && args[1] === 'get' ? 4000 : 0
    },
  })
  const answer = unit.options.herdrReply
  unit.options.herdrReply = args => {
    if (isRepair(args)) active.now -= 1
    return answer?.(args) ?? ''
  }
  unit.herdr.get = () => agentInfo({}, 'next')
  await startSession($)
  await turn($, unit.world, 'w')
  // why: the handoff's agent get starts just before a tick and stays inside herdr's own 5 s deadline, so the tick lands while it is in flight.
  await unit.world.clock.advance(58000)
  const handing = handoffTurn($, unit.world)
  await unit.world.clock.settle()
  await unit.world.clock.advance(61000)
  await unit.world.clock.advance(61000)
  await handing
  expect(active.most).toBe(1)
  expect(repairCalls(unit.world).slice(0, 2)).toEqual([`get ${ownPane}`, `rename ${ownPane} issue-1`])
})

// group: The naming fault
// contract: after 3 consecutive failed tick attempts exactly one naming fault shows through /flow status and the pane, and the success that follows clears it
test('three failed ticks in a row show one naming fault, and a success clears it', async ($, on) => {
  const unit = arrangeUnit(on, { get: () => failure })
  await startSession($)
  await advanceTicks(unit.world, 2)
  expect(await nameRow($)).toBe('')
  await advanceTicks(unit.world, 1)
  expect(await nameRow($)).toContain('herdr agent name could not be restored')
  expect(paneFaults(unit.world)).toBe(1)
  await advanceTicks(unit.world, 1)
  expect((await readFlowStatus($) ?? '').split('\n').filter(line => line.includes(faultWords))).toHaveLength(1)
  unit.herdr.get = () => agentInfo()
  await advanceTicks(unit.world, 1)
  expect(await nameRow($)).toBe('')
  expect(paneFaults(unit.world)).toBe(0)
})

// contract: a persistent identity mismatch with a wrong name raises the naming fault after 3 ticks, with no rename
test('a persistent identity mismatch raises the naming fault after three ticks', async ($, on) => {
  const { world } = arrangeUnit(on, { get: () => agentInfo({ name: 'other' }, 'someone-else') })
  await startSession($)
  await advanceTicks(world, 3)
  expect(await nameRow($)).toContain('not this session sid')
  expect(renames(world)).toEqual([])
})

// contract: a persistently unreadable spawn record raises the naming fault after 3 ticks, with no herdr repair call
test('a persistently unreadable spawn record raises the naming fault', async ($, on) => {
  const { world } = arrangeUnit(on, {}, { failRead: path => path === spawnFile })
  await startSession($)
  await advanceTicks(world, 3)
  expect(await nameRow($)).toContain('herdr agent name could not be restored')
  expect(repairCalls(world)).toEqual([])
})

// contract: more than one spawn record naming the session counts as a failure, and three such ticks raise the fault
test('two spawn records naming the session raise the naming fault', async ($, on) => {
  const { world } = arrangeUnit(on, {}, { session: { flow: 'fix', issues: [1, 2] } })
  seedDelegation(world, 'coord', [1, 2])
  await startSession($)
  await advanceTicks(world, 3)
  expect(await nameRow($)).toContain('#1, #2 all name this session')
  expect(repairCalls(world)).toEqual([])
})

// contract: failures of the handoff's call do not count toward the fault: two failed ticks after a failed handoff call show none
test('a failed handoff call counts toward no fault', async ($, on) => {
  const { world } = arrangeLongUnit(on, { get: () => failure })
  await startSession($)
  await turn($, world, 'w')
  await handoffTurn($, world)
  expect(repairCalls(world)).toEqual([`get ${ownPane}`])
  await advanceTicks(world, 2)
  expect(await nameRow($)).toBe('')
  await advanceTicks(world, 1)
  expect(await nameRow($)).toContain('herdr agent name could not be restored')
})

// contract: a session whose spawn record stops naming it clears its fault at its next tick, with no herdr repair call
test('a session its spawn record stops naming clears its fault at the next tick', async ($, on) => {
  const { world } = arrangeUnit(on, { get: () => failure })
  await startSession($)
  await advanceTicks(world, 3)
  expect(await nameRow($)).not.toBe('')
  const calls = repairCalls(world).length
  markSpawned(world, [1], 'another')
  await advanceTicks(world, 1)
  expect(await nameRow($)).toBe('')
  expect(repairCalls(world)).toHaveLength(calls)
})

// contract: a reload resets the count and the fault: after it, the fault needs 3 new consecutive failures
test('a reload resets the failure count and the fault', async (_$, on) => {
  const { world } = arrangeUnit(on, { get: () => failure })
  const harness = createModuleHarness(world)
  await newProcess(harness)
  await harness.tick()
  await harness.tick()
  await harness.tick()
  expect(paneFaults(world)).toBe(1)
  await reloadModule(harness)
  await harness.tick()
  await harness.tick()
  expect(paneFaults(world)).toBe(0)
  await harness.tick()
  expect(paneFaults(world)).toBe(1)
})

// contract: no repair outcome sends mail or changes a unit record or the session's state
test('the repair sends no mail and changes no unit record or state', async ($, on) => {
  const unit = arrangeUnit(on, { get: () => failure })
  await startSession($)
  await advanceTicks(unit.world, 1)
  const files = (): string[] => [...unit.world.files.keys()].filter(path => path.includes('/mail/') || path.includes('/spawn/') || path.includes('/units/')).sort()
  const before = { files: files(), spawn: unit.world.files.get(spawnFile), session: JSON.stringify(unit.world.sessions.get('sid')?.unit) }
  await advanceTicks(unit.world, 3)
  unit.herdr.get = () => agentInfo()
  await advanceTicks(unit.world, 1)
  expect(renames(unit.world)).toHaveLength(1)
  expect({ files: files(), spawn: unit.world.files.get(spawnFile), session: JSON.stringify(unit.world.sessions.get('sid')?.unit) }).toEqual(before)
  expect(unit.world.sends).toEqual([])
})

for (const [name, changes, spawned] of [
  ['a coordinator session', { session: coordinator }, 'sid'], ['a session with no flow', { session: noFlow }, 'sid'],
  ['a session whose spawn record names another session', {}, 'another'], ['a session with no HERDR_PANE_ID', { herdrEnv: { HERDR_ENV: '1' } }, 'sid'],
] as const) {
  // contract: a coordinator, a session with no flow, a session whose spawn record names another session and one with no HERDR_PANE_ID make no repair call and show no fault
  test(`${name} makes no repair call`, async ($, on) => {
    const { world } = arrangeUnit(on, { get: () => failure }, changes)
    markSpawned(world, [1], spawned)
    await startSession($)
    await advanceTicks(world, 3)
    expect(repairCalls(world)).toEqual([])
    expect(await nameRow($)).toBe('')
  })
}

// contract: every repair call targets the session's own HERDR_PANE_ID, even when herdr lists other agent panes in the same workspace
test('every repair call targets only the session\'s own pane', async ($, on) => {
  const { world } = arrangeUnit(on, {}, {
    herdrReply: args => args[0] === 'agent' && args[1] === 'get' ? agentInfo() : args[0] === 'pane' && args[1] === 'list'
      ? JSON.stringify({ result: { panes: ['w1:p2', 'w1:p3', ownPane].map(pane_id => ({ pane_id, workspace_id: 'w1', agent: 'claude' })) } })
      : args[0] === 'agent' && args[1] === 'list' ? JSON.stringify({ result: { agents: [{ pane_id: 'w1:p2', name: 'issue-1' }] } })
        : args[0] === 'workspace' && args[1] === 'list' ? JSON.stringify({ result: { workspaces: [{ workspace_id: 'w1', label: 'wa-spawn:1' }] } }) : '',
  })
  await startSession($)
  await advanceTicks(world, 2)
  expect(repairCalls(world).length).toBeGreaterThan(0)
  expect(repairCalls(world).every(call => call.split(' ')[1] === ownPane)).toBe(true)
})
