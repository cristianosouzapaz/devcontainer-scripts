import type { Next } from 'claude-code'
import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { test } from '../support/kit'
import { diagnoseRuns, diagnosisComment, noFlow, trivialFlow } from '../support/builders'
import { raceFlowWrite } from '../support/concurrent-write'
import { declareFlow, runFlowCommand, startSession } from '../support/helpers'
import { createIssueGithub } from '../support/issue-github'
import { createWorld } from '../support/world'
import type { Options } from '../support/world'
import { createModuleHarness, newProcess, reloadModule } from '../support/reload'
import { startTurnDirect } from '../support/auto-handoff-run'
import { handleFlowCommand } from '../../hooks/handlers/flow-command'
import { handleTurnComplete } from '../../hooks/handlers/turn'

const ownStateRefusal = "changes this session's own flow, step or role"

const midTurnRefused: { args: string; name: string; session: Options['session'] }[] = [
  { args: 'handoff', name: '/flow handoff', session: trivialFlow() },
  { args: 'handoff cancel', name: '/flow handoff cancel', session: trivialFlow() },
  { args: 'trivial', name: '/flow trivial', session: noFlow },
  { args: 'follow-up #1', name: '/flow follow-up', session: noFlow },
  { args: 'skip code reviewed', name: '/flow skip', session: trivialFlow() },
  { args: 'approve https://github.com/o/r/issues/1#issuecomment-1', name: '/flow approve', session: trivialFlow() },
  { args: 'claim release done', name: '/flow claim release', session: trivialFlow() },
]

/**
 * Starts a main-loop turn as a delivered mail starts one.
 * @param $ - The test's engine.
 * @returns Once the turn hooks ran.
 */
const startMailTurn = async ($: Engine): Promise<void> => {
  await $.turn.start({ text: 'mail 1 waiting', turnId: 't' })
}

/**
 * Ends the main-loop turn {@link startMailTurn} started.
 * @param $ - The test's engine.
 * @returns Once the turn hooks ran.
 */
const endMailTurn = async ($: Engine): Promise<void> => {
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 't' })
}

// contract: the core registers /flow to run at once mid-turn, and /flow status gives its own answer inside a running turn
test('/flow runs at once, so /flow status answers during a running turn', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  await startSession($)
  expect(world.registeredCommands.find(command => command.name === 'flow')).toMatchObject({ immediate: true })
  await startMailTurn($)
  expect((await runFlowCommand($, 'status')).text).toStartWith('No flow declared (talk).')
  await endMailTurn($)
})

for (const { args, name, session } of midTurnRefused) {
  // contract: a subcommand of the core that changes the session's own flow or step, typed in a turn the core saw start, is refused, marked display-only, and names why
  test(`/flow ${args} typed mid-turn is refused and names why`, async ($, on) => {
    createWorld(on, { branch: 'feat' }, { session })
    await startMailTurn($)
    const { text, isTextDisplayOnly } = await runFlowCommand($, args)
    expect(text).toContain(`${name} ${ownStateRefusal}`)
    expect(text).toContain('Run it again once the turn ends.')
    expect(isTextDisplayOnly).toBe(true)
    await endMailTurn($)
  })
}

// contract: the core marks status and progress display-only, mid-turn included; the answer of a writing subcommand it runs mid-turn is not, nor an origin refusal addressed to the agent that typed it
test('/flow status and /flow progress typed mid-turn are display-only, and /flow setup-labels is not', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow, gh: createIssueGithub().gh })
  await startMailTurn($)
  for (const args of ['status', 'progress']) expect((await runFlowCommand($, args)).isTextDisplayOnly, args).toBe(true)
  const written = await runFlowCommand($, 'setup-labels')
  expect(written.text).toContain('Labels set up:')
  expect(written.isTextDisplayOnly).toBeUndefined()
  const refused = await runFlowCommand($, 'setup-labels', { kind: 'model' } as never)
  expect(refused.text).toContain("/flow setup-labels is the user's to run at the local terminal")
  expect(refused.isTextDisplayOnly).toBeUndefined()
  await endMailTurn($)
})

for (const status of ['idle', 'busy', 'waiting', undefined]) {
  // contract: after a reload, /flow handoff runs when the engine reads the session idle; any other read, absent included, asks for a prompt first, after which it runs
  test(`after a reload, /flow handoff with session status ${String(status)} is ${status === 'idle' ? 'accepted' : 'refused until a prompt'}`, async (_$, on) => {
    const world = createWorld(on, { branch: 'feat' }, { session: trivialFlow() })
    const harness = createModuleHarness(world, { readSessionStatus: async () => status })
    await newProcess(harness)
    await reloadModule(harness)
    const run = (): Promise<string> => handleFlowCommand(harness.port, { args: 'handoff', origin: { kind: 'composer' } } as never).then(answer => String(answer.text))
    if (status === 'idle') {
      expect(await run()).not.toContain(ownStateRefusal)
      return
    }
    expect(await run()).toContain('Send any prompt, then run it again.')
    await startTurnDirect(harness, 'p')
    expect(await run()).toContain('Run it again once the turn ends.')
    await handleTurnComplete(harness.port, { reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 'p' } as never, (async () => ({})) as unknown as Next<'turn.complete'>)
    expect(await run()).not.toContain(ownStateRefusal)
  })
}

// contract: after a reload, a session status read that fails refuses /flow handoff naming the failed read, never as an absent status
test('after a reload, /flow handoff whose session status read fails is refused, naming the read', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: trivialFlow() })
  const harness = createModuleHarness(world, { readSessionStatus: async () => { throw new Error('status gone') } })
  await newProcess(harness)
  await reloadModule(harness)
  const { text } = await handleFlowCommand(harness.port, { args: 'handoff', origin: { kind: 'composer' } } as never)
  expect(text).toContain('the session status is unreadable')
  expect(text).toContain('status gone')
  expect(text).toContain('Send any prompt, then run it again.')
})

// group: Concurrent writes
// why: a regression guard: it passed on the tree before /flow ran at once, whose record lock already ordered the two writes.
// contract: /flow skip run at its refusal boundary beside a concurrent tool write under the record lock records the skip, and neither write is lost or torn
test('/flow skip at the turn end keeps its skip and a concurrent tool write', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] } })
  await declareFlow($, 'fix', [1])
  await raceFlowWrite($, world, 'skip diagnose reproduced elsewhere', 'turn-end')
  expect(world.sessions.get(world.chat.id)?.units[0]?.skips).toContainEqual({ step: 'diagnose', reason: 'reproduced elsewhere' })
})

// why: a regression guard: it passed on the tree before /flow ran at once, whose record lock already ordered the two writes.
// contract: /flow approve run at its refusal boundary beside a concurrent tool write under the record lock records the approval, and neither write is lost or torn
test('/flow approve at the turn end keeps its approval and a concurrent tool write', async ($, on) => {
  const world = createWorld(on, { branch: 'fix' }, {
    session: { flow: 'fix', info: { 1: { title: 'bug', labels: ['ready-for-agent'] } } },
    unit: { runs: [diagnoseRuns[0]!] }, comments: { 1: [diagnosisComment] }, issueLabels: { 1: ['ready-for-agent'] },
  })
  expect((await raceFlowWrite($, world, `approve ${diagnosisComment.url}`, 'turn-end')).text).toContain('Diagnosis approved')
  expect(world.sessions.get(world.chat.id)?.units[0]?.approval).toBe(diagnosisComment.url)
})

// why: a regression guard: it passed on the tree before /flow ran at once, whose record lock already ordered the two writes.
// contract: /flow setup-labels run mid-turn beside a concurrent tool write under the record lock creates the labels, and neither write is lost or torn
test('/flow setup-labels mid-turn creates its labels and keeps a concurrent tool write', async ($, on) => {
  const github = createIssueGithub()
  const world = createWorld(on, { branch: 'feat' }, { gh: github.gh })
  await raceFlowWrite($, world, 'setup-labels', 'mid-turn')
  expect(github.calls.some(args => args[0] === 'label' && args[2] === 'ready-for-agent')).toBe(true)
})
