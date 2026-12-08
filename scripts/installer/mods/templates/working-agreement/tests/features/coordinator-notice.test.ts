import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { Next } from 'claude-code'
import { noteSent } from '../../hooks/core/turn-evidence'
import { handleMailPromptSubmit } from '../../hooks/handlers/mail'
import { handleTurnStart } from '../../hooks/handlers/turn'
import { handleStop } from '../../hooks/handlers/worktree'

import { replyDeadlineMs } from '../../hooks/core/timing'
import { composeTurnNotice } from '../../hooks/domain/notice'
import { createEmptySession } from '../../hooks/domain/records'
import { handoffResumeLead } from '../../hooks/features/handoff'
import type { UnitTurn } from '../../hooks/domain/notice'
import { buildChanged, coordinator, verifyFile } from '../support/builders'
import { advanceTicks, callModTool, endTurn, enterNudge, inside, readFlowStatus, readPromptContext, readStatusRow, runFlowCommand } from '../support/helpers'
import { test } from '../support/kit'
import { mailNudge, mailBox, unitAt } from '../support/mail'
import { childCheckout, delegationCheckout, parChild, seedSpawnedChild } from '../support/parallel-worktrees'
import { coordinatorHost, createTestPort, createWorld, markSpawned, records, root, scopeFile, seedDelegation } from '../support/world'
import type { Options, World } from '../support/world'
import { createModuleHarness, newProcess, reloadModule } from '../support/reload'

/** A delegated unit's world and the options it runs on. */
interface ChildWorld { world: World; options: Options }

const coordinatorPane = 'w22:p8'
const turn: UnitTurn = { issues: [7], step: { id: 'code', label: 'Code', isHuman: false }, reason: 'answer' }
// why: a Fix keeps Triage, the user's step, current until GitHub labels its issue.
const atTriage: Options = { session: { flow: 'fix', info: { 1: { title: 'bug', labels: [] } } }, issueLabels: { 1: [] }, unit: { base: 'p1', baseBranch: 'par' } }
const triageNotice = '#1 is at the user\'s step Triage: run it in that unit\'s own terminal.'

/**
 * Builds child `a` as a unit inside herdr, delegated by coordinator `coord` from its pane unless told otherwise.
 * @param on - The test's engine hooks.
 * @param scope - The scope file, or null for none.
 * @param changes - Further world options.
 * @returns The world, and its options, which a test may change while the world runs.
 */
function createChild(on: Parameters<typeof createWorld>[0], scope: object | null = { v: 1, sessionId: 'coord', issues: [1], coversCreated: false, paneId: coordinatorPane, host: coordinatorHost },
  changes: Options = {}): ChildWorld {
  const options: Options = { ...parChild(), herdrEnv: inside, ...changes }
  const world = createWorld(on, childCheckout(), options)
  // why: the engine answers no classic hook itself; the session that hears the notification is the end of its chain.
  on('classic.Notification', () => ({}))
  if (scope) world.files.set(scopeFile('coord'), JSON.stringify(scope))
  markSpawned(world, [1])
  return { world, options }
}

/**
 * Reads the messages delivered to the coordinator's mailbox.
 * @param world - The world.
 * @returns The messages.
 */
const coordinatorMail = (world: World): Record<string, unknown>[] =>
  [...world.files.entries()].filter(([path]) => path.startsWith(`${records}/mail/coordinator-coord/new/`)).map(([, text]) => JSON.parse(text) as Record<string, unknown>)

/**
 * Reads the messages delivered to the user's mailbox.
 * @param world - The world.
 * @returns The messages.
 */
const userMail = (world: World): Record<string, unknown>[] =>
  [...world.files.entries()].filter(([path]) => path.startsWith(`${records}/mail/user/new/`)).map(([, text]) => JSON.parse(text) as Record<string, unknown>)

/**
 * Delivers a message from the coordinator into the unit's mailbox, as its send leaves it.
 * @param world - The world.
 * @param id - The message's id.
 * @param kind - Its kind.
 * @param body - Its text.
 */
function deliver(world: World, id: string, kind: string, body: string): void {
  world.files.set(`${mailBox(1)}/new/${id}.1.json`, JSON.stringify({ v: 2, id, kind, from: 'coordinator-coord', to: unitAt(1), issue: 1, in_reply_to: '', seq: 1,
    created_at: '2026-11-03T00:00:00.000Z', expects: '', attempt: 1, body, refs: [], author: 'agent', options: [] }))
}

/**
 * Raises the main agent's stop.
 * @param $ - The engine.
 * @param isActive - Whether the stop continues from an earlier block.
 * @returns What the hooks answered.
 */
const stop = ($: Engine, isActive = false): Promise<{ block?: string }> =>
  $.classic.Stop({ stop_hook_active: isActive, background_tasks: [] } as never) as Promise<{ block?: string }>

/**
 * Lists the prompts the mod sent to the coordinator's pane.
 * @param world - The world.
 * @returns Each prompt's text.
 */
const notices = (world: World): string[] =>
  world.herdrCalls.filter(call => call.argv[1] === 'agent' && call.argv[2] === 'prompt' && call.argv[3] === coordinatorPane).map(call => call.argv[4] ?? '')

test('a delegated unit at Integrate is not announced on its coordinator\'s pane: its Stop hook asks for its done', async ($, on) => {
  const { world } = createChild(on)
  await $.turn.start({ text: 'work', turnId: 't' })
  expect((await stop($)).block).toContain('turn ends at Integrate with no message to its coordinator')
  await endTurn($)
  expect(notices(world)).toEqual([])
})

// contract: a delegated unit at one of the user's steps tells the user's mailbox once per step with a mod-written inform, never the coordinator's pane, and a unit no scope delegates sends nothing
test('a unit at the user\'s step tells the user\'s mailbox once, never through herdr, and a unit no scope delegates sends nothing', async ($, on) => {
  const { world } = createChild(on, null, atTriage)
  await endTurn($)
  expect(userMail(world)).toEqual([])
  world.files.set(scopeFile('coord'), JSON.stringify({ v: 1, sessionId: 'coord', issues: [1], coversCreated: false, host: coordinatorHost }))
  await endTurn($)
  await endTurn($)
  expect(userMail(world)).toMatchObject([{ kind: 'inform', author: 'mod', from: unitAt(1), to: 'user', issue: 1, in_reply_to: '', body: triageNotice }])
  expect(notices(world)).toEqual([])
  expect(coordinatorMail(world)).toEqual([])
})

test('a session spawn did not start, though it declares a delegated issue, sends its coordinator nothing', async ($, on) => {
  const { world } = createChild(on)
  markSpawned(world, [1], 'unit')
  await endTurn($)
  await $.classic.Notification({ message: 'Claude needs your permission to use Bash', notification_type: 'permission_prompt' } as never)
  expect(notices(world)).toEqual([])
})

test('a failed send is sent again at the next turn end', async ($, on) => {
  const { world, options } = createChild(on, undefined, { ...atTriage, failing: `mkdir -p -- ${records}/mail/user` })
  await endTurn($)
  expect(userMail(world)).toHaveLength(0)
  delete options.failing
  await endTurn($)
  await endTurn($)
  expect(userMail(world)).toHaveLength(1)
})

test('a permission dialog in a delegated unit sends its coordinator a mod-written inform, never typed into its pane', async ($, on) => {
  const { world } = createChild(on)
  await $.classic.Notification({ message: 'Claude needs your permission to use Bash', notification_type: 'permission_prompt' } as never)
  expect(notices(world)).toEqual([])
  expect(coordinatorMail(world)).toMatchObject([{ kind: 'inform', author: 'mod', from: unitAt(1), to: 'coordinator-coord', issue: 1, in_reply_to: '',
    body: '#1 is blocked on a permission dialog: read its pane.' }])
})

test('a turn ending on an API error sends its coordinator one mod-written inform, without herdr', async ($, on) => {
  const { world } = createChild(on, undefined, { herdrEnv: {} })
  await $.turn.complete({ reason: 'error', answer: '', durationMs: 0, isAborted: false, turnId: 't' })
  await $.turn.complete({ reason: 'error', answer: '', durationMs: 0, isAborted: false, turnId: 't' })
  expect(coordinatorMail(world)).toMatchObject([{ kind: 'inform', author: 'mod', body: '#1 is blocked: its turn ended on an API error; read its pane.' }])
})

test('a unit whose mod tools did not register tells its coordinator at its turn end, once, whatever the turn ended on', async ($, on) => {
  const { world } = createChild(on, undefined, { beforeToolRegister: () => { throw new Error('registry closed') } })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.turn.complete({ reason: 'aborted', answer: '', durationMs: 0, isAborted: true, turnId: 't' })
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 't2' })
  expect(coordinatorMail(world)).toMatchObject([{ kind: 'inform', author: 'mod', to: 'coordinator-coord',
    body: expect.stringMatching(/^#1's mod tools did not register in its session \(.+\), so it can neither send nor run Verify; a restart of its session retries the registration: ask the user to restart it\.$/) }])
})

test('/flow report lists the notices a unit sent', async ($, on) => {
  const world = createWorld(on, delegationCheckout(), { session: coordinator })
  await seedSpawnedChild(world)
  world.files.set(`${records}/notices/a.json`, JSON.stringify({ v: 1, key: 'k', text: 't', isSent: true, sent: ['#2 reached Commit: Verify passed on abcdef0; it commits next.'] }))
  const text = (await runFlowCommand($, 'report')).text ?? ''
  expect(text).toContain('Notice      #2 reached Commit: Verify passed on abcdef0; it commits next.')
  expect(text).toMatch(/#1 · par\n[^#]*Notice\s+none/)
})

// contract: /flow report lists a unit's tools notice once sent, kept by its mail address whether or not the unit declared a branch
test('/flow report lists a sent tools notice', async ($, on) => {
  const world = createWorld(on, delegationCheckout(), { session: coordinator })
  await seedSpawnedChild(world)
  world.files.set(`${records}/notices/tools-${unitAt(2)}.json`, JSON.stringify({ v: 1, key: 'tools:1', text: '#2\'s mod tools did not register in its session (closed).', id: 'i1', isSent: true }))
  expect((await runFlowCommand($, 'report')).text ?? '').toContain('Notice      #2\'s mod tools did not register in its session (closed).')
})

test('the same turn composes byte-identical notices, only for what the agent does not report', () => {
  expect(composeTurnNotice(turn)).toEqual(composeTurnNotice({ ...turn }))
  expect(composeTurnNotice({ ...turn, step: { id: 'integrate', label: 'Integrate', isHuman: false } })).toBeNull()
  expect(composeTurnNotice({ ...turn, step: { id: 'spec', label: 'Spec', isHuman: true } }))
    .toEqual({ key: 'user:spec', text: '#7 is at the user\'s step Spec: run it in that unit\'s own terminal.', to: 'user' })
  expect(composeTurnNotice({ ...turn, reason: 'error' }))
    .toEqual({ key: 'blocked:error', text: '#7 is blocked: its turn ended on an API error; read its pane.', to: 'coordinator' })
  expect(composeTurnNotice(turn)).toBeNull()
  expect(composeTurnNotice({ ...turn, step: { id: 'commit', label: 'Commit', isHuman: false } })).toBeNull()
  expect(composeTurnNotice({ ...turn, reason: 'aborted' })).toBeNull()
})

test('a unit ending its turns away from the user\'s steps is never announced: its agent reports with send', async ($, on) => {
  const { world } = createChild(on, undefined, { unit: { base: 'p1', baseBranch: 'par' } })
  await endTurn($, 'Which store?')
  await endTurn($, 'Which branch?')
  expect(notices(world)).toEqual([])
  expect(coordinatorMail(world)).toEqual([])
})

test('a delegated unit whose turn ends with no message is asked once per state to send one', async ($, on) => {
  createChild(on, undefined, { unit: { base: 'p1', baseBranch: 'par' } })
  await $.turn.start({ text: 'work', turnId: 't' })
  expect((await stop($)).block).toContain('with no message to its coordinator')
  expect((await stop($, true)).block).toBeUndefined()
  await $.turn.start({ text: 'more work', turnId: 't2' })
  expect((await stop($)).block).toBeUndefined()
})

// contract: a unit no scope covers ends a turn with no message unasked, and sends its coordinator nothing
test('a unit no scope covers ends a silent turn with no block and no coordinator mail', async ($, on) => {
  const { world } = createChild(on, null, { unit: { base: 'p1', baseBranch: 'par' } })
  await $.turn.start({ text: 'work', turnId: 't' })
  expect((await stop($)).block).toBeUndefined()
  expect(coordinatorMail(world)).toEqual([])
})

// contract: a unit whose only scope file cannot be parsed, so no scope covers it, ends a turn with no message unasked, and sends its coordinator nothing
test('a unit whose only scope file is unparsable ends a silent turn with no block and no coordinator mail', async ($, on) => {
  const { world } = createChild(on, null, { unit: { base: 'p1', baseBranch: 'par' } })
  world.files.set(scopeFile('coord'), '{')
  await $.turn.start({ text: 'work', turnId: 't' })
  expect((await stop($)).block).toBeUndefined()
  expect(coordinatorMail(world)).toEqual([])
})

test('a turn that sent a message ends, and a unit waiting on its own question is not asked again', async ($, on) => {
  const { world } = createChild(on, undefined, { unit: { base: 'p1', baseBranch: 'par' } })
  await $.turn.start({ text: 'work', turnId: 't' })
  expect((await callModTool($, 'send', { kind: 'question', body: 'Store A or B?' })).isError).toBe(false)
  expect((await stop($)).block).toBeUndefined()
  await $.turn.start({ text: 'the user asks something else', turnId: 't2' })
  expect((await stop($)).block).toBeUndefined()
  expect(coordinatorMail(world)).toMatchObject([{ kind: 'question', author: 'agent', from: unitAt(1) }])
})

// contract: the awaited set is read strictly on both mailboxes: a unit waiting on its question whose coordinator's mailbox holds a message file that does not parse is not taken as waiting, so its silent turn is asked for a message
test('a unit waiting on its question is asked for a message once its coordinator\'s mailbox cannot be read strictly', async ($, on) => {
  const { world } = createChild(on, undefined, { unit: { base: 'p1', baseBranch: 'par' } })
  await $.turn.start({ text: 'work', turnId: 't' })
  expect((await callModTool($, 'send', { kind: 'question', body: 'Store A or B?' })).isError).toBe(false)
  expect((await stop($)).block).toBeUndefined()
  world.files.set(`${records}/mail/coordinator-coord/cur/x.1.json`, '{"v":2')
  await $.turn.start({ text: 'the user asks something else', turnId: 't2' })
  expect((await stop($)).block).toContain('with no message to its coordinator')
})

// contract: a question an ended lifetime of the unit sent, from its old address, is neither awaited nor owed by the unit's next lifetime
test('a question sent before the unit\'s retirement no longer counts as awaited, so the new unit is asked for a message', async ($, on) => {
  const { world } = createChild(on, undefined, { unit: { base: 'p1', baseBranch: 'par' } })
  world.files.set(`${records}/mail/coordinator-coord/cur/q.1.json`, JSON.stringify({ v: 2, id: 'q', kind: 'question', from: unitAt(1), to: 'coordinator-coord', issue: 1,
    in_reply_to: '', seq: 1, created_at: '2026-11-03T00:00:00.000Z', expects: '', attempt: 1, body: 'A or B?', refs: [], author: 'agent', options: [] }))
  await $.turn.start({ text: 'work', turnId: 't' })
  expect((await stop($)).block).toBeUndefined()
  // why: a completed retirement removes the record, and the next spawn draws another epoch, so the unit's address is new.
  const record = JSON.parse(world.files.get(`${records}/spawn/1.json`) ?? '{}') as Record<string, unknown>
  world.files.set(`${records}/spawn/1.json`, JSON.stringify({ ...record, mailEpoch: 'ffffffffffffffff' }))
  await $.turn.start({ text: 'work', turnId: 't2' })
  expect((await stop($)).block).toContain('with no message to its coordinator')
})

// contract: spawn's start prompt, exactly mail <id> waiting, is a wake: an inform waiting at a resume enters with it, the mod submits no prompt for it, and that inform-only turn is not asked for a message
test('an inform waiting when the unit resumes enters with spawn\'s start prompt, and its turn ends without being asked for a message', async ($, on) => {
  const { world } = createChild(on, undefined, { unit: { base: 'p1', baseBranch: 'par' } })
  deliver(world, 'f0a1', 'inform', 'FYI: the parent moved.')
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.classic.SessionStart({ source: 'resume' } as never)
  await world.clock.advance(61000)
  await world.clock.settle()
  expect(world.prompts).toEqual([])
  const prompt = await $.classic.UserPromptSubmit({ prompt: 'mail f0a1 waiting', permission_mode: 'default' } as never) as { additionalContext?: string[] }
  expect(prompt.additionalContext?.join('\n')).toContain('FYI: the parent moved.')
  await $.turn.start({ text: 'mail f0a1 waiting', turnId: 't' })
  expect((await stop($)).block).toBeUndefined()
})

// contract: an empty nudge turn in which the model calls a tool is a work turn, so its turn end is asked for a message
test('an empty nudge turn that runs a tool is asked for a message at its end', async ($, on) => {
  createChild(on, undefined, { unit: { base: 'p1', baseBranch: 'par' } })
  await $.classic.UserPromptSubmit({ prompt: mailNudge, permission_mode: 'default' } as never)
  await $.turn.start({ text: mailNudge, turnId: 't' })
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect((await stop($)).block).toContain('with no message to its coordinator')
})

// contract: a subagent's tool call is not the model working, so an empty nudge turn stays exempt from the turn-end ask
test('an empty nudge turn in which only a subagent runs a tool ends without being asked for a message', async ($, on) => {
  createChild(on, undefined, { unit: { base: 'p1', baseBranch: 'par' } })
  await $.classic.UserPromptSubmit({ prompt: mailNudge, permission_mode: 'default' } as never)
  await $.turn.start({ text: mailNudge, turnId: 't' })
  await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'a1' } as never)
  expect((await stop($)).block).toBeUndefined()
})

// contract: a nudge turn that found no mail asks for nothing, so its turn end is not asked for a message; mail its Stop delivers ends that exemption
test('an empty nudge turn ends without being asked for a message, until its Stop delivers mail', async ($, on) => {
  const { world } = createChild(on, undefined, { unit: { base: 'p1', baseBranch: 'par' } })
  const prompt = await $.classic.UserPromptSubmit({ prompt: mailNudge, permission_mode: 'default' } as never) as { additionalContext?: string[]; block?: string }
  expect(prompt.block).toBeUndefined()
  expect(prompt.additionalContext?.join('\n')).toContain('No mail is waiting')
  await $.turn.start({ text: mailNudge, turnId: 't' })
  expect((await stop($)).block).toBeUndefined()
  await $.classic.UserPromptSubmit({ prompt: mailNudge, permission_mode: 'default' } as never)
  await $.turn.start({ text: mailNudge, turnId: 't2' })
  deliver(world, 'work', 'assign', 'Fix the parser.')
  expect((await stop($)).block).toContain('Fix the parser.')
  expect((await stop($, true)).block).toContain('with no message to its coordinator')
})

// contract: a nudge the unit's own tick sends during an empty nudge turn passes the unit's tool guard untouched: it changes no turn flag, so that turn still ends without being asked for a message
test('a reminder the unit sends during an empty nudge turn leaves that turn exempt from the turn-end ask', async ($, on) => {
  const { world } = createChild(on, undefined, { unit: { base: 'p1', baseBranch: 'par' } })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  expect((await callModTool($, 'send', { kind: 'question', body: 'Memory or disk?' })).isError).toBe(false)
  const [asked] = [...world.files.keys()].filter(path => path.startsWith(`${records}/mail/coordinator-coord/new/`))
  world.modified.set(asked!, world.clock.now())
  await $.classic.UserPromptSubmit({ prompt: mailNudge, permission_mode: 'default' } as never)
  await $.turn.start({ text: mailNudge, turnId: 't' })
  await world.clock.advance(replyDeadlineMs + 61000)
  await world.clock.settle()
  const reminder = world.sends.find(sent => sent.text.includes('(reminder, process '))
  expect(reminder?.deny).toBeUndefined()
  expect((await stop($)).block).toBeUndefined()
})

test('a unit at one of the user\'s steps is not asked for a message', async ($, on) => {
  createChild(on, undefined, atTriage)
  await $.turn.start({ text: 'work', turnId: 't' })
  expect((await stop($)).block).toBeUndefined()
})

test('a nudge turn that delivered only informs ends without being asked for a message', async ($, on) => {
  const { world } = createChild(on, undefined, { unit: { base: 'p1', baseBranch: 'par' } })
  deliver(world, 'fyi', 'inform', 'FYI: the parent moved.')
  const prompt = await $.classic.UserPromptSubmit({ prompt: mailNudge, permission_mode: 'default' } as never) as { additionalContext?: string[] }
  expect(prompt.additionalContext?.join('\n')).toContain('FYI: the parent moved.')
  await $.turn.start({ text: mailNudge, turnId: 't' })
  expect((await stop($)).block).toBeUndefined()
})

// contract: R2 — a background command's completion notification is no wake: its turn is judged at its end like any other and is asked for a message
test('a turn a background command\'s completion starts is asked for a message at its end', async ($, on) => {
  createChild(on, undefined, { unit: { base: 'p1', baseBranch: 'par' } })
  const completion = '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n<summary>Background command "make" completed</summary>\n</task-notification>'
  const prompt = await $.classic.UserPromptSubmit({ prompt: completion, permission_mode: 'default' } as never) as { additionalContext?: string[] }
  expect(prompt.additionalContext?.join('\n') ?? '').not.toContain('No mail is waiting')
  await $.turn.start({ text: completion, turnId: 't' })
  expect((await stop($)).block).toContain('with no message to its coordinator')
})

// contract: R2 — none of the ordinary prompts counts as the mod's own prompt: each enters without the flow line the mod adds to its own, which the handoff continuation gets
test('ordinary prompts enter without the flow line the mod\'s own prompt gets', async ($, on) => {
  createChild(on, undefined, { unit: { base: 'p1', baseBranch: 'par' } })
  const enter = async (prompt: string): Promise<string> =>
    ((await $.classic.UserPromptSubmit({ prompt, permission_mode: 'default' } as never)) as { additionalContext?: string[] }).additionalContext?.join('\n') ?? ''
  expect(await enter(`${handoffResumeLead}/tmp/handoff.md. Read it first, then follow its suggested skills.`)).toContain('current step:')
  for (const prompt of [`${mailNudge}\nAnd do this too.`, '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n<summary>Background command "make" completed</summary>\n</task-notification>',
    '<task-notification>\n<task-id>m1</task-id>\n<status>failed</status>\n<summary>Monitor "other feed" script failed (exit 3)</summary>\n</task-notification>',
    '[Cross-session delivery notice] Do not resend now: one of your messages to another session was dropped at that session\'s inbox.']) {
    expect({ prompt, hasFlowLine: (await enter(prompt)).includes('current step:') }).toEqual({ prompt, hasFlowLine: false })
  }
})

// contract: the turn-end ask offers an inform when no assign or cancel is owed, never naming an owed step, and names done with the owed assign's id otherwise; each once per state
test('the turn-end ask offers an inform unless an assign is owed, never names a step, and asks once per state', async ($, on) => {
  const { world } = createChild(on, undefined, { unit: { base: 'p1', baseBranch: 'par' } })
  await $.turn.start({ text: 'work', turnId: 't' })
  const idle = (await stop($)).block
  expect(idle).toContain('inform for a report')
  expect(idle).not.toContain('done')
  expect((await stop($, true)).block).toBeUndefined()
  world.files.set(`${mailBox(1)}/cur/zq9.1.json`, JSON.stringify({ v: 2, id: 'zq9', kind: 'step', from: 'coordinator-coord', to: unitAt(1), issue: 1, in_reply_to: '',
    seq: 1, created_at: '2026-11-03T00:00:00.000Z', expects: '', attempt: 1, body: '/flow approve x', refs: [], author: 'agent', options: [] }))
  // why: a done the mod kept for a resend leaves the step claimed and owed, and the mod, not the agent, closes it.
  world.files.set(`${records}/owed/zq9.json`, JSON.stringify({ step: 'zq9', replyId: 'zq9-re-1', to: 'coordinator-coord', issue: 1, outcome: 'Step zq9 applied.',
    attempts: 0, error: '', isTold: false }))
  await $.turn.start({ text: 'more work', turnId: 't2' })
  const stepped = (await stop($)).block
  expect(stepped).toContain('inform for a report')
  expect(stepped).not.toContain('zq9')
  expect(stepped).not.toContain('done')
  expect((await stop($, true)).block).toBeUndefined()
  deliver(world, 'job', 'assign', 'Build it.')
  await $.classic.UserPromptSubmit({ prompt: mailNudge, permission_mode: 'default' } as never)
  await $.turn.start({ text: mailNudge, turnId: 't3' })
  const owed = (await stop($)).block
  expect(owed).toContain('done in reply to assign job')
  expect(owed).not.toContain('inform')
  expect((await stop($, true)).block).toBeUndefined()
})

// contract: a turn end whose owed mail cannot be listed says so and how to check, and offers neither done nor inform, whose legality it cannot establish, once per state
test('a turn end whose mailbox cannot be listed offers only question or blocked and says the owed mail is unknown, once', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = createChild(on, undefined, { unit: { base: 'p1', baseBranch: 'par' }, listFails: directory => fault.isArmed && directory === `${mailBox(1)}/cur` })
  world.files.set(`${mailBox(1)}/cur/job.1.json`, JSON.stringify({ v: 2, id: 'job', kind: 'assign', from: 'coordinator-coord', to: unitAt(1), issue: 1, in_reply_to: '',
    seq: 1, created_at: '2026-11-03T00:00:00.000Z', expects: '', attempt: 1, body: 'Build it.', refs: [], author: 'agent', options: [] }))
  fault.isArmed = true
  await $.turn.start({ text: 'work', turnId: 't' })
  const blocks = [(await stop($)).block, (await stop($, true)).block].filter(Boolean).join('\n')
  expect(blocks).toContain('so whether an assign or cancel waits on its done is unknown, and so is whether done or inform is legal now; check with ls')
  expect(blocks).toContain('Report with send before you end it: question for a decision')
  expect(blocks).not.toContain('inform for a report')
  expect(blocks).not.toContain('done in reply to')
  expect((await stop($, true)).block).toBeUndefined()
})

// contract: a turn end whose owed mailbox lists but one of its message files cannot be read names that file and how to check it, never a listing failure, and offers neither done nor inform
test('a turn end whose owed message cannot be read names the file, not a listing, and offers only question or blocked, once', async ($, on) => {
  const fault = { isArmed: false }
  const job = `${mailBox(1)}/cur/job.1.json`
  const { world } = createChild(on, undefined, { unit: { base: 'p1', baseBranch: 'par' }, failRead: path => fault.isArmed && path === job })
  world.files.set(job, JSON.stringify({ v: 2, id: 'job', kind: 'assign', from: 'coordinator-coord', to: unitAt(1), issue: 1, in_reply_to: '',
    seq: 1, created_at: '2026-11-03T00:00:00.000Z', expects: '', attempt: 1, body: 'Build it.', refs: [], author: 'agent', options: [] }))
  fault.isArmed = true
  await $.turn.start({ text: 'work', turnId: 't' })
  const blocks = [(await stop($)).block, (await stop($, true)).block].filter(Boolean).join('\n')
  expect(blocks).toContain(`The mod could not read job.1.json in ${mailBox(1)}/cur, which this unit's owed mail is read from`)
  expect(blocks).toContain(`check with cat ${job}. Report with send before you end it: question for a decision`)
  expect(blocks).not.toContain('could not list')
  expect(blocks).not.toContain('inform for a report')
  expect(blocks).not.toContain('done in reply to')
  expect((await stop($, true)).block).toBeUndefined()
})

test('a unit back in a state it was already asked about is not asked again', async ($, on) => {
  const { world } = createChild(on, undefined, { unit: { base: 'p1', baseBranch: 'par' } })
  await $.turn.start({ text: 'work', turnId: 't' })
  expect((await stop($)).block).toContain('with no message to its coordinator')
  deliver(world, 'job', 'assign', 'Build it.')
  await $.classic.UserPromptSubmit({ prompt: mailNudge, permission_mode: 'default' } as never)
  await $.turn.start({ text: mailNudge, turnId: 't2' })
  expect((await stop($)).block).toContain('done in reply to assign job once it is finished')
  expect((await callModTool($, 'send', { kind: 'done', in_reply_to: 'job', body: 'Built.' })).isError).toBe(false)
  await $.turn.start({ text: 'later', turnId: 't3' })
  expect((await stop($)).block).toBeUndefined()
})

// contract: the parent the issue sync recorded keeps a unit delegated through a GitHub outage and a reload during it: its permission-dialog notice is still sent, and neither its prompt line nor its Delegation row changes
test('a unit whose sub-issue\'s parent was synced once stays delegated through an outage and a reload during it', async ($, on) => {
  const github = { isDown: false }
  const { world } = createChild(on, undefined, { parents: { 11: 1 }, gh: () => github.isDown ? { exitCode: 1, stderr: 'offline' } : undefined,
    session: { flow: 'fix', issues: [1, 11], info: { 1: { title: 'bug', labels: [] }, 11: { title: 'sub', labels: [] } } } })
  const row = readStatusRow(await readFlowStatus($), 'Delegation')
  expect(row).toContain('Delegation  on')
  expect(await readPromptContext($)).toContain('This unit is delegated')
  expect(world.sessions.get('sid')?.info[11]).toMatchObject({ parent: 1 })
  github.isDown = true
  await reloadModule(createModuleHarness(world))
  await $.classic.Notification({ message: 'Claude needs your permission to use Bash', notification_type: 'permission_prompt' } as never)
  expect(coordinatorMail(world)).toMatchObject([{ kind: 'inform', author: 'mod', issue: 1, body: '#1 #11 is blocked on a permission dialog: read its pane.' }])
  expect(await readPromptContext($)).toContain('This unit is delegated')
  expect(readStatusRow(await readFlowStatus($), 'Delegation')).toBe(row)
})

// contract: A10 counts only a message sent after the last mail the turn took, so a turn that sent a question, took its answer and ends waiting at a non-user step is asked once to report
test('a unit turn that took the answer to its question and ends at Diagnose is asked once for a report', async ($, on) => {
  const { world } = createChild(on, undefined, { session: { flow: 'fix', info: { 1: { title: 'bug', labels: ['ready-for-agent'] } } }, issueLabels: { 1: ['ready-for-agent'] },
    unit: { base: 'p1', baseBranch: 'par' } })
  await $.turn.start({ text: 'work', turnId: 't' })
  expect((await callModTool($, 'send', { kind: 'question', body: 'Store A or B?' })).isError).toBe(false)
  const question = coordinatorMail(world)[0]
  world.files.set(`${mailBox(1)}/new/ans.1.json`, JSON.stringify({ v: 2, id: 'ans', kind: 'answer', from: 'coordinator-coord', to: unitAt(1), issue: 1,
    in_reply_to: question?.id, seq: 1, created_at: '2026-11-03T00:00:00.000Z', expects: '', attempt: 1, body: 'Store A.', refs: [], author: 'agent', options: [] }))
  expect((await stop($)).block).toContain('Store A.')
  expect((await stop($, true)).block).toContain('turn ends at Diagnose with no message to its coordinator')
  expect((await stop($, true)).block).toBeUndefined()
})

// contract: A10's claim re-checks the turn as it stands in its compare-and-set: a message sent after the turn end's first check, while it read the coordinator's mailbox, leaves the turn reported, so its Stop is not blocked
test('a send that lands after the turn end read the mailboxes, before its claim, gets no block', async (_$, on) => {
  const { world } = createChild(on, undefined, { unit: { base: 'p1', baseBranch: 'par' } })
  const base = createTestPort(world)
  // why: armed once the turn end listed the coordinator's mailbox, which comes after its first check of the turn, so the send lands only before the claim's re-check.
  const race = { isListed: false, isSent: false }
  const harness = createModuleHarness(world, {
    files: { ...base.files, list: async directory => {
      if (directory.includes('/mail/coordinator-coord/')) race.isListed = true
      return base.files.list(directory)
    } },
    updateProcessState: async change => {
      if (race.isListed && !race.isSent) {
        race.isSent = true
        noteSent()
      }
      return base.updateProcessState(change)
    },
  })
  await newProcess(harness)
  await handleTurnStart(harness.port, { text: 'work', turnId: 't' } as never, (async () => ({ turnId: 't' })) as unknown as Next<'turn.start'>)
  race.isListed = false
  const result = await handleStop(harness.port, { stop_hook_active: false, background_tasks: [] } as never, (async () => ({})) as unknown as Next<'classic.Stop'>) as { block?: string }
  expect({ isSent: race.isSent, block: result.block }).toEqual({ isSent: true, block: undefined })
})

// contract: a peer prompt (a nudge) entering inside a running turn writes no turn change and holds nothing: two ticks later the pane shows no Process hold row, and the turn end still judges the turn
test('a nudge entering inside a running turn holds nothing, and the turn end still asks for a message', async ($, on) => {
  const { world } = createChild(on, undefined, { unit: { base: 'p1', baseBranch: 'par' } })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.turn.start({ text: 'work', turnId: 't' })
  await $.classic.UserPromptSubmit({ prompt: mailNudge, permission_mode: 'default' } as never)
  await advanceTicks(world, 3)
  expect((world.views.at(-1)?.notes ?? []).filter(note => note.key === 'Process')).toEqual([])
  expect((await stop($)).block).toContain('with no message to its coordinator')
})

// contract: A22: a unit whose Verify needs the user's approval is told to send blocked and end its turn; nothing wakes it but the coordinator's message after the approval: the coordinator's send of its answer nudges the unit, the nudge delivers it, and the unit's Verify then runs
test('a unit whose Verify needs approval sends blocked, and the coordinator\'s answer after the approval nudges it to run Verify', async ($, on) => {
  const world = createWorld(on, buildChanged(), { verifyFile })
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  seedDelegation(world, 'coord', [1])
  world.seedChat('coord', { ...createEmptySession('coord'), role: 'coordinator' })
  await $.turn.start({ text: 'work', turnId: 't' })
  const refused = (await callModTool($, 'verify')).text
  expect(refused).toContain('send blocked to the coordinator naming that command, then end your turn')
  expect((await callModTool($, 'send', { kind: 'blocked', body: 'Verify waits on the config approval.' })).isError).toBe(false)
  await endTurn($)
  world.approveConfig(verifyFile)
  await advanceTicks(world, 2)
  expect(world.prompts).toEqual([])
  const blocked = coordinatorMail(world).find(mail => mail.kind === 'blocked')!
  const unit = world.chat.id
  world.chat.id = 'coord'
  const sends = world.sends.length
  expect((await callModTool($, 'send', { kind: 'answer', in_reply_to: String(blocked.id), body: 'The user approved the config: run Verify.' })).isError).toBe(false)
  expect(world.sends.slice(sends).map(send => send.text)).toEqual([`mail ${String(blocked.id)}-re-coordinator-coord.1 for ${unitAt(1)}`])
  world.chat.id = unit
  expect(await enterNudge($, world)).toContain('The user approved the config: run Verify.')
  await $.turn.start({ text: 'wake', turnId: 't2' })
  expect((await callModTool($, 'verify')).text).toContain('Verify passed')
})

// contract: A10: mail made only of informs asks for nothing, so a turn that sent its done and then took an inform at its Stop block still counts as reported, and its turn end is not asked
test('a turn that sent its done and then took only an inform at its Stop is not asked for a message', async ($, on) => {
  const { world } = createChild(on, undefined, { unit: { base: 'p1', baseBranch: 'par' } })
  world.files.set(`${mailBox(1)}/cur/job.1.json`, JSON.stringify({ v: 2, id: 'job', kind: 'assign', from: 'coordinator-coord', to: unitAt(1), issue: 1, in_reply_to: '',
    seq: 1, created_at: '2026-11-03T00:00:00.000Z', expects: '', attempt: 1, body: 'Build it.', refs: [], author: 'agent', options: [] }))
  await $.turn.start({ text: 'work', turnId: 't' })
  expect((await callModTool($, 'send', { kind: 'done', in_reply_to: 'job', body: 'Built.' })).isError).toBe(false)
  deliver(world, 'n1', 'inform', 'FYI: the parent moved.')
  expect((await stop($)).block).toContain('FYI: the parent moved.')
  expect((await stop($, true)).block).toBeUndefined()
})

// contract: the flags a wake hands the turn it starts never outlive the prompt: a later prompt, even one a hook blocks, clears them, so a turn that starts after it is not taken for the wake's inform-only turn
test('an inform-only wake whose turn never started hands its flags to no later turn, even past a blocked prompt', async (_$, on) => {
  const { world } = createChild(on, undefined, { unit: { base: 'p1', baseBranch: 'par' } })
  const harness = createModuleHarness(world)
  await newProcess(harness)
  deliver(world, 'n1', 'inform', 'FYI: the parent moved.')
  const enter = (prompt: string, block?: string): Promise<unknown> => handleMailPromptSubmit(harness.port, { prompt, permission_mode: 'default' } as never,
    (async () => block ? { block } : {}) as unknown as Next<'classic.UserPromptSubmit'>)
  await enter(mailNudge)
  await enter('typed by the user', 'a later hook blocked it')
  await handleTurnStart(harness.port, { text: 'work', turnId: 't' } as never, (async () => ({ turnId: 't' })) as unknown as Next<'turn.start'>)
  const result = await handleStop(harness.port, { stop_hook_active: false, background_tasks: [] } as never, (async () => ({})) as unknown as Next<'classic.Stop'>) as { block?: string }
  expect(result.block).toContain('with no message to its coordinator')
})
