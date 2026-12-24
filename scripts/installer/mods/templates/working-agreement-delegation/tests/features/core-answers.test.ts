import { expect } from 'claude-code/testing'
import type { HookFailure, Next } from 'claude-code'

import { noticeHandoff } from '../../hooks/core/coordinator-notice'
import { registerDelegationTool } from '../../hooks/core/delegation-tools'
import type { EnginePort } from '../../hooks/core/engine-port'
import { recordTurnStart } from '../../hooks/core/stop-record'
import { registerDelegationSurface } from '../../hooks/delegation-catalog'
import { ponytailUserRoute } from '../../hooks/domain/messages'
import { denyCoordinatorCall } from '../../hooks/handlers/coordinator'
import { answerLayerDropped, handleLayerPrompt } from '../../hooks/handlers/delegation'
import { handleLayerFlowCommand } from '../../hooks/handlers/delegation-flow'
import { handleLayerStop } from '../../hooks/handlers/mail'
import { coordinator, noFlow } from '../support/builders'
import { coreFault, deniedBeat, failCore, withheldCore } from '../support/core-fault'
import { arrange, coordinatorBox, deliverStep, unitBox } from '../support/delegated-step'
import { advanceTicks, callModTool, declareFlow, enterOwnPrompt, inside, nameModTool, readFlowReport, readPromptContext, readStatusRow, runFlowCommand, startSession } from '../support/helpers'
import { test } from '../support/kit'
import { readBox } from '../support/mail'
import { coreOnly } from '../support/reload'
import { coordinatorFile, createTestPort, createWorld, declarationFile, records, seedDelegation } from '../support/world'
import type { World } from '../support/world'

/** A call no guard but the one on the unit's records judges. */
const readCall = { tool: 'Read', file_path: '/repo/a.ts' } as never
/** What the records gate says of an op 1 that failed twice, which send does not escape. */
const everyToolDenied = 'Every tool is denied, send included; calling again asks the core again.'
const pass = (async () => ({})) as unknown as Next<'classic.UserPromptSubmit'>
/** The delegated unit's session, as arrange builds it. */
const unitSession = { flow: 'fix', issues: [3], info: { 3: { title: 'bug', labels: ['ready-for-agent'] } } }

/**
 * Builds the port of a session whose boundary op 1 answers as given, every other read and call being the world's.
 * @param world - The world.
 * @param boundary - The boundary, null for one that cannot be read.
 * @returns The port.
 */
const boundaryPort = (world: World, boundary: 'not-live' | 'inactive' | null): EnginePort => {
  const port = createTestPort(world)
  return { ...port, readFlow: async args => ({ ...await port.readFlow(args),
    ...args.form !== 'list' && args.fields?.includes('boundary') ? { boundary: boundary === null ? { kind: 'unreadable', why: 'the marker read failed' } : { kind: 'found', value: boundary } } : {} }) }
}

/**
 * Lists every record of the world with its text, but the layer's host stamp, which any first hook of a load writes.
 * @param world - The world.
 * @returns The records.
 */
const snapshot = (world: World): string[] => [...world.files].filter(([path]) => path.startsWith(`${records}/`) && !path.includes('/dhost/')).map(([path, text]) => `${path} ${text}`).sort()

// group: Op 1 failed
// contract: op 1 failing once is asked again, so a spawned unit's call runs as if it had answered
test('a guard whose first op-1 read failed asks once more', { plugins: [coreFault] }, async ($, on) => {
  await arrange(on)
  await failCore($, 'failed', 1)
  expect(await $.tool.call(readCall)).toHaveProperty('result', 'written')
})

// contract: op 1 failing once at a permission check is asked again, so a plain session's edit is not denied as a coordinator's
test('a permission check whose first op-1 read failed asks once more', { plugins: [coreFault] }, async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  on('tool.check', () => ({ decision: 'allow' }))
  await failCore($, 'failed', 1)
  expect((await $.tool.check({ tool: 'Edit', input: { file_path: '/repo/a.ts' } } as never)).decision).toBe('allow')
})

// contract: op 1 failing twice in a session no spawn record names leaves a call to the doubt rule and then to the permission check: one on the coordinator's allowlist runs once, one the engine holds read-only is allowed, and any other is denied by that check, which cannot tell the role; the doubt rule refuses a file write and a tool of either plugin that may write, none of which reaches anything beneath the layer
test('op 1 failed twice in a plain session passes an allowlisted or read-only call and refuses any other', { plugins: [coreFault] }, async ($, on) => {
  const reached = { count: 0 }
  // why: with the core's tools left out, every call the layer passes on ends in the world's own answer, which counts it.
  createWorld(on, { branch: 'feat' }, { session: noFlow, core: 'noun', afterTool: () => { reached.count += 1 } })
  on('tool.check', () => ({ decision: 'allow' }))
  const first = { answer: await $.tool.call({ tool: 'Bash', command: 'shellcheck a.sh' }), count: reached.count }
  await failCore($, 'failed')
  const second = { answer: await $.tool.call({ tool: 'Bash', command: 'shellcheck a.sh' }), count: reached.count }
  expect({ first, second }).toEqual({ first: { answer: { result: 'written' }, count: 1 }, second: { answer: { result: 'written' }, count: 2 } })
  // why: a test's $.tool.call carries no isReadOnly, which the engine sets from the tool's own word, so a read is asked as the engine asks it.
  const list = { tool: 'Bash', input: { command: 'ls' } }
  expect((await $.tool.check({ ...list, isReadOnly: true } as never)).decision).toBe('allow')
  expect(await $.tool.check(list as never)).toMatchObject({ decision: 'deny', reason: expect.stringContaining('Whether this session is the coordinator is unknown (the core did not answer') })
  expect((await $.tool.call({ tool: 'Write', file_path: '/repo/a.ts', content: 'x' })).deny ?? '').toContain('the core did not answer')
  for (const tool of ['declare_flow', 'issue_edit', 'issue_comment', 'merge_child', 'commit']) {
    expect((await callModTool($, tool)).deny ?? '', tool).toContain('the core did not answer')
  }
  expect(reached.count).toBe(2)
})

// contract: a tool of the layer's own that only reads, whose guard's op 1 failed twice, is denied naming the core that did not answer, never passed on doubt to an engine no hook answers
test('op 1 failed twice refuses a read tool of the layer\'s own', { plugins: [coreFault] }, async ($, on) => {
  const reached = { count: 0 }
  createWorld(on, { branch: 'feat' }, { session: noFlow, core: 'noun', afterTool: () => { reached.count += 1 } })
  // why: the session's start registers the layer's tools with their classes, and without one plan counts as a write.
  await startSession($)
  await $.tool.call(readCall)
  await failCore($, 'failed')
  expect((await callModTool($, 'plan')).deny ?? '').toContain('the core did not answer')
  expect(reached.count).toBe(1)
})

// contract: op 1 failing twice in a session the records gate last saw as a spawned unit is refused by that gate, in words that say the core did not answer and that calling again asks it again; send, which needs the core too, is refused as well
test('op 1 failed twice in a spawned unit is refused by the records gate', { plugins: [coreFault] }, async ($, on) => {
  await arrange(on)
  expect(await $.tool.call(readCall)).toHaveProperty('result', 'written')
  await failCore($, 'failed')
  const deny = (await $.tool.call(readCall)).deny ?? ''
  expect(deny).toContain("this unit's records cannot be read: the core did not answer (the hook timed out)")
  expect(deny).toContain(everyToolDenied)
  expect((await callModTool($, 'send', { kind: 'inform', body: 'x' })).deny ?? '').toContain('the core did not answer')
})

// contract: op 1 failing twice in a session the records gate never judged is refused by that gate, since it may be a spawned unit's
test('op 1 failed twice in a session never judged is refused by the records gate', { plugins: [coreFault] }, async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  await failCore($, 'failed')
  expect((await $.tool.call(readCall)).deny ?? '').toContain(everyToolDenied)
})

// contract: op 1 failing twice while the session id cannot be read either leaves the gate unable to tell the session from a spawned unit, so it denies an ordinary call; send is not the gate's to judge, and the doubt rule refuses it, naming the core that did not answer
test('op 1 and the session id both unread deny a spawned unit\'s ordinary call, and leave send to the doubt rule', { plugins: [coreFault] }, async ($, on) => {
  const fault = { isArmed: false }
  await arrange(on, 'fix', { beforeSessionId: () => { if (fault.isArmed) throw new Error('session id lost') } })
  expect(await $.tool.call(readCall)).toHaveProperty('result', 'written')
  await failCore($, 'failed')
  fault.isArmed = true
  expect((await $.tool.call(readCall)).deny ?? '').toContain(everyToolDenied)
  const sent = (await callModTool($, 'send', { kind: 'inform', body: 'x' })).deny ?? ''
  expect(sent).toContain('the core did not answer')
  expect(sent).not.toContain(everyToolDenied)
})

// contract: while the session id cannot be read, a session that holds no unit keeps its ordinary calls, since it has no records the gate guards
test('a plain session whose session id cannot be read still reads files', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow, beforeSessionId: () => { throw new Error('session id lost') } })
  on('tool.check', () => ({ decision: 'allow' }))
  // why: the unread id leaves the role unknown too, so the permission check passes only a read the engine marks, which a test's $.tool.call cannot; the guard and that check are asked apart.
  expect((await $.tool.call(readCall)).deny).toBeUndefined()
  expect((await $.tool.check({ tool: 'Read', input: { file_path: '/repo/a.ts' }, isReadOnly: true } as never)).decision).toBe('allow')
})

// contract: while the session id cannot be read, a session that holds a unit is denied an ordinary call by the records gate, naming that read, since whether its spawn record names it is unknown
test('a unit whose session id cannot be read is denied its calls, naming the read', async ($, on) => {
  const fault = { isArmed: false }
  await arrange(on, 'fix', { beforeSessionId: () => { if (fault.isArmed) throw new Error('session id lost') } })
  fault.isArmed = true
  expect((await $.tool.call(readCall)).deny ?? '').toContain('this unit\'s records cannot be read: the session id read failed (')
})

// contract: a declaration that landed makes the session count as never judged, so an op 1 failing twice right after it is refused by the records gate, whatever the gate last saw
test('op 1 failed twice after a declaration is refused by the records gate', { plugins: [coreFault] }, async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  expect(await $.tool.call(readCall)).toHaveProperty('result', 'written')
  expect((await declareFlow($, 'small-feature')).result).toContain('Flow declared: Small feature')
  await failCore($, 'failed')
  expect((await $.tool.call(readCall)).deny ?? '').toContain(everyToolDenied)
})

// contract: a unit whose declaration cannot be read still reads its files: the guard judges the raw record, which needs no declaration
test('Read passes the guard while the declaration is unreadable', async ($, on) => {
  const declaration = await declarationFile({ branch: 'fix/3-bug', issues: [3] })
  const fault = { isArmed: false }
  await arrange(on, 'fix', { failRead: path => fault.isArmed && path === declaration })
  fault.isArmed = true
  expect(await $.tool.call(readCall)).toHaveProperty('result', 'written')
})

// contract: a prompt that enters while op 1 does not answer says that the delegation state is unknown, takes no mail and applies no relayed step
test('a prompt entered while op 1 fails says the delegation state is unknown and takes nothing', { plugins: [coreFault] }, async ($, on) => {
  const { world } = await arrange(on)
  deliverStep(world, '/flow skip diagnose', [])
  await failCore($, 'failed')
  expect(await enterOwnPrompt($, 'go on')).toContain("This session's delegation state is unknown (the core did not answer (the hook timed out))")
  expect(readBox(world, unitBox, 'new')).toHaveLength(1)
  expect(readBox(world, coordinatorBox, 'new')).toEqual([])
})

// contract: a prompt whose unit op 1 cannot name, the boundary being open, carries a line that the delegation state is unknown, never none
test('a prompt whose layer lines cannot be composed says the delegation state is unknown', { plugins: [coreFault] }, async ($, on) => {
  await arrange(on)
  await failCore($, 'failed', undefined, 'unit.identity')
  expect(await readPromptContext($)).toMatch(/This session's delegation state is unknown \(.*the hook timed out.*\), so this prompt carries no delegation line; the next prompt tries again\./)
})

// contract: op 1 failing once at each read a plain session's prompt makes is asked again, so the prompt says neither that a carried unit's rebind failed nor that the role is unknown, and no mail is written
test('a plain session\'s prompt whose op-1 reads each failed once says nothing false', { plugins: [coreFault] }, async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  await failCore($, 'failed', 1, 'carriedFrom')
  expect(await enterOwnPrompt($, 'go on')).not.toContain('not yet its carried unit\'s delegated session')
  await failCore($, 'failed', 1, 'stateOwner')
  expect(await readPromptContext($)).not.toContain('role unknown')
  expect([...world.files.keys()].filter(path => path.startsWith(`${records}/mail/`))).toEqual([])
})

// contract: op 1 failing once at the boundary of a coordinator's prompt is asked again, so the prompt carries the coordinator's line
test('a coordinator\'s prompt whose boundary read failed once carries its line', { plugins: [coreFault] }, async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: coordinator })
  await failCore($, 'failed', 1, 'boundary')
  expect(await readPromptContext($)).toContain('This session is the coordinator')
})

// contract: op 1 failing once at a delegated unit's prompt is asked again, so the prompt carries the unit's lines, and its coordinator is not mailed a rebind that failed
test('a delegated unit\'s prompt whose op-1 reads each failed once carries its lines and mails no one', { plugins: [coreFault] }, async ($, on) => {
  const { world } = await arrange(on)
  await failCore($, 'failed', 1, 'boundary')
  expect(await readPromptContext($)).toContain('This unit is delegated')
  await failCore($, 'failed', 1, 'carriedFrom')
  expect(await enterOwnPrompt($, 'go on')).not.toContain('not yet its carried unit\'s delegated session')
  expect(readBox(world, coordinatorBox, 'new')).toEqual([])
})

// contract: op 1 failing once at the tick's read of the handoff texts is asked again, so a unit that owes none shows no fault
test('a tick whose handoff read failed once raises no fault', { plugins: [coreFault] }, async ($, on) => {
  const { world } = await arrange(on)
  await startSession($)
  await failCore($, 'failed', 1, 'handoff,unit.declaration')
  await advanceTicks(world, 1)
  expect(await readFlowReport($)).not.toContain('the handoff texts owed to the coordinator cannot be sent')
})

// contract: op 1 failing twice at the boundary of a submitted prompt leaves a line that the delegation state is unknown, never none
test('a prompt whose boundary read failed twice says the delegation state is unknown', { plugins: [coreFault] }, async ($, on) => {
  await arrange(on)
  await failCore($, 'failed', 2, 'boundary')
  expect(await readPromptContext($)).toContain('This session\'s delegation state is unknown (the core did not answer (the hook timed out)), so this prompt carries no delegation line')
})

// contract: while op 1 cannot tell which hooks modules run ahead of the core, /flow coordinate and /flow delegate are refused until a new session
test('an unknown module order refuses /flow coordinate and /flow delegate', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  await world.ready
  const base = createTestPort(world)
  const port: EnginePort = { ...base, readFlow: async args => ({ ...await base.readFlow(args),
    ...args.form === 'session' && args.fields?.includes('modulesAhead') ? { modulesAhead: { kind: 'unreadable', why: 'a plugin refresh' } } : {} }) }
  for (const args of ['coordinate', 'delegate #3']) {
    const answer = await handleLayerFlowCommand(port, { args, origin: { kind: 'composer' } } as never, coreOnly)
    expect(answer.text, args).toContain('Start a new session')
  }
  expect(world.files.has(coordinatorFile('sid'))).toBe(false)
})

// group: A denied or missing core
// contract: a denied op-1 call refuses the guarded call with the deny's reason and the way out, a new session or the off switch, never as a missing core
test('a denied op-1 call is a refusal with its reason', { plugins: [coreFault] }, async ($, on) => {
  await arrange(on)
  // why: a call the session judged caches its role, so the doubt rule would pass this one; only the guard's own refusal stops it.
  expect(await $.tool.call(readCall)).toHaveProperty('result', 'written')
  await failCore($, 'denied')
  const deny = (await $.tool.call(readCall)).deny ?? ''
  expect(deny).toContain('the core refused the call: not this session; start a new Claude Code session')
  expect(deny).toContain('claude plugin disable working-agreement-delegation@skills-dir')
  expect(deny).not.toContain('core is missing')
})

// contract: plan's head line words a denied beat with the deny's reason and the way out, never as a core that is missing or failed
test('plan\'s head line words a denied beat as a refusal', { plugins: [deniedBeat] }, async ($, on) => {
  createWorld(on, { branch: 'main' }, { session: coordinator, herdrEnv: inside })
  const plan = (await callModTool($, 'plan')).text
  expect(plan).toContain('core tick: unknown (the core refused the call: not this session; start a new Claude Code session')
  expect(plan).not.toContain('missing or failed')
})

for (const [name, plugins, core] of [['a withheld', [withheldCore], 'whole'], ['an absent', [], 'absent']] as const) {
  // contract: with the noun withheld by another plugin, or never there, spawn, merge_child, approve_unit and retire_unit refuse, naming the missing core and the way out and saying nothing ran, so is /flow delegate through Remote Control refused though the setting allows it, and no record changes
  test(`${name} core refuses every tool that acts on a unit`, { plugins }, async ($, on) => {
    const world = createWorld(on, { branch: 'main' }, { session: coordinator, allowRemoteCommands: true, core })
    await world.ready
    const before = snapshot(world)
    for (const [tool, args] of [['spawn', { number: 3 }], ['merge_child', { child: 'a', tip: 'a'.repeat(40) }], ['approve_unit', { number: 3 }], ['retire_unit', { number: 3 }]] as const) {
      const answer = await callModTool($, tool, args)
      const text = answer.deny ?? answer.text
      expect(text, tool).toContain('the working-agreement core is missing')
      expect(text, tool).toContain('so nothing ran: start a new Claude Code session')
      expect(text, tool).toContain('claude plugin disable working-agreement-delegation@skills-dir')
    }
    const delegated = (await runFlowCommand($, 'delegate #4', { kind: 'bridge' })).text
    expect(delegated).toContain('/flow delegate #4 could not judge whether this session is in a repository (')
    expect(delegated).toContain('the working-agreement core is missing')
    expect(delegated).toContain('nothing ran')
    expect(snapshot(world)).toEqual(before)
  })
}

// group: The boundary at the layer's own entries
// contract: while the boundary cannot be read, a Stop takes no mail and /flow follow-up is refused, saying nothing ran, before the core sees it
test('an unreadable boundary keeps the mail at a Stop and refuses /flow follow-up', async (_$, on) => {
  const { world } = await arrange(on)
  deliverStep(world, '/flow skip diagnose', [])
  const port = boundaryPort(world, null)
  expect(await handleLayerStop(port, { stop_hook_active: false } as never, async () => ({}))).toEqual({})
  expect(readBox(world, unitBox, 'new')).toHaveLength(1)
  const passed = { count: 0 }
  const answer = await handleLayerFlowCommand(port, { args: 'follow-up #1', origin: { kind: 'composer' } } as never, async () => { passed.count += 1; return { text: '' } })
  expect(answer.text).toContain('nothing ran')
  expect(passed.count).toBe(0)
})

// contract: /flow report, a read, answers its own rows while the boundary cannot be read, never that nothing ran
test('/flow report answers while the boundary cannot be read', async (_$, on) => {
  const { world } = await arrange(on)
  const answer = await handleLayerFlowCommand(boundaryPort(world, null), { args: 'report', origin: { kind: 'composer' } } as never, coreOnly)
  expect(readStatusRow(answer.text, 'Delegation')).toBe('Delegation  on')
  expect(answer.text).not.toContain('nothing ran')
})

for (const boundary of ['not-live', 'inactive'] as const) {
  // contract: where the session is not governed on a live copy (not live, or inactive), the layer's prompt intake and Stop pass on untouched: no mail is taken and no relayed step applied
  test(`the layer takes no mail at a prompt or a Stop while the boundary is ${boundary}`, async (_$, on) => {
    const { world } = await arrange(on)
    deliverStep(world, '/flow skip diagnose', [])
    const port = boundaryPort(world, boundary)
    expect(await handleLayerPrompt(port, { prompt: 'go on' } as never, pass)).toEqual({})
    expect(await handleLayerStop(port, { stop_hook_active: false } as never, async () => ({}))).toEqual({})
    expect(readBox(world, unitBox, 'new')).toHaveLength(1)
  })
}

// contract: a Stop on a copy that is not live still records the turn stopped, so the coordinator never reads it as running, and takes no mail
test('a Stop on a not-live copy records the turn stopped and takes no mail', async (_$, on) => {
  const { world } = await arrange(on)
  deliverStep(world, '/flow skip diagnose', [])
  const port = boundaryPort(world, 'not-live')
  await recordTurnStart(port, 't1')
  expect(await handleLayerStop(port, { stop_hook_active: false, background_tasks: [], session_crons: [] } as never, async () => ({}))).toEqual({})
  expect(JSON.parse(world.files.get(`${records}/dstop/sid.json`) ?? '{}')).toMatchObject({ state: 'stopped', tasks: [], crons: [] })
  expect(readBox(world, unitBox, 'new')).toHaveLength(1)
})

// contract: the hook around verify, whose own boundary read fails after the guard's answered, refuses the call, saying nothing ran
test('the hook around verify refuses while its boundary cannot be read', { plugins: [coreFault] }, async ($, on) => {
  await arrange(on)
  await failCore($, 'failed', undefined, 'boundary')
  const answer = await callModTool($, 'verify')
  expect(answer.deny).toBeUndefined()
  expect(answer.isError).toBe(true)
  expect(answer.text).toContain('verify could not judge whether this session is in a repository')
  expect(answer.text).toContain('nothing ran')
})

for (const [held, before] of [['a coordinator', 'sid'], ['a session that still carries a coordinator\'s state', 'next']] as const) {
  // group: A /clear between op 1 and the role's carry
  // contract: a /clear after a coordinator check's op-1 answer, before the role would be carried, leaves the cleared chat no role record, and the check judges the session it began in
  test(`a /clear during the coordinator check of ${held} writes no role record for the cleared chat`, async (_$, on) => {
    const world = createWorld(on, { branch: 'feat' }, { session: coordinator })
    await world.ready
    const state = world.sessions.get('sid')
    if (before !== 'sid' && state) world.seedChat(before, structuredClone(state))
    world.chat.id = before
    const base = createTestPort(world)
    const port: EnginePort = { ...base, readFlow: async args => {
      const answer = await base.readFlow(args)
      world.chat.id = 'cleared'
      return answer
    } }
    expect(await denyCoordinatorCall(port, { tool: 'mcp__other__write' } as never)).toBeDefined()
    expect(['next', 'cleared'].filter(id => world.files.has(coordinatorFile(id)))).toEqual([])
  })
}

// group: A dropped call
// contract: a merge_child call the engine dropped after the guard passed it on is answered by the layer: that it may still be running, or, when its hook threw, that it did not finish; a tool of the core's is left to the core
test('a dropped merge_child is answered by the layer', async () => {
  await registerDelegationSurface((toolClass, spec) => registerDelegationTool(async () => undefined, toolClass, spec))
  const dropped: HookFailure = { kind: 'timeout', budget: 10_000 }
  const answer = (tool: string, error: HookFailure): string | undefined => answerLayerDropped({ tool: nameModTool(tool) } as never, error)
  expect(answer('merge_child', dropped)).toContain('merge_child may still be running: the engine dropped this call')
  expect(answer('merge_child', { kind: 'throw', message: 'it broke', budget: 10_000 })).toBe('merge_child did not finish (it broke): it may have done part of its work; check its effect before retrying')
  expect(answer('run', dropped)).toBeUndefined()
})

for (const tool of ['run', 'verify']) {
  // contract: a call of run or verify that the layer's guard passed on, and whose guard then fails, answers what the tool answered first, having run once, never that it may have run
  test(`a ${tool} whose guard fails after passing it on runs once and gives its first answer`, { plugins: [coreFault] }, async ($, on) => {
    const ran = { count: 0 }
    const first = `refused once${ponytailUserRoute}`
    // why: it precedes the world, whose own hook on the event ends the chain.
    on('tool.call', { tool: `mcp__working-agreement__${tool}` }, () => {
      ran.count += 1
      return { deny: first }
    })
    const world = createWorld(on, { branch: 'feat' }, { core: 'noun' })
    seedDelegation(world, 'coord', [1])
    // why: in a delegated unit a guard that ends drops the user's route from the answer, so the route kept below shows that the guard failed.
    expect((await callModTool($, tool)).deny ?? '').not.toContain(ponytailUserRoute)
    await failCore($, 'denied', undefined, 'route')
    ran.count = 0
    expect((await callModTool($, tool)).deny ?? '').toContain(first)
    expect(ran.count).toBe(1)
  })
}

// group: An unfinished settle
// contract: a notice settle that may still be running keeps the notice's send failed for the tick, and its text, already in the mailbox, is not sent again
test('an unfinished settle of a handoff notice stays a fault and sends its text once', async (_$, on) => {
  const { world } = await arrange(on, 'fix', { session: { ...unitSession, handoffNotice: { kind: 'failed', key: 'k1', reason: 'it broke' } } })
  const port: EnginePort = { ...createTestPort(world), applyUserStep: async () => ({ kind: 'unfinished', why: 'the step may have run, or may still be running (timeout)' }) }
  const unsettled = 'whether the handoff notice was settled is unknown'
  await expect(noticeHandoff(port)).rejects.toThrow(unsettled)
  await expect(noticeHandoff(port)).rejects.toThrow(unsettled)
  expect(readBox(world, coordinatorBox, 'new')).toHaveLength(1)
})

// contract: a correction whose settle may still be running is neither sent nor dropped, and is sent once a later settle answers
test('an unfinished settle of a correction keeps it owed', async (_$, on) => {
  const { world } = await arrange(on, 'fix', { session: { ...unitSession, handoff: { state: 'failed', key: 'k1', reason: 'r', apiError: { key: 'k1', kind: 'overloaded' } }, handoffCorrection: { key: 'k1', kind: 'overloaded' } } })
  const base = createTestPort(world)
  await expect(noticeHandoff({ ...base, applyUserStep: async () => ({ kind: 'unfinished', why: 'timeout' }) })).rejects.toThrow('whether the handoff correction was settled is unknown')
  expect(readBox(world, coordinatorBox, 'new')).toEqual([])
  await noticeHandoff(base)
  expect(readBox(world, coordinatorBox, 'new')).toHaveLength(1)
})

// contract: a correction settled, then found possibly still running when settled again under the send's lock, is not sent, says so, stays owed, and is sent once a later settle answers
test('an unfinished settle under the correction\'s send keeps it owed', async (_$, on) => {
  const { world } = await arrange(on, 'fix', { session: { ...unitSession, handoff: { state: 'failed', key: 'k1', reason: 'r', apiError: { key: 'k1', kind: 'overloaded' } }, handoffCorrection: { key: 'k1', kind: 'overloaded' } } })
  const base = createTestPort(world)
  const settles = { count: 0 }
  const port: EnginePort = { ...base, applyUserStep: async args => {
    settles.count += 1
    return settles.count === 1 ? base.applyUserStep(args) : { kind: 'unfinished', why: 'timeout' }
  } }
  await expect(noticeHandoff(port)).rejects.toThrow('whether the handoff correction is still owed is unknown')
  expect(readBox(world, coordinatorBox, 'new')).toEqual([])
  await noticeHandoff(base)
  expect(readBox(world, coordinatorBox, 'new')).toHaveLength(1)
})
