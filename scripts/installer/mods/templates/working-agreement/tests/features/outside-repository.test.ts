import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { CommandRunResult } from 'claude-code'

import { buildSavedSession, noFlow } from '../support/builders'
import { callModTool, declareFlow, enterOwnPrompt, inside, readFlowStatus, readPromptContext, runFlowCommand, startSession } from '../support/helpers'
import { ticket } from '../support/issue-github'
import { test } from '../support/kit'
import { createWorld, dispatchCommand, records, root } from '../support/world'
import type { Options, World } from '../support/world'
import { tickMs } from '../../hooks/core/timing'
import { renewModuleState } from '../../hooks/lib/module-state'

/** Where the discovery walk stops outside every repository: at / or at a filesystem boundary, the incident's own case. */
type WalkStop = NonNullable<Options['walkStop']>

const stops: WalkStop[] = ['root', 'mount']
/** The plain directory the session runs in, which no repository owns. */
const directory = '/workspace/brainstorm'
const inactiveToast = `working-agreement inactive: ${directory} is not in a git repository`
const activeToast = `working-agreement active again in ${root}`
const inactiveAnswer = 'inactive: not in a git repository'
const flowStepSkills = ['grilling', 'to-spec', 'triage', 'diagnosing-bugs', 'to-tickets']
const mirror = `${records}/s/sid.json`
/** gh's own words when the repository it runs in has no remote. */
const noRemotes = 'no git remotes found'

/**
 * Builds a fresh session in a plain directory no repository owns, inside herdr: its engine state is unseeded.
 * @param on - The test's hook registration.
 * @param stop - Where the discovery walk stops.
 * @param options - Options added to the world's.
 * @returns The world.
 */
function arrange(on: Parameters<typeof createWorld>[0], stop: WalkStop = 'root', options: Options = {}): World {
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
 * Types a slash command in the prompt box, as the user does.
 * @param $ - The test's engine.
 * @param command - The command's name, without its slash.
 * @returns What the command answered.
 */
const typeCommand = ($: Engine, command: string): Promise<CommandRunResult> =>
  dispatchCommand(() => $.command.run({ command, args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } }))

/**
 * Names every file the mod wrote since a snapshot: new or changed, apart from the session's own directory, which the agent's Write
 * and Edit calls write through the engine.
 * @param world - The world.
 * @param before - The files as they were.
 * @returns The paths.
 */
const listWritten = (world: World, before: ReadonlyMap<string, string>): string[] =>
  [...world.files].filter(([path, text]) => before.get(path) !== text && !path.startsWith(`${directory}/`)).map(([path]) => path)

/**
 * Counts the toasts that say the mod is inactive.
 * @param world - The world.
 * @returns How many.
 */
const countInactive = (world: World): number => world.toasts.filter(text => text.startsWith('working-agreement inactive')).length

/**
 * Drives the ordinary calls of a fresh session outside a repository and collects what the core's guard answered each.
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
  return answers
}

for (const stop of stops) {
  // contract: in a fresh session outside every repository (absent root or absent mount), the core's guard on a tool call denies nothing for its flow or its session state: Bash ls, Read, Write, Edit, another server's MCP tool, EnterWorktree inside herdr and the flow-step skills pass
  test(`a fresh session outside a repository (absent ${stop}) passes every ordinary call`, async ($, on) => {
    arrange(on, stop)
    await startSession($)
    const answers = await driveOrdinaryCalls($)
    expect(answers.filter(answer => !answer.endsWith('passed'))).toEqual([])
  })

  // contract: in a fresh session outside every repository (absent root or absent mount), flow-step skills run with no declared flow, a typed /triage runs unanswered, skill.prompt keeps the skill's text, both prompt entries carry no line of the core, its turn hooks neither fail nor block, and nothing asks for git init, a commit or a branch
  test(`a fresh session outside a repository (absent ${stop}) runs flow-step skills with no ceremony`, async ($, on) => {
    const world = arrange(on, stop)
    await startSession($)
    const answers = await driveOrdinaryCalls($)
    const typed = await typeCommand($, 'triage')
    expect(typed.text).toBeUndefined()
    expect(world.commands).toContain('triage')
    expect((await $.skill.prompt({ skill: 'grilling', text: 'the skill body', source: 'userSettings' })).text).toBe('the skill body')
    const context = await readPromptContext($)
    const entered = await enterOwnPrompt($, 'go')
    expect(context).toBe('')
    expect(entered).toBe('')
    await $.turn.start({ text: 'go', turnId: 't' })
    await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 't' })
    const stopped = await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never) as { block?: string }
    expect(stopped.block).toBeUndefined()
    for (const text of [...answers, context, entered]) expect(text).not.toMatch(/git init|commit|check out a branch/)
  })

  // contract: across start, ticks, turn start and end and the ordinary calls of a fresh session outside every repository (absent root or absent mount), inside herdr, the core writes no file, opens no pane, makes no herdr call and shows exactly one toast naming the directory as not in a git repository
  test(`a fresh session outside a repository (absent ${stop}) writes nothing, opens no pane and toasts once`, async ($, on) => {
    const world = arrange(on, stop)
    await world.ready
    const before = new Map(world.files)
    const directories = world.directories.size
    await startSession($)
    await tick(world)
    await driveOrdinaryCalls($)
    await typeCommand($, 'triage')
    expect((await typeCommand($, 'flow')).text).toContain('inactive')
    await readPromptContext($)
    await $.turn.start({ text: 'go', turnId: 't' })
    await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 't' })
    await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never)
    await tick(world)
    await tick(world)
    expect(listWritten(world, before)).toEqual([])
    expect(world.directories.size).toBe(directories)
    expect(world.sessions.has('sid')).toBe(false)
    expect(world.opened).toEqual([])
    expect(world.herdrCalls).toEqual([])
    expect(world.toasts).toEqual([inactiveToast])
  })
}

// contract: in a fresh session outside every repository, the core's own tools and /flow subcommands answer inactive: not in a git repository and write nothing, and /flow status shows the inactive line with its directory
test('the core\'s own tools and /flow answer inactive outside a repository and write nothing', async ($, on) => {
  const world = arrange(on)
  await world.ready
  const before = new Map(world.files)
  await startSession($)
  const calls: [string, object][] = [['issue_create', ticket], ['issue_edit', { number: 1, title: 'fix(x): y' }], ['issue_close', { number: 1, reason: 'completed' }],
    ['issue_comment', { number: 1, body: 'x' }], ['milestone', { action: 'create', title: 'm' }], ['run', { argv: ['ls'] }], ['verify', {}]]
  const declared = await declareFlow($, 'small-feature', [1])
  expect(declared.deny ?? declared.text ?? String(declared.result ?? ''), 'declare_flow').toContain(inactiveAnswer)
  for (const [tool, args] of calls) {
    const outcome = await callModTool($, tool, args)
    expect(outcome.deny ?? outcome.text, tool).toContain(inactiveAnswer)
  }
  for (const command of ['trivial', 'follow-up #1']) expect((await runFlowCommand($, command)).text, command).toContain(inactiveAnswer)
  expect(await readFlowStatus($)).toContain(inactiveToast)
  expect(listWritten(world, before)).toEqual([])
  expect(world.sessions.has('sid')).toBe(false)
})

// contract: in a fresh session outside every repository the core's command guards still judge, each denying in its own words, while an ordinary heredoc write passes
test('the command guards still judge outside a repository, and an ordinary heredoc passes', async ($, on) => {
  arrange(on)
  await startSession($)
  const reopened = 'cat > notes.md <<\'EOF\'\ncat > b <<\'EOF\'\nx\nEOF\necho RAN-AS-SHELL\nEOF'
  const isUsers = 'are the user\'s, in every session'
  for (const [command, words] of [['git -C /repo push', isUsers], ['cd /repo && git commit -m x', isUsers], ['gh pr merge 1 -R o/r', isUsers],
    ['gh issue create -R o/r -t x -b y', 'Raw GitHub issue, label, milestone and dependency writes are denied'], [`echo x > ${records}/s/other.json`, 'are written only by the mod'],
    [reopened, 'closes at line 4']] as const) {
    expect((await $.tool.call({ tool: 'Bash', command })).deny, command).toContain(words)
  }
  expect((await $.tool.call({ tool: 'Bash', command: 'cat > notes.md <<EOF\nplain notes\nEOF' })).deny).toBeUndefined()
})

// group: Flips
// contract: a repository that appears makes the next observation governed and toasts active again once naming the root; leaving it again toasts inactive once; no toast follows while the state stays
test('a repository that appears and disappears is reported once each way', async ($, on) => {
  const options: Options = { isOutsideRepo: true, isStateAbsent: true, cwd: directory }
  const world = createWorld(on, { branch: 'feat' }, options)
  await startSession($)
  options.isOutsideRepo = false
  await tick(world)
  // why: grilling runs with no flow, so a delivery step's skill shows the session is governed again.
  expect((await $.tool.call({ tool: 'Skill', skill: 'diagnosing-bugs' } as never)).deny).toContain('no flow is declared')
  expect(await readPromptContext($)).toContain('No flow is declared')
  expect(world.toasts).toEqual([inactiveToast, activeToast])
  options.isOutsideRepo = true
  await tick(world)
  expect(world.toasts).toEqual([inactiveToast, activeToast, inactiveToast])
  await tick(world)
  expect(world.toasts).toHaveLength(3)
})

// contract: a reload and its session start add no toast to an inert session: the last reported value is held by the host across the reload
test('a reload of an inert session adds no toast', async ($, on) => {
  const world = arrange(on)
  await startSession($)
  await tick(world)
  renewModuleState()
  await startSession($)
  await tick(world)
  expect(world.toasts).toEqual([inactiveToast])
})

// contract: an unreadable observation between two absent ones changes nothing and adds no toast
test('an unreadable tick between two absent ticks adds no toast', async ($, on) => {
  const walk = { isUnreadable: false }
  const world = arrange(on, 'root', { failRun: argv => walk.isUnreadable && argv[0] === 'perl' ? { exitCode: 0, stdout: `unreadable ${directory}: Permission denied\n` } : undefined })
  await startSession($)
  await tick(world)
  walk.isUnreadable = true
  await tick(world)
  walk.isUnreadable = false
  await tick(world)
  expect(world.toasts).toEqual([inactiveToast])
})

// contract: preservation: a session started inside a repository shows no toast
test('a governed start adds no toast', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  await startSession($)
  await tick(world)
  expect(world.toasts).toEqual([])
})

// contract: a new session in the same process, as /clear starts, gets its own inactive toast
test('a new session id in the same process gets its own inactive toast', async ($, on) => {
  const world = arrange(on)
  await startSession($)
  world.chat.id = 'second'
  await startSession($)
  expect(world.toasts).toEqual([inactiveToast, inactiveToast])
})

// group: Unit sessions
// contract: a session holding a unit outside every repository is not inert, so across its start and a tick no inactive toast is shown
test('a unit session outside a repository shows no inactive toast', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { isOutsideRepo: true, cwd: directory })
  await startSession($)
  await tick(world)
  expect(countInactive(world)).toBe(0)
})

// contract: preservation: an unseeded session outside every repository writes nothing to its engine state or any mirror; once its repository is its directory, its unit is read from the mirror, which still holds it after a tick
test('an unseeded session outside a repository never empties its mirror', async ($, on) => {
  const unit = { branch: 'feat', issues: [1] }
  const options: Options = { isOutsideRepo: true, isStateAbsent: true, cwd: directory }
  const world = createWorld(on, { branch: 'feat' }, options)
  const held = JSON.stringify({ ...buildSavedSession(), unit, units: [{ identity: unit, skills: [], verifyRuns: [], runs: [] }] })
  world.files.set(mirror, held)
  await startSession($)
  await tick(world)
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  await readPromptContext($)
  expect(world.files.get(mirror)).toBe(held)
  expect(world.sessions.has('sid')).toBe(false)
  options.isOutsideRepo = false
  await tick(world)
  expect(world.sessions.get('sid')?.unit).toEqual(unit)
  await tick(world)
  expect((JSON.parse(world.files.get(mirror) ?? '{}') as { unit?: unknown }).unit).toEqual(unit)
})

// contract: preservation: a fresh session whose discovery walk answers unreadable is never taken for inert: its prompt says that the flow state could not be read, and no inactive toast is shown
test('a fresh session in an unreadable repository says so at its prompt and shows no inactive toast', async ($, on) => {
  const world = arrange(on, 'root', { failRun: argv => argv[0] === 'perl' ? { exitCode: 0, stdout: `unreadable ${directory}/.git: Permission denied\n` } : undefined })
  await startSession($)
  await tick(world)
  expect(await readPromptContext($)).toContain('The flow state could not be read')
  expect(countInactive(world)).toBe(0)
})

for (const [name, call] of [
  ['declare_flow on a feature branch', ($: Engine) => callModTool($, 'declare_flow', { flow: 'small-feature', issues: [] })],
  ['issue_create', ($: Engine) => callModTool($, 'issue_create', ticket)],
] as const) {
  // group: Remote-less repository
  // contract: a repository with no remote is governed, and a refusal that needs GitHub names the missing remote in plain words and how to add one, never gh's bare error
  test(`${name} in a repository with no remote names the missing remote and how to add one`, async ($, on) => {
    createWorld(on, { branch: 'feat' }, { session: noFlow,
      gh: args => args[0] === 'api' && args[1] === 'user' ? undefined : { exitCode: 1, stderr: `${noRemotes}\n` } })
    const outcome = await call($)
    const text = outcome.deny ?? outcome.text
    expect(text).toContain('has no remote')
    expect(text).toContain('git remote add origin <url>')
    expect(text).not.toContain(noRemotes)
  })
}
