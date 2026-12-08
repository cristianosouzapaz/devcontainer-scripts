import type { DialogKey } from '../domain/dialogs'
import type { HostStatus } from '../domain/liveness'
import { isIssueNumber } from '../lib/guards'
import type { ReadFailure } from '../lib/read'
import { fail, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { describeReadFailure } from '../domain/read-direction'
import type { EnginePort } from './engine-port'
import { HerdrError, isInsideHerdr, listHerdrWorktrees, readField, runHerdr, runHerdrText } from './herdr-worktrees'

/** A spawned unit's workspace in its host. */
export interface UnitWorkspace { issue: number; workspaceId: string; path: string }

/** The workspace a herdr read found before it failed, kept so its failure names the real id; unset until its listing finds one. */
export interface FoundWorkspace { workspaceId?: string }

/**
 * What starting a unit session needs: the coordinator's checkout, the unit, its branch, its workspace if one is open, the branch's
 * checkout git lists, which the host opens instead of creating one, and the claude arguments.
 */
interface StartRequest { root: string; issue: number; branch: string; workspace: UnitWorkspace | undefined; checkout: string | undefined; argv: string[] }

/**
 * The session host's lifecycle, the only part of a host the mod drives: no message ever travels through it.
 * The claude arguments a start carries are opaque to the host, which passes them on unchanged.
 */
export interface UnitHost {
  list: (port: EnginePort) => Promise<UnitWorkspace[]>
  state: (port: EnginePort, workspace: UnitWorkspace | undefined, idleWaitMs: number) => Promise<SessionState>
  isBlocked: (port: EnginePort, workspace: UnitWorkspace) => Promise<boolean>
  start: (port: EnginePort, request: StartRequest) => Promise<void>
  name: (port: EnginePort, workspace: UnitWorkspace) => Promise<boolean>
  close: (port: EnginePort, workspace: UnitWorkspace, timeoutMs: number) => Promise<void>
  screen: (port: EnginePort, workspace: UnitWorkspace) => Promise<string>
  keys: (port: EnginePort, workspace: UnitWorkspace, key: DialogKey) => Promise<void>
}

/** Whether a unit's session runs, and if so whether it is ready for input; a session whose activity was not asked for reads as working. */
type SessionState = 'none' | 'idle' | 'working'

/** Every spawned workspace's label is this followed by the issue number; the cap counts them. */
const labelPrefix = 'wa-spawn:'
// why: with an initial prompt herdr's start wait ends only with the first turn and proves nothing; it stays to surface agent_not_ready, a startup dialog herdr reports within seconds.
const agentStartTimeoutMs = 20000
const blockedWaitMs = 1000

/**
 * herdr as the session host: a labelled worktree workspace per unit, its session an agent in that workspace's pane. A unit is addressed by
 * that pane, since herdr names an agent only when its start wait succeeds, and a slow start leaves a running session unnamed.
 */
const herdrHost: UnitHost = {
  list: async port => (await listHerdrWorktrees(port, label => label.startsWith(labelPrefix))).map(({ name, workspaceId, path }) => {
    if (!isIssueNumber(Number(name))) throw new Error(`herdr lists workspace ${workspaceId} labelled ${labelPrefix}${name}, which names no issue`)
    return { issue: Number(name), workspaceId, path }
  }),
  state: async (port, workspace, idleWaitMs) => {
    const pane = workspace ? (await listLivePanes(port, workspace.workspaceId)).find(hasAgent) : undefined
    if (!pane) return 'none'
    if (idleWaitMs <= 0) return 'working'
    try {
      await runHerdrText(port, ['agent', 'wait', String(readField(pane, 'pane_id')), '--until', 'idle', '--until', 'done', '--timeout', String(idleWaitMs)],
        idleWaitMs + 5000)
      return 'idle'
    } catch (error) {
      // why: only herdr's timeout code says the agent stayed busy; any other failure, such as agent_not_found, leaves the session unread.
      if (error instanceof HerdrError && error.code === 'timeout') return 'working'
      throw error
    }
  },
  // why: herdr's wait answers at once for a state already reached, so a short timeout reads the current state without polling; only its timeout code says the agent is not blocked, and any other failure leaves it unread.
  isBlocked: async (port, workspace) => {
    const pane = readField((await listLivePanes(port, workspace.workspaceId)).find(hasAgent), 'pane_id')
    if (typeof pane !== 'string') return false
    try {
      await runHerdrText(port, ['agent', 'wait', pane, '--until', 'blocked', '--timeout', String(blockedWaitMs)], blockedWaitMs + 5000)
      return true
    } catch (error) {
      if (error instanceof HerdrError && error.code === 'timeout') return false
      throw error
    }
  },
  start: async (port, { root, issue, branch, workspace, checkout, argv }) => {
    const pane = workspace ? await findIdlePane(port, workspace.workspaceId) : await openWorktree(port, root, issue, branch, checkout)
    await runHerdrText(port, ['agent', 'start', unitAgent(issue), '--kind', 'claude', '--pane', pane, '--timeout', String(agentStartTimeoutMs), '--', ...argv],
      agentStartTimeoutMs + 15000)
  },
  // why: herdr names an agent only when its start wait succeeds; a rename of the agent in the pane names one that wait missed.
  name: async (port, workspace) => {
    const pane = readField((await listLivePanes(port, workspace.workspaceId)).find(hasAgent), 'pane_id')
    if (typeof pane !== 'string') return false
    await runHerdrText(port, ['agent', 'rename', pane, unitAgent(workspace.issue)])
    return true
  },
  close: async (port, workspace, timeoutMs) => {
    await runHerdrText(port, ['workspace', 'close', workspace.workspaceId], timeoutMs)
  },
  // why: a dialog is always on the visible screen, which herdr reads in every state, where a longer read needs the unit idle.
  screen: async (port, workspace) => runHerdrText(port, ['agent', 'read', await readAgentPane(port, workspace), '--source', 'visible']),
  keys: async (port, workspace, key) => {
    await runHerdrText(port, ['agent', 'send-keys', await readAgentPane(port, workspace), { Escape: 'esc' }[key]])
  },
}

/**
 * Names the herdr agent of an issue's unit session.
 * @param issue - The issue number.
 * @returns The name herdr gives the agent when its start wait succeeds, and the target of a unit whose pane is not found.
 */
export function unitAgent(issue: number): string {
  return `issue-${issue}`
}

/**
 * Names the herdr target of an issue's unit session: the pane its agent runs in, whatever name herdr gave it.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @returns The pane, or the agent name when herdr's answers show no unit workspace holding a running agent; a failure naming herdr's
 * answer when they cannot be read.
 */
export async function readUnitTarget(port: EnginePort, issue: number): Promise<Result<string>> {
  // read site: unit-host.readUnitTarget
  const found: FoundWorkspace = {}
  const read = await settle((async () => {
    const workspace = (await herdrHost.list(port)).find(each => each.issue === issue)
    found.workspaceId = workspace?.workspaceId
    return workspace ? readField((await listLivePanes(port, workspace.workspaceId)).find(hasAgent), 'pane_id') : undefined
  })())
  if (!read.isOk) return fail(`${describeReadFailure(describeHerdrFailure(issue, read.error, found.workspaceId))}; nothing read`)
  return succeed(typeof read.value === 'string' ? read.value : unitAgent(issue))
}

/**
 * Reads the host's status of a unit's agent now: blocked, else idle or done, else working; a workspace whose panes run no agent reads none.
 * @param port - The engine calls.
 * @param host - The session host.
 * @param workspace - The unit's workspace.
 * @param idleWaitMs - How long to wait for the agent to show idle; the wait answers at once for a state already reached.
 * @returns The status.
 * @throws When the host's answer cannot be read.
 */
export async function readHostStatus(port: EnginePort, host: UnitHost, workspace: UnitWorkspace, idleWaitMs: number): Promise<HostStatus | 'none'> {
  if (await host.isBlocked(port, workspace)) return 'blocked'
  return host.state(port, workspace, idleWaitMs)
}

/**
 * Names a failed herdr read of a unit's workspace or session as a read failure.
 * @param issue - The unit's issue.
 * @param error - The message of what herdr's read threw.
 * @param workspaceId - The unit's workspace, when the read got as far as finding it.
 * @returns The failure, checked against herdr's own lists.
 */
export function describeHerdrFailure(issue: number, error: string, workspaceId?: string): ReadFailure {
  return { what: `#${issue}'s herdr workspace and session`, isPlural: true, error,
    check: workspaceId ? `\`herdr workspace list\` and \`herdr pane list --workspace ${workspaceId}\``
      : `\`herdr workspace list\`, then \`herdr pane list --workspace\` with the id of the workspace labelled ${labelPrefix}${issue}` }
}

/**
 * Picks the host unit sessions run in.
 * @param port - The engine calls.
 * @returns herdr when this session runs inside it, else null: without a host no unit starts.
 */
export async function readUnitHost(port: EnginePort): Promise<UnitHost | null> {
  return await isInsideHerdr(port) ? herdrHost : null
}

/**
 * Finds the pane a unit's session runs in.
 * @param port - The engine calls.
 * @param workspace - The unit's workspace.
 * @returns The pane.
 * @throws When no pane of the workspace runs an agent.
 */
async function readAgentPane(port: EnginePort, workspace: UnitWorkspace): Promise<string> {
  const pane = readField((await listLivePanes(port, workspace.workspaceId)).find(hasAgent), 'pane_id')
  if (typeof pane !== 'string') throw new Error(`no pane of workspace ${workspace.workspaceId} runs #${workspace.issue}'s session`)
  return pane
}

/**
 * Opens the unit's worktree as a labelled herdr workspace: the checkout git already lists, or a new one on the branch.
 * @param port - The engine calls.
 * @param root - The coordinator's checkout.
 * @param issue - The issue number.
 * @param branch - The unit branch.
 * @param path - The branch's checkout, as its caller read it strictly; undefined creates one.
 * @returns The workspace's root pane.
 * @throws When herdr fails or names no pane.
 */
async function openWorktree(port: EnginePort, root: string, issue: number, branch: string, path: string | undefined): Promise<string> {
  const label = ['--label', `${labelPrefix}${issue}`, '--no-focus']
  const reply = await runHerdr(port, path
    ? ['worktree', 'open', '--cwd', root, '--path', path, ...label]
    : ['worktree', 'create', '--cwd', root, '--branch', branch, '--base', branch, ...label])
  const pane = readField(reply, 'result', 'root_pane', 'pane_id')
  if (typeof pane !== 'string') throw new Error('herdr named no pane for the worktree')
  return pane
}

/**
 * Finds the pane of the unit's workspace to start its session in.
 * @param port - The engine calls.
 * @param workspaceId - The unit's workspace.
 * @returns The pane.
 * @throws When herdr fails or lists no pane.
 */
async function findIdlePane(port: EnginePort, workspaceId: string): Promise<string> {
  const pane = readField((await listPanes(port, workspaceId))[0], 'pane_id')
  if (typeof pane !== 'string') throw new Error(`herdr lists no pane in workspace ${workspaceId}`)
  return pane
}

/**
 * Lists a unit workspace's panes; a workspace closed since it was listed has none.
 * @param port - The engine calls.
 * @param workspaceId - The workspace.
 * @returns The panes, empty when the workspace is gone.
 * @throws When herdr fails or answers malformed while the workspace still exists, or its workspace list cannot be read.
 */
async function listLivePanes(port: EnginePort, workspaceId: string): Promise<unknown[]> {
  try {
    return await listPanes(port, workspaceId)
  } catch (error) {
    if ((await herdrHost.list(port)).some(workspace => workspace.workspaceId === workspaceId)) throw error
    return []
  }
}

/**
 * Lists a workspace's panes as herdr reports them.
 * @param port - The engine calls.
 * @param workspaceId - The workspace.
 * @returns The panes, empty when herdr names none.
 * @throws When herdr fails, answers without a pane list, or with an entry it cannot read.
 */
async function listPanes(port: EnginePort, workspaceId: string): Promise<unknown[]> {
  const panes = readField(await runHerdr(port, ['pane', 'list', '--workspace', workspaceId]), 'result', 'panes')
  if (!Array.isArray(panes)) throw new Error(`herdr answered pane list of workspace ${workspaceId} without a pane list`)
  panes.forEach((pane: unknown, index: number) => {
    const agent = readField(pane, 'agent')
    // why: an entry read as no agent would show a running session as none, which retire, close and the spawn cap act on.
    if (typeof pane !== 'object' || pane === null || agent !== undefined && agent !== null && typeof agent !== 'string'
      || typeof agent === 'string' && typeof readField(pane, 'pane_id') !== 'string') {
      throw new Error(`herdr answered pane list of workspace ${workspaceId} with entry ${index + 1} malformed`)
    }
  })
  return panes as unknown[]
}

/**
 * Tells whether an agent runs in a pane.
 * @param pane - The pane as herdr reports it.
 * @returns Whether herdr names its agent.
 */
function hasAgent(pane: unknown): boolean {
  return typeof readField(pane, 'agent') === 'string'
}
