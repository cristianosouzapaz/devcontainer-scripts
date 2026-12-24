import { root } from './world'
import type { Checkout, Options } from './world'

/** A status herdr reports for an agent. */
type AgentStatus = 'idle' | 'working' | 'blocked' | 'done' | 'unknown'

/** How an `agent start` ends: detected and ready, detected but stuck on a startup dialog, detected after herdr's wait ran out, or never detected. */
type StartOutcome = 'ready' | 'not-ready' | 'slow' | 'absent'

/** The reply of the world's herdr. */
type HerdrReply = ReturnType<NonNullable<Options['herdrReply']>>

/** An agent herdr detected in a pane: its status, the name its start gave it once that start's wait succeeded, and the tokens its session reported. */
interface HerdrAgent { status: AgentStatus; name?: string; tokens?: Record<string, string> }

/** A workspace the fake holds: its id, label and checkout, and the agent in its root pane `<id>:p1`, if one runs. */
interface HerdrWorkspace { id: string; label: string; path: string; agent?: HerdrAgent }

/** The agent start herdr was asked for: the name it gives, the pane and the initial prompt. */
interface StartRequest { name: string; pane: string; prompt: string }

/**
 * The fake herdr server's state, changed as it runs commands, and the faults and hooks its test sets.
 */
export interface HerdrHost {
  /** The open worktree workspaces; the main checkout is listed before them and is never one of them. */
  workspaces: HerdrWorkspace[]
  /** Agents in panes no listed workspace holds, such as the coordinator's own, by pane id. */
  panes?: Record<string, HerdrAgent>
  /** The agent a start brings up; a fresh idle one when unset. */
  agent?: HerdrAgent
  /** The repository, whose worktree a `worktree create` adds and a `worktree remove` drops. */
  checkout?: Checkout
  /** Where `worktree create` puts the checkout of a branch; `/wt` when unset. */
  worktreeRoot?: string
  /** How an `agent start` ends; ready when unset. */
  start?: StartOutcome
  /** Whether `workspace close` leaves the workspace and its agent running. */
  isCloseIgnored?: boolean
  /** Whether herdr refuses to open or create a worktree. */
  isOpenRefused?: boolean
  /** The error code herdr answers a recent-history read with, as it does for a fullscreen agent that is not idle. */
  readRefusal?: string
  /** The agent's visible screen. */
  screen?: string
  /** Runs as herdr closes a workspace, before it does. */
  onClose?: () => void
  /** Runs as herdr detects the agent a start brought up. */
  onStart?: (start: StartRequest) => void
  /** Runs as the started agent's initial prompt runs as its first turn. */
  onPrompt?: (start: StartRequest) => void
}

/**
 * Builds herdr's failure: its JSON error on stderr, exit status 1 and nothing on stdout.
 * @param code - The error code.
 * @param message - The error message.
 * @returns The reply.
 */
const fail = (code: string, message: string): HerdrReply => ({ exitCode: 1, stderr: JSON.stringify({ error: { code, message } }) })

/**
 * Reads the value that follows an option.
 * @param args - The herdr arguments.
 * @param name - The option.
 * @returns The value, or '' when the option is absent.
 */
const readOption = (args: string[], name: string): string => args.includes(name) ? args[args.indexOf(name) + 1] ?? '' : ''

/**
 * Lists the agents the server holds, those in the listed workspaces first.
 * @param host - The server.
 * @returns Each agent and its pane.
 */
const listAgents = (host: HerdrHost): { agent: HerdrAgent; pane: string }[] => [...host.workspaces.flatMap(each => each.agent ? [{ agent: each.agent, pane: `${each.id}:p1` }] : []),
  ...Object.entries(host.panes ?? {}).map(([pane, agent]) => ({ agent, pane }))]

/**
 * Finds the agent a target names: a pane id, or the name of a live agent.
 * @param host - The server.
 * @param target - The target.
 * @returns The agent and its pane, or undefined when none matches.
 */
function findAgent(host: HerdrHost, target: string): { agent: HerdrAgent; pane: string } | undefined {
  const panes = listAgents(host)
  return panes.find(each => each.pane === target) ?? panes.find(each => each.agent.name === target)
}

/**
 * Builds a herdr that answers the session's own agent under a name, or with none, as it answers an agent started by hand.
 * @param name - The name; none when left out.
 * @returns The world's herdr reply.
 */
export const nameAgent = (name?: string): NonNullable<Options['herdrReply']> => args => args[0] === 'agent' && args[1] === 'get'
  ? JSON.stringify({ result: { agent: { agent_status: 'idle', pane_id: args[2], name: name ?? null }, type: 'agent_info' } }) : ''

/**
 * Runs an `agent` command.
 * @param host - The server.
 * @param args - The herdr arguments.
 * @returns The reply.
 */
function answerAgent(host: HerdrHost, args: string[]): HerdrReply {
  const [, verb, target = ''] = args
  if (verb === 'start') return startAgent(host, args)
  // why: herdr leaves out the tokens of an agent that reported none.
  if (verb === 'list') return JSON.stringify({ result: { agents: listAgents(host).map(({ agent, pane }) => ({ agent: 'claude', agent_status: agent.status, name: agent.name ?? null,
    pane_id: pane, workspace_id: pane.split(':')[0], tokens: agent.tokens })), type: 'agent_list' } })
  const found = findAgent(host, target)
  if (!found) return fail('agent_not_found', `agent ${target} not found`)
  if (verb === 'get') return JSON.stringify({ result: { agent: { agent_status: found.agent.status, pane_id: found.pane, name: found.agent.name }, type: 'agent_info' } })
  if (verb === 'rename') found.agent.name = args[3]
  if (verb === 'read' && readOption(args, '--source') === 'recent') {
    return host.readRefusal ? fail(host.readRefusal, `cannot read ${readOption(args, '--lines')} lines`) : 'unit output'
  }
  if (verb === 'read') return host.screen ?? 'visible screen'
  return '{}'
}

/**
 * Starts an agent in a workspace's pane: herdr names it only once its start wait sees it, and a startup on a dialog is not ready.
 * @param host - The server.
 * @param args - The herdr arguments.
 * @returns The reply.
 */
function startAgent(host: HerdrHost, args: string[]): HerdrReply {
  const pane = readOption(args, '--pane')
  const workspace = host.workspaces.find(each => `${each.id}:p1` === pane)
  if (!workspace) return fail('pane_not_found', `pane ${pane} not found`)
  const start = { name: args[2] ?? '', pane, prompt: args.at(-1) ?? '' }
  const outcome = host.start ?? 'ready'
  if (outcome === 'absent') return fail('timeout', 'timed out waiting for agent startup')
  const agent = host.agent ?? { status: 'idle' }
  // why: herdr names the agent only once its start wait sees it, so one it saw after the wait ran out stays unnamed.
  if (outcome === 'slow') delete agent.name
  else agent.name = start.name
  workspace.agent = agent
  host.onStart?.(start)
  if (outcome === 'not-ready') return fail('agent_not_ready', 'agent did not become ready')
  host.onPrompt?.(start)
  if (outcome === 'slow') return fail('timeout', 'timed out waiting for agent startup')
  return JSON.stringify({ result: { agent: { name: start.name, pane_id: pane, agent_status: agent.status }, type: 'agent_started' } })
}

/**
 * Opens a worktree as a labelled workspace: `worktree open` at its `--path`, `worktree create` at the path its `--branch` gives.
 * @param host - The server.
 * @param args - The herdr arguments.
 * @returns The reply, naming the checkout and the root pane.
 */
function openWorktree(host: HerdrHost, args: string[]): HerdrReply {
  if (host.isOpenRefused) return fail('worktree_failed', 'cannot open the worktree')
  const path = args[1] === 'open' ? readOption(args, '--path') : `${host.worktreeRoot ?? '/wt'}/${readOption(args, '--branch')}`
  const opened = { id: `w${host.workspaces.length + 10}`, label: readOption(args, '--label'), path }
  host.workspaces.push(opened)
  // why: herdr's `worktree create` makes a real git worktree, which git then lists, as a spawn's own checkout read expects.
  if (args[1] === 'create' && host.checkout) host.checkout.worktrees = { ...host.checkout.worktrees, [path]: { branch: readOption(args, '--branch') } }
  return JSON.stringify({ result: { worktree: { path }, root_pane: { pane_id: `${opened.id}:p1` } } })
}

/**
 * Runs a `workspace` or `worktree` command.
 * @param host - The server.
 * @param args - The herdr arguments.
 * @returns The reply.
 */
function answerWorkspace(host: HerdrHost, args: string[]): HerdrReply {
  const [noun, verb] = args
  if (noun === 'workspace' && verb === 'list') {
    return JSON.stringify({ result: { workspaces: [{ workspace_id: 'w0', label: 'main', worktree: { checkout_path: root, is_linked_worktree: false } },
      ...host.workspaces.map(each => ({ workspace_id: each.id, label: each.label, worktree: { checkout_path: each.path, is_linked_worktree: true } }))] } })
  }
  // why: closing a workspace ends the agent in its pane; its git worktree stays.
  if (noun === 'workspace' && verb === 'close') {
    host.onClose?.()
    const index = host.workspaces.findIndex(each => each.id === args[2])
    if (index >= 0 && !host.isCloseIgnored) host.workspaces.splice(index, 1)
    return '{}'
  }
  if (noun === 'worktree' && verb === 'remove') {
    const index = host.workspaces.findIndex(each => each.id === readOption(args, '--workspace'))
    const [removed] = index >= 0 ? host.workspaces.splice(index, 1) : []
    if (host.checkout && removed) host.checkout.worktrees = Object.fromEntries(Object.entries(host.checkout.worktrees ?? {}).filter(([path]) => path !== removed.path))
    return '{}'
  }
  if (noun === 'worktree' && (verb === 'open' || verb === 'create')) return openWorktree(host, args)
  return '{}'
}

/**
 * Builds a herdr server that holds workspaces, panes and agents as herdr 0.9.5 does, failing with its JSON error on stderr.
 * @param host - The server's state, faults and hooks.
 * @returns The world's herdr reply.
 */
export const createHerdr = (host: HerdrHost): NonNullable<Options['herdrReply']> => args => {
  const [noun, verb] = args
  if (noun === 'workspace' || noun === 'worktree') return answerWorkspace(host, args)
  if (noun === 'pane' && verb === 'list') {
    const workspace = host.workspaces.find(each => each.id === readOption(args, '--workspace'))
    if (!workspace) return fail('workspace_not_found', `workspace ${readOption(args, '--workspace')} not found`)
    return JSON.stringify({ result: { panes: [{ pane_id: `${workspace.id}:p1`, ...(workspace.agent ? { agent: 'claude' } : {}) }] } })
  }
  if (noun === 'agent') return answerAgent(host, args)
  return '{}'
}
