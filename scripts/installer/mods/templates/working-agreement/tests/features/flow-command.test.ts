import type { PromptOrigin } from 'claude-code'
import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { test } from '../support/kit'
import { approvalCommand, diagnoseRuns, diagnosisComment, noFlow, trivialFlow, verifyFile, verifyId } from '../support/builders'
import { advanceTicks, readCurrentStep, runFlowCommand, startSession, takeDraft } from '../support/helpers'
import { callNoun, nounCaller } from '../support/noun-caller'
import { createTestPort, createWorld, records, root } from '../support/world'
import type { Options } from '../support/world'
import { boxDiffers, offerStartPrompt } from '../../hooks/core/prompt-box'
import { handleFlowCommand } from '../../hooks/handlers/flow-command'

const userOnly = ['trivial', 'follow-up #1', 'handoff', 'skip code reviewed']
test('the user-only /flow subcommands are refused unless typed at the prompt', async ($, on) => {
  createWorld(on, { branch: 'feat' })
  for (const args of userOnly) {
    const result = await runFlowCommand($, args, { kind: 'plugin', name: 'working-agreement' })
    expect(result.text, args).toContain("is the user's to run at the local terminal")
  }
})

const agentOrigins: PromptOrigin[] = [{ kind: 'peer' }, { kind: 'peer-send-message' }, { kind: 'projects-relay' }, { kind: 'coordinator' },
  { kind: 'channel', server: 'slack' }, { kind: 'plugin', name: 'other' }, { kind: 'sdk' }, { kind: 'scheduled-trigger' }, { kind: 'task-notification' },
  { kind: 'observer' }, { kind: 'unclassified' } as PromptOrigin]

// contract: when allowRemoteCommands cannot be read, a Remote Control /flow trivial is refused as off, and the refusal says the read failed
test('a bridge /flow trivial is refused, naming the failed read, while allowRemoteCommands is unreadable', async ($, on) => {
  createWorld(on, { branch: 'feature' }, { session: noFlow, allowRemoteCommands: 'unreadable' })
  const { text } = await runFlowCommand($, 'trivial', { kind: 'bridge' })
  expect(text).toContain('/flow trivial arrived through Remote Control: working-agreement.allowRemoteCommands could not be read, so it counts as off.')
})

for (const [setting, kind] of [[true, 'allowed'], [false, 'denied'], [undefined, 'denied'], ['unreadable', 'unknown']] as const) {
  // group: Op 8
  // contract: op 8, called from another plugin's hook as the delegation layer calls it, answers its closed union: allowed while allowRemoteCommands is on, denied while it is off or unset, unknown while it cannot be read
  test(`op 8 answers ${kind} while allowRemoteCommands is ${String(setting)}`, { plugins: [nounCaller] }, async ($, on) => {
    createWorld(on, { branch: 'feat' }, { allowRemoteCommands: setting })
    expect(await callNoun($, 'allowRemoteCommands')).toEqual({ kind })
  })
}

// contract: with allowRemoteCommands on, a human-only /flow command through Remote Control runs and says so in its answer
test('a bridge /flow trivial is accepted while allowRemoteCommands is on', async ($, on) => {
  createWorld(on, { branch: 'feature' }, { session: noFlow, allowRemoteCommands: true })
  const { text } = await runFlowCommand($, 'trivial', { kind: 'bridge' })
  expect(text).toContain('Flow declared: Trivial change')
  expect(text).toContain('(via Remote Control)')
})

const settingChange = { key: 'working-agreement.allowRemoteCommands', provider: { plugin: 'working-agreement', tier: 'user' } } as const

// contract: allowRemoteCommands changes only from the local terminal's /config; a Remote Control or plugin change is refused either way
test('a change to allowRemoteCommands from Remote Control or a plugin is refused, and from the terminal accepted', async ($, on) => {
  createWorld(on, { branch: 'feat' })
  on('config.set', (_$, e) => ({ value: e.value }))
  for (const value of [true, false]) {
    for (const origin of [{ kind: 'bridge' }, { kind: 'plugin', name: 'other' }] as const) {
      const { deny } = await $.config.set({ ...settingChange, value, previous: !value, origin })
      expect(deny, `${origin.kind} → ${String(value)}`).toContain('working-agreement.allowRemoteCommands changes only at the local terminal')
    }
    expect(await $.config.set({ ...settingChange, value, previous: !value, origin: { kind: 'composer' } })).toEqual({ value })
  }
})

for (const allowRemoteCommands of [false, true]) {
  // contract: an agent or relay origin is refused /flow trivial whatever allowRemoteCommands holds, and the refusal names it
  test(`agent origins are refused /flow trivial while allowRemoteCommands is ${String(allowRemoteCommands)}`, async ($, on) => {
    createWorld(on, { branch: 'feature' }, { session: noFlow, allowRemoteCommands })
    for (const origin of agentOrigins) {
      const { text } = await runFlowCommand($, 'trivial', origin)
      expect(text, origin.kind).toContain(`/flow trivial is the user's to run at the local terminal; it arrived from origin ${origin.kind}`)
    }
  })
}

// contract: the core registers /flow and no other command, and its description and argument hint name the core's subcommands
test('/flow registration names every handler subcommand', async ($, on) => {
  const { registeredCommands } = createWorld(on, { branch: 'feat' })
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  expect(registeredCommands.map(command => command.name)).toEqual(['flow'])
  const flow = registeredCommands.find(command => command.name === 'flow')
  for (const subcommand of ['status', 'handoff', 'trivial', 'follow-up', 'skip', 'approve']) {
    expect(flow?.description).toContain(subcommand)
    expect(flow?.argumentHint).toContain(subcommand)
  }
})

const closing = { number: 5, state: 'OPEN', headRefName: 'feature', isCrossRepository: false, baseRepository: { nameWithOwner: 'owner/repo' } }

const startTail = ' Start the current step.'

/** Each `/flow` step start the composer gives: the command, its checkout and records, the start's lead and the step its entry names. */
const stepStarts = [
  { args: 'follow-up #1', branch: 'feature', options: (): Options => ({ session: noFlow, closingPrs: { 1: [closing] } }), lead: 'Flow declared: Follow-up for #1.', step: 'Code' },
  { args: 'trivial', branch: 'feature', options: (): Options => ({ session: noFlow }), lead: 'Flow declared: Trivial change.', step: 'Code' },
  { args: 'skip code reviewed elsewhere', branch: 'feat', options: (): Options => ({ session: trivialFlow(), verifyFile }), lead: 'Skipped Code: reviewed elsewhere.', step: 'Verify' },
  { args: `approve ${diagnosisComment.url}`, branch: 'fix', options: approveOptions, lead: `Diagnosis approved: ${diagnosisComment.url}; pinned red: \`./check\`.`, step: 'Code' },
] as const

/**
 * Enters a pre-filled start prompt as the user does, pressing Enter in the prompt box.
 * @param $ - The engine.
 * @param text - The prompt.
 * @returns The context it entered with, joined.
 */
const enterStart = async ($: Engine, text: string): Promise<string> =>
  ((await $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } })).context ?? []).join('\n')

/**
 * Builds the records of a fix unit whose diagnosis waits for approval after its red.
 * @returns The world's options.
 */
function approveOptions(): Options {
  return {
    session: { flow: 'fix', info: { 1: { title: 'bug', labels: ['ready-for-agent'] } } },
    unit: { runs: [diagnoseRuns[0]!] }, comments: { 1: [diagnosisComment] }, issueLabels: { 1: ['ready-for-agent'] },
  }
}

for (const { args, branch, options, lead, step } of stepStarts) {
  // contract: a /flow step start run at the composer with an empty box leaves exactly its start prompt in the box, submits nothing, says it is ready for Enter, and the box's text enters with the flow line
  test(`a successful /flow ${args} fills the box with the start of the current step, which enters with the flow line`, async ($, on) => {
    const { box, clock, prompts } = createWorld(on, { branch }, options())
    await startSession($)
    const reply = (await runFlowCommand($, args)).text ?? ''
    await clock.settle()
    expect({ box: box.text, prompts, isReady: reply.includes('in the prompt box, ready for Enter') }).toEqual({ box: `${lead}${startTail}`, prompts: [], isReady: true })
    expect(await enterStart($, box.text)).toContain(`current step: ${step}`)
  })

  // contract: a /flow step start run with a draft in the box leaves the draft byte for byte, fills nothing, and says the draft was kept, carrying the start prompt to send
  test(`a successful /flow ${args} keeps the user's draft and carries its start prompt in the reply`, async ($, on) => {
    const draft = 'my own words\n  kept '
    const { box, clock, fills, prompts } = createWorld(on, { branch }, { ...options(), draft })
    await startSession($)
    const reply = (await runFlowCommand($, args)).text ?? ''
    await clock.settle()
    expect({ box: box.text, fills, prompts, isKept: reply.includes(`Your draft in the prompt box was kept, so the start prompt was not put there; to start, send:\n${lead}${startTail}`) })
      .toEqual({ box: draft, fills: [], prompts: [], isKept: true })
  })
}

test('a prompt that already carries the flow line is not given it again', async ($, on) => {
  const { clock } = createWorld(on, { branch: 'feature' }, { session: noFlow })
  await runFlowCommand($, 'trivial')
  await clock.settle()
  const line = (await $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })).context?.find(each => each.includes('current step: Code')) ?? ''
  expect(line).toStartWith('[working-agreement] ')
  expect((await $.prompt.submit({ text: `Pasted: ${line}`, wait: false, origin: { kind: 'composer' } })).context ?? []).not.toContain(line)
})

for (const [name, fillAnswer, expected] of [
  ['the user typed between the read and the write', { kind: 'type', text: 'mine ' }, `mine Flow declared: Trivial change.${startTail}`],
  ['a plugin hook rewrote the text', { kind: 'rewrite', text: 'rewritten' }, 'rewritten'],
] as const) {
  // contract: a box that differs from the start after the mod's one append gets one wording carrying the start prompt, and no second fill: text typed between the read and the write survives byte for byte, and a hook's rewrite is reported the same way
  test(`a box that differs from the start prompt because ${name} is reported in one wording, with no second fill`, async ($, on) => {
    const { box, clock, fills } = createWorld(on, { branch: 'feature' }, { session: noFlow, fillAnswer: () => fillAnswer })
    await startSession($)
    const reply = (await runFlowCommand($, 'trivial')).text ?? ''
    await clock.settle()
    expect({ box: box.text, fills: fills.length, isDiffers: reply.includes(`${boxDiffers}; the start prompt is:\nFlow declared: Trivial change.${startTail}`) })
      .toEqual({ box: expected, fills: 1, isDiffers: true })
  })
}

// contract: the mod's own prompt box write is always an append, as the world receives it before any hook; a hook rewriting it to replace is the known limit
test('the mod writes its start with append, even when a hook rewrites the mode to replace', async ($, on) => {
  const { box, clock, fills } = createWorld(on, { branch: 'feature' }, { session: noFlow, fillAnswer: () => ({ kind: 'rewrite', mode: 'replace' }) })
  await startSession($)
  await runFlowCommand($, 'trivial')
  await clock.settle()
  expect({ fills, box: box.text }).toEqual({ fills: [{ text: `Flow declared: Trivial change.${startTail}`, mode: 'append' }], box: `Flow declared: Trivial change.${startTail}` })
})

for (const [name, fillAnswer, cause] of [
  ['a plugin hook refused it', { kind: 'refuse' }, 'a plugin hook kept it out, with no cause given'],
  // why: the pinned kit skips a test hook that throws and rejects the call with its own message, which the reply carries as the engine's would be.
  ['the fill threw', { kind: 'throw', message: 'box broke' }, 'prompt.fill'],
] as const) {
  // contract: a box that takes nothing through the engine leaves the declaration standing, and the reply names the cause and carries the prompt to send: a hook's refusal with no cause, and a thrown error's message
  test(`a start the box refused because ${name} leaves the declaration standing, and the reply names the cause and carries it`, async ($, on) => {
    const { clock, prompts } = createWorld(on, { branch: 'feature' }, { session: noFlow, fillAnswer: () => fillAnswer })
    await startSession($)
    const reply = (await runFlowCommand($, 'trivial')).text ?? ''
    await clock.settle()
    expect({ isDeclared: reply.includes('Flow declared: Trivial change'), cause: reply.split('\n').find(line => line.startsWith('The prompt box took no start prompt: ')) ?? '',
      isCarried: reply.includes(`to start, send:\nFlow declared: Trivial change.${startTail}`), prompts })
      .toEqual({ isDeclared: true, cause: expect.stringContaining(cause), isCarried: true, prompts: [] })
    expect(await readCurrentStep($)).toBe('Code')
  })
}

for (const [name, fillAnswer, cause] of [
  ['no_composer', { kind: 'refuse', refusal: 'no_composer' }, 'the session has no prompt box'],
  ['dialog', { kind: 'refuse', refusal: 'dialog' }, 'a dialog holds the prompt box'],
  ['unanswered', { kind: 'refuse', refusal: 'unanswered' }, 'no app answered the fill, so the text may have landed in the box'],
  ['a throw', { kind: 'throw', message: 'box broke' }, 'box broke'],
] as const) {
  // contract: the engine's own refusals and a thrown error's own message name their cause, through a direct-dispatch port since the pinned kit strips a test hook's cause and replaces its throw
  test(`a start the box refused with ${name} names its cause and carries the prompt`, async (_$, on) => {
    const world = createWorld(on, { branch: 'feature' }, { session: noFlow, fillAnswer: () => fillAnswer })
    const start = `Flow declared: Trivial change.${startTail}`
    expect(await offerStartPrompt(createTestPort(world), start)).toBe(`\nThe prompt box took no start prompt: ${cause}; to start, send:\n${start}`)
  })
}

// contract: a step start entered after the unit moved to another step enters with the current step's flow line, not the old one
test('a stale step start enters with the current step\'s flow line', async ($, on) => {
  const world = createWorld(on, { branch: 'feature' }, { session: noFlow, verifyFile })
  await startSession($)
  await runFlowCommand($, 'trivial')
  const start = takeDraft(world)
  await runFlowCommand($, 'skip code reviewed elsewhere')
  await world.clock.settle()
  expect(await enterStart($, start)).toContain('current step: Verify')
})

for (const args of ['follow-up #1', 'follow-up', '', 'status', 'skip code reviewed', 'approve verify']) {
  test(`/flow ${args || '(bare)'} without a flow submits no prompt`, async ($, on) => {
    const { clock, prompts } = createWorld(on, { branch: 'feature' }, { session: noFlow, closingPrs: { 1: [] } })
    await startSession($)
    await runFlowCommand($, args)
    await clock.settle()
    expect(prompts).toEqual([])
  })
}

for (const args of ['skip absent why', 'skip code', 'approve verify', 'approve verify 0000000', 'approve diagnose', `approve ${diagnosisComment.url}`, '', 'status']) {
  test(`/flow ${args || '(bare)'} on a declared unit, refused or only informative, submits no prompt`, async ($, on) => {
    const { clock, prompts } = createWorld(on, { branch: 'feat' }, { session: trivialFlow(), verifyFile })
    await startSession($)
    await runFlowCommand($, args)
    await clock.settle()
    expect(prompts).toEqual([])
  })
}

test('/flow approve verify with the current id approves nothing and starts no step', async ($, on) => {
  const id = verifyId()
  const { clock, prompts, files } = createWorld(on, { branch: 'feat', isDirty: true, changed: ['src/a.ts'], tree: 'tree' }, { session: trivialFlow(), verifyFile })
  await startSession($)
  expect((await runFlowCommand($, `approve verify ${id}`)).text).toContain(approvalCommand())
  await clock.settle()
  expect(prompts).toEqual([])
  expect([...files.keys()].some(path => path.startsWith(`${records}/ok/`))).toBe(false)
})

// contract: a /flow start given during a turn is refused and leaves the box alone; given once the turn ends it fills the box with the start prompt, and the mod enters no prompt then or later
test('a /flow approve given during a turn is refused, and given after it fills the box with its start prompt, and no prompt is entered later', async ($, on) => {
  const world = createWorld(on, { branch: 'fix' }, approveOptions())
  await startSession($)
  await $.turn.start({ text: 'work', turnId: 't' })
  expect((await runFlowCommand($, `approve ${diagnosisComment.url}`)).text).toContain('Run it again once the turn ends.')
  expect(world.box.text).toBe('')
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 't' })
  const reply = (await runFlowCommand($, `approve ${diagnosisComment.url}`)).text ?? ''
  expect({ isReady: reply.includes('in the prompt box, ready for Enter'), box: world.box.text }).toEqual({ isReady: true, box: expect.stringMatching(/^Diagnosis approved: .+ Start the current step\.$/s) })
  await advanceTicks(world, 3)
  expect(world.prompts).toEqual([])
})

// contract: a /flow start given while the session is idle fills the prompt box too; nothing judges idleness and nothing is submitted
test('a /flow trivial given while idle fills the box with its start prompt and submits nothing', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  await startSession($)
  expect((await runFlowCommand($, 'trivial')).text).toContain('in the prompt box, ready for Enter')
  await world.clock.advance(61000)
  await world.clock.settle()
  expect({ box: world.box.text, prompts: world.prompts }).toEqual({ box: `Flow declared: Trivial change.${startTail}`, prompts: [] })
})

// contract: with the core alone, a bare /flow in a session with no flow opens the pane once and answers the core's no-flow line
test('the core alone opens the pane at a bare /flow with no flow', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  await world.ready
  const { text } = await handleFlowCommand(createTestPort(world), { args: '', origin: { kind: 'composer' } } as never)
  expect(text).toStartWith('No flow declared (talk).')
  expect(world.opened).toHaveLength(1)
})

// contract: with the core alone, each subcommand of the delegation layer answers that the core does not know it and that nothing ran, and changes no record
test('the core alone answers the layer\'s subcommands that nothing ran', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  await startSession($)
  const before = [...world.files]
  for (const args of ['coordinate', 'report', 'delegate #4', 'retire #1']) {
    expect((await runFlowCommand($, args)).text).toBe(`/flow ${args.split(' ')[0]} is not a subcommand the core knows: nothing ran.`)
  }
  expect([...world.files]).toEqual(before)
})
