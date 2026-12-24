import { formatErrorLine } from '../../../lib/result'
import type { ReadFailure } from '../../../lib/read'
import type { EnginePort } from '../../engine-port'
import { UnitHostError } from '../../unit-host-error'
import type { HostOutcome } from '../../unit-host-error'
import type { UnitHost, UnitSight } from '../../unit-host'
import { HerdrError, isInsideHerdr, listHerdrWorktrees, readField, runHerdr, runHerdrText } from './cli'
import { pluginName } from '../../../domain/plugin'

/** Every spawned workspace's label is this followed by the issue number. */
const labelPrefix = 'wa-spawn:'
/** A unit's handle names its workspace; the calling session's own handle names its pane. */
const workspaceHandle = 'workspace:'
const paneHandle = 'pane:'
// why: with an initial prompt herdr's start wait ends only with the first turn and proves nothing; it stays to surface agent_not_ready, a startup dialog herdr reports within seconds.
const agentStartTimeoutMs = 20000
/** herdr's read-only commands, each an argv prefix. */
export const herdrReadCommands: readonly (readonly string[])[] = [['herdr', 'agent', 'list'], ['herdr', 'agent', 'get'], ['herdr', 'agent', 'read'], ['herdr', 'workspace', 'list'], ['herdr', 'pane', 'list']]
/** The host-neutral outcome of each herdr error code a caller may branch on. */
const outcomes: Readonly<Record<string, HostOutcome>> = { target_busy: 'resuming', target_unavailable: 'resuming', invalid_resume_argv: 'refused', agent_not_ready: 'not-ready' }

/**
 * herdr as the session host: a labelled worktree workspace per unit, its session an agent in that workspace's pane. A unit is addressed by
 * its workspace, since herdr names an agent only when its start wait succeeds, and a slow start leaves a running session unnamed.
 */
const herdrHost: UnitHost = {
  list: async port => (await listHerdrWorktrees(port, label => label.startsWith(labelPrefix))).map(({ workspaceId, path }) => ({ path, handle: `${workspaceHandle}${workspaceId}` })),
  state: async (port, handle) => {
    const pane = handle ? await findAgentPane(port, handle) : undefined
    if (!pane) return 'none'
    const status = readField(await mapErrors(() => runHerdr(port, ['agent', 'get', pane])), 'result', 'agent', 'agent_status')
    if (status === 'working' || status === 'blocked') return 'working'
    if (status === 'idle' || status === 'done') return 'idle'
    throw new UnitHostError(`herdr reports the agent status of pane ${pane} as ${typeof status === 'string' ? status : 'missing'}`)
  },
  steps: async port => {
    const agents = readField(await mapErrors(() => runHerdr(port, ['agent', 'list'])), 'result', 'agents')
    if (!Array.isArray(agents)) throw new UnitHostError('herdr answered agent list without an agent list')
    const sights = new Map<string, UnitSight>()
    for (const agent of agents as unknown[]) {
      const [workspace, step, status] = [readField(agent, 'workspace_id'), readField(agent, 'tokens', 'flow_step'), readField(agent, 'agent_status')]
      if (typeof workspace !== 'string') continue
      const handle = `${workspaceHandle}${workspace}`
      // why: a unit's session is the first agent of its workspace, as the state read takes it, so one the user opens beside it never stands for it.
      if (!sights.has(handle)) sights.set(handle, { step: typeof step === 'string' ? step : '', isIdle: status === 'idle' || status === 'done', isAtWork: status === 'working' || status === 'blocked' })
    }
    return sights
  },
  start: async (port, { root, issue, branch, handle, checkout, argv, isHeld }) => {
    const opened: { workspaceId: string; pane: string; path?: string } = handle ? { workspaceId: idOf(handle, workspaceHandle), pane: await findFirstPane(port, idOf(handle, workspaceHandle)) }
      : await openWorktree(port, root, issue, branch, checkout)
    try {
      await runHerdrText(port, ['agent', 'start', `issue-${issue}`, '--kind', 'claude', '--pane', opened.pane, '--timeout', String(agentStartTimeoutMs), '--', ...argv],
        agentStartTimeoutMs + 15000)
    } catch (error) {
      const mapped = toHostError(error)
      // why: herdr names an agent only when its start wait succeeds, so a start whose wait failed names it here; a name is cosmetic, so a failed rename is only logged, and a lock lost meanwhile skips it, as it does every other host effect.
      if (mapped.outcome !== 'resuming') {
        if (await (isHeld?.() ?? true)) {
          await runHerdrText(port, ['agent', 'rename', opened.pane, `issue-${issue}`])
            .catch((renamed: unknown) => port.logDebug(`${pluginName}: herdr did not name #${issue}'s agent: ${formatErrorLine(renamed)}`))
        } else port.logDebug(`${pluginName}: #${issue}'s agent was not named: the lock its start ran under was lost`)
      }
      throw new UnitHostError(mapped.message, mapped.outcome, opened.path)
    }
    return { handle: `${workspaceHandle}${opened.workspaceId}`, ...opened.path ? { path: opened.path } : {} }
  },
  close: async (port, handle, timeoutMs) => {
    await mapErrors(() => runHerdrText(port, ['workspace', 'close', idOf(handle, workspaceHandle)], timeoutMs))
  },
  screen: async (port, handle, lines) => {
    const pane = await findAgentPane(port, handle)
    if (!pane) throw new UnitHostError(`no pane of ${handle} runs a session`)
    const visible = (): Promise<string> => mapErrors(() => runHerdrText(port, ['agent', 'read', pane, '--source', 'visible']))
    if (lines === undefined) return { text: await visible(), isVisibleOnly: true }
    try {
      return { text: await runHerdrText(port, ['agent', 'read', pane, '--source', 'recent', '--lines', String(lines)]), isVisibleOnly: false }
    } catch (error) {
      // why: on the alternate screen herdr scrolls the history only while the agent is idle, and refuses a longer read otherwise.
      if (!(error instanceof HerdrError) || error.code !== 'agent_not_idle') throw toHostError(error)
      return { text: await visible(), isVisibleOnly: true }
    }
  },
  // why: unsequenced and under the mod's own source, so neither herdr's own claude reports nor the mod's earlier ones can gate it; the argv carries the session id.
  resume: async (port, own, argv) => {
    await mapErrors(() => runHerdrText(port, ['pane', 'report-agent-session', idOf(own, paneHandle), '--source', 'working-agreement', '--agent', 'claude', '--', ...argv]))
  },
  // why: under the layer's own source, so its word and the core's tokens never replace each other; herdr's parser takes the pane id before the options.
  label: async (port, own, word, holdMs) => {
    await mapErrors(() => runHerdrText(port, ['pane', 'report-metadata', idOf(own, paneHandle), '--source', pluginName, '--ttl-ms', String(holdMs), '--token', `flow_delegation=${word}`]))
  },
  ownHandle: async port => {
    const { paneId } = await port.readHerdrEnv()
    return paneId ? `${paneHandle}${paneId}` : undefined
  },
  describeFailure: (issue, error, handle) => describeHerdrFailure(issue, error, handle),
  describeClose: handle => `herdr workspace close ${idOf(handle, workspaceHandle)}`,
  describeList: 'herdr workspace list',
  readCommands: herdrReadCommands,
}

/**
 * Picks herdr as the unit host when this session runs inside it.
 * @param port - The engine calls.
 * @returns The herdr host, or null outside herdr.
 */
export async function readHerdrHost(port: EnginePort): Promise<UnitHost | null> {
  return await isInsideHerdr(port) ? herdrHost : null
}

/**
 * Names a failed herdr read of a unit's workspace or session as a read failure.
 * @param issue - The unit's issue.
 * @param error - The message of what herdr's read threw.
 * @param handle - The unit's handle, when the read got as far as finding it.
 * @returns The failure, checked against herdr's own lists.
 */
function describeHerdrFailure(issue: number, error: string, handle?: string): ReadFailure {
  const workspaceId = handle?.startsWith(workspaceHandle) ? idOf(handle, workspaceHandle) : undefined
  return { what: `#${issue}'s herdr workspace and session`, isPlural: true, error,
    check: workspaceId ? `\`herdr workspace list\` and \`herdr pane list --workspace ${workspaceId}\``
      : `\`herdr workspace list\`, then \`herdr pane list --workspace\` with the id of the workspace labelled ${labelPrefix}${issue}` }
}

/**
 * Reads the herdr id a handle carries.
 * @param handle - The handle.
 * @param prefix - The kind it must be.
 * @returns The id.
 * @throws When the handle is of another kind.
 */
function idOf(handle: string, prefix: string): string {
  if (!handle.startsWith(prefix)) throw new UnitHostError(`${handle} is no herdr ${prefix.slice(0, -1)} handle`)
  return handle.slice(prefix.length)
}

/**
 * Takes a herdr failure to a host error, its code read as the host-neutral outcome it means.
 * @param error - What herdr's call threw.
 * @returns The host error.
 */
function toHostError(error: unknown): UnitHostError {
  const outcome = error instanceof HerdrError && error.code ? outcomes[error.code] : undefined
  return new UnitHostError(formatErrorLine(error), outcome)
}

/**
 * Runs a herdr call, its failure taken to a host error.
 * @param call - The call.
 * @returns What it returned.
 * @throws A UnitHostError when it fails.
 */
async function mapErrors<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call()
  } catch (error) {
    throw toHostError(error)
  }
}

/**
 * Finds the pane a handle's session runs in: a unit's agent pane, or the calling session's own pane.
 * @param port - The engine calls.
 * @param handle - The handle.
 * @returns The pane, or undefined when no pane of the unit's workspace runs an agent, or the workspace is gone.
 * @throws When herdr's answer cannot be read.
 */
async function findAgentPane(port: EnginePort, handle: string): Promise<string | undefined> {
  if (handle.startsWith(paneHandle)) return idOf(handle, paneHandle)
  const pane = readField((await listLivePanes(port, idOf(handle, workspaceHandle))).find(hasAgent), 'pane_id')
  return typeof pane === 'string' ? pane : undefined
}

/**
 * Opens the unit's worktree as a labelled herdr workspace: the checkout git already lists, or a new one on the branch.
 * @param port - The engine calls.
 * @param root - The coordinator's checkout.
 * @param issue - The issue number.
 * @param branch - The unit branch.
 * @param path - The branch's checkout, as its caller read it strictly; undefined creates one.
 * @returns The workspace, its root pane and its checkout.
 * @throws When herdr fails or names no pane, workspace or checkout, before any session starts.
 */
async function openWorktree(port: EnginePort, root: string, issue: number, branch: string, path: string | undefined): Promise<{ workspaceId: string; pane: string; path: string }> {
  const label = ['--label', `${labelPrefix}${issue}`, '--no-focus']
  const reply = await mapErrors(() => runHerdr(port, path
    ? ['worktree', 'open', '--cwd', root, '--path', path, ...label]
    : ['worktree', 'create', '--cwd', root, '--branch', branch, '--base', branch, ...label]))
  const pane = readField(reply, 'result', 'root_pane', 'pane_id')
  const checkout = readField(reply, 'result', 'worktree', 'path')
  // why: herdr's reply names the checkout and its pane only, so the workspace is read back by its label; a failed read-back names the checkout it opened, or the unit's next spawn could not list it.
  const workspaceId = (await listHerdrWorktrees(port, each => each === `${labelPrefix}${issue}`).catch((error: unknown) => {
    const mapped = toHostError(error)
    throw typeof checkout === 'string' ? new UnitHostError(mapped.message, mapped.outcome, checkout) : mapped
  }))[0]?.workspaceId
  if (typeof pane !== 'string' || typeof workspaceId !== 'string' || typeof checkout !== 'string') {
    throw new UnitHostError('herdr named no pane, workspace or checkout for the worktree', undefined, typeof checkout === 'string' ? checkout : undefined)
  }
  return { workspaceId, pane, path: checkout }
}

/**
 * Finds the pane of a unit's workspace to start its session in.
 * @param port - The engine calls.
 * @param workspaceId - The unit's workspace.
 * @returns The pane.
 * @throws When herdr fails or lists no pane.
 */
async function findFirstPane(port: EnginePort, workspaceId: string): Promise<string> {
  const pane = readField((await mapErrors(() => listPanes(port, workspaceId)))[0], 'pane_id')
  if (typeof pane !== 'string') throw new UnitHostError(`herdr lists no pane in workspace ${workspaceId}`)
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
    if ((await listHerdrWorktrees(port, label => label.startsWith(labelPrefix))).some(workspace => workspace.workspaceId === workspaceId)) throw toHostError(error)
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
