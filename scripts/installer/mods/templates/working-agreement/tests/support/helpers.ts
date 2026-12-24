import type { CommandRunResult, On, PromptOrigin, SkillPromptArgs, ToolCallArgs, ToolCallResult } from 'claude-code'
import { expect } from 'claude-code/testing'
import type { Engine, MockClock, Mounted } from 'claude-code/testing'
import type { FlowStepState, FlowView } from '../../types'
import type { EnginePort } from '../../hooks/core/engine-port'
import { locatePosition } from '../../hooks/core/position'
import { readGit } from '../../hooks/core/repository-pure'
import type { GitState } from '../../hooks/lib/git'
import { readSession } from '../../hooks/core/session-records'
import { buildPullRequest, coreToolNames, verifyFile } from './builders'
import { keyWidth } from '../../hooks/ui/theme'
import { appendMessage, common, createTestPort, dispatchCommand, handoffTurnText, root } from './world'
import type { Checkout, Options, World } from './world'

/** What a flow test hands the delivery: its checkout and GitHub answers to change, its clock, the views published and the user's terminal approval. */
interface DeliveryFixture { git: Checkout; options: Options; clock: MockClock; views: World['views']; approveConfig: World['approveConfig'] }

// why: the engine types leave out the timer globals, yet only real time is charged to a hook's ten-second budget.
declare function setTimeout(handler: () => void, delayMs: number): unknown

interface PaneOptions { columns?: number; rows?: number; offset?: number; requestId?: string; title?: string }

/** Holds what the pane and the herdr sidebar last showed: the pane's current step with its symbol, and the sidebar's step token. */
export interface Surfaces { pane?: string; sidebar?: string }

/** Holds a node of a drawn tree as the engine returns it. */
export interface DrawnNode { type?: string; props?: Record<string, unknown>; children?: unknown[] }

/** What the model reads of a tool call. */
export interface ToolOutcome { text: string; isError: boolean; deny?: string }

/** The kit's model-call counter, so each tool use the kit plays gets an id of its own. */
const modelCalls = { next: 0 }

/** The environment of a session inside herdr, where every re-read reports the sidebar tokens. */
export const inside = { HERDR_ENV: '1', HERDR_PANE_ID: 'pane id' }

/** The session id of issue 12's unit, as the tests that spawn it record it. */
export const unitSession = 'unit-12'

/** The words every refusal or row names a failed root read with. */
export const rootUnreadable = 'the repository root is unreadable'

/**
 * Runs `/flow` with these arguments, typed at the prompt unless another origin is given.
 *
 * @param $ - The test's engine.
 * @param args - Everything after `/flow`.
 * @param origin - Where the run comes from.
 * @returns What the command answered.
 */
export function runFlowCommand($: Engine, args: string, origin: PromptOrigin = { kind: 'composer' }): Promise<CommandRunResult> {
  return dispatchCommand(() => $.command.run({ command: 'flow', args, origin, presentation: { isFullscreen: false, columns: 80 } }))
}

/**
 * Takes the prompt box's draft as the user does by entering it, which leaves the box empty.
 *
 * @param world - The world whose box holds the draft.
 * @returns The draft the box held.
 */
export function takeDraft(world: Pick<World, 'box'>): string {
  const { text } = world.box
  Object.assign(world.box, { text: '', cursor: 0 })
  return text
}

/**
 * Starts the session as a person's session starts before its first prompt: the mod registers its tools there, and holds its own prompts until it has.
 * @param $ - The engine.
 * @returns Once the start ran.
 */
export const startSession = async ($: Engine): Promise<void> => { await $.session.start({ cwd: root, surface: null, isInteractive: true }) }

/**
 * Reads the Flow pane as `/flow status` prints it.
 *
 * @param $ - The test's engine.
 * @returns The status text.
 */
export const readFlowStatus = async ($: Engine): Promise<string | undefined> => (await runFlowCommand($, 'status')).text

/**
 * Submits a prompt typed by the user and reads the context the mod adds to it.
 *
 * @param $ - The test's engine.
 * @returns The context lines joined, or '' when there are none.
 */
export const readPromptContext = async ($: Engine): Promise<string> =>
  (await $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })).context?.join('\n') ?? ''

/**
 * Enters a prompt the mod submitted, as the engine does: its hooks skipped the mod's own prompt.submit, so only the classic
 * UserPromptSubmit runs at entry.
 *
 * @param $ - The test's engine.
 * @param prompt - The prompt's text.
 * @returns The context it entered with, joined, or '' when there is none.
 */
export const enterOwnPrompt = async ($: Engine, prompt: string): Promise<string> =>
  ((await $.classic.UserPromptSubmit({ prompt, permission_mode: 'default' } as never)) as { additionalContext?: string[] }).additionalContext?.join('\n') ?? ''

/**
 * Frames texts as the engine frames peer messages that enter as one prompt.
 *
 * @param texts - The messages' texts.
 * @returns The prompt.
 */
export const peerPrompt = (...texts: string[]): string =>
  texts.map(text => `<cross-session-message from="uds:/tmp/cc-socks/1.sock" from-name="peer" from-mode="prompting">\n${text}\n</cross-session-message>`).join('\n')

/**
 * Names the step the prompt context calls current.
 *
 * @param $ - The test's engine.
 * @returns The step's label, or undefined when the context names none.
 */
export const readCurrentStep = async ($: Engine): Promise<string | undefined> => (await readPromptContext($)).match(/current step: (\w+)/)?.[1]

/**
 * Reads the current step's label from the latest published pane view.
 * @param views - The pane views published by the test world.
 * @returns The current step's label, or undefined when none is published.
 */
export const readPaneCurrentStep = (views: World['views']): string | undefined =>
  views.at(-1)?.steps.find(step => step.state === 'current')?.label

/**
 * Reads every step's real state, as guidance and judgements see it, beneath the display projection.
 * @param world - The test world.
 * @returns Each step's state, keyed by its label.
 */
export async function readStepStates(world: World): Promise<Record<string, FlowStepState>> {
  const port = createTestPort(world)
  const position = await locatePosition(port, await readSession(port), true)
  return Object.fromEntries((position?.states ?? []).map(entry => [entry.step.label, entry.state]))
}

/**
 * Calls declare_flow as the agent, or as a subagent when an agent id is given.
 *
 * @param $ - The test's engine.
 * @param id - The flow's id.
 * @param issues - The issue numbers.
 * @param agentId - The subagent's id.
 * @returns What the call answered.
 */
export const declareFlow = ($: Engine, id: string, issues: number[] = [], agentId?: string): Promise<ToolCallResult> =>
  $.tool.call({ tool: 'mcp__working-agreement__declare_flow', flow: id, issues, ...(agentId ? { agentId } : {}) })

/**
 * Names a tool as the engine does, under the prefix of the plugin that registers it.
 * @param tool - The tool's bare name.
 * @returns The core's name of a core tool, the delegation layer's of any other.
 */
const nameModTool = (tool: string): string => `mcp__working-agreement${(coreToolNames as readonly string[]).includes(tool) ? '' : '-delegation'}__${tool}`

/**
 * Calls one of the mod's tools.
 * @param $ - The test's engine.
 * @param tool - The tool's name after its plugin's prefix: the core's for a core tool, else the delegation layer's.
 * @param args - The call's arguments.
 * @returns What the model reads: the text, whether it is an error, and any deny.
 */
export async function callModTool($: Engine, tool: string, args: object = {}): Promise<ToolOutcome> {
  const result = await $.tool.call({ tool: nameModTool(tool), ...args } as never)
  return { text: result.text ?? String(result.result ?? ''), isError: result.isError === true, ...(result.deny ? { deny: result.deny } : {}) }
}

/**
 * Ends the main agent's turn with an answer.
 *
 * @param $ - The test's engine.
 * @param answer - The turn's final text.
 * @returns Once the turn hooks ran.
 */
export const endTurn = async ($: Engine, answer = ''): Promise<void> => {
  await $.turn.complete({ reason: 'answer', answer, durationMs: 0, isAborted: false, turnId: 't' })
}

/**
 * Starts a skill, by default one the installer put in the user's skills.
 *
 * @param $ - The test's engine.
 * @param skill - The skill's name.
 * @param source - Where the skill was loaded from.
 * @returns Once the skill hooks ran.
 */
export const startSkill = async ($: Engine, skill: string, source: SkillPromptArgs['source'] = 'userSettings'): Promise<void> => {
  await $.skill.prompt({ skill, text: '', ...(source === undefined ? {} : { source }) })
}

/**
 * Plays one model message: the loop's context gains one assistant message carrying every call's tool use, then each call runs in order
 * with its own id, so a guard reading the context finds the message that carries its call. A subagent's first message opens its context.
 * @param $ - The test's engine.
 * @param world - The world whose contexts the message lands in.
 * @param calls - The tool calls the message carries.
 * @param agentId - The loop, absent for the main one.
 * @returns Each call's answer, in order.
 */
export async function callModel($: Engine, world: World, calls: readonly ToolCallArgs[], agentId?: string): Promise<ToolCallResult[]> {
  const loop = `${world.chat.id}/${agentId ?? ''}`
  if (agentId !== undefined && !world.transcripts.has(loop)) appendMessage(world.transcripts, loop, { role: 'user', content: [{ type: 'text', text: 'the task' }] })
  // why: the test engine keeps a tool_use_id the test passes (kit probe on 2.1.329, issuecomment-7614649589), which a kit test pins.
  const ids = calls.map(() => `toolu_kit_${modelCalls.next += 1}`)
  appendMessage(world.transcripts, loop, { role: 'assistant', content: calls.map((call, index) => {
    const { tool, ...input } = call as { tool: string } & Record<string, unknown>
    return { type: 'tool_use' as const, id: ids[index]!, name: tool, input }
  }) })
  const answers: ToolCallResult[] = []
  for (const [index, call] of calls.entries()) {
    const answer = await $.tool.call({ ...call, tool_use_id: ids[index], ...(agentId === undefined ? {} : { agentId }) } as ToolCallArgs)
    answers.push(answer)
    // why: the engine raises a Skill call's skill.prompt with the installed text; a hook's $ cannot, so the model's own engine does it here.
    const skill = call.tool === 'Skill' && answer.deny === undefined ? String((call as { skill?: unknown }).skill).split(':').pop() : undefined
    const text = skill ? world.files.get(`${await world.boundaries.readClaudeDir()}/skills/${skill}/SKILL.md`) : undefined
    if (skill && text !== undefined) await $.skill.prompt({ skill, text: text.replace(/^---\n[\s\S]*?\n---\n/, '').trimStart(), source: 'userSettings' })
  }
  return answers
}

/**
 * Starts ponytail in a loop with a model Skill call, so its text stands in that loop's context as it does after a real start.
 * @param $ - The test's engine.
 * @param world - The world.
 * @param agentId - The loop, absent for the main one.
 * @returns Once the skill's text is in the context.
 */
export const startPonytail = async ($: Engine, world: World, agentId?: string): Promise<void> => {
  await callModel($, world, [{ tool: 'Skill', skill: 'ponytail' }], agentId)
}

/**
 * Mounts the stored pane view without requesting another refresh.
 * @param $ - The test engine.
 * @param options - Dimensions, scroll offset and pane identity varied by the scenario.
 * @returns The mounted terminal pane.
 */
export function mountPane($: Engine, options: PaneOptions = {}): Promise<Mounted<'terminal', 'Pane'>> {
  const { columns = 80, rows = 50, offset = 0, requestId = 'working-agreement', title = 'Flow' } = options
  return $.ui.mount({ plugin: 'working-agreement', surface: 'terminal', component: 'Pane', requestId,
    props: { title, isFocused: true, bodyColumns: columns, placement: 'dock', scroll: { offset, bodyRows: rows }, view: {} },
    viewport: { columns, rows },
  })
}

/**
 * Reads the labels a mounted pane draws in its key column.
 * @param pane - The mounted pane.
 * @returns The text of every box as wide as the key column.
 */
export async function readKeyLabels(pane: Mounted<'terminal', 'Pane'>): Promise<string[]> {
  return (await pane.findAll({ type: 'Box' })).filter(box => box.props['width'] === keyWidth && box.props['flexShrink'] === 0).map(textOf)
}

/**
 * Joins a drawn tree's text, depth first; a node without text reads as its label, as a button draws.
 * @param node - The drawn node.
 * @returns Its text.
 */
export function textOf(node: unknown): string {
  if (typeof node === 'string') return node
  if (typeof node !== 'object' || node === null) return ''
  const tree = node as DrawnNode
  return (tree.children ?? []).map(textOf).join('') || String(tree.props?.['label'] ?? '')
}

/**
 * Asserts that every color a drawn tree uses is one of the allowed theme keys, depth first.
 * @param node - The drawn node.
 * @param keys - The theme keys the surface may use.
 */
export function checkTheme(node: unknown, keys: readonly string[]): void {
  if (typeof node !== 'object' || node === null) return
  const { props, children } = node as DrawnNode
  for (const key of ['color', 'backgroundColor']) {
    if (props?.[key] !== undefined) expect(keys).toContain(props[key])
  }
  for (const child of children ?? []) checkTheme(child, keys)
}

/**
 * Approves a Verify config as the user's terminal does, outside every session: its record appears in the clone.
 * @param world - The test world.
 * @param file - The config's text.
 */
export const approveVerify = (world: Pick<World, 'approveConfig'>, file = verifyFile): void => { world.approveConfig(file) }

/**
 * Asserts that a mounted pane draws a text node with the given text and props.
 * @param pane - The mounted pane.
 * @param text - The node's whole text.
 * @param props - Props the node must carry, such as its color.
 */
export async function expectText(pane: Mounted<'terminal', 'Pane'>, text: string, props: Record<string, unknown>): Promise<void> {
  const found = (await pane.findAll({ type: 'Text' })).find(node => node.text === text && Object.entries(props).every(([key, value]) => node.props[key] === value))
  expect(found).toBeDefined()
}

/**
 * Serves the view the pane draws as the one the mod stored last, read from the holder at every draw so a test can swap it.
 * @param on - The test's engine hooks.
 * @param displayed - The holder of the view.
 */
export function serveDisplayed(on: On, displayed: { value: FlowView }): void {
  on('state.get', { plugin: 'working-agreement', key: 'view' }, () => ({ value: { value: displayed.value, version: 0 } }))
}

/**
 * Reads the pane and the herdr sidebar as last published, which one observation paints together.
 * @param world - The test world.
 * @returns The pane's current step and the sidebar's step token.
 */
export function readSurfaces(world: World): Surfaces {
  const view = world.views.at(-1)
  const current = view?.steps.find(step => step.state === 'current')
  return {
    pane: current ? `${current.symbol} ${current.label}` : undefined,
    sidebar: world.runs.findLast(command => command.startsWith('herdr '))?.match(/--token flow_step=(.*?) --token/)?.[1],
  }
}

/**
 * Reads one keyed row of `/flow status` or `/flow report`.
 * @param status - The text.
 * @param key - The row's key.
 * @returns The row, or empty when the text has none.
 */
export const readStatusRow = (status: string | undefined, key: string): string => (status ?? '').split('\n').find(line => line.startsWith(key)) ?? ''

/**
 * Makes another session hold the Verify lock, first in its queue.
 * @param world - The test world.
 * @param root - The common directory whose queue it holds.
 */
export function seedVerifyHolder(world: World, root = common): void {
  world.hostLocks.seed(`${root}/working-agreement/locks/verify`, 'holder/0')
}

/**
 * Ends the other session's hold on the Verify lock that seedVerifyHolder made, as its process ending would.
 * @param world - The test world.
 * @param root - The common directory whose queue it held.
 */
export function releaseVerifyHolder(world: World, root = common): void {
  const lock = `${root}/working-agreement/locks/verify`
  const holder = world.hostLocks.queues.get(lock)?.find(ticket => ticket.id === 'holder/0')
  if (holder) world.hostLocks.end(lock, holder)
}

/**
 * Waits in real time.
 * @param delayMs - How long.
 * @returns Once the time passed.
 */
function waitReal(delayMs: number): Promise<void> {
  return new Promise<void>(resolve => { setTimeout(resolve, delayMs) })
}

/**
 * Stands in for a reload at the engine's view store: until this load publishes, the store holds the empty view an earlier load published,
 * as the store a reload leaves behind; the kit cannot reload the mod itself.
 * @param on - The test's on.
 */
export function seedEarlierLoadView(on: On): void {
  const earlier = { isStanding: true }
  on('state.get', { plugin: 'working-agreement', key: 'view' }, async (_$, e, next) => {
    const read = await next(e) as { value: { value?: unknown; version: number } }
    return (earlier.isStanding ? { ...read, value: { ...read.value, value: null } } : read) as never
  })
  on('state.set', { plugin: 'working-agreement', key: 'view' }, (_$, e, next) => { earlier.isStanding = false; return next(e) })
}

/**
 * Wraps the test's on so the world's clock reads each take real time, as a loaded host's round trips do, and so cost hook budget.
 * @param on - The test's on.
 * @param delayMs - How long each read takes, read at each read.
 * @returns The on to build the world with.
 */
export function slowClockReads(on: On, delayMs: () => number = () => 40): On {
  return ((...args: unknown[]) => {
    const handler = args.at(-1)
    if (args[0] !== 'clock.now' || typeof handler !== 'function') return (on as (...rest: unknown[]) => unknown)(...args)
    const slow = async (...call: unknown[]): Promise<unknown> => { await waitReal(delayMs()); return (handler as (...rest: unknown[]) => unknown)(...call) }
    return (on as (...rest: unknown[]) => unknown)(...args.slice(0, -1), slow)
  }) as On
}

/**
 * Keeps seedVerifyHolder's hold for 16 s of real time, longer than a hook's ten-second budget, moving the clock a second at a time,
 * then releases it and waits for the call, unless the call ends first.
 * @param world - The test world.
 * @param call - The queued call.
 * @returns The call's answer.
 */
export async function outlastBudget<T>(world: World, call: Promise<T>): Promise<T> {
  const state = { isSettled: false }
  void call.then(() => { state.isSettled = true }, () => { state.isSettled = true })
  const started = Date.now()
  while (!state.isSettled && Date.now() - started < 16_000) { await world.clock.advance(1000); await waitReal(100) }
  releaseVerifyHolder(world)
  while (!state.isSettled && Date.now() - started < 60_000) { await world.clock.advance(1000); await waitReal(100) }
  return call
}

/**
 * Drives approved verification through an open, green PR and its merged conclusion.
 * @param $ - The test engine.
 * @param fixture - The checkout and GitHub responses to mutate, clock, published pane views and the user's terminal approval.
 * @param prFields - Fields that vary from the default PR closing the declared issues.
 * @returns Once every delivery transition and the merged conclusion are asserted.
 */
export async function completeDelivery($: Engine, fixture: DeliveryFixture, prFields: Parameters<typeof buildPullRequest>[0] = {}): Promise<void> {
  approveVerify(fixture)
  expect((await $.tool.call({ tool: 'mcp__working-agreement__verify' })).result).toContain('Verify passed')
  expect(readPaneCurrentStep(fixture.views)).toBe('Commit')
  const committed = { ...fixture.git.graph!, refs: { ...fixture.git.graph!.refs, feat: 'c1' } }
  Object.assign(fixture.git, { graph: committed, dirty: {}, isDirty: false, changed: [], tree: undefined })
  expect(await readCurrentStep($)).toBe('PR')
  Object.assign(fixture.options, { prs: [buildPullRequest(prFields)], statuses: { c1: [{ context: 'test', state: 'success' }] } })
  await fixture.clock.advance(61000)
  expect(await readCurrentStep($)).toBeUndefined()
  Object.assign(fixture.git, { graph: { ...committed, refs: { ...committed.refs, main: 'c1', 'origin/main': 'c1' } } })
  Object.assign(fixture.options, { prs: [buildPullRequest({ ...prFields, state: 'MERGED' })] })
  const merged = await readFlowStatus($)
  expect(merged).toContain('✓ PR #5 · merged')
  expect(merged).toContain('Start new session: /clear')
}

/**
 * Lets the session's periodic tick run a number of times, each a full period apart, settling the work each one wakes.
 * @param world - The world.
 * @param count - How many ticks.
 * @returns Once they ran.
 */
export async function advanceTicks(world: Pick<World, 'clock'>, count: number): Promise<void> {
  if (count <= 0) return
  await world.clock.advance(61000)
  await world.clock.settle()
  await advanceTicks(world, count - 1)
}

/**
 * Reads the git state of a world whose repository root reads, failing the test otherwise.
 * @param port - The engine calls.
 * @returns The found git state.
 */
export async function readFoundGit(port: EnginePort): Promise<GitState> {
  const read = await readGit(port)
  if (read.kind !== 'found') throw new Error(`the git state was not found: ${JSON.stringify(read)}`)
  return read.value
}

/**
 * Fails exactly the mod's repository-root read, as a broken repository does, with the discovery walk answering unreadable; every other
 * git read answers. Arm it through a world's `failRun` before the target reads.
 * @param argv - The argv the world runs.
 * @returns The failure for the root read and the walk; undefined for any other argv.
 */
export const failRootRead: NonNullable<Options['failRun']> = argv => argv.join(' ') === 'git --no-optional-locks rev-parse --show-toplevel'
  ? { exitCode: 128, stderr: 'fatal: unable to read HEAD' }
  : argv[0] === 'perl' && !!argv[1]?.endsWith('/scripts/git-discovery.pl') ? { exitCode: 0, stdout: `unreadable ${root}/.git\n` } : undefined

/**
 * Moves the world's clock a second at a time until a call settles, so a host command the world never answers ends at the mod's own deadline.
 * @param world - The world.
 * @param pending - The call.
 * @param seconds - The most seconds to move.
 * @returns The call's result.
 */
export async function settleWhileClockRuns<T>(world: World, pending: Promise<T>, seconds = 60): Promise<T> {
  const state = { isDone: false }
  const watched = pending.finally(() => { state.isDone = true })
  const step = async (left: number): Promise<void> => {
    if (left <= 0 || state.isDone) return
    await world.clock.advance(1000)
    await step(left - 1)
  }
  await step(seconds)
  return watched
}

/**
 * Moves the world's chat to a session, as a turn of that session would run.
 * @param world - The world.
 * @param sessionId - The session to become.
 */
export const become = (world: World, sessionId: string): void => { world.chat.id = sessionId }

/**
 * Runs `/flow handoff` in the world's chat through its /handoff turn, its `/clear` and the carry-over and rebind.
 * @param $ - The engine.
 * @param world - The world.
 */
export async function handOffChat($: Engine, world: World): Promise<void> {
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  await startSkill($, 'handoff')
  await $.turn.start({ text: handoffTurnText(world), turnId: 't' })
  await $.tool.call({ tool: 'Write', file_path: '/tmp/handoff.md', content: 'Continue.' })
  await endTurn($)
  await world.clock.settle()
}

/**
 * Refreshes the world's chat's issue facts through `/flow status`, which syncs them with GitHub.
 * @param $ - The engine.
 */
export async function syncIssues($: Engine): Promise<void> {
  await runFlowCommand($, 'status')
}
