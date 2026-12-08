import { expect } from 'claude-code/testing'

import { coordinator, guarded, noFlow } from '../support/builders'
import { createTicket, readScope } from '../support/delegation'
import { callModTool, declareFlow, inside, readFlowStatus, readPromptContext, runFlowCommand, startSession, startSkill, takeDraft } from '../support/helpers'
import { createIssueGithub } from '../support/issue-github'
import { test } from '../support/kit'
import { buildScope, buildStat, coordinatorHost, createWorld, markSpawned, scopeFile, seedDelegation } from '../support/world'
import type { World } from '../support/world'
import { tickMs } from '../../hooks/core/timing'

/**
 * Takes the delegation start prompt the mod filled into the prompt box, as the user does by entering it.
 * @param world - The world.
 * @returns The prompt, or undefined when the box holds none.
 */
const takeDelegateStart = (world: Pick<World, 'box'>): string | undefined => world.box.text.startsWith('Start the delegated issues') ? takeDraft(world) : undefined

test('/flow delegate is refused outside a coordinator session and from a non-composer origin', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  expect((await runFlowCommand($, 'delegate #3')).text).toContain('needs a coordinator session')
  await runFlowCommand($, 'coordinate')
  expect((await runFlowCommand($, 'delegate #3', { kind: 'plugin', name: 'working-agreement' })).text).toContain("user's to run")
  expect((await runFlowCommand($, 'delegate triage soon')).text).toContain('Usage: /flow delegate')
  expect(readScope(world)).toBeUndefined()
})

test('/flow delegate parses the numbers first and records and appends the free text after them verbatim', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, ...guarded() })
  const { clock } = world
  await startSession($)
  const reply = (await runFlowCommand($, 'delegate #5 3 keep #4 for later:\n  tests first')).text ?? ''
  expect(reply).toContain('Delegating #3 #5')
  await clock.settle()
  expect(readScope(world)).toEqual({ v: 1, sessionId: 'sid', issues: [3, 5], coversCreated: false, instructions: ['keep #4 for later:\n  tests first'], target: { model: 'default' }, host: coordinatorHost })
  const prompts = [takeDelegateStart(world)]
  expect({ isReady: reply.includes('in the prompt box, ready for Enter'), submitted: world.prompts }).toEqual({ isReady: true, submitted: [] })
  expect(prompts[0]).toStartWith('Start the delegated issues #5 #3 with mcp__working-agreement__spawn, in blocked-by order')
  expect(prompts[0]).toContain('## Delegated decision')
  expect(prompts[0]).toEndWith("\n\nUser's instructions:\nkeep #4 for later:\n  tests first")
  const entered = await $.prompt.submit({ text: prompts[0] ?? '', wait: false, origin: { kind: 'composer' } })
  expect((entered.context ?? []).join('\n')).toContain('This session is the coordinator')
})

// contract: /flow delegate fills the box with a byte-identical fixed prompt for the same input, and submits none
test('/flow delegate fills the box with a byte-identical fixed prompt for the same input, with no instructions heading without text', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, ...guarded() })
  await startSession($)
  await runFlowCommand($, 'delegate #3')
  const prompts = [takeDelegateStart(world)]
  await runFlowCommand($, 'delegate #3')
  prompts.push(takeDelegateStart(world))
  await world.clock.advance(2 * tickMs)
  await world.clock.settle()
  expect({ isEach: prompts.every(Boolean), submitted: world.prompts }).toEqual({ isEach: true, submitted: [] })
  expect(prompts[0]).toBe(prompts[1] ?? '')
  expect(prompts[0]).not.toContain("User's instructions:")
})

test('/flow delegate fills the box with its start prompt when the issue reads after it are slow', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, ...guarded(),
    ghDelayMs: args => args.some(arg => arg.includes('issue(number:')) ? 1000 : 0 })
  await startSession($)
  const delegating = runFlowCommand($, 'delegate #3')
  await world.clock.advance(1000)
  expect((await delegating).text).toContain('Delegating #3')
  await world.clock.settle()
  expect({ isStart: Boolean(takeDelegateStart(world)), submitted: world.prompts }).toEqual({ isStart: true, submitted: [] })
})

test('/flow delegate stop and a refused /flow delegate submit no prompt', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  const { clock, prompts } = world
  await startSession($)
  await runFlowCommand($, 'delegate #3')
  await runFlowCommand($, 'coordinate')
  await clock.settle()
  prompts.length = 0
  takeDraft(world)
  const filled = world.fills.length
  await runFlowCommand($, 'delegate triage')
  await runFlowCommand($, 'delegate stop')
  await clock.settle()
  expect({ prompts, box: world.box.text, fills: world.fills.slice(filled) }).toEqual({ prompts: [], box: '', fills: [] })
})

// contract: a delegate start entered after /flow delegate stop is judged at entry: the spawn it asks for is refused by the scope check
test('a delegate start entered after /flow delegate stop gets its spawn refused by the scope check', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, ...guarded() })
  await startSession($)
  await runFlowCommand($, 'delegate #3')
  const start = takeDelegateStart(world) ?? ''
  await runFlowCommand($, 'delegate stop')
  await $.prompt.submit({ text: start, wait: false, origin: { kind: 'composer' } })
  // why: the harness makes no model call, so the spawn the prompt asks for is called as the agent would.
  const spawn = await callModTool($, 'spawn', { number: 3 })
  expect({ isError: spawn.isError, text: spawn.text }).toEqual({ isError: true, text: expect.stringContaining("this coordinator delegates nothing; starting its unit is the user's") })
})

test('/flow delegate records the named issues and the coordinator\'s herdr pane, and the coordinator shows them on every surface', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, herdrEnv: inside, ...guarded() })
  expect((await runFlowCommand($, 'delegate #5 3')).text).toContain('Delegating #3 #5 until /flow delegate stop')
  expect((await runFlowCommand($, 'delegate #4')).text).toContain('Delegating #3 #4 #5')
  expect(readScope(world)).toEqual({ v: 1, sessionId: 'sid', issues: [3, 4, 5], coversCreated: false, paneId: 'pane id', target: { model: 'default' }, host: coordinatorHost })
  expect(world.views.at(-1)?.meta).toContainEqual({ kind: 'delegating', key: 'Delegating', value: '#3–#5', severity: 'info' })
  expect(world.herdrCalls.at(-1)?.argv).toContain('flow_unit=Coordinator · delegating')
  expect(await readFlowStatus($)).toContain('#3 #4 #5')
})

test('/flow delegate without numbers adds each issue the coordinator creates', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, gh: createIssueGithub().gh })
  expect((await runFlowCommand($, 'delegate')).text).toContain('Delegating issues it creates · no signed-commit ruleset')
  expect(await createTicket($)).toContain('#101 is delegated')
  // why: the scope keeps the push guard's answer when a created issue widens it.
  expect(readScope(world)).toEqual({ v: 1, sessionId: 'sid', issues: [101], coversCreated: true, isPushUnguarded: true, target: { model: 'default' }, host: coordinatorHost })
})

test('/flow delegate with numbers only leaves a created issue undelegated', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, gh: createIssueGithub().gh, ...guarded() })
  await runFlowCommand($, 'delegate #3')
  expect(await createTicket($)).not.toContain('delegated')
  expect(readScope(world)).toEqual({ v: 1, sessionId: 'sid', issues: [3], coversCreated: false, target: { model: 'default' }, host: coordinatorHost })
})

test('/flow delegate stop revokes the scope', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, herdrEnv: inside })
  await runFlowCommand($, 'delegate #3')
  expect((await runFlowCommand($, 'delegate stop')).text).toContain('Delegation stopped')
  expect(readScope(world)).toBeUndefined()
  expect(world.herdrCalls.at(-1)?.argv).toContain('flow_unit=Coordinator')
  expect((await runFlowCommand($, 'delegate stop')).text).toContain('No delegation to stop')
})

for (const [name, scope, isDelegated] of [
  ['a delegated unit shows', { v: 1, sessionId: 'coord', issues: [3, 7], coversCreated: false, host: coordinatorHost }, true],
  ['a unit outside the scope does not show', { v: 1, sessionId: 'coord', issues: [7], coversCreated: true }, false],
  ['a unit with no scope does not show', undefined, false],
  ['a unit with a malformed scope does not show', { v: 1, sessionId: 'other', issues: [3], coversCreated: false }, false],
] as const) {
  test(`${name} the delegation in the pane, the sidebar and /flow status`, async ($, on) => {
    const world = createWorld(on, { branch: 'feat' }, { session: noFlow, herdrEnv: inside })
    if (scope) world.files.set(scopeFile('coord'), JSON.stringify(scope))
    markSpawned(world, [1, 3, 7])
    await declareFlow($, 'fix', [3])
    const status = await readFlowStatus($)
    const row = { kind: 'delegation', key: 'Delegation', value: 'on', severity: 'info' }
    if (isDelegated) expect(world.views.at(-1)?.meta).toContainEqual(row)
    else expect(world.views.at(-1)?.meta).not.toContainEqual(row)
    expect(world.herdrCalls.at(-1)?.argv.some(arg => arg.startsWith('flow_unit=') && arg.endsWith(' · delegated'))).toBe(isDelegated)
    expect(status?.includes('\nDelegation  on')).toBe(isDelegated)
  })
}

for (const [name, host, stat, fact] of [
  ['its process ended', coordinatorHost, undefined, 'coordinator session gone'],
  ['its pid was reused by another process', coordinatorHost, buildStat(coordinatorHost.pid, '9999'), 'coordinator session gone'],
  ['the scope names no process', null, undefined, 'unreadable · the process of coordinator-coord is unreadable: '],
  ['its process ran on another boot', { ...coordinatorHost, bootId: 'earlier' }, undefined, 'unreadable · the process of coordinator-coord is unreadable: '],
] as const) {
  // contract: a covering scope whose coordinator is gone shows it gone; one whose liveness is unknown leaves the delegation unreadable, shown on the row, never hidden; neither delegates
  test(`a unit whose coordinator cannot be seen running because ${name} shows it and is not delegated`, async ($, on) => {
    const world = createWorld(on, { branch: 'feat' }, { session: noFlow, herdrEnv: inside })
    seedDelegation(world, 'coord', [3], { spawned: [1, 3, 7], host })
    if (stat) world.files.set(`/proc/${coordinatorHost.pid}/stat`, stat)
    else world.files.delete(`/proc/${coordinatorHost.pid}/stat`)
    await declareFlow($, 'small-feature', [3])
    await startSkill($, 'to-spec')
    expect(world.sessions.get('sid')?.units[0]?.delegated).toBeUndefined()
    expect(world.views.at(-1)?.meta).toContainEqual({ kind: 'delegation-unsure', key: 'Delegation', value: expect.stringContaining(fact), severity: 'warn' })
    expect(await readFlowStatus($)).toContain(fact)
    expect(world.herdrCalls.at(-1)?.argv.some(arg => arg.startsWith('flow_unit=') && arg.endsWith(' · delegated'))).toBe(false)
    expect(await readPromptContext($)).not.toContain('This unit is delegated')
    if (!fact.startsWith('unreadable')) expect(fact.length).toBeLessThanOrEqual(39)
  })
}

test('/flow delegate records the coordinator\'s process, which keeps its units delegated', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, ...guarded() })
  world.files.set('/proc/self/stat', buildStat(321, '4500'))
  await runFlowCommand($, 'delegate #3')
  expect(readScope(world)).toEqual({ v: 1, sessionId: 'sid', issues: [3], coversCreated: false, host: { pidns: 'pid:[1]', pid: 321, pidStart: '4500', bootId: 'boot' }, target: { model: 'default' } })
})

test('/flow delegate stop typed in another session ends an orphaned scope and keeps a running one', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  world.files.set(scopeFile('gone'), buildScope('gone', [3], { ...coordinatorHost, pid: 404 }))
  world.files.set(scopeFile('live'), buildScope('live', [9]))
  await declareFlow($, 'small-feature', [3])
  const reply = (await runFlowCommand($, 'delegate stop')).text
  expect(reply).toContain('Orphaned delegation of coordinator gone stopped\n  Scope        #3 → yours again')
  expect(world.files.has(scopeFile('gone'))).toBe(false)
  expect(world.files.has(scopeFile('live'))).toBe(true)
  expect((await runFlowCommand($, 'delegate stop')).text).toContain('every other coordinator still runs')
  expect(world.files.has(scopeFile('live'))).toBe(true)
})

// contract: suggest_delegate called inside a model turn with an empty box leaves exactly the /flow delegate command in the box, says so, and delegates nothing
test('saying "I delegate" fills the box with /flow delegate and delegates nothing by itself', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator })
  expect(await readPromptContext($)).toContain('suggest_delegate')
  await $.turn.start({ text: 'I delegate #3 and #5', turnId: 't' })
  const result = await $.tool.call({ tool: 'mcp__working-agreement__suggest_delegate', issues: [3, 5] } as never)
  expect(String(result.result)).toContain('/flow delegate #3 #5 is in the prompt box, ready for Enter')
  expect(world.box.text).toBe('/flow delegate #3 #5')
  expect(readScope(world)).toBeUndefined()
})

for (const [name, options, said] of [
  ['a kept draft', { draft: 'mine' }, "The user's draft in the prompt box was kept, so the command was not put there"],
  ['a differing box', { fillAnswer: () => ({ kind: 'type', text: 'mine ' } as const) }, 'The prompt box differs from the start prompt; check it before Enter'],
  ['a refusal', { fillAnswer: () => ({ kind: 'refuse' } as const) }, 'The prompt box took nothing: a plugin hook kept it out, with no cause given'],
] as const) {
  // contract: suggest_delegate on a kept draft, a differing box or a refusal names it, or the cause, and tells the agent the command for the user to type
  test(`suggest_delegate on ${name} says so and tells the agent the command to type`, async ($, on) => {
    createWorld(on, { branch: 'feat' }, { session: coordinator, ...options })
    await $.turn.start({ text: 'I delegate #3', turnId: 't' })
    const result = await $.tool.call({ tool: 'mcp__working-agreement__suggest_delegate', issues: [3] } as never)
    expect(String(result.result)).toContain(`${said} — tell the user to type /flow delegate #3`)
  })
}

// contract: /flow delegate with a draft in the box leaves the draft byte for byte, fills nothing, and says the draft was kept, carrying the start prompt
test('/flow delegate keeps the user\'s draft and carries its start prompt in the reply', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, ...guarded(), draft: 'mine' })
  await startSession($)
  const reply = (await runFlowCommand($, 'delegate #3')).text ?? ''
  expect({ box: world.box.text, fills: world.fills, isKept: reply.includes('Your draft in the prompt box was kept, so the start prompt was not put there; to start, send:\nStart the delegated issues #3') })
    .toEqual({ box: 'mine', fills: [], isKept: true })
})

// contract: a /flow delegate whose start the box refuses still delegates, and the reply names the cause and carries the start prompt
test('a /flow delegate whose start the box refuses still delegates, naming the cause and carrying the prompt', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, ...guarded(), fillAnswer: () => ({ kind: 'refuse' }) })
  await startSession($)
  const reply = (await runFlowCommand($, 'delegate #3')).text ?? ''
  expect({ issues: (readScope(world) as { issues?: number[] } | undefined)?.issues, isNamed: reply.includes('The prompt box took no start prompt: a plugin hook kept it out, with no cause given; to start, send:\nStart the delegated issues #3') })
    .toEqual({ issues: [3], isNamed: true })
})

test('suggest_delegate outside a coordinator session suggests nothing', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  const result = await $.tool.call({ tool: 'mcp__working-agreement__suggest_delegate' } as never)
  expect(result.isError).toBe(true)
  expect({ box: world.box.text, fills: world.fills }).toEqual({ box: '', fills: [] })
})
