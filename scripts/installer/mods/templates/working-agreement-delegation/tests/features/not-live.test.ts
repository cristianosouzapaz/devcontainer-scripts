import { expect } from 'claude-code/testing'
import type { Engine, Plugin } from 'claude-code/testing'
import type { ToolSpec } from 'claude-code'

import { coordinator, coreToolNames, guarded, noFlow } from '../support/builders'
import { buildCorePort } from '../support/core-noun'
import { oweTriageDecision, requiredDecision, typed } from '../support/delegation'
import { readGateFile } from '../support/gates'
import { advanceTicks, callModTool, inside, readPromptContext, runFlowCommand, startSession } from '../support/helpers'
import { createIssueGithub, ticket } from '../support/issue-github'
import { test } from '../support/kit'
import { listBoundaryWrites, listNotLive, listToolsOfClass, markBoundaries, markerFile, markerOptions, placeMarker } from '../support/live-copy'
import type { BoundaryWrites, MarkerCase } from '../support/live-copy'
import { createHerdr } from '../support/herdr'
import { gatedCheckout, gateOptions, seedDelegatedChild, tipA } from '../support/parallel-worktrees'
import { flagValue, spawnCheap, unitArgvs } from '../support/spawn'
import { coordinatorFile, createTestPort, createWorld, seedDelegation } from '../support/world'
import type { Options, World } from '../support/world'
import { registerDelegationTool, toolClasses } from '../../hooks/core/delegation-tools'
import { tickMs } from '../../hooks/core/timing'
import { toolPrefix } from '../../hooks/domain/plugin'
import { guardLayerCall } from '../../hooks/handlers/delegation'
import { tickGateRuns } from '../../.claude-plugin/types/working-agreement/hooks/core/gate-runs'
import { describeNotLive, markForAgent } from '../../.claude-plugin/types/working-agreement/hooks/domain/messages'

/** A read-class tool the engine's load never registered, with its handler: the kit's load keeps its own catalog map, which a test cannot reach. */
interface UnloadedTool { name: string; run: () => Promise<string> }

/** No write on any boundary. */
const unwritten: BoundaryWrites = { github: [], git: [], host: [] }
/** What every not-live refusal points to, on the PC, for the machine that is live. */
const status = 'devkit-switch status'
/** A marker that reads not live, for the tick and read worlds. */
const fenced = listNotLive().find(each => each.names === 'fenced')!
/** A marker that cannot be read because its read fails, beside the fixture's unreadable contents. */
const readFailure: MarkerCase & { names: string } = { name: 'unreadable: read error', content: '{"state":"live"}\n', reading: 'not live', names: 'unreadable' }
/** A fixture tool the read-class check must catch: classed read, its handler posts an issue comment. */
const fixtureRead: ToolSpec = { name: 'fixture_read', isDeferred: false, description: 'A fixture.', inputSchema: { type: 'object', properties: {} } }
/** The arguments a read tool takes in the read world, by name; a tool not named takes none. */
const readArgs: Record<string, object> = { unit_read: { number: 12 } }
// why: it runs in its own environment, which gets this function's text alone, so the fault is armed by a command.
/** A plugin outside the core that, once armed, answers op 1's boundary as unreadable, as the core does when a read behind it fails. */
const unreadBoundary: Plugin = { name: 'unread-boundary', tier: 'prepend', register: on => {
  const fault = { isArmed: false }
  on('command.run', { command: 'unread-boundary' }, () => {
    fault.isArmed = true
    return { text: 'armed' }
  })
  on('workingAgreement.flow', async (_$, e, next) => {
    const answer = await next(e)
    if (!fault.isArmed || e.form === 'list' || !e.fields?.includes('boundary')) return answer
    return { value: { ...answer.value, boundary: { kind: 'unreadable', why: 'the marker read failed' } } }
  })
} }

// why: it runs in its own environment, which gets this function's text alone, so a command tells what it saw.
/** A plugin outside the core that records each issue write handed to op 5 and names their tools when asked. */
const issueWrites: Plugin = { name: 'issue-writes', tier: 'prepend', register: on => {
  const seen: string[] = []
  on('command.run', { command: 'issue-writes' }, () => ({ text: seen.join(' ') }))
  on('workingAgreement.writeIssue', (_$, e, next) => {
    seen.push(e.tool)
    return next(e)
  })
} }

/**
 * Builds the options of a world whose marker read fails for the read-error case, or that holds the layout a case names.
 * @param marker - The case.
 * @returns The options it adds.
 */
const markerWorld = (marker: MarkerCase): Options => marker === readFailure ? { failRead: path => path === markerFile } : markerOptions(marker)

/**
 * Asserts a refusal names the marker's state and where the live machine is named.
 * @param text - The refusal.
 * @param state - The state it must name.
 * @param what - What was refused, for the failure message.
 */
function expectRefusal(text: string | undefined, state: string, what: string): void {
  expect(text ?? '', what).toContain(`its live-copy marker reads ${state}`)
  expect(text ?? '', what).toContain(status)
}

/**
 * Lets the periodic refresh run, and settles it.
 * @param world - The world.
 */
async function tick(world: Pick<World, 'clock'>): Promise<void> {
  await world.clock.advance(tickMs)
  await world.clock.settle()
}

/**
 * Runs the core's gate runs and moves the clock until a parent's gate record is settled, or the steps run out.
 * @param world - The world.
 * @param left - How many steps remain.
 * @returns The record's state then.
 */
async function awaitGate(world: World, left = 400): Promise<string | undefined> {
  const state = readGateFile(world)?.state
  if (state === 'finished' || state === 'delivered' || !left) return state
  // why: the kit loads the layer alone, so no core tick starts the run the layer enqueued.
  await tickGateRuns(buildCorePort(world))
  await world.clock.advance(5000)
  return awaitGate(world, left - 1)
}

/**
 * Copies the records the layer keeps, but its host stamp, which the first hook of a load writes on any copy.
 * @param world - The world.
 * @returns The files with their text.
 */
const snapshot = (world: World): [string, string][] => [...world.files].filter(([path]) => !path.includes('/dhost/'))

for (const marker of [...listNotLive(), readFailure]) {
  // contract: on a copy whose marker reads not live (each not-live state of the shared fixture, and an unreadable marker), every write-class tool of the layer's catalog, merge_child, commit and send among them, is refused by the layer itself, naming the marker's state and devkit-switch status, its /flow subcommands that write are refused in the same words, and none writes a record, git, GitHub or the host, while an ordinary command passes
  test(`a copy whose marker reads ${marker.name} refuses every write tool of the layer naming ${marker.names}`, async ($, on) => {
    const world = createWorld(on, { branch: 'feat' }, { session: noFlow, ...markerWorld(marker) })
    placeMarker(world, marker.content, marker.layout)
    await startSession($)
    const tools = await listToolsOfClass('write')
    expect(tools).toEqual(expect.arrayContaining(['merge_child', 'commit', 'send']))
    const before = snapshot(world)
    const mark = markBoundaries(world)
    for (const tool of tools) {
      const outcome = await callModTool($, tool)
      expectRefusal(outcome.deny ?? outcome.text, marker.names, tool)
    }
    for (const command of ['coordinate', 'delegate #4', 'retire #1']) expectRefusal((await runFlowCommand($, command)).text, marker.names, command)
    expect(snapshot(world)).toEqual(before)
    expect(listBoundaryWrites(world, mark)).toEqual(unwritten)
    expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toBeUndefined()
  })
}

// contract: while op 1 answers that whether the session is governed cannot be read, every tool of the core, every write-class tool of the layer's catalog, merge_child, commit, send and unit_prompt among them, and a layer tool this load never registered are refused by the layer's guard, saying so and that nothing ran, writing no boundary, while each read-class tool of the layer still answers itself
test('a tool of either plugin not classed read is refused while whether the session is in a repository cannot be read', { plugins: [unreadBoundary] }, async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  await startSession($)
  const writeTools = [...await listToolsOfClass('write'), ...coreToolNames, 'no_such_tool']
  expect(writeTools).toEqual(expect.arrayContaining(['merge_child', 'commit', 'send', 'unit_prompt']))
  await $.command.run({ command: 'unread-boundary', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
  const mark = markBoundaries(world)
  for (const tool of writeTools) {
    const { deny } = await callModTool($, tool)
    expect(deny ?? '', tool).toContain(`${tool} could not judge whether this session is in a repository`)
    expect(deny ?? '', tool).toContain('nothing ran')
  }
  expect(listBoundaryWrites(world, mark)).toEqual(unwritten)
  for (const tool of await listToolsOfClass('read')) expect((await callModTool($, tool, readArgs[tool])).deny, tool).toBeUndefined()
})

// contract: on a copy that is not live a coordinator's issue_create, issue_edit and delegated decision, and the verify of a session that is no coordinator, each get the core's own refusal, naming the marker's state, with no gh call, no git or host write and no issue write through op 5; once the marker reads live, the same create goes through op 5
test('a coordinator\'s issue writes and another session\'s verify on a not-live copy get the core\'s refusal alone', { plugins: [issueWrites] }, async ($, on) => {
  const github = createIssueGithub({ issues: { 3: { labels: ['needs-triage', ...typed] } } })
  const world = createWorld(on, { branch: 'feat' }, { ...guarded(), session: coordinator, gh: github.gh })
  await world.ready
  const listIssueWrites = async (): Promise<string | undefined> =>
    (await $.command.run({ command: 'issue-writes', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })).text
  placeMarker(world, fenced.content)
  const mark = markBoundaries(world)
  for (const [tool, args] of [['issue_create', { ...ticket, triage: 'needs-triage' }], ['issue_edit', { number: 3, triage: 'needs-info' }],
    ['issue_comment', { number: 3, body: requiredDecision() }]] as const) {
    expect(await callModTool($, tool, args), tool).toEqual({ text: markForAgent(describeNotLive(fenced.names, tool)), isError: true })
  }
  // why: a coordinator's permission check denies verify on every copy, so only another session's call reaches the core's refusal.
  const role = world.files.get(coordinatorFile('sid'))!
  world.files.delete(coordinatorFile('sid'))
  expect(await callModTool($, 'verify')).toEqual({ text: markForAgent(describeNotLive(fenced.names, 'verify')), isError: true })
  world.files.set(coordinatorFile('sid'), role)
  expect(world.runs.slice(mark.runs).filter(run => run.startsWith('gh '))).toEqual([])
  expect(listBoundaryWrites(world, mark)).toEqual(unwritten)
  expect(await listIssueWrites()).toBe('')
  placeMarker(world, null)
  expect((await callModTool($, 'issue_create', { ...ticket, triage: 'needs-triage' })).text).toContain('Created')
  expect(await listIssueWrites()).toBe('issue_create')
})

// group: the tick on a copy that is not live
// contract: on a copy that is not live a coordinator's tick leaves a queued merge_child gate queued, writing no git, GitHub or host, and plan's gate row names the marker's state and devkit-switch status; once the marker reads live, the same tick hands the gate to the core, whose run checks its tree out, and the gate settles
test('a tick on a not-live copy starts no queued gate, and starts it once the copy is live', async ($, on) => {
  const world = createWorld(on, gatedCheckout(), { session: coordinator, herdrEnv: inside, herdrReply: createHerdr({ workspaces: [] }), ...gateOptions })
  await seedDelegatedChild(world)
  expect((await callModTool($, 'merge_child', { child: 'a', tip: tipA })).text).toContain('gate queued for par')
  placeMarker(world, fenced.content)
  const mark = markBoundaries(world)
  await startSession($)
  await tick(world)
  await tick(world)
  expect(listBoundaryWrites(world, mark)).toEqual(unwritten)
  expect(readGateFile(world)?.state).toBe('queued')
  const gateRow = (await callModTool($, 'plan')).text.split('\n').find(line => line.startsWith('- par:')) ?? ''
  expectRefusal(gateRow, 'fenced', 'plan gate row')
  placeMarker(world, null)
  const live = markBoundaries(world)
  await tick(world)
  expect(['finished', 'delivered']).toContain(await awaitGate(world))
  expect(listBoundaryWrites(world, live).git).not.toEqual([])
})

// contract: on a copy that is not live a coordinator's tick does not escalate an idle unit whose escalation is due, starting and closing no host session; once the marker reads live, the same tick escalates it
test('a tick on a not-live copy escalates no idle unit, and escalates it once the copy is live', async ($, on) => {
  const { world, agent } = await spawnCheap($, on)
  agent.isWorking = true
  expect((await callModTool($, 'escalate_unit', { number: 12, reason: 'a design decision' })).text).toContain('applied once it is idle')
  agent.isWorking = false
  placeMarker(world, fenced.content)
  const mark = markBoundaries(world)
  await startSession($)
  await tick(world)
  await tick(world)
  expect(listBoundaryWrites(world, mark)).toEqual(unwritten)
  expect(unitArgvs(world)).toHaveLength(1)
  placeMarker(world, null)
  await tick(world)
  expect(flagValue(unitArgvs(world)[1], '--effort')).toBe('high')
})

// contract: on a copy that is not live a coordinator's tick does not retry an owed decision post, writing nothing to GitHub; once the marker reads live, the same tick completes it once
test('a tick on a not-live copy retries no owed decision, and completes it once the copy is live', async ($, on) => {
  const github = createIssueGithub({ issues: { 3: { labels: ['needs-info', ...typed] } } })
  const fault = { isArmed: true }
  const world = createWorld(on, { branch: 'feat' }, { ...guarded(), session: coordinator, gh: github.gh, isSleepInstant: true,
    failRun: argv => fault.isArmed && argv.includes('--add-label') && argv.includes('delegated-review') ? { exitCode: 1, stderr: 'HTTP 422: Validation Failed' } : undefined })
  await runFlowCommand($, 'delegate triage #3')
  const number = 3
  expect((await oweTriageDecision(world, number)).note).toContain('the coordinator retries it')
  fault.isArmed = false
  placeMarker(world, fenced.content)
  const mark = markBoundaries(world)
  await startSession($)
  await advanceTicks(world, 2)
  expect(listBoundaryWrites(world, mark)).toEqual(unwritten)
  expect(github.issues.get(number)?.labels).not.toContain('delegated-review')
  placeMarker(world, null)
  await advanceTicks(world, 2)
  expect(github.issues.get(number)?.labels).toContain('delegated-review')
  expect(github.comments.filter(comment => comment.issue === number)).toHaveLength(1)
})

/**
 * Drives each read-class tool of the layer's catalog once, on a copy that is not live, and lists what the world's GitHub, git and host
 * boundaries recorded as written meanwhile. A tool the engine's load holds is called through the engine; one it never registered is
 * dispatched through the layer's own guard on a direct port, whose catalog map is this file's.
 * @param $ - The test's engine.
 * @param world - The world.
 * @param unloaded - The read-class tools the engine's load never registered.
 * @returns The answers by tool, and the writes.
 */
async function driveReads($: Engine, world: World, unloaded: UnloadedTool[] = []): Promise<{ answers: [string, string][]; writes: BoundaryWrites }> {
  placeMarker(world, fenced.content)
  // why: a load classes its tools when its start registers them; a tool it has not registered yet counts as a write.
  await startSession($)
  const mark = markBoundaries(world)
  const answers: [string, string][] = []
  for (const tool of await listToolsOfClass('read')) {
    const own = unloaded.find(each => each.name === tool)
    if (own) {
      const answer = await guardLayerCall(createTestPort(world), { tool: `${toolPrefix}${tool}` } as never, async () => ({ result: await own.run() }))
      answers.push([tool, answer.deny ?? String(answer.result ?? '')])
      continue
    }
    const outcome = await callModTool($, tool, readArgs[tool] ?? {})
    answers.push([tool, outcome.deny ?? outcome.text])
  }
  return { answers, writes: listBoundaryWrites(world, mark) }
}

/**
 * The read-class check: each read-class tool answered itself, never with the not-live refusal, and no boundary was written.
 * @param driven - What driveReads answered.
 * @param driven.answers - The answers by tool.
 * @param driven.writes - The writes.
 */
function expectReadClass({ answers, writes }: { answers: [string, string][]; writes: BoundaryWrites }): void {
  expect(answers.length).toBeGreaterThan(0)
  for (const [tool, text] of answers) expect(text, tool).not.toContain(status)
  expect(writes).toEqual(unwritten)
}

// contract: on a copy that is not live each read-class tool of the layer's catalog, driven once, answers itself, never with the not-live refusal, and leaves the world's GitHub, git and host boundaries unwritten; a coordinator's plan and unit_read succeed there
test('read-class tools run on a not-live copy and write no boundary', async ($, on) => {
  const { world } = await spawnCheap($, on)
  expectReadClass(await driveReads($, world))
  for (const tool of ['plan', 'unit_read']) expect((await callModTool($, tool, readArgs[tool])).isError, tool).toBe(false)
})

// contract: the read-class check fails a fixture tool registered in the layer's catalog with the class read whose handler posts an issue comment, dispatched through the layer's guard: its write shows on the GitHub boundary
test('a fixture read tool that posts an issue comment fails the read-class check', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  /**
   * Posts an issue comment, as a read tool that writes would.
   * @returns The tool's answer.
   */
  const run = async (): Promise<string> => {
    await world.boundaries.processes.run(['gh', 'issue', 'comment', '12', '--body', 'x'], { timeoutMs: 5000 })
    return 'read'
  }
  await registerDelegationTool(async () => undefined, 'read', fixtureRead)
  try {
    const driven = await driveReads($, world, [{ name: fixtureRead.name, run }])
    expect(driven.answers.find(([tool]) => tool === fixtureRead.name)?.[1]).toBe('read')
    expect(driven.writes.github).toEqual(['gh issue comment 12 --body x'])
    expect(() => { expectReadClass(driven) }).toThrow()
  } finally {
    toolClasses.delete(fixtureRead.name)
  }
})

// contract: on a copy that is not live a delegated unit's prompt carries no line of the layer; once the marker reads live, it carries its delegation's
test('a delegated unit\'s prompt on a not-live copy carries no line of the layer', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: { flow: 'fix', issues: [1] }, ...markerWorld(fenced) })
  seedDelegation(world, 'coord', [1], { spawned: [1] })
  placeMarker(world, fenced.content, fenced.layout)
  expect(await readPromptContext($)).toBe('')
  placeMarker(world, null)
  expect(await readPromptContext($)).toContain('This unit is delegated')
})
