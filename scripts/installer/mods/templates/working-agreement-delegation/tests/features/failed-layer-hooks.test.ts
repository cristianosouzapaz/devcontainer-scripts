import { expect } from 'claude-code/testing'
import type { Args, EventResult, Frozen, HookFailure } from 'claude-code'

import { delegationMemory, guardCatch, measureGuard } from '../../hooks/core/delegation-memory'
import type { CaughtNext } from '../../hooks/core/guard-measure'
import { issueTools } from '../../hooks/domain/issue-fields'
import { guardLayerCall, isAnsweredByLayer, passesOnDoubt } from '../../hooks/handlers/delegation'
import { answerFailedLayerFlow } from '../../hooks/handlers/delegation-flow'
import { answerFailedIssueCall, handleLayerIssueCall } from '../../hooks/handlers/delegation-issues'
import type { WorkingAgreement } from '../../types'
import { buildWriteCall, coordinator, guarded, noFlow } from '../support/builders'
import { withheldCore } from '../support/core-fault'
import { requiredDecision, typed } from '../support/delegation'
import { callModTool, nameModTool, runFlowCommand } from '../support/helpers'
import { createIssueGithub, ticket } from '../support/issue-github'
import type { IssueGithub } from '../support/issue-github'
import { test } from '../support/kit'
import { listToolsOfClass } from '../support/live-copy'
import { coordinatorFile, createTestPort, createWorld } from '../support/world'

/** A `/flow` run, as the layer's hook on it gets it. */
type FlowRun = Frozen<Args<'command.run'>>

/** What a guarded call answers. */
type ToolAnswer = EventResult<'tool.call'>

/** A tool call, as the layer's hooks on it get it. */
type ToolCall = Frozen<Args<'tool.call'>>

/** How the engine fails a hook that ran past its time budget. */
const timedOut: HookFailure = { kind: 'timeout', budget: 1_000 }
/** What an answer says of a write that may have landed. */
const mayHaveLanded = 'it may have done part of its work'
/** A coordinator's writes through op 5, each with what tells it on GitHub and what its answer names to check. */
const coreWrites = [
  { tool: 'issue_create', args: { ...ticket, triage: 'needs-triage' }, isWrite: (args: string[]) => args[1] === 'create', check: 'gh issue list' },
  { tool: 'issue_edit', args: { number: 3, kind: 'ticket', sections: ticket.sections }, isWrite: (args: string[]) => args[1] === 'edit' && args.includes('--body'), check: 'gh issue view 3' },
] as const

/**
 * Answers a `/flow` whose layer hook failed.
 * @param args - The command's arguments.
 * @param called - Whether the hook had passed the command on.
 * @returns The answer's text and the arguments the core was given.
 */
async function answerFailed(args: string, called: boolean): Promise<{ text: string | undefined; passed: string[] }> {
  const passed: string[] = []
  const next = Object.assign(async (event: FlowRun): Promise<EventResult<'command.run'>> => {
    passed.push(event.args)
    return { text: 'answered by the core' }
  }, { error: { kind: 'throw', message: 'broken', budget: 1_000 } as const, called })
  return { text: (await answerFailedLayerFlow({ command: 'flow', args } as unknown as FlowRun, next)).text, passed }
}

// contract: a follow-up whose layer hook failed before it was passed on never reaches the core, so none is declared while whether another session's unit holds its issue is unjudged; the answer says that it did not finish and how to check
test('a follow-up whose layer hook failed before the core is not declared', async () => {
  expect(await answerFailed('follow-up #4', false)).toEqual({ text: expect.stringMatching(/\/flow follow-up .*\/flow status/s), passed: [] })
})

for (const [args, called] of [['follow-up #4', true], ['status', false]] as const) {
  // contract: a core subcommand whose layer hook failed gets the core's answer, a follow-up only once it had been passed on
  test(`/flow ${args} whose layer hook failed ${called ? 'after' : 'before'} the core gets the core's answer`, async () => {
    expect(await answerFailed(args, called)).toEqual({ text: 'answered by the core', passed: [args] })
  })
}

for (const [subcommand, args] of [['coordinate', 'coordinate'], ['delegate', 'delegate #3'], ['retire', 'retire #1 x'], ['report', 'report']] as const) {
  // contract: a subcommand of the layer's own whose hook failed never reaches the core, which would answer that nothing ran: the answer says that it did not finish, that it may have done part of its work, and how to check
  test(`/flow ${args} whose layer hook failed never reaches the core and may have run`, async () => {
    expect(await answerFailed(args, false)).toEqual({ passed: [],
      text: `/flow ${subcommand} did not finish (broken): it may have done part of its work; check ${subcommand === 'retire' ? '/flow retire 1' : '/flow status'} before retrying` })
  })
}

// contract: a /flow coordinate that throws while it writes the role record answers, through the engine, that it may have done part of its work, never the core's answer that nothing ran
test('a /flow coordinate whose role record cannot be written answers that it may have run', async ($, on) => {
  createWorld(on, { branch: 'main' }, { session: noFlow, renameFails: target => target === coordinatorFile('sid') })
  const { text } = await runFlowCommand($, 'coordinate')
  expect(text).toContain('/flow coordinate did not finish (')
  expect(text).toContain('it may have done part of its work')
  expect(text).not.toContain('nothing ran')
})

for (const [tool, reaches] of [['merge_child', false], ['commit', false], ['declare_flow', false], ['issue_edit', false], ['issue_comment', false], ['Read', true]] as const) {
  // contract: a call whose guard timed out, and whose retry, if it gets one, did not answer in time, reaches nothing beneath the layer when it is a tool of either plugin that may write, and is refused; a plain read passes
  test(`${tool} whose guard timed out ${reaches ? 'twice passes' : 'is refused and reaches nothing beneath the layer'}`, async (_$, on) => {
    createWorld(on, { branch: 'feature' })
    delegationMemory.role = 'other'
    const reached: string[] = []
    const event = { tool: reaches ? tool : nameModTool(tool) } as unknown as Frozen<Args<'tool.call'>>
    const next: CaughtNext<typeof event, ToolAnswer> = Object.assign(async (passed: typeof event): Promise<ToolAnswer> => {
      reached.push(passed.tool)
      return { result: 'ran' }
    }, { error: timedOut, called: false, budget: { ms: 1_000, remainingMs: 1_000 } })
    const answer = await guardCatch<typeof event, ToolAnswer>({ guard: 'tool.call', label: 'pre-call', check: () => new Promise<never>(() => {}),
      deny: reason => ({ deny: reason }), sleep: async () => {}, isAnsweredBeneath: isAnsweredByLayer, passesOnDoubt })(event, next)
    expect({ reached, deny: answer.deny }).toEqual(reaches ? { reached: [tool], deny: undefined }
      : { reached: [], deny: expect.stringContaining('The mod\'s pre-call check timed out') })
  })
}

/**
 * Times a call's guard out once, over a check that passes the call as soon as it is run again.
 * @param tool - The tool's full name.
 * @returns Whether the call reached what is beneath the layer.
 */
async function reachesAfterTimeout(tool: string): Promise<boolean> {
  const event = { tool } as unknown as ToolCall
  const reached = { count: 0 }
  const beneath = Object.assign(async (): Promise<ToolAnswer> => { reached.count += 1; return { result: 'ran' } }, { error: timedOut, called: false, budget: { ms: 1_000, remainingMs: 1_000 } })
  await guardCatch<ToolCall, ToolAnswer>({ guard: 'tool.call', label: 'pre-call', check: proceed => proceed(event),
    deny: reason => ({ deny: reason }), sleep: () => new Promise<never>(() => {}), isAnsweredBeneath: isAnsweredByLayer, passesOnDoubt })(event, beneath)
  return reached.count > 0
}

// contract: once its guard timed out, a call a hook of the layer answers beneath it (every tool of its own, the issue tools and verify) is never retried past that hook, while a tool the core alone answers, and a plain read, gets its retry
test('a guard that timed out once retries only a call no hook of the layer answers', async () => {
  const own = [...await listToolsOfClass('read'), ...await listToolsOfClass('write')]
  expect(own).toContain('plan')
  const reached: string[] = []
  for (const tool of [...own, ...issueTools, 'verify', 'declare_flow', 'run', 'milestone'].map(nameModTool).concat('Read')) if (await reachesAfterTimeout(tool)) reached.push(tool)
  expect(reached).toEqual([...['declare_flow', 'run', 'milestone'].map(nameModTool), 'Read'])
})

for (const command of ['', 'status']) {
  // contract: a coordinator's bare /flow and /flow status while the core is withheld keep the core's answer and say that the role is unknown, never the core's answer alone
  test(`/flow${command && ` ${command}`} in a coordinator whose core is withheld says the role is unknown`, { plugins: [withheldCore] }, async ($, on) => {
    createWorld(on, { branch: 'feat' }, { session: coordinator })
    const { text } = await runFlowCommand($, command)
    expect(text).toContain('No flow declared')
    expect(text).toContain('role unknown: the working-agreement core is missing')
  })
}

/**
 * Counts the comments of a fake GitHub's issue 3 and the issues it created, the two writes a repeated call would double.
 * @param github - The fake GitHub.
 * @returns How many of each.
 */
const countPosts = (github: IssueGithub): { created: number; commented: number } =>
  ({ created: github.calls.filter(args => args[0] === 'issue' && args[1] === 'create').length, commented: github.comments.length })

for (const { tool, args, isWrite, check } of coreWrites) {
  for (const [how, end] of [
    ['whose hook fails after its write', () => null as never],
    ['whose op 5 throws after its write', () => { throw new Error('the core ended') }],
  ] as const) {
    // group: A coordinator's issue write whose hook failed
    // contract: a coordinator's write through op 5 whose hook fails, or whose op 5 throws, once the write landed is made once and answered as one that may have landed, naming what to check, never as a call that was denied
    test(`a coordinator's ${tool} ${how} is made once and may have landed`, async ($, on) => {
      const github = createIssueGithub({ issues: { 3: { labels: ['ready-for-agent', ...typed] } } })
      const wrapNoun = (noun: WorkingAgreement): WorkingAgreement => ({ ...noun, writeIssue: async write => { await noun.writeIssue(write); return end() } })
      createWorld(on, { branch: 'feat' }, { session: coordinator, gh: github.gh, isSleepInstant: true, wrapNoun, ...guarded() })
      await runFlowCommand($, 'delegate #3')
      expect((await callModTool($, 'issue_comment', { number: 3, body: requiredDecision() })).isError).toBe(false)
      const answer = await callModTool($, tool, args)
      expect(answer.deny).toBeUndefined()
      expect({ isError: answer.isError, writes: github.calls.filter(call => call[0] === 'issue' && isWrite(call)).length }).toEqual({ isError: true, writes: 1 })
      expect(answer.text).toContain(`${tool} did not finish (`)
      expect(answer.text).toContain(`${mayHaveLanded}; check ${check} before retrying`)
    })
  }
}

// contract: a coordinator's decision comment whose hook ran past its budget after it posted is answered as one that may have landed, naming the issue's comments to check, and reaches nothing beneath the layer
test('a coordinator\'s decision comment whose hook overran after its write may have landed', async (_$, on) => {
  const github = createIssueGithub({ issues: { 3: { labels: typed } } })
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, gh: github.gh, isSleepInstant: true })
  await world.ready
  const event = { tool: nameModTool('issue_comment'), number: 3, body: requiredDecision() } as unknown as ToolCall
  const reached = { count: 0 }
  const beneath = async (): Promise<ToolAnswer> => { reached.count += 1; return { result: 'answered by the core' } }
  await handleLayerIssueCall(createTestPort(world), 'issue_comment', event, beneath)
  const answer = await answerFailedIssueCall('issue_comment', event, { error: timedOut, called: false }, beneath)
  expect(answer).toMatchObject({ isError: true, result: expect.stringContaining(`${mayHaveLanded} or may still be running; check gh issue view 3 --comments before retrying`) })
  expect({ ...countPosts(github), reached: reached.count }).toEqual({ created: 0, commented: 1, reached: 0 })
})

// contract: an issue call its hook had passed on before it failed gets what the core answered
test('an issue call whose layer hook failed after the core gets the core\'s answer', async () => {
  const event = { tool: nameModTool('issue_edit'), number: 3 } as unknown as ToolCall
  expect(await answerFailedIssueCall('issue_edit', event, { error: timedOut, called: true }, async () => ({ result: 'answered by the core' }))).toEqual({ result: 'answered by the core' })
})

for (const [tool, args] of [['issue_create', { ...ticket, triage: 'needs-triage' }], ['issue_comment', { number: 3, body: requiredDecision() }]] as const) {
  // contract: a coordinator's issue write whose guard timed out once before it passed the call on is denied, never retried, since the retry would reach the core's tool past the layer's hook; the timed-out check, passing later, gets the deny and writes nothing
  test(`a coordinator's ${tool} whose guard timed out once is denied, and its late check writes nothing`, async (_$, on) => {
    const github = createIssueGithub({ issues: { 3: { labels: typed } } })
    const world = createWorld(on, { branch: 'feat' }, { session: coordinator, gh: github.gh, isSleepInstant: true })
    await world.ready
    const event = { tool: nameModTool(tool), tool_use_id: `late ${tool}`, ...args } as unknown as ToolCall
    const reached = { count: 0 }
    const budget = { ms: 1_000, remainingMs: 1_000 }
    // why: the engine runs the layer's hooks on a call as one, so the check's next is the issue hook, while the .catch's leads beneath both.
    const beneath = async (): Promise<ToolAnswer> => { reached.count += 1; return { result: 'answered by the core' } }
    const issueHook = Object.assign((passed: ToolCall): Promise<ToolAnswer> => handleLayerIssueCall(createTestPort(world), tool, passed, beneath), { budget })
    const base = createTestPort(world)
    const slow = { release: (): void => {} }
    const held = new Promise<void>(resolve => { slow.release = resolve })
    const lateCheck = measureGuard<ToolCall, ToolAnswer>('tool.call', proceed => guardLayerCall({ ...base, readSessionId: async () => { await held; return base.readSessionId() } }, event, proceed))(event, issueHook)
    // why: the .catch gets a copy of the event, as an engine that copies it would hand over, so only the tool use id tells that the call was denied.
    const answer = await guardCatch<ToolCall, ToolAnswer>({ guard: 'tool.call', label: 'pre-call', check: proceed => guardLayerCall(createTestPort(world), event, proceed),
      deny: reason => ({ deny: reason }), sleep: () => new Promise<never>(() => {}), isAnsweredBeneath: isAnsweredByLayer, passesOnDoubt })({ ...event }, Object.assign(beneath, { error: timedOut, called: false, budget }))
    slow.release()
    const late = await lateCheck
    for (const { deny } of [answer, late]) expect(deny).toContain('The mod\'s pre-call check timed out')
    expect({ ...countPosts(github), reached: reached.count }).toEqual({ created: 0, commented: 0, reached: 0 })
  })
}

// contract: a coordinator's Write its pre-call guard passed on is denied when the permission check the engine then raises throws, and does not run: the guard's pass answers for no other guard of the call
test('a coordinator\'s Write whose permission check throws is denied and does not run', async ($, on) => {
  const ran = { count: 0 }
  // why: a Write, since for a Bash call the pre-call guard reads the same environment and would fail before the check.
  createWorld(on, { branch: 'feat' }, { session: coordinator, envFails: name => name === 'HERDR_ENV', afterTool: () => { ran.count += 1 } })
  on('tool.check', () => ({ decision: 'allow' }))
  const answer = await $.tool.call({ ...buildWriteCall('/tmp/notes.md'), tool_use_id: 'one-call' } as never)
  expect(ran.count).toBe(0)
  expect(answer.deny ?? answer.text ?? '').toContain('The check failed, so the call is denied')
})

// contract: a verify whose layer hook fails before it passed the call on is answered, through the engine, that nothing ran, and never reaches the core's Verify, which would run without the layer's checks
test('a verify whose layer hook fails before the core\'s Verify never reaches it', async ($, on) => {
  const seen = { isWrapped: false, reached: 0 }
  // why: only the hook around verify asks op 1 for the boundary alone, so every read after that one is the hook's own.
  const wrapNoun = (noun: WorkingAgreement): WorkingAgreement => ({ ...noun, flow: async args => {
    if (seen.isWrapped) throw new Error('the core ended')
    seen.isWrapped = args.form === 'session' && String(args.fields) === 'boundary'
    return noun.flow(args)
  } })
  // why: with the core's tools left out, a call the layer passes on ends in the world's own answer, which counts it.
  createWorld(on, { branch: 'feat' }, { session: noFlow, core: 'noun', wrapNoun, afterTool: () => { seen.reached += 1 } })
  const answer = await callModTool($, 'verify')
  expect({ isError: answer.isError, isWrapped: seen.isWrapped, reached: seen.reached }).toEqual({ isError: true, isWrapped: true, reached: 0 })
  expect(answer.text).toContain('Verify was refused before Verify ran; nothing ran (')
})
