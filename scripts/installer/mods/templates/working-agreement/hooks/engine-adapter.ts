import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'
import { DroppedPromptError } from './core/engine-port'
import type { EnginePort } from './core/engine-port'
import type { CorePort } from './core/core-port'
import { pluginName } from './domain/plugin'
import { allowRemoteCommandsKey } from './domain/remote-commands'
import { formatError } from './lib/result'
import { sessionMemory } from './core/session-memory'
import { runSpawned } from './lib/process'
import { reportGithubRetry } from './core/guard-log'
import { registerSurface } from './tool-catalog'

export const paneId = pluginName
// why: the engine admits a state reference only with its plugin and key as string literals, so each spells this plugin's name.
const session = { plugin: 'working-agreement', key: 'session' } as const
// why: a raw reference, not an atom, so a value never written reads as undefined and a reload into the first version that keeps it can tell.
const processState = { plugin: 'working-agreement', key: 'process' } as const
const view = atom({ plugin: 'working-agreement', key: 'view' } as const, null)
const liveRun = atom({ plugin: 'working-agreement', key: 'liveRun' } as const, null)
const paneView = atom({ plugin: 'working-agreement', key: 'paneView' } as const, 'flow')
const progress = atom({ plugin: 'working-agreement', key: 'progress' } as const, null)

/**
 * Builds a long tool dispatch's port, which reads how much of its hook's budget is left once the guard above it, whose clock runs
 * on during the dispatch, has spent the most a check of its ever used.
 * @param $ - The hook's engine interface.
 * @param cause - The engine event the hook answers.
 * @param budget - The hook's budget, read live.
 * @returns The engine operations, with the budget reading.
 */
export function createDispatchPort($: EngineInterface, cause: string, budget: { readonly remainingMs: number }): EnginePort {
  return { ...createEnginePort($, cause), budgetLeft: () => budget.remainingMs - (sessionMemory.guards.get('tool.call')?.maxUsedMs ?? 0) }
}

/**
 * Builds the engine port as closures over `$`, which cannot be passed across an import.
 * @param $ - The hook's engine interface.
 * @param cause - The engine event the hook answers.
 * @returns The engine operations used by the core and handlers.
 */
export function createEnginePort($: EngineInterface, cause: string): CorePort {
  const port: CorePort = {
    cause,
    processes: { spawn: request => $.process.spawn(request), run: (argv, options) => runSpawned({ spawn: request => $.process.spawn(request), after: (delayMs, fire) => $.clock.after(delayMs, fire) }, argv, options),
      onRetry: notice => { reportGithubRetry(port, notice) } },
    files: { stat: path => $.fs.stat(path, { resolve: true }), exists: path => $.fs.exists(path), read: path => $.fs.read(path), write: (path, text) => $.fs.write(path, text), list: path => $.fs.list(path) },
    clock: { sleep: (delayMs, signal) => $.clock.sleep(delayMs, { signal }) },
    readSessionState: () => $.state.get(session),
    writeSessionState: async (value, version) => (await $.state.set(session, value, { ifVersion: version })).isSet,
    readProcessState: () => read($, processState),
    updateProcessState: change => update($, processState, change),
    logDebug: text => { $.ui.log(text, { to: 'debug' }) },
    now: () => $.clock.now(),
    repeat: (delayMs, work) => { $.clock.every(delayMs, work) },
    defer: (work, delayMs = 0) => { $.clock.after(delayMs, work) },
    readHerdrEnv: async () => ({ environment: await $.env.get('HERDR_ENV'), paneId: await $.env.get('HERDR_PANE_ID'), socketPath: await $.env.get('HERDR_SOCKET_PATH') }),
    readCwd: () => $.session.cwd(),
    readClaudeDir: async () => {
      const home = await $.env.get('HOME')
      return await $.env.get('CLAUDE_CONFIG_DIR') || (home ? `${home}/.claude` : undefined)
    },
    readLoopMessages: agentId => agentId === undefined ? $.session.messages({ as: 'api' }) : $.session.messages({ as: 'api', agentId }),
    readTempDir: async () => (await $.env.get('TMPDIR'))?.replace(/\/+$/, '') || '/tmp',
    readProjectRoot: async () => await $.env.get('PERSISTENT_DATA_PROJECT_ROOT') || '/workspace',
    readPluginRoot: async () => $.plugin.root,
    readSessionId: () => $.session.id(),
    // why: the pinned engine's SessionInfo declares no state, so the field is read as unknown and judged by the caller.
    readSessionStatus: async () => ((await $.session.info()) as { state?: { status?: unknown } }).state?.status,
    readContext: async () => (await $.session.usage({ breakdown: 'summary' })).context,
    // why: read live so turning the setting off takes effect at once; any doubt counts as off, which never grants a command by accident.
    readAllowRemoteCommands: async () => {
      try {
        return (await $.config.list()).find(row => row.key === allowRemoteCommandsKey)?.value === true
      } catch {
        return null
      }
    },
    readView: async () => (await read($, view)) ?? null,
    writeView: async next => { await update($, view, () => next) },
    patchView: async change => { await update($, view, current => current ? change(current) : current) },
    readLiveRun: () => read($, liveRun),
    writeLiveRun: async next => { await update($, liveRun, () => next) },
    readPaneView: () => read($, paneView),
    writePaneView: async next => { await update($, paneView, () => next) },
    readProgress: () => read($, progress),
    updateProgress: async change => { await update($, progress, change) },
    openPane: async closeOnEscape => { await $.ui.open(closeOnEscape ? { id: paneId, title: 'Flow', closeOnEscape } : { id: paneId, title: 'Flow' }) },
    copy: (text, surface) => $.ui.copy({ text, surface }),
    runSlashCommand: async (command, args) => { await $.command.run(args === undefined ? { command } : { command, args }) },
    // why: a prompt the engine refuses is otherwise lost without a trace, so its reason reaches the caller's failure log.
    submitPrompt: async text => {
      const entered = await $.prompt.submit({ text, asUser: true })
      if (entered.drop !== undefined) throw new DroppedPromptError(entered.drop)
    },
    toast: text => { $.ui.toast(text) },
    readPrompt: async () => (await $.prompt.read()).text,
    // why: append never deletes text the user types between the read and this write, which replace (the default) would.
    fillPrompt: text => $.prompt.fill({ text, mode: 'append' }).catch((error: unknown) => ({ thrown: formatError(error) })),
    registerSurface: () => registerSurface($),
    readDelegationState: layerOnly('readDelegationState'), updateDelegationState: layerOnly('updateDelegationState'),
    readModel: layerOnly('readModel'), readEscalationTarget: layerOnly('readEscalationTarget'), readFlow: layerOnly('readFlow'),
    readGateRun: layerOnly('readGateRun'), readGateVerdict: layerOnly('readGateVerdict'), applyUserStep: layerOnly('applyUserStep'),
    writeIssue: layerOnly('writeIssue'), releaseUnit: layerOnly('releaseUnit'), enqueueGateRun: layerOnly('enqueueGateRun'),
    sendToSession: layerOnly('sendToSession'), notify: layerOnly('notify'), registerTool: layerOnly('registerTool'),
  }
  return port
}

/**
 * Refuses a port member that only the delegation layer's plugin answers, so a core file that calls one fails naming it.
 * @param member - The member's name.
 * @returns The member, which always rejects.
 */
function layerOnly(member: string): () => Promise<never> {
  return () => Promise.reject(new Error(`${member} is the delegation layer's: no core file calls it`))
}
