import type { ToolCallArgs } from 'claude-code'
import { expect } from 'claude-code/testing'

import { test } from '../support/kit'
import { buildWriteCall, noFlow } from '../support/builders'
import { callModel, callModTool, declareFlow, endTurn, readCurrentStep, readFlowStatus, readPromptContext, runFlowCommand, startPonytail, startSession, startSkill } from '../support/helpers'
import { createModuleHarness, reloadModule } from '../support/reload'
import { appendMessage, createWorld, handoffTurnText, ponytailSkillFile, root } from '../support/world'
import type { Checkout, World } from '../support/world'

const path = `${root}/src/a.ts`
const edit = { tool: 'Edit', file_path: path, old_string: 'old', new_string: 'new' } as ToolCallArgs
const writes: readonly ToolCallArgs[] = [edit, { tool: 'Write', file_path: path, content: 'new' } as ToolCallArgs,
  { tool: 'NotebookEdit', notebook_path: path, new_source: 'new' } as ToolCallArgs]
const opening = 'You are a lazy senior developer. Lazy means efficient, not careless. You have\nseen every over-engineered codebase and been paged at 3am for one. The best\ncode is the code never written.'
const skillText = `Base directory for this skill: /claude/skills/ponytail\n\n# Ponytail\n\n${opening}\n`
const clause = 'if the ponytail skill is not active in your context, start it first (the Skill tool, or ask the user to type /ponytail)'
/** The decision-prose paths, domain-modeling's own file layout, that the ponytail gate skips. */
const prose = ['GLOSSARY.md', 'GLOSSARY-MAP.md', 'src/x/GLOSSARY.md', 'docs/adr/0001-x.md', 'src/x/docs/adr/0002-y.md']

/**
 * Puts a user text in a loop's context, as a paste, a prompt or a mail lands there.
 * @param world - The world.
 * @param text - The text.
 * @param agentId - The loop, absent for the main one.
 */
const addUserText = (world: World, text: string, agentId?: string): void => {
  appendMessage(world.transcripts, `${world.chat.id}/${agentId ?? ''}`, { role: 'user', content: [{ type: 'text', text }] })
}

/**
 * Moves the world to another session on the same unit, as a handoff's successor or a second chat is: its own context, the unit's record.
 * @param world - The world.
 * @param id - The new session's id.
 */
const moveTo = (world: World, id: string): void => {
  const record = world.sessions.get(world.chat.id)
  if (!record) throw new Error('the session has no record to carry')
  world.seedChat(id, { ...record, sessionId: id })
  world.chat.id = id
}

/**
 * Builds a world on a unit branch with a tracked file at the written path.
 * @param on - The test's hooks.
 * @param options - The world's options.
 * @returns The world.
 */
const createUnitWorld = (on: Parameters<typeof createWorld>[0], options: Parameters<typeof createWorld>[2] = {}): World => {
  const world = createWorld(on, { branch: 'feat-a' }, options)
  world.files.set(path, 'old')
  return world
}

for (const write of writes) {
  // group: the gate
  // contract: in a declared flow, a file write into the repository with no ponytail text in the main loop's context is refused and leaves the file
  test(`${write.tool} of a tracked file is refused while ponytail is not in the context`, async ($, on) => {
    const world = createUnitWorld(on)
    const [answer] = await callModel($, world, [write])
    expect(answer?.deny).toContain('ponytail')
    expect(answer?.deny).toContain('Skill tool')
    expect(answer?.deny).toContain('/ponytail')
    expect(world.files.get(path)).toBe('old')
  })
}

// contract: a Write that creates a new, not-ignored file in the repository is refused while ponytail is not in the context
test('a Write that creates a new file in the repository is refused', async ($, on) => {
  const world = createUnitWorld(on)
  const [answer] = await callModel($, world, [buildWriteCall('src/new.ts')])
  expect(answer?.deny).toContain('ponytail')
  expect(world.files.has(`${root}/src/new.ts`)).toBe(false)
})

// contract: the rule holds on a detached HEAD and in a sibling worktree of the session's repository
test('a write on a detached HEAD or in a sibling worktree is refused', async ($, on) => {
  const world = createWorld(on, { branch: 'HEAD', ahead: 0, worktrees: { '/linked': { branch: 'feat-b' } } })
  for (const target of ['src/a.ts', '/linked/src/a.ts']) {
    const [answer] = await callModel($, world, [buildWriteCall(target)])
    expect(answer?.deny).toContain('ponytail')
  }
})

// contract: a model Skill call for ponytail lets the next write run
test('after a Skill call the write runs', async ($, on) => {
  const world = createUnitWorld(on)
  expect((await callModel($, world, [edit]))[0]?.deny).toContain('ponytail')
  await startPonytail($, world)
  expect((await callModel($, world, [edit]))[0]?.deny).toBeUndefined()
})

// contract: the user's typed /ponytail lets the next write run
test('after a typed /ponytail the write runs', async ($, on) => {
  const world = createUnitWorld(on)
  expect((await callModel($, world, [edit]))[0]?.deny).toContain('ponytail')
  await $.command.run({ command: 'ponytail', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
  expect((await callModel($, world, [edit]))[0]?.deny).toBeUndefined()
})

// contract: a /ponytail typed before declare_flow stays in that session's context, so its write after the declaration runs, and another chat's does not
test('a /ponytail typed before the declaration lets the write run after it', async ($, on) => {
  const world = createWorld(on, { branch: 'feat-a' }, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] } })
  await $.command.run({ command: 'ponytail', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
  await declareFlow($, 'small-feature', [1])
  expect((await callModel($, world, [edit]))[0]?.deny).toBeUndefined()
  moveTo(world, 'second')
  expect((await callModel($, world, [edit]))[0]?.deny).toContain('ponytail')
})

// contract: only the installed opening, whole, in user text or a Skill result starts the skill: a Read or Bash result, other text, the heading or a cut opening start nothing
test('a copy in a Read or Bash result, a different text, the heading alone or a cut opening start nothing', async ($, on) => {
  const placements: ((world: World) => Promise<void> | void)[] = [
    // why: a Read result is line-numbered and a tool_result, as the probe recorded (issuecomment-7614445563).
    async world => { await callModel($, world, [{ tool: 'Read', file_path: ponytailSkillFile.path } as ToolCallArgs]); appendTextResult(world, ponytailSkillFile.text.split('\n').map((line, index) => `${index + 1}\t${line}`).join('\n')) },
    async world => { await callModel($, world, [{ tool: 'Bash', command: `cat ${ponytailSkillFile.path}` } as ToolCallArgs]); appendTextResult(world, ponytailSkillFile.text) },
    world => { addUserText(world, skillText.replace('lazy senior developer', 'careful senior developer')) },
    world => { addUserText(world, '# Ponytail') },
    world => { addUserText(world, `# Ponytail\n\n${opening.slice(0, -10)}`) },
  ]
  const world = createUnitWorld(on)
  for (const [index, place] of placements.entries()) {
    moveTo(world, `placement-${index}`)
    await place(world)
    expect((await callModel($, world, [edit]))[0]?.deny).toContain('ponytail')
  }
})

// contract: the mod's own texts name the skill but never satisfy the match
test('the refusal, the Code instruction and the handoff flow line, placed as user text, start nothing', async ($, on) => {
  const world = createUnitWorld(on)
  const [refused] = await callModel($, world, [edit])
  const context = await readPromptContext($)
  expect(context).toContain('current step: Code')
  expect(context).toContain(clause)
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  const flowLine = world.commandArgs.at(-1) ?? ''
  expect(flowLine).toContain(clause)
  await runFlowCommand($, 'handoff cancel')
  for (const text of [refused?.deny ?? '', context, flowLine]) addUserText(world, text)
  expect((await callModel($, world, [edit]))[0]?.deny).toContain('ponytail')
})

// contract: a Skill call and a write in one assistant message: the write is refused, and the write in the next message runs
test('a Skill call and an Edit in the same message refuse the Edit; the next message runs', async ($, on) => {
  const world = createUnitWorld(on)
  const [, refused] = await callModel($, world, [{ tool: 'Skill', skill: 'ponytail' } as ToolCallArgs, edit])
  expect(refused?.deny).toContain('ponytail')
  expect((await callModel($, world, [edit]))[0]?.deny).toBeUndefined()
})

// contract: a changed SKILL.md opening refuses a loop that started the old text, and the refusal says to start the skill again
test('a SKILL.md whose opening changed refuses a loop that started the old text', async ($, on) => {
  const world = createUnitWorld(on)
  await startPonytail($, world)
  world.files.set(ponytailSkillFile.path, ponytailSkillFile.text.replace('lazy senior developer', 'frugal senior developer'))
  const [answer] = await callModel($, world, [edit])
  expect(answer?.deny).toContain('start it again')
  expect(answer?.deny).toContain('retry the write')
})

for (const flow of ['trivial', 'follow-up', 'fix']) {
  // contract: every declared flow gates a code write, Fix's Diagnose included
  test(`a ${flow} session refuses a tracked Edit with no ponytail text`, async ($, on) => {
    const world = createUnitWorld(on, { session: { flow } })
    if (flow === 'fix') expect(await readCurrentStep($)).toBe('Diagnose')
    expect((await callModel($, world, [edit]))[0]?.deny).toContain('ponytail')
  })
}

for (const [kind, arrange, words] of [
  ['main loop', async () => {}, ['Skill tool', '/ponytail', 'retry the write']],
  ['changed SKILL.md', async ($: never, world: World) => { await startPonytail($, world); world.files.set(ponytailSkillFile.path, ponytailSkillFile.text.replace('lazy', 'thrifty')) }, ['start it again', 'retry the write']],
  ['absent SKILL.md', async (_$: never, world: World) => { world.files.delete(ponytailSkillFile.path) }, [ponytailSkillFile.path, 'Framework: Sync Global Agent Assets', 'retry the write']],
] as const) {
  // group: what each refusal says to do
  // contract: every refusal of the rule tells the agent what to do next: start ponytail by its loop's route and retry, or the cure that does
  test(`the ${kind} refusal says what to do next`, async ($, on) => {
    const world = createUnitWorld(on)
    await arrange($ as never, world)
    const [answer] = await callModel($, world, [edit])
    for (const word of words) expect(answer?.deny).toContain(word)
  })
}

// contract: a write whose tool use is not in its loop's context is refused, and the refusal says a start does not cure it and what does
test('a write whose own message is not in the context is refused with its cure', async ($, on) => {
  const world = createUnitWorld(on)
  await startPonytail($, world)
  const answer = await $.tool.call(edit)
  expect(answer.deny).toContain('not in its loop\'s context')
  expect(answer.deny).toContain('does not cure it')
  expect(answer.deny).toContain('in a message of your own')
})

// group: context
// contract: a rewind that truncates the context before the invocation makes the next write refused
test('a rewind before the invocation refuses the next write', async ($, on) => {
  const world = createUnitWorld(on)
  await startPonytail($, world)
  world.transcripts.set(`${world.chat.id}/`, [])
  expect((await callModel($, world, [edit]))[0]?.deny).toContain('ponytail')
})

// contract: /flow handoff's successor continues the unit in a context of its own, so its first Edit is refused although the predecessor started ponytail
test('the successor of /flow handoff is refused although the predecessor started ponytail', async ($, on) => {
  // why: /clear opens the successor's chat, whose context is empty; this probe precedes the world, whose command handler ends the chain.
  on('command.run', { command: 'clear' }, (_$, event, next) => { world.chat.id = 'successor'; return next(event) })
  const world = createUnitWorld(on)
  await startPonytail($, world)
  expect((await callModel($, world, [edit]))[0]?.deny).toBeUndefined()
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  await startSkill($, 'handoff')
  await $.turn.start({ text: handoffTurnText(world), turnId: 't' })
  await callModel($, world, [{ tool: 'Write', file_path: '/tmp/handoff.md', content: 'Continue.' } as ToolCallArgs])
  await endTurn($)
  await world.clock.settle()
  expect(world.commands).toEqual(['handoff', 'clear'])
  expect(await readCurrentStep($)).toBe('Code')
  expect((await callModel($, world, [edit]))[0]?.deny).toContain('ponytail')
})

// contract: a second chat on the unit has a context of its own and starts the skill again
test('a second chat on the unit is refused although the first started ponytail', async ($, on) => {
  const world = createUnitWorld(on)
  await startPonytail($, world)
  moveTo(world, 'second')
  expect((await callModel($, world, [edit]))[0]?.deny).toContain('ponytail')
})

// contract: the attach of the produced issue to the issue-less unit, then a mod reload, leave a started main loop able to write
test('the attach and a reload leave a started main loop able to write', async ($, on) => {
  const world = createWorld(on, { branch: 'feat-a' }, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] } })
  world.files.set(path, 'old')
  await declareFlow($, 'small-feature')
  expect((await callModel($, world, [edit]))[0]?.deny).toContain('ponytail')
  await startPonytail($, world)
  expect((await declareFlow($, 'small-feature', [1])).deny).toBeUndefined()
  expect((await callModel($, world, [edit]))[0]?.deny).toBeUndefined()
  await reloadModule(createModuleHarness(world))
  expect((await callModel($, world, [edit]))[0]?.deny).toBeUndefined()
})

// contract: the hop of a unit from the default branch to its own branch leaves a started main loop able to write
test('the hop to the unit\'s branch leaves a started main loop able to write', async ($, on) => {
  const git: Checkout = { branch: 'main' }
  const world = createWorld(on, git, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] } })
  world.files.set(path, 'old')
  expect((await declareFlow($, 'small-feature', [1])).deny).toBeUndefined()
  git.branch = 'feat-a'
  expect((await callModel($, world, [edit]))[0]?.deny).toContain('Skill tool')
  await startPonytail($, world)
  expect((await declareFlow($, 'small-feature', [1])).deny).toBeUndefined()
  expect((await callModel($, world, [edit]))[0]?.deny).toBeUndefined()
})

// contract: a mod reload leaves the context, and so a started main loop's writes, unchanged
test('a reload leaves a started main loop able to write', async ($, on) => {
  const world = createUnitWorld(on)
  expect((await callModel($, world, [edit]))[0]?.deny).toContain('ponytail')
  await startPonytail($, world)
  await reloadModule(createModuleHarness(world))
  expect((await callModel($, world, [edit]))[0]?.deny).toBeUndefined()
})

// group: loops
// contract: each loop starts the skill in its own context: with main started, a subagent writes only after its own start, another stays refused
test('a subagent writes only after its own start; another subagent stays refused', async ($, on) => {
  const world = createUnitWorld(on)
  await startPonytail($, world)
  const [refused] = await callModel($, world, [edit], 'x')
  expect(refused?.deny).toContain('Skill tool')
  expect(refused?.deny).toContain('skills:')
  expect(refused?.deny).toContain('main loop')
  await startPonytail($, world, 'x')
  expect((await callModel($, world, [edit], 'x'))[0]?.deny).toBeUndefined()
  expect((await callModel($, world, [edit], 'y'))[0]?.deny).toContain('ponytail')
})

// contract: a subagent's start does not let the main loop write
test('a subagent\'s start leaves an unstarted main loop refused', async ($, on) => {
  const world = createUnitWorld(on)
  await startPonytail($, world, 'x')
  expect((await callModel($, world, [edit]))[0]?.deny).toContain('ponytail')
})

// contract: a subagent whose context opens with the preloaded skill text writes
test('a subagent with ponytail preloaded writes', async ($, on) => {
  const world = createUnitWorld(on)
  expect((await callModel($, world, [edit], 'p'))[0]?.deny).toContain('ponytail')
  // why: a skills: preload is user text in the subagent's first user message, as the probe recorded (issuecomment-7614445563).
  world.transcripts.delete(`${world.chat.id}/p`)
  addUserText(world, `the task\n\n${skillText}`, 'p')
  expect((await callModel($, world, [edit], 'p'))[0]?.deny).toBeUndefined()
})

// contract: a fork of a started main loop is refused, its first line leading with the Skill tool and never asking to start it again, its definition line scoped to a named subagent and the main loop named; after its own Skill call its Edit runs
test('a fork is refused until its own Skill call, then its Edit runs', async ($, on) => {
  const world = createUnitWorld(on)
  await startPonytail($, world)
  const [spawned] = await callModel($, world, [{ tool: 'Agent', subagent_type: 'fork', description: 'edit', prompt: 'edit a.ts' } as ToolCallArgs])
  const fork = (spawned?.result as { agentId?: string } | undefined)?.agentId
  expect(fork).toBeDefined()
  const [refused] = await callModel($, world, [edit], fork)
  expect(refused?.deny?.split('\n')[0]).toStartWith('[working-agreement] call the Skill tool for `ponytail`, then retry')
  expect(refused?.deny).not.toContain('start it again')
  expect(refused?.deny).toContain("(in a named subagent's definition) give the agent ponytail in its skills:")
  expect(refused?.deny).toContain('main loop')
  await startPonytail($, world, fork)
  expect((await callModel($, world, [edit], fork))[0]?.deny).toBeUndefined()
})

// contract: after a compaction that leaves no copy of the opening the next Edit is refused, saying to start ponytail again and retry; a new Skill call lets it run
test('a compaction refuses the next Edit until ponytail is started again', async ($, on) => {
  const world = createUnitWorld(on)
  await startPonytail($, world)
  expect((await callModel($, world, [edit]))[0]?.deny).toBeUndefined()
  await $.session.compact({ trigger: 'manual', messages: [] })
  const [refused] = await callModel($, world, [edit])
  expect(refused?.deny).toContain('compaction')
  expect(refused?.deny).toContain('start it again')
  expect(refused?.deny).toContain('then retry the write')
  await startPonytail($, world)
  expect((await callModel($, world, [edit]))[0]?.deny).toBeUndefined()
})

// contract: a subagent whose conversation the engine cannot read is refused, naming the reason and the main loop
test('a subagent whose conversation cannot be read is refused', async ($, on) => {
  createUnitWorld(on)
  const answer = await $.tool.call({ ...edit, agentId: 'ghost' } as ToolCallArgs)
  expect(answer.deny).toContain('cannot be read (agent ghost')
  expect(answer.deny).toContain('main loop')
})

// group: records and guidance
// contract: a ponytail start is recorded neither in the unit's skills nor before a flow, while a grilling start still is
test('starting ponytail records nothing; a grilling start is still recorded', async ($, on) => {
  const world = createWorld(on, { branch: 'feat-a' }, { session: noFlow, issueLabels: { 1: ['needs-info'] } })
  await startPonytail($, world)
  await startSkill($, 'grilling')
  expect(world.sessions.get('sid')?.skills ?? []).not.toContain('ponytail')
  await declareFlow($, 'small-feature', [1])
  await startPonytail($, world)
  const session = world.sessions.get('sid')
  expect(session?.units.flatMap(unit => unit.skills)).not.toContain('ponytail')
  expect(await readFlowStatus($)).toContain('✓ Grill')
})

// contract: at Diagnose and Code the prompt line and the declaration reply lead with the ponytail clause
test('Diagnose and Code carry the ponytail clause', async ($, on) => {
  createWorld(on, { branch: 'feat-a' }, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] } })
  const { text } = await callModTool($, 'declare_flow', { flow: 'small-feature', issues: [1] })
  expect(text).toContain(`Code (${clause}`)
  expect(await readPromptContext($)).toContain(clause)
  await callModTool($, 'declare_flow', { flow: 'fix', issues: [1] })
  expect(await readPromptContext($)).toContain(clause)
})

// contract: at Code the start prompt a /flow declaration fills and the handoff document's flow line carry the ponytail clause
test('the start prompt after a declaration and the handoff flow line carry the ponytail clause', async ($, on) => {
  const world = createWorld(on, { branch: 'feature' }, { session: noFlow })
  await startSession($)
  await runFlowCommand($, 'trivial')
  await world.clock.settle()
  const entered = ((await $.prompt.submit({ text: world.box.text, wait: false, origin: { kind: 'composer' } })).context ?? []).join('\n')
  expect(entered).toContain('current step: Code')
  expect(entered).toContain(clause)
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  expect(world.commandArgs.at(-1)).toContain(`Flow: `)
  expect(world.commandArgs.at(-1)).toContain(clause)
})

// contract: with neither HOME nor CLAUDE_CONFIG_DIR set, the refusal names that cause and its cure
test('a write with no Claude config directory is refused naming the unset variables', async ($, on) => {
  const world = createUnitWorld(on, { herdrEnv: { CLAUDE_CONFIG_DIR: '' } })
  const [answer] = await callModel($, world, [edit])
  expect(answer?.deny).toContain('neither HOME nor CLAUDE_CONFIG_DIR is set')
  expect(answer?.deny).toContain('retry the write')
})

// contract: an empty CLAUDE_CONFIG_DIR with HOME set looks under HOME and never claims HOME is unset
test('an empty CLAUDE_CONFIG_DIR falls back to HOME', async ($, on) => {
  const world = createUnitWorld(on, { herdrEnv: { CLAUDE_CONFIG_DIR: '', HOME: '/home/u' } })
  const [answer] = await callModel($, world, [edit])
  expect(answer?.deny).not.toContain('neither HOME nor CLAUDE_CONFIG_DIR is set')
  expect(answer?.deny).toContain('/home/u/.claude/skills/ponytail/SKILL.md')
})

// contract: a step other than Diagnose and Code carries no ponytail clause, though its code writes are gated as in any declared flow
test('Grill carries no ponytail clause and still refuses a tracked Edit', async ($, on) => {
  const world = createWorld(on, { branch: 'feat-a' }, { session: noFlow, issueLabels: { 1: ['needs-info'] } })
  await declareFlow($, 'small-feature', [1])
  const context = await readPromptContext($)
  expect(context).toContain('current step: Grill')
  expect(context).not.toContain('ponytail')
  expect((await callModel($, world, [edit]))[0]?.deny).toContain('ponytail')
})

/**
 * Replaces the newest tool result's text, as the tool answered it, in the main loop's context.
 * @param world - The world.
 * @param text - What the tool returned.
 */
function appendTextResult(world: World, text: string): void {
  const loop = `${world.chat.id}/`
  const messages = world.transcripts.get(loop) ?? []
  const last = messages.at(-1)
  if (last?.role !== 'user') return
  world.transcripts.set(loop, [...messages.slice(0, -1), { ...last, content: last.content.map(block => block.type === 'tool_result' ? { ...block, content: text } : block) }])
}

// group: decision prose
// contract: in a declared flow with no ponytail text, a Write and an Edit of domain-modeling's own prose files run: GLOSSARY.md and GLOSSARY-MAP.md at any depth, a .md directly in docs/adr at any depth
test('Write and Edit of a glossary or an ADR run with no ponytail', async ($, on) => {
  const world = createUnitWorld(on)
  for (const file of prose) {
    world.files.set(`${root}/${file}`, 'old')
    expect((await callModel($, world, [buildWriteCall(file)]))[0]?.deny, `Write ${file}`).toBeUndefined()
    const proseEdit = { tool: 'Edit', file_path: `${root}/${file}`, old_string: 'old', new_string: 'new' } as ToolCallArgs
    expect((await callModel($, world, [proseEdit]))[0]?.deny, `Edit ${file}`).toBeUndefined()
  }
})

// contract: a path outside that layout, and a GLOSSARY.md symlink to a code file, are still refused, naming ponytail
test('a near-miss of the prose layout or a GLOSSARY.md symlink to code is refused, naming ponytail', async ($, on) => {
  const world = createWorld(on, { branch: 'feat-a' }, { symlinks: { [`${root}/link/GLOSSARY.md`]: `${root}/src/a.ts` } })
  world.files.set(path, 'old')
  for (const file of ['docs/adr/x.ts', 'docs/adr/sub/0001.md', 'glossary.md', 'README.md', 'link/GLOSSARY.md']) {
    expect((await callModel($, world, [buildWriteCall(file)]))[0]?.deny, file).toContain('ponytail')
  }
})

// contract: on the default branch the branch refusal comes first for GLOSSARY.md
test('on the default branch, a GLOSSARY.md write gets the branch refusal', async ($, on) => {
  const world = createWorld(on, { branch: 'main' })
  const deny = (await callModel($, world, [buildWriteCall('GLOSSARY.md')]))[0]?.deny ?? ''
  expect(deny).toContain('default branch')
  expect(deny).not.toContain('ponytail')
})
