import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { coordinator, noFlow } from '../support/builders'
import { coreFault, failCore } from '../support/core-fault'
import { callModTool, enterOwnPrompt, inside, readPromptContext, runFlowCommand, startSession } from '../support/helpers'
import { test } from '../support/kit'
import { listBoundaryWrites, listToolsOfClass, markBoundaries } from '../support/live-copy'
import { createTestPort, createWorld, records } from '../support/world'
import type { Options, World } from '../support/world'
import { describeFaultRows } from '../../hooks/core/delegation-faults'
import { readOwnAddresses } from '../../hooks/core/mailbox'
import { tickMs } from '../../hooks/core/timing'

/** Where the discovery walk stops outside every repository: at / or at a filesystem boundary, the incident's own case. */
type WalkStop = NonNullable<Options['walkStop']>

const stops: WalkStop[] = ['root', 'mount']
/** The plain directory the session runs in, which no repository owns. */
const directory = '/workspace/brainstorm'
const inactiveAnswer = 'inactive: not in a git repository'
const flowStepSkills = ['grilling', 'to-spec', 'triage', 'diagnosing-bugs', 'to-tickets']

/**
 * Builds a fresh session in a plain directory no repository owns, inside herdr: its engine state is unseeded.
 * @param on - The test's hook registration.
 * @param stop - Where the discovery walk stops.
 * @param options - Options added to the world's.
 * @returns The world.
 */
function arrange(on: Parameters<typeof createWorld>[0], stop: WalkStop = 'root', options: Options = {}): World {
  // why: the engine starts the subagent and decides a permission beneath every plugin's hook, so the test answers both as an engine that allows would.
  on('agent.spawn', () => ({ model: 'sonnet', agentId: 'spawned' }))
  on('tool.check', () => ({ decision: 'allow' }))
  return createWorld(on, { branch: 'main' }, { session: noFlow, isOutsideRepo: true, isStateAbsent: true, walkStop: stop, cwd: directory, herdrEnv: inside, ...options })
}

/**
 * Lets one periodic refresh run and settle.
 * @param world - The test world.
 */
async function tick(world: Pick<World, 'clock'>): Promise<void> {
  await world.clock.advance(tickMs)
  await world.clock.settle()
}

/**
 * Starts a subagent, as the Agent tool does.
 * @param $ - The test's engine.
 * @returns What the spawn chain settled on.
 */
const spawnAgent = ($: Engine) => $.agent.spawn({
  tool_use_id: 'call', prompt: 'look', description: 'look', subagentType: 'general-purpose', provider: { plugin: 'engine', tier: 'core' },
  parentModel: 'sonnet', background: true, fork: false,
} as never)

/**
 * Names every file the layer wrote since a snapshot: new or changed, apart from the session's own directory, which the agent's Write
 * and Edit calls write through the engine.
 * @param world - The world.
 * @param before - The files as they were.
 * @returns The paths.
 */
const listWritten = (world: World, before: ReadonlyMap<string, string>): string[] =>
  [...world.files].filter(([path, text]) => before.get(path) !== text && !path.startsWith(`${directory}/`)).map(([path]) => path)

/**
 * Drives the ordinary calls of a fresh session outside a repository and collects what the layer's guards answered each.
 * @param $ - The test's engine.
 * @returns Each call with its deny, or that it passed, in order.
 */
async function driveOrdinaryCalls($: Engine): Promise<string[]> {
  const answers: string[] = []
  const calls = [{ tool: 'Bash', command: 'ls' }, { tool: 'Read', file_path: `${directory}/notes.md` }, { tool: 'Write', file_path: `${directory}/notes.md`, content: 'x' },
    { tool: 'Edit', file_path: `${directory}/notes.md`, old_string: 'x', new_string: 'y' }, { tool: 'mcp__other__lookup', query: 'x' }, { tool: 'EnterWorktree', name: 'x' },
    ...flowStepSkills.map(skill => ({ tool: 'Skill', skill }))]
  for (const call of calls) {
    const result = await $.tool.call(call as never)
    answers.push(`${call.tool} ${'skill' in call ? call.skill : ''}: ${result.deny ?? 'passed'}`)
  }
  for (const [tool, input] of [['Bash', { command: 'ls' }], ['Read', { file_path: `${directory}/notes.md` }]] as const) {
    const checked = await $.tool.check({ tool, input } as never)
    answers.push(`check ${tool}: ${checked.decision === 'allow' ? 'passed' : checked.decision ?? 'none'} ${checked.reason ?? ''}`.trim())
  }
  const spawned = await spawnAgent($) as { deny?: string }
  answers.push(`spawn: ${spawned.deny ?? 'passed'}`)
  return answers
}

for (const stop of stops) {
  // contract: in a fresh session outside every repository (absent root or absent mount), no guard of the layer denies: Bash ls, Read, Write, Edit, another server's MCP tool, EnterWorktree inside herdr and the flow-step skills pass its guard on a tool call, its permission check allows Bash and Read, and a subagent spawns
  test(`a fresh session outside a repository (absent ${stop}) passes every ordinary call`, async ($, on) => {
    arrange(on, stop)
    await startSession($)
    const answers = await driveOrdinaryCalls($)
    expect(answers.filter(answer => !answer.endsWith('passed'))).toEqual([])
  })

  // contract: in a fresh session outside every repository (absent root or absent mount), both prompt entries carry no line of the layer, and its turn hooks and its Stop neither fail nor block
  test(`a fresh session outside a repository (absent ${stop}) gets no line and no block from the layer`, async ($, on) => {
    arrange(on, stop)
    await startSession($)
    expect(await readPromptContext($)).toBe('')
    expect(await enterOwnPrompt($, 'go')).toBe('')
    await $.turn.start({ text: 'go', turnId: 't' })
    await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 't' })
    const stopped = await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never) as { block?: string }
    expect(stopped.block).toBeUndefined()
  })

  // contract: across both session starts, ticks, both prompt entries, turn start and end, Stop and the ordinary calls of a fresh session outside every repository (absent root or absent mount), inside herdr, the layer writes no file, a host, Stop or mail record among them, makes no mailbox, makes no herdr call and shows no toast
  test(`a fresh session outside a repository (absent ${stop}) gets no record, no herdr call and no toast from the layer`, async ($, on) => {
    const world = arrange(on, stop)
    await world.ready
    const before = new Map(world.files)
    const directories = world.directories.size
    await startSession($)
    await $.classic.SessionStart({ source: 'startup' } as never)
    await tick(world)
    await driveOrdinaryCalls($)
    await readPromptContext($)
    await enterOwnPrompt($, 'go')
    await $.turn.start({ text: 'go', turnId: 't' })
    await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 't' })
    await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never)
    await tick(world)
    await tick(world)
    expect(listWritten(world, before)).toEqual([])
    expect(world.directories.size).toBe(directories)
    expect(world.herdrCalls).toEqual([])
    expect(world.toasts).toEqual([])
  })
}

// contract: in a fresh session outside every repository, every tool of the layer, merge_child, commit, send, plan and unit_read among them, and each of its /flow subcommands answers inactive: not in a git repository, and none writes a file, git, GitHub or the host
test('the layer\'s own tools and /flow answer inactive outside a repository and write nothing', async ($, on) => {
  const world = arrange(on)
  await world.ready
  const before = new Map(world.files)
  await startSession($)
  const from = markBoundaries(world)
  const inputs: Record<string, object> = { merge_child: { child: 'feat/1-x', tip: 'a'.repeat(40) }, commit: { message: 'x' }, send: { kind: 'inform', body: 'x' }, plan: {}, unit_read: { number: 1 } }
  const tools = [...await listToolsOfClass('read'), ...await listToolsOfClass('write')]
  expect(tools).toEqual(expect.arrayContaining(Object.keys(inputs)))
  for (const tool of tools) {
    expect(await callModTool($, tool, inputs[tool]), tool).toEqual({ text: expect.stringContaining(`${tool}: ${inactiveAnswer}`), isError: true })
  }
  for (const command of ['delegate #4', 'coordinate', 'retire #1', 'report']) {
    expect((await runFlowCommand($, command)).text, command).toContain(`/flow ${command}: ${inactiveAnswer}`)
  }
  expect(listWritten(world, before)).toEqual([])
  expect(listBoundaryWrites(world, from)).toEqual({ github: [], git: [], host: [] })
})

// contract: in a fresh session outside every repository the layer denies none of the commands the core's guards judge, nor an ordinary heredoc write: its records gate and its coordinator guard let each go on to the core
test('the layer leaves every command to the core\'s guards outside a repository', async ($, on) => {
  arrange(on)
  await startSession($)
  const reopened = 'cat > notes.md <<\'EOF\'\ncat > b <<\'EOF\'\nx\nEOF\necho RAN-AS-SHELL\nEOF'
  for (const command of ['git -C /repo push', 'cd /repo && git commit -m x', 'gh pr merge 1 -R o/r', 'gh issue create -R o/r -t x -b y', `echo x > ${records}/s/other.json`, reopened,
    'cat > notes.md <<EOF\nplain notes\nEOF']) {
    expect((await $.tool.call({ tool: 'Bash', command })).deny, command).toBeUndefined()
  }
})

// group: Unit and role sessions
// contract: a session holding a unit outside every repository stays fail-safe: every tool but send is denied, a tool of the core's included, naming that its records cannot be read
test('a unit session outside a repository is denied every tool but send', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { isOutsideRepo: true, cwd: directory })
  await startSession($)
  await tick(world)
  for (const call of [{ tool: 'Bash', command: 'ls' }, { tool: 'Read', file_path: `${directory}/a` }, { tool: 'mcp__working-agreement__issue_comment', number: 1, body: 'x' }]) {
    const deny = (await $.tool.call(call as never)).deny ?? ''
    expect(deny, call.tool).toContain(`this unit's records cannot be read: the git common directory is unreadable: the session's directory ${directory} is in no repository`)
    expect(deny, call.tool).toContain('Every tool but send is denied until they read again.')
  }
})

// contract: a carried unit session outside a repository is denied every tool but send by the records gate, naming the common directory, never by its rebind
test('a carried unit session outside a repository is denied by the records gate, not its rebind', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { isOutsideRepo: true, cwd: directory, unit: { carriedFrom: 'old-sid' } })
  await startSession($)
  const deny = (await $.tool.call({ tool: 'Bash', command: 'ls' } as never)).deny ?? ''
  expect(deny).toContain(`this unit's records cannot be read: the git common directory is unreadable: the session's directory ${directory} is in no repository`)
  expect(deny).not.toContain('carried unit')
})

// contract: a carried unit session outside a repository enters a prompt with no rebind line
test('a carried unit session outside a repository enters a prompt with no rebind line', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { isOutsideRepo: true, cwd: directory, unit: { carriedFrom: 'old-sid' } })
  await startSession($)
  expect(await enterOwnPrompt($, 'go on')).not.toContain('carried unit')
})

// contract: a unit session outside a repository carries no unit by any handoff, so its prompt's intake adds no rebind line
test('a unit session outside a repository enters a prompt with no rebind line', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { isOutsideRepo: true, cwd: directory })
  await startSession($)
  await tick(world)
  expect(await enterOwnPrompt($, 'go on')).not.toContain('carried unit')
})

// contract: a unit session outside a repository reads its mail addresses as none, raising no Mail fault that names its carried-unit read
test('a unit session outside a repository reads no mail address and raises no Mail fault', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat' }, { isOutsideRepo: true, cwd: directory })
  await world.ready
  await expect(readOwnAddresses(createTestPort(world))).resolves.toEqual([])
  // why: the read ran on this test's instance, whose fault rows /flow report shows, so they are read there.
  expect(JSON.stringify(describeFaultRows(['']))).not.toContain('could not read this session\'s mail')
})

// contract: preservation: the empty read of an unseeded session outside a repository leaves the cached role unknown, so once the session is back in a repository, a Read whose pre-call check cannot answer is refused with the check's failure, as an unknown role counts every call as dangerous
test('an inert call leaves the role unknown, so a check that cannot answer back in a repository refuses even a read', { plugins: [coreFault] }, async ($, on) => {
  const options: Options = { isOutsideRepo: true, isStateAbsent: true, cwd: directory }
  createWorld(on, { branch: 'main' }, options)
  await startSession($)
  // why: the records gate judges this call too, so the later failed reads are left to the doubt classification, never to the gate.
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toBeUndefined()
  options.isOutsideRepo = false
  await failCore($, 'failed')
  // why: a plain read passes on doubt under the role `other`, so the unknown one is what refuses it; a tool of the layer is refused whatever the role.
  const refused = await $.tool.call({ tool: 'Read', file_path: '/repo/README.md' })
  expect(refused.deny ?? '').toContain('The check failed, so the call is denied')
})

// contract: the coordinator role, kept in the repository's records, does not keep a session governed outside every repository: like any session with no unit, its prompt carries no line of the layer
test('a coordinator session outside a repository gets no coordinator line', async ($, on) => {
  createWorld(on, { branch: 'main' }, { session: coordinator, isOutsideRepo: true, cwd: directory })
  await startSession($)
  expect(await readPromptContext($)).toBe('')
})

// contract: preservation: a fresh session whose discovery walk answers unreadable fails safe: the records gate denies its tools, naming the read that failed
test('a fresh session in an unreadable repository is denied its tools, naming the failed read', async ($, on) => {
  arrange(on, 'root', { failRun: argv => argv[0] === 'perl' ? { exitCode: 0, stdout: `unreadable ${directory}/.git: Permission denied\n` } : undefined })
  await startSession($)
  const deny = (await $.tool.call({ tool: 'Bash', command: 'ls' })).deny ?? ''
  expect(deny).toContain('this unit\'s records cannot be read: ')
  expect(deny).toContain(`unreadable ${directory}/.git: Permission denied`)
  expect(deny).toContain('Every tool but send is denied until they read again.')
})
