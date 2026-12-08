import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { coveredSkips, seedUnit } from './parallel-worktrees'
import { coordinator } from './builders'
import { callModTool, inside } from './helpers'
import { createHerdr } from './herdr'
import type { AgentStatus, HerdrAgent, HerdrWorkspace } from './herdr'
import { mailBox, readBox, followEpoch } from './mail'
import type { Mail } from './mail'
import { tickMs } from '../../hooks/core/timing'
import { answerHierarchy, answerLabels, issueStartFields } from './hierarchy'
import type { LabelsFault, TreeIssue, TreeOptions } from './hierarchy'
import { buildScope, createWorld, markSpawned, records, scopeFile } from './world'
import type { Checkout, Options, World } from './world'

/** An issue as the spawn's GitHub read returns it, with how its own labels list is broken, if it is. */
interface Issue {
  state?: string; stateReason?: string; title?: string; labels?: string[]; labelsFault?: LabelsFault; parent?: number
  blockedBy?: { number: number; state: string; labels?: string[] }[]
}

/**
 * The unit's session as its own mod runs it: once started it takes and acknowledges the mail that reaches its mailbox unless it is deaf,
 * the mail bodies it took, how many messages waited unread at each of its starts, whether it works, its issue once started, and the world
 * whose mailbox it reads, set once the world exists. A slow one outlasts herdr's start wait, which then fails and leaves the agent
 * unnamed; an absent one never comes up at all.
 */
export interface Agent {
  isDeaf?: boolean; isSlow?: boolean; isAbsent?: boolean; isLive?: boolean; issue?: number; received: string[]; unreadAtStart: number[]; isWorking: boolean
  world?: World
  /** The error code herdr answers a recent-history read with, as it does for a fullscreen unit that is not idle. */
  readRefusal?: string
  /** The error code herdr answers every `agent wait` with, as for an agent it does not find; unset, a wait not met times out. */
  waitError?: string
  /** The error code herdr's start answers with while the session stays up, as `agent_not_ready` for one stuck on a startup dialog. */
  startCode?: string
  /** Whether herdr reports the agent blocked, as on a dialog or a permission prompt; unset, a blocked wait reads it as working. */
  isBlocked?: boolean
}

/** The model and effort a unit is spawned on, with the reason for them. */
interface Level { model?: string; effort?: string; reason: string }

/** A spawned unit: the world, its agent and the herdr workspaces. */
interface SpawnedUnit { world: World; agent: Agent; workspaces: HerdrWorkspace[] }

/** A Verify run's outcome. */
type VerifyKind = 'pass' | 'fail'

/** How long herdr waits for an agent it starts, which a slow agent's start takes in full. */
export const hostWaitMs = 20000
/** The repository's spawn lock file. */
export const spawnLockFile = `${records}/locks/spawn`
/** A spawn record whose `isStarted` is no boolean: read, but no valid spawn record. */
export const invalidRecord = JSON.stringify({ isStarted: 'yes', isPrompted: true, sessionId: 'unit-12' })
/** The clause naming the branch a fresh spawn of issue 12 cut and the base it recorded. */
export const createdCut = 'created #12\'s branch feat/12-spawn-a-unit from main, recorded that base in its spawn record, and keeps it'
/** That clause as an unfinished spawn's answer gives it. */
export const keptCut = `this spawn already ${createdCut}`
/** The check of that cut. */
export const reflogCheck = '`git reflog show feat/12-spawn-a-unit | tail -1`'

/** The agent herdr shows for each unit session. */
const agentViews = new WeakMap<Agent, HerdrAgent>()

/**
 * Shows the unit session to the fake herdr as the agent its starts bring up: blocked, working or idle as the session is, one view per session.
 * @param agent - The unit session.
 * @returns The agent herdr reports.
 */
function viewAgent(agent: Agent): HerdrAgent {
  const known = agentViews.get(agent)
  if (known) return known
  const view: HerdrAgent = { get status(): AgentStatus { return agent.isBlocked ? 'blocked' : agent.isWorking ? 'working' : 'idle' } }
  agentViews.set(agent, view)
  return view
}

/**
 * Builds a unit agent its start already named, as herdr shows a running unit.
 * @param issue - The unit's issue.
 * @returns The agent, idle.
 */
export const namedAgent = (issue: number | string): HerdrAgent => ({ status: 'idle', name: `issue-${issue}` })

/**
 * Builds the agent of a unit session that runs already in a workspace herdr lists, named by its earlier start.
 * @param agent - The unit session.
 * @param issue - The unit's issue.
 * @returns The agent herdr reports.
 */
export const runAs = (agent: Agent, issue: number): HerdrAgent => Object.assign(viewAgent(agent), { name: `issue-${issue}` })

/**
 * Answers herdr like a live server that keeps the workspaces it opens and starts the unit session in them.
 * @param workspaces - The open workspaces, changed as the server opens worktrees and starts agents.
 * @param agent - The unit session, whose start herdr waits on as its faults say.
 * @returns The world's herdr reply.
 */
export const serveUnit = (workspaces: HerdrWorkspace[], agent: Agent = createAgent()): NonNullable<Options['herdrReply']> => createHerdr({
  workspaces, agent: viewAgent(agent),
  get start() { return agent.isAbsent ? 'absent' : agent.startCode ? 'not-ready' : agent.isSlow ? 'slow' : 'ready' },
  get readRefusal() { return agent.readRefusal },
  get waitError() { return agent.waitError },
  onStart: ({ name }) => { Object.assign(agent, { isLive: true, issue: Number(name.replace('issue-', '')) }) },
  // why: the claude CLI's initial prompt is the session's first turn, whose UserPromptSubmit takes the waiting mail.
  onPrompt: ({ prompt }) => { if (!agent.isDeaf && agent.issue && /^mail \S+ waiting$/.test(prompt)) takeMail(agent, agent.issue) },
  // why: closing a workspace ends the session in its pane; the conversation stays for a resume.
  onClose: () => { Object.assign(agent, { isWorking: false, isLive: false }) },
})

/**
 * Builds a unit session that takes its mail.
 * @returns The agent, idle.
 */
export const createAgent = (): Agent => ({ received: [], unreadAtStart: [], isWorking: false })

/**
 * Acts as the unit's own mod injecting its unread mail: each message moves from new/ to cur/, its body taken, and a turn starts.
 * @param agent - The unit session.
 * @param issue - The unit's issue.
 */
export function takeMail(agent: Agent, issue: number): void {
  const files = agent.world?.files
  if (!files) return
  for (const path of [...files.keys()].filter(each => new RegExp(`/mail/${issue}_[0-9a-f]{16}/new/`).test(each))) {
    const text = files.get(path) ?? '{}'
    files.set(path.replace('/new/', '/cur/'), text)
    files.delete(path)
    agent.received.push(String((JSON.parse(text) as { body?: unknown }).body))
    agent.isWorking = true
  }
}

/**
 * Answers the spawn's issue read for these issues.
 * @param issues - The issues by number.
 * @param options - The open PRs and the hierarchy's faults.
 * @returns The world's gh answer.
 */
export const github = (issues: Record<number, Issue>, options: TreeOptions = {}): Options['gh'] => {
  const tree: Record<number, TreeIssue> = {}
  for (const [number, issue] of Object.entries(issues)) {
    for (const blocker of issue.blockedBy ?? []) tree[blocker.number] ??= { state: blocker.state === 'CLOSED' ? 'CLOSED' : 'OPEN', labels: blocker.labels }
    tree[Number(number)] = { ...tree[Number(number)], state: issue.state === 'CLOSED' ? 'CLOSED' : 'OPEN', stateReason: issue.stateReason, labels: issue.labels ?? ['ready-for-agent'],
      parent: issue.parent ?? null, blockedBy: (issue.blockedBy ?? []).map(blocker => blocker.number) }
  }
  const hierarchy = answerHierarchy(tree, options)
  return args => {
    const query = args.find(arg => arg.startsWith('query=') && (arg.includes(issueStartFields) || /issue\(number:\d+\)\{title\}/.test(arg)))
    const number = Number(query?.match(/issue\(number:(\d+)\)/)?.[1])
    const issue = issues[number]
    if (!query || !issue) return hierarchy(args)
    return { stdout: JSON.stringify({ data: { repository: { issue: { state: issue.state ?? 'OPEN', title: issue.title ?? 'feat(mod): spawn a unit',
      ...answerLabels(issue.labels ?? ['ready-for-agent'], issue.labelsFault) } } } }) }
  }
}

/**
 * Builds main and origin/main on m0, with issue 7's typed branch one commit past it and issue 8's untyped branch level with it.
 * @param worktrees - Extra checkouts git lists.
 * @returns The checkout of the coordinator on main.
 */
export const repository = (worktrees: Checkout['worktrees'] = {}): Checkout => ({
  branch: 'main',
  graph: { commits: { m0: { parents: [], files: {} }, p1: { parents: ['m0'], files: { a: '1' } } },
    refs: { main: 'm0', 'origin/main': 'm0', 'feat/7-parent-work': 'p1', '8-idle-parent': 'm0', ...Object.fromEntries(Object.values(worktrees).map(each => [each.branch, 'm0'])) } },
  worktrees: { '/repo': { branch: 'main' }, ...worktrees },
})

/**
 * Creates a coordinator world inside herdr whose scope delegates every issue GitHub knows.
 * @param on - The test's hook registration.
 * @param workspaces - The herdr workspaces already open.
 * @param issues - The issues GitHub knows, all of them delegated.
 * @param options - Options replacing the coordinator defaults.
 * @param checkout - The repository.
 * @param agent - The unit session herdr starts.
 * @returns The world.
 */
export const createSpawnWorld = (on: On, workspaces: HerdrWorkspace[], issues: Record<number, Issue>, options: Options = {},
  checkout = repository(), agent = createAgent()): World => {
  const server = serveUnit(workspaces, agent)
  const herdrReply: Options['herdrReply'] = args => {
    if (args[0] === 'agent' && args[1] === 'start' && agent.world) agent.unreadAtStart.push(readBox(agent.world, mailBox(Number(args[2]?.replace('issue-', ''))), 'new').length)
    return server(args)
  }
  const world = createWorld(on, checkout, { session: coordinator, herdrEnv: inside, herdrReply, gh: github(issues),
    herdrDelayMs: args => args[0] === 'agent' && args[1] === 'start' && (agent.isSlow || agent.isAbsent) ? hostWaitMs : 0,
    // why: a running unit's mail watch rings as soon as a message lands, so its session takes it before spawn next looks.
    beforeRun: () => { if (agent.isLive && !agent.isDeaf && agent.issue) takeMail(agent, agent.issue) }, ...options })
  agent.world = world
  // why: spawn starts only a delegated issue, so every issue GitHub knows here is in the coordinator's scope unless a test sets its own.
  world.files.set(scopeFile('sid'), buildScope('sid', Object.keys(issues).map(Number)))
  return world
}

/**
 * Lists the herdr commands a world ran, as text.
 * @param world - The world.
 * @param prefix - The leading words kept.
 * @returns The matching command lines.
 */
export const herdrRuns = (world: World, prefix: string): string[] => world.herdrCalls.map(call => call.argv.join(' ')).filter(line => line.startsWith(`herdr ${prefix}`))

/**
 * Lists the claude arguments of each unit session a world started, as herdr received them.
 * @param world - The world.
 * @returns Each herdr agent start's words after its `--`, in order.
 */
export const unitArgvs = (world: World): string[][] => world.herdrCalls.map(call => call.argv)
  .filter(argv => argv[1] === 'agent' && argv[2] === 'start').map(argv => argv.slice(argv.indexOf('--') + 1))

/**
 * Reads the value a unit's claude arguments give a flag, wherever the flag stands.
 * @param argv - The claude arguments.
 * @param flag - The flag, such as `--model`.
 * @returns The word after the flag, or undefined without the flag.
 */
export const flagValue = (argv: string[] = [], flag: string): string | undefined => argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined

/**
 * Seeds the session spawn started for issue 12 on its spawned branch with these Verify outcomes, newest first, and the red count they leave.
 * @param world - The world.
 * @param outcomes - Each run's outcome.
 */
export async function seedVerifies(world: World, outcomes: VerifyKind[]): Promise<void> {
  const verifyRuns = outcomes.map((kind, index) => ({ tree: `t${index}`, base: 'm0', configBlob: 'c', commands: [['t']], runId: `r${index}`, at: 1000 - index,
    outcome: kind === 'pass' ? { kind } : { kind, code: 1, signal: null }, stage: 'unit' as const }))
  const reds = outcomes.indexOf('pass')
  await seedUnit(world, String(readSpawnRecord(world, 12).sessionId), { branch: 'feat/12-spawn-a-unit', issues: [12] }, { verifyRuns, redVerifies: reds < 0 ? outcomes.length : reds })
}

/**
 * Starts issue 12 on a cheap level under a scope that delegates it, its agent idle after the start prompt.
 * @param $ - The test's engine.
 * @param on - The test's hook registration.
 * @param level - The model and effort, with the reason.
 * @param options - Further world options.
 * @returns The world, the agent and the unit's workspaces.
 */
export async function spawnCheap($: Engine, on: On, level: Level = { model: 'haiku', effort: 'low', reason: 'a typo fix' }, options: Options = {}): Promise<SpawnedUnit> {
  const workspaces: HerdrWorkspace[] = []
  const agent = createAgent()
  const world = createSpawnWorld(on, workspaces, { 12: {} }, options, repository(), agent)
  await world.ready
  world.files.set(scopeFile('sid'), buildScope('sid', [12]))
  expect((await callModTool($, 'spawn', { number: 12, ...level })).isError).toBe(false)
  agent.isWorking = false
  return { world, agent, workspaces }
}

/**
 * Reads the spawn record of an issue's unit.
 * @param world - The world.
 * @param issue - The issue.
 * @returns The record's fields, none when spawn wrote none.
 */
export const readSpawnRecord = (world: World, issue: number): Record<string, unknown> => JSON.parse(world.files.get(`${records}/spawn/${issue}.json`) ?? '{}') as Record<string, unknown>

/**
 * Words what a spawn did writing a start assignment ahead, as its answer names it after "this spawn".
 * @param world - The world.
 * @param issue - The unit's issue.
 * @returns The clauses.
 */
export const wroteAhead = (world: World, issue = 12): string =>
  `recorded the id of #${issue}'s start assignment (message ${String(readSpawnRecord(world, issue).assignId)}) in its spawn record, then wrote that message to its mailbox`

/**
 * Seeds the unit session of an issue's branch as finished: every step before Commit covered, its worktree clean.
 * @param world - The world.
 * @param checkout - The repository, given the branch's worktree.
 * @param branch - The unit branch.
 * @param issue - The issue number.
 */
export async function seedFinishedUnit(world: World, checkout: Checkout, branch: string, issue: number): Promise<void> {
  await world.ready
  checkout.worktrees = { ...checkout.worktrees, [`/wt/${branch}`]: { branch } }
  await seedUnit(world, `unit-${issue}`, { branch, issues: [issue] }, { skips: coveredSkips(), base: 'm0', baseBranch: 'main' })
}

/**
 * Starts issue 12 under a scope that delegates it, while the clock runs past the host's start wait and the ack wait after it.
 * @param $ - The test's engine.
 * @param world - The world.
 * @param args - The spawn arguments beside the issue number.
 * @returns The spawn's outcome.
 */
export async function spawnPastHostWait($: Engine, world: World, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> {
  await world.ready
  world.files.set(scopeFile('sid'), buildScope('sid', [12]))
  const spawning = callModTool($, 'spawn', { number: 12, ...args })
  await world.clock.advance(hostWaitMs + 300000)
  return spawning
}

/**
 * Names the session id spawn started a unit under, as its first herdr agent start gave it.
 * @param world - The world.
 * @returns The session id.
 */
export const startedSession = (world: World): string => flagValue(unitArgvs(world)[0], '--session-id') ?? ''

/**
 * Builds a world of counted live units beside the live unit of issue 7, finished awaiting Integrate.
 * @param on - The test's hook registration.
 * @param counted - The issues of the counted live units.
 * @param options - Options replacing the coordinator defaults.
 * @param refs - Other local branches, such as a stale one of issue 7.
 * @returns The world.
 */
export async function arrangeFinishedBeside(on: On, counted: number[], options: Options = {}, refs: Record<string, string> = {}): Promise<World> {
  const { graph } = repository()
  const checkout = repository()
  checkout.graph = { ...graph, commits: { ...graph?.commits }, refs: { ...graph?.refs, 'feat/5-collect': 'm0', ...refs }, created: { 'feat/7-parent-work': 'feat/5-collect' } }
  checkout.worktrees = { ...checkout.worktrees, '/wt/7': { branch: 'feat/7-parent-work' } }
  const live = [...counted, 7].map(issue => ({ id: `w${issue}`, label: `wa-spawn:${issue}`, path: `/wt/${issue}`, agent: namedAgent(issue) }))
  const world = createSpawnWorld(on, live, { 7: {}, 12: {} }, options, checkout)
  await seedUnit(world, 'unit-7', { branch: 'feat/7-parent-work', issues: [7] }, { skips: coveredSkips(), base: 'm0', baseBranch: 'feat/5-collect' })
  markSpawned(world, [7], 'unit-7')
  return world
}

/**
 * Makes listing issue 12's read mail fail while the fault is on, as an I/O error that starts mid-test does.
 * @param fault - Whether the fault is on, changed by the test.
 * @returns The world option.
 */
export const unreadableCur = (fault: { isOn: boolean }): Options => ({ listFails: directory => fault.isOn && /\/mail\/12_[0-9a-f]{16}\/cur$/.test(directory) })

/**
 * Closes issue 12's workspace while git still lists its checkout, so the next spawn reopens and resumes it.
 * @param workspaces - The open workspaces.
 * @param checkout - The repository.
 */
export function closeWorkspace(workspaces: HerdrWorkspace[], checkout: Checkout): void {
  workspaces.length = 0
  checkout.worktrees = { ...checkout.worktrees, '/wt/feat/12-spawn-a-unit': { branch: 'feat/12-spawn-a-unit' } }
}

/**
 * Words spawn's clause for a start message withheld because the unit's mailbox could not be read.
 * @param world - The world, whose spawn record names the mailbox.
 * @param question - What could not be told of the start assignment.
 * @returns The clause.
 */
export const unreadMailbox = (world: World, question: string): string =>
  `its mailbox could not be read, so whether its start assignment ${question} is unknown, and no message was sent; check ${followEpoch(world, mailBox(12))} and spawn again`

/**
 * Fails herdr's workspace listing from issue 12's first spawn-record write after its workspace close, and while the fault stays on.
 * @param fault - Whether the fault is on, switched on by that write and off by the test.
 * @returns The world's failing runs and renames.
 */
export function listFailsAfterLevelWrite(fault: { isOn: boolean }): Options {
  const closed = { isOn: false }
  return {
    failRun: argv => {
      if (argv.join(' ').startsWith('herdr workspace close')) closed.isOn = true
      return fault.isOn && argv.join(' ').startsWith('herdr workspace list') ? { exitCode: 1, stderr: 'workspace list failed' } : undefined
    },
    // why: the first write of the record after the close clears its dispatched close and no listing runs before the level write, so the resume's listing is the first one to fail.
    renameFails: target => { if (closed.isOn && target === `${records}/spawn/12.json`) fault.isOn = true; return false },
  }
}

/**
 * Reads the coordinator's unread mailbox.
 * @param world - The world.
 * @returns Each message.
 */
export const readCoordinatorBox = (world: World): unknown[] => [...world.files.entries()]
  .filter(([path]) => path.startsWith(`${records}/mail/coordinator-sid/new/`)).map(([, text]) => JSON.parse(text) as unknown)

/**
 * Runs one of the coordinator's ticks, followed by the escalation sweep's wait for the spawn lock.
 * @param world - The world.
 */
export async function runTick(world: World): Promise<void> {
  await world.clock.advance(tickMs)
  await world.clock.advance(31000)
  await world.clock.settle()
}

/**
 * Lists every message of a unit's mailbox, unread and read.
 * @param world - The world.
 * @param issue - The unit's issue.
 * @returns Each message.
 */
export const readMail = (world: World, issue: number): Mail[] => [...readBox(world, mailBox(issue), 'new'), ...readBox(world, mailBox(issue), 'cur')]

/**
 * Reads the initial prompt a unit's claude arguments end with: the word right after `--session-id|--resume <sid>`.
 * @param argv - The claude arguments.
 * @returns The prompt, or undefined when the arguments end with the session id.
 */
export const promptOf = (argv: string[] = []): string | undefined => ['--session-id', '--resume'].includes(argv.at(-3) ?? '') ? argv.at(-1) : undefined
