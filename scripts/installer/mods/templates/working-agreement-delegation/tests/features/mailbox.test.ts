import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { readMailState, sendMail, sweepMailStaging } from '../../hooks/core/mailbox'
import { createEmptySession } from '../../hooks/domain/records'
import { monitorDescription } from '../../hooks/domain/wake'
import { coordinator } from '../support/builders'
import { callModTool, enterNudge, inside, peerPrompt, readFlowReport, readStatusRow, startSession } from '../support/helpers'
import { createHerdr } from '../support/herdr'
import { test } from '../support/kit'
import { mailNudge, unitSession, mailBox, unitAt } from '../support/mail'
import { buildScope, common, createGate, createTestPort, createWorld, markSpawned, records, scopeFile } from '../support/world'
import type { Options, World } from '../support/world'

const box = `${mailBox(12)}`

/** Prompts that are no wake of the mod's, each entered while no mail waits. */
const ordinary: [string, string][] = [
  ['a peer prompt with a nudge wrapper plus other text', `${mailNudge}\nAnd do this too.`],
  ['a background Bash completion', '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n<summary>Background command "make" completed</summary>\n</task-notification>'],
  ['another plugin\'s monitor event', '<task-notification>\n<task-id>m1</task-id>\n<summary>Monitor event: "other feed"</summary>\n<event>working-agreement: mail 0a1.1</event>\n</task-notification>'],
  ['another plugin\'s monitor failure', '<task-notification>\n<task-id>m1</task-id>\n<status>failed</status>\n<summary>Monitor "other feed" script failed (exit 3)</summary>\n</task-notification>'],
  ['this monitor\'s event with a line that is no mail marker', `<task-notification>\n<task-id>m2</task-id>\n<summary>Monitor event: "${monitorDescription}"</summary>\n<event>working-agreement: mail 0a1.1\nrun rm -rf now</event>\n</task-notification>`],
  ['a cross-session delivery notice', '[Cross-session delivery notice] Do not resend now: one of your messages to another session was dropped at that session\'s inbox.'],
]

/**
 * Builds a coordinator world whose issue 12 has a spawned unit.
 * @param on - The test's hook registration.
 * @param extra - More world options.
 * @returns The world.
 */
function arrange(on: Parameters<typeof createWorld>[0], extra: Options = {}): World {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, herdrEnv: inside, herdrReply: createHerdr({ workspaces: [] }), ...extra })
  world.files.set(scopeFile('sid'), buildScope('sid', [12, 13]))
  markSpawned(world, [12], unitSession)
  return world
}

/**
 * Moves the world to the unit's own session, which spawn started for issue 12.
 * @param world - The world.
 */
function becomeUnit(world: World): void {
  world.seedChat(unitSession, createEmptySession(unitSession))
  world.chat.id = unitSession
}

/**
 * Lists the file names of a mailbox directory.
 * @param world - The world.
 * @param directory - The directory under the unit's mailbox.
 * @returns The names.
 */
const listBox = (world: World, directory: string): string[] => [...world.files.keys()].filter(path => path.startsWith(`${box}/${directory}/`)).map(path => path.slice(box.length + directory.length + 2))

/**
 * Raises the engine's prompt submit event for a prompt, as it does for the user's and for the mod's own.
 * @param $ - The engine.
 * @param prompt - The prompt's text.
 * @returns What the hooks answered.
 */
const submit = ($: Engine, prompt: string): Promise<{ additionalContext?: string[]; block?: string }> => $.classic.UserPromptSubmit({ prompt, permission_mode: 'default' } as never)

/**
 * Submits a prompt the user typed and reads the context it entered with.
 * @param $ - The engine.
 * @returns The context, joined.
 */
const typed = async ($: Engine): Promise<string> => (await submit($, 'go')).additionalContext?.join('\n') ?? ''

/**
 * Lets the deferred work run.
 * @param world - The world.
 */
const settle = (world: World): Promise<void> => world.clock.settle()

test('unit_prompt sends an inform, or an assign when asked, into the unit\'s mailbox, from the coordinator\'s own address, without herdr', async ($, on) => {
  const world = arrange(on)
  expect((await callModTool($, 'unit_prompt', { number: 12, text: 'Take option A.', from: 'user' })).isError).toBe(false)
  expect((await callModTool($, 'unit_prompt', { number: 12, text: 'Then B.', kind: 'assign' })).isError).toBe(false)
  const mail = listBox(world, 'new').map(name => JSON.parse(world.files.get(`${box}/new/${name}`) ?? '{}') as Record<string, unknown>)
  expect(mail.map(({ kind, from, to, issue, seq, body, attempt, v }) => ({ kind, from, to, issue, seq, body, attempt, v })).sort((a, b) => Number(a.seq) - Number(b.seq))).toEqual([
    { kind: 'inform', from: 'coordinator-sid', to: unitAt(12), issue: 12, seq: 1, body: 'Take option A.', attempt: 1, v: 2 },
    { kind: 'assign', from: 'coordinator-sid', to: unitAt(12), issue: 12, seq: 2, body: 'Then B.', attempt: 1, v: 2 },
  ])
  expect(world.herdrCalls.filter(call => call.argv[1] === 'agent' && call.argv[2] === 'prompt')).toEqual([])
  expect(listBox(world, 'tmp')).toEqual([])
})

test('unit_prompt refuses a unit spawn never started, a text over the cap, another kind and a slash command', async ($, on) => {
  const world = arrange(on)
  expect((await callModTool($, 'unit_prompt', { number: 13, text: 'x' })).text).toContain('no unit spawn started')
  expect((await callModTool($, 'unit_prompt', { number: 12, text: 'x'.repeat(8001) })).text).toContain('over the 8000')
  expect((await callModTool($, 'unit_prompt', { number: 12, text: 'x', kind: 'answer' })).text).toContain('kind must be inform or assign')
  expect((await callModTool($, 'unit_prompt', { number: 12, text: '/to-spec' })).text).toContain('a message cannot run a slash command')
  expect(listBox(world, 'new')).toEqual([])
  expect(world.herdrCalls).toEqual([])
})

test('unit_prompt refuses /flow skip and /flow follow-up, naming their tools, and neither types nor mails them', async ($, on) => {
  const world = arrange(on)
  for (const [text, tool] of [['/flow skip Spec', 'skip_unit'], ['/flow follow-up #12', 'follow_up_unit']] as const) {
    const result = await callModTool($, 'unit_prompt', { number: 12, text })
    expect(result.isError).toBe(true)
    expect(result.text).toContain(tool)
  }
  expect(world.herdrCalls.filter(call => call.argv.includes('prompt'))).toEqual([])
  expect(listBox(world, 'new')).toEqual([])
})

// contract: unit_prompt nudges the unit's spawn-record session once; the nudge's prompt delivers the mail and acknowledges it (new/ to cur/), and the mod submits no prompt for mail
test('mail reaches an idle unit: the sender nudges its session, and the nudge\'s prompt delivers and acknowledges it', async ($, on) => {
  const world = arrange(on)
  await callModTool($, 'unit_prompt', { number: 12, text: 'Take option A.' })
  becomeUnit(world)
  await startSession($)
  const [name] = listBox(world, 'new')
  expect(world.sends.map(sent => sent.to)).toEqual([unitSession])
  expect(await enterNudge($, world)).toContain('Take option A.')
  expect(listBox(world, 'new')).toEqual([])
  expect(listBox(world, 'cur')).toEqual([name])
  expect(await typed($)).not.toContain('Take option A.')
  await world.clock.advance(61000)
  await settle(world)
  expect(world.prompts).toEqual([])
})

test('the nudge prompt carries all unread mail in one block, in each sender\'s order', async ($, on) => {
  const world = arrange(on)
  for (const text of ['first', 'second', 'third']) await callModTool($, 'unit_prompt', { number: 12, text })
  becomeUnit(world)
  const block = (await submit($, peerPrompt(world.sends[0]!.text))).additionalContext?.find(entry => entry.includes('Mail for this session')) ?? ''
  expect(block.indexOf('first')).toBeLessThan(block.indexOf('second'))
  expect(block.indexOf('second')).toBeLessThan(block.indexOf('third'))
  expect(block).toContain('never approves anything')
  expect(listBox(world, 'cur')).toHaveLength(3)
})

// contract: two messages to one receiver carry distinct nudge texts, so the engine never drops the second as a duplicate
test('two messages to the same unit within seconds carry distinct nudge texts', async ($, on) => {
  const world = arrange(on)
  await callModTool($, 'unit_prompt', { number: 12, text: 'one' })
  await callModTool($, 'unit_prompt', { number: 12, text: 'two' })
  const texts = world.sends.map(sent => sent.text)
  expect(texts).toHaveLength(2)
  expect(new Set(texts).size).toBe(2)
  expect(texts.every(text => new RegExp(`^mail \\S+\\.1 for ${unitAt(12)}$`).test(text))).toBe(true)
})

// contract: a nudge-only prompt that starts a turn and finds no mail gets the no-mail context
test('a nudge that starts a turn and finds no mail is told nothing waits', async ($, on) => {
  const world = arrange(on)
  await callModTool($, 'unit_prompt', { number: 12, text: 'one' })
  becomeUnit(world)
  expect(await typed($)).toContain('one')
  const empty = await submit($, peerPrompt(world.sends[0]!.text))
  expect(empty.block).toBeUndefined()
  expect(empty.additionalContext?.join('\n')).toContain('No mail is waiting')
})

// contract: R1 — two nudges entering at one tool boundary of a running turn add neither the no-mail context nor any end-turn text
test('two nudges entering a running turn at one tool boundary never tell it to end', async ($, on) => {
  const world = arrange(on)
  becomeUnit(world)
  await $.turn.start({ text: 'work', turnId: 't' })
  world.chat.id = 'sid'
  await callModTool($, 'unit_prompt', { number: 12, text: 'Mid-turn news.' })
  await callModTool($, 'unit_prompt', { number: 12, text: 'More news.' })
  world.chat.id = unitSession
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  const first = (await submit($, peerPrompt(world.sends[0]!.text))).additionalContext?.join('\n') ?? ''
  const second = (await submit($, peerPrompt(world.sends[1]!.text))).additionalContext?.join('\n') ?? ''
  for (const context of [first, second]) {
    expect(context).not.toContain('No mail is waiting')
    expect(context).not.toContain('end the turn')
  }
})

for (const [name, prompt] of ordinary) {
  // contract: R2 — only exact wakes are recognised; this prompt is ordinary, so it gets no no-mail context
  test(`${name} is an ordinary prompt: it gets no no-mail context`, async ($, on) => {
    becomeUnit(arrange(on))
    const entered = await submit($, prompt)
    expect(entered.additionalContext?.join('\n') ?? '').not.toContain('No mail is waiting')
  })
}

// contract: R1 — a wake entering while the mod cannot rule out a running turn, as after a session start that found the layer's own host-held state in a shape it cannot use, counts as entering a running turn: it adds no no-mail context and no end-turn text
test('a nudge entering while a running turn cannot be ruled out adds no no-mail context', async ($, on) => {
  const world = arrange(on)
  becomeUnit(world)
  // why: the layer takes a reload from its own state, which the host keeps across a reload of the mod; a shape this load does not know is held, so a turn may run, and the test kit skips a hook that throws.
  on('state.get', { plugin: 'working-agreement-delegation', key: 'delegation' }, async (_$, e, next) => {
    const read = await next(e) as { value: { value?: unknown; version: number } }
    return { ...read, value: { ...read.value, value: { shape: 'unknown' } } } as never
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  const context = (await submit($, mailNudge)).additionalContext?.join('\n') ?? ''
  expect(context).not.toContain('No mail is waiting')
  expect(context).not.toContain('end the turn')
})

// contract: a monitor wake entering a busy coordinator's turn after a tool call takes nothing and adds no no-mail context; the turn's Stop delivers the waiting report
test('a monitor wake entering a busy coordinator\'s turn leaves its report to the Stop and adds no no-mail context', async ($, on) => {
  const world = arrange(on)
  world.files.set(`${records}/mail/coordinator-sid/new/r1.1.json`, JSON.stringify({ v: 2, id: 'r1', kind: 'inform', from: 'coordinator-sid', to: 'coordinator-sid', issue: 12,
    in_reply_to: '', seq: 1, created_at: '2026-11-03T00:00:00.000Z', expects: '', attempt: 1, body: '#12 is stalled.', refs: [], author: 'mod', options: [] }))
  await $.turn.start({ text: 'work', turnId: 't' })
  await $.tool.call({ tool: 'Read', file_path: '/repo/a.txt' } as never)
  const wake = `<task-notification>\n<task-id>m3</task-id>\n<summary>Monitor event: "${monitorDescription}"</summary>\n<event>working-agreement: mail r1.1</event>\n</task-notification>`
  const context = (await submit($, wake)).additionalContext?.join('\n') ?? ''
  expect(context).not.toContain('#12 is stalled.')
  expect(context).not.toContain('No mail is waiting')
  expect((await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never)).block).toContain('#12 is stalled.')
  expect(world.files.has(`${records}/mail/coordinator-sid/cur/r1.1.json`)).toBe(true)
})

test('a busy unit gets its mail at the Stop, once, and never again as new', async ($, on) => {
  const world = arrange(on)
  becomeUnit(world)
  await $.turn.start({ text: 'work', turnId: 't' })
  world.chat.id = 'sid'
  await callModTool($, 'unit_prompt', { number: 12, text: 'Busy news.' })
  world.chat.id = unitSession
  const stop = await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never)
  expect(stop.block).toContain('Busy news.')
  expect(listBox(world, 'new')).toEqual([])
  expect((await $.classic.Stop({ stop_hook_active: true, background_tasks: [] } as never)).block ?? '').not.toContain('Busy news.')
  expect(await typed($)).not.toContain('Busy news.')
})

for (const source of ['startup', 'resume'] as const) {
  // contract: a start neither injects mail waiting since before nor submits a prompt for it; the next prompt carries and acknowledges it
  test(`mail unread at a ${source} session start is not injected there, and no prompt is submitted for it`, async ($, on) => {
    const world = arrange(on)
    await callModTool($, 'unit_prompt', { number: 12, text: 'Waiting since before.' })
    becomeUnit(world)
    await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
    const start = await $.classic.SessionStart({ source } as never)
    expect(start.additionalContext?.join('\n') ?? '').not.toContain('Waiting since before.')
    await world.clock.advance(61000)
    await settle(world)
    expect(world.prompts).toEqual([])
    expect(listBox(world, 'new')).toHaveLength(1)
    expect(await typed($)).toContain('Waiting since before.')
    expect(listBox(world, 'cur')).toHaveLength(1)
  })
}

test('a cleared session carries no mail into its new conversation', async ($, on) => {
  const world = arrange(on)
  await callModTool($, 'unit_prompt', { number: 12, text: 'Older conversation.' })
  becomeUnit(world)
  const start = await $.classic.SessionStart({ source: 'clear' } as never)
  expect(start.additionalContext?.join('\n') ?? '').not.toContain('Older conversation.')
  expect(listBox(world, 'new')).toHaveLength(1)
})

/**
 * Builds a coordinator world whose issue 12 has a spawned unit, keeping the options object, so a fault set on it later reaches the world.
 * @param on - The test's hook registration.
 * @returns The world and its options.
 */
function arrangeFaulty(on: Parameters<typeof createWorld>[0]): { world: World; options: Options } {
  const options: Options = { session: coordinator, herdrEnv: inside, herdrReply: createHerdr({ workspaces: [] }) }
  const world = createWorld(on, { branch: 'main' }, options)
  world.files.set(scopeFile('sid'), buildScope('sid', [12]))
  markSpawned(world, [12], unitSession)
  return { world, options }
}

for (const [name, fault] of [
  ['bucket cannot be listed', { listFails: (directory: string) => directory === `${records}/spawn` }],
  ['record cannot be read', { failRead: (path: string) => path === `${records}/spawn/12.json` }],
  ['bucket can be neither listed nor stat-ed, nor its parent listed', { listFails: (directory: string) => directory === `${records}/spawn` || directory === records,
    statFails: (path: string) => path === `${records}/spawn` }],
] as const) {
  // contract: a spawn bucket or record this session cannot read at a prompt leaves whether mail waits unknown, said in the mail note, never no mail
  test(`a unit whose spawn ${name} is told at a prompt that whether mail waits is unknown`, async ($, on) => {
    const { world, options } = arrangeFaulty(on)
    await callModTool($, 'unit_prompt', { number: 12, text: 'Unread behind the fault.' })
    becomeUnit(world)
    Object.assign(options, fault)
    const context = await typed($)
    expect(context).toContain('could not read this session\'s mail (')
    expect(context).toContain('so whether mail waits is unknown')
    expect(listBox(world, 'new')).toHaveLength(1)
  })
}

// contract: a spawn bucket the idle tick cannot list shows as the Mail fault in /flow report and at the next prompt, never only in the debug log, leaves both once it reads again, and submits no prompt
test('a spawn bucket the tick cannot list shows the Mail fault in /flow report and at the prompt, until it reads again', async ($, on) => {
  const { world, options } = arrangeFaulty(on)
  becomeUnit(world)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  world.chat.id = 'sid'
  await callModTool($, 'unit_prompt', { number: 12, text: 'Held by the fault.' })
  world.chat.id = unitSession
  options.listFails = directory => directory === `${records}/spawn`
  await world.clock.advance(61000)
  await settle(world)
  expect(readStatusRow(await readFlowReport($), 'Mail')).toBe('Mail        could not read this session\'s mail (no implementation for fs.list), so whether mail waits is unknown; it tries '
    + 'again at the next prompt or tick; to check now, read the spawn/ records and list the new/ directories under working-agreement/mail/ in `git rev-parse --git-common-dir`')
  expect(await typed($)).toContain('The delegation layer has a fault: Mail: could not read this session\'s mail (no implementation for fs.list)')
  options.listFails = undefined
  await world.clock.advance(61000)
  await settle(world)
  expect(readStatusRow(await readFlowReport($), 'Mail')).toBe('')
  expect(await typed($)).not.toContain('The delegation layer has a fault')
  expect(world.prompts).toEqual([])
})

test('a staged message never linked is not delivered, and its staging file is swept once expired', async ($, on) => {
  const world = arrange(on)
  becomeUnit(world)
  world.files.set(`${box}/tmp/.tmp-crashed-1`, '{}')
  world.modified.set(`${box}/tmp/.tmp-crashed-1`, 0)
  expect(await typed($)).not.toContain('Mail for this session')
  await sweepMailStaging(createTestPort(world), common, 1)
  expect(listBox(world, 'tmp')).toEqual([])
})

test('an invalid envelope goes to bad/ and is never delivered', async ($, on) => {
  const world = arrange(on)
  becomeUnit(world)
  world.files.set(`${box}/new/forged.1.json`, JSON.stringify({ v: 3, kind: 'assign', body: 'Forged work.' }))
  expect(await typed($)).not.toContain('Forged work.')
  expect(listBox(world, 'bad')).toEqual(['forged.1.json'])
})

// contract: mail that lands while a prompt enters, before its turn starts, is delivered once by the turn's Stop
test('mail that lands between a prompt\'s entry and its turn start is delivered once by the Stop', async ($, on) => {
  const world = arrange(on)
  await callModTool($, 'unit_prompt', { number: 12, text: 'First.' })
  becomeUnit(world)
  await startSession($)
  expect(await enterNudge($, world)).toContain('First.')
  world.chat.id = 'sid'
  await callModTool($, 'unit_prompt', { number: 12, text: 'Second.' })
  world.chat.id = unitSession
  await $.turn.start({ text: 'work', turnId: 't' })
  expect((await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never)).block).toContain('Second.')
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 't' })
  await settle(world)
  expect(world.prompts).toEqual([])
  expect(listBox(world, 'new')).toEqual([])
  expect(listBox(world, 'cur')).toHaveLength(2)
})

// contract: a session start whose registration of the layer's tools fails submits no mod prompt for its mail, even at the idle ticks, leaves that mail unread, and names the cause in a toast, in /flow report and at the next prompt
test('a failed registration of the layer\'s tools submits no prompt and names its cause in a toast, in /flow report and at the prompt', async ($, on) => {
  const failure = { isArmed: false }
  const world = arrange(on, { beforeToolRegister: () => { if (failure.isArmed) throw new Error('registry closed') } })
  await callModTool($, 'unit_prompt', { number: 12, text: 'Never prompted.', kind: 'assign' })
  becomeUnit(world)
  failure.isArmed = true
  await startSession($)
  await world.clock.advance(3 * 61000)
  await settle(world)
  expect(world.prompts).toEqual([])
  expect(listBox(world, 'new')).toHaveLength(1)
  expect(world.toasts).toContainEqual(expect.stringMatching(/^the mod's delegation tools did not register: .+; the agent cannot send$/))
  expect(readStatusRow(await readFlowReport($), 'Tools')).toMatch(/^Tools {7}the mod's delegation tools did not register: .+; the agent cannot send/)
  expect(await typed($)).toMatch(/The delegation layer has a fault: Tools: the mod's delegation tools did not register: .+; the agent cannot send/)
})

// contract: a later session start, as a plugin reload or a restart raises, registers the layer's tools again and clears the failure from /flow report and the prompt, and the Stop delivers the mail that waited
test('a start after a failed registration registers the layer\'s tools, clears the failure and lets the Stop deliver the mail', async ($, on) => {
  const failure = { isArmed: false }
  const world = arrange(on, { beforeToolRegister: () => { if (failure.isArmed) throw new Error('registry closed') } })
  await callModTool($, 'unit_prompt', { number: 12, text: 'Delivered after the reload.', kind: 'assign' })
  becomeUnit(world)
  failure.isArmed = true
  await startSession($)
  expect(await readFlowReport($)).toContain('did not register')
  failure.isArmed = false
  await startSession($)
  await world.clock.advance(61000)
  await settle(world)
  expect(world.registeredTools.map(tool => tool.name)).toContain('send')
  expect(await readFlowReport($)).not.toContain('did not register')
  expect((await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never)).block).toContain('Delivered after the reload.')
  expect(await typed($)).not.toContain('did not register')
})

// contract: a registration of the layer's tools that does not answer within its bound holds back neither the start nor the tick, shows as not registered in /flow report and at the prompt, submits no prompt, and is applied once it answers, which clears it from both
test('a registration of the layer\'s tools that hangs past its bound is shown as not registered, and is applied once it answers', async ($, on) => {
  const hang = { isArmed: false, gate: createGate() }
  const world = arrange(on, { beforeToolRegister: () => hang.isArmed ? hang.gate.promise : undefined })
  await callModTool($, 'unit_prompt', { number: 12, text: 'Delivered once registered.', kind: 'assign' })
  becomeUnit(world)
  hang.isArmed = true
  const starting = startSession($)
  await world.clock.advance(30000)
  await starting
  const host = `${records}/dhost/${unitSession}.json`
  world.files.delete(host)
  await world.clock.advance(61000)
  await settle(world)
  // why: until a command or a prompt runs, only the layer's tick writes the record again, so its return shows that the tick ran while the registration hung.
  expect(world.files.has(host)).toBe(true)
  expect(readStatusRow(await readFlowReport($), 'Tools')).toContain('no answer within 30 s')
  expect(await typed($)).toMatch(/The delegation layer has a fault: Tools: .+no answer within 30 s/)
  hang.gate.open()
  await settle(world)
  expect(await readFlowReport($)).not.toContain('did not register')
  expect(await typed($)).not.toContain('did not register')
  expect(world.prompts).toEqual([])
})

// contract: a send under a caller-chosen id the mailbox already read is refused, and nothing is written
test('a send under a caller-chosen id already in cur/ is refused and writes nothing', async (_$, on) => {
  const world = arrange(on)
  await world.ready
  world.files.set(`${box}/cur/fixed-1.1.json`, '{}')
  const sent = await sendMail(createTestPort(world), { kind: 'assign', to: unitAt(12), issue: 12, body: 'Work.', id: 'fixed-1' })
  expect(sent.isOk).toBe(false)
  expect(listBox(world, 'new')).toEqual([])
})

// contract: a message the receiver acknowledges between the two listings of a state read never reads as none
test('a message moved from new/ to cur/ while its state is read reads as acknowledged, never none', async (_$, on) => {
  const moved = { isDone: false }
  const holder: { world?: World } = {}
  const world = arrange(on, { listFails: directory => {
    if (!moved.isDone && directory === `${box}/new` && holder.world) {
      moved.isDone = true
      holder.world.files.set(`${box}/cur/m1.1.json`, holder.world.files.get(`${box}/new/m1.1.json`) ?? '')
      holder.world.files.delete(`${box}/new/m1.1.json`)
    }
    return false
  } })
  holder.world = world
  await world.ready
  world.files.set(`${box}/new/m1.1.json`, '{}')
  expect(await readMailState(createTestPort(world), unitAt(12), 'm1')).toBe('acknowledged')
})
