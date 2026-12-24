import { read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'
import { UncalledCoreError } from './core/engine-port'
import { logLayerEvent } from './core/delegation-log'
import type { LayerPort } from './core/layer-port'
import { pluginName } from './domain/plugin'
import { runSpawned } from './lib/process'
import { formatError } from './lib/result'

/** The command that turns the delegation layer off on this machine. */
const layerOffSwitch = 'claude plugin disable working-agreement-delegation@skills-dir'
/** What a user does about a core that is missing or refuses the layer's call. */
const coreWayOut = `start a new Claude Code session, and if that changes nothing, reinstall the mod; to work without delegation, run \`${layerOffSwitch}\``
// why: the engine admits a state reference only with its plugin and key as string literals, so it spells this plugin's name; raw, not an atom, so a value never written reads as undefined and a reload into the first version that keeps it can tell.
const delegationState = { plugin: 'working-agreement-delegation', key: 'delegation' } as const
// why: raw as the state above, so a slot never written in this chat reads as undefined, which a start tells from a section that was cleared.
const sectionState = { plugin: 'working-agreement-delegation', key: 'section' } as const

/**
 * Builds the layer's engine port as closures over `$`, which cannot be passed across an import.
 * @param $ - The hook's engine interface.
 * @param cause - The engine event the hook answers.
 * @returns The engine operations used by the layer and its copied files; a member whose state or surface is the core's rejects.
 */
export function createEnginePort($: EngineInterface, cause: string): LayerPort {
  const port: LayerPort = {
    cause,
    processes: { spawn: request => $.process.spawn(request), run: (argv, options) => runSpawned({ spawn: request => $.process.spawn(request), after: (delayMs, fire) => $.clock.after(delayMs, fire) }, argv, options),
      onRetry: notice => { logLayerEvent(port, 'github-retry', { command: notice.command, attempt: notice.attempt, error: notice.error }) } },
    files: { stat: path => $.fs.stat(path, { resolve: true }), exists: path => $.fs.exists(path), read: path => $.fs.read(path), write: (path, text) => $.fs.write(path, text), list: path => $.fs.list(path) },
    clock: { sleep: (delayMs, signal) => $.clock.sleep(delayMs, { signal }) },
    readDelegationState: () => read($, delegationState),
    updateDelegationState: change => update($, delegationState, change),
    readSection: () => read($, sectionState),
    writeSection: async rows => { await update($, sectionState, () => rows) },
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
    readPluginRoot: async () => $.plugin.root,
    readSessionId: () => $.session.id(),
    // why: the pinned engine's SessionInfo declares no state, so the field is read as unknown and judged by the caller.
    readSessionStatus: async () => ((await $.session.info()) as { state?: { status?: unknown } }).state?.status,
    readModel: async () => readModelRow(await $.config.list()),
    // why: one listing gives both rows, so a failed listing or an effort the mod does not know makes the whole target unknown, never a guess at high.
    readEscalationTarget: async () => {
      const rows = await $.config.list()
      const effort = rows.find(row => row.key === `${pluginName}.escalationEffort`)?.value
      if (effort !== undefined && effort !== null && effort !== 'high' && effort !== 'xhigh' && effort !== 'max') {
        throw new Error(`the escalation effort row holds ${JSON.stringify(effort)}, which is none of high, xhigh or max`)
      }
      return { model: readModelRow(rows) ?? 'default', ...effort === 'xhigh' || effort === 'max' ? { effort } : {} }
    },
    // why: a failed hook may only have met a busy host, and a second read is safe: it only reads, and the observed end it may record moves only forward.
    readFlow: async args => {
      const first = await callCore(() => $.workingAgreement.flow(args))
      return first.failed === undefined ? first : callCore(() => $.workingAgreement.flow(args))
    },
    readGateRun: runId => callCore(() => $.workingAgreement.verifyRun({ runId })),
    readGateVerdict: gate => callCore(() => $.workingAgreement.verifyTree(gate)),
    applyUserStep: args => callCore(() => $.workingAgreement.step(args)),
    writeIssue: args => callCore(() => $.workingAgreement.writeIssue(args)),
    releaseUnit: args => callCore(() => $.workingAgreement.release(args)),
    enqueueGateRun: request => callCore(() => $.workingAgreement.enqueueRun(request)),
    sendToSession: (sessionId, text) => $.session.send({ to: { sessionId }, text }),
    notify: async text => { await $.ui.notify(text, { title: pluginName }) },
    toast: text => { $.ui.toast(text) },
    readPrompt: async () => (await $.prompt.read()).text,
    // why: append never deletes text the user types between the read and this write, which replace (the default) would.
    fillPrompt: text => $.prompt.fill({ text, mode: 'append' }).catch((error: unknown) => ({ thrown: formatError(error) })),
    // why: any doubt counts as off, which never grants a command by accident.
    readAllowRemoteCommands: async () => {
      const answer = await callCore(() => $.workingAgreement.allowRemoteCommands())
      return answer.kind === 'unknown' ? null : answer.kind === 'allowed'
    },
    registerTool: async (_toolClass, spec) => { await $.tool.register(spec) },
    readSessionState: coreOnly('readSessionState'), writeSessionState: coreOnly('writeSessionState'), readProcessState: coreOnly('readProcessState'),
    updateProcessState: coreOnly('updateProcessState'), readView: coreOnly('readView'), writeView: coreOnly('writeView'),
    patchView: coreOnly('patchView'), readLiveRun: coreOnly('readLiveRun'), writeLiveRun: coreOnly('writeLiveRun'),
    readProgress: coreOnly('readProgress'), updateProgress: coreOnly('updateProgress'), registerSurface: coreOnly('registerSurface'),
    openPane: coreOnly('openPane'), readLoopMessages: coreOnly('readLoopMessages'), readContext: coreOnly('readContext'),
    copy: coreOnly('copy'), runSlashCommand: coreOnly('runSlashCommand'),
    submitPrompt: coreOnly('submitPrompt'),
  }
  return port
}

/**
 * Refuses a port member whose state or surface is the core's, so a layer file that calls one fails naming the way to it.
 * @param member - The member's name.
 * @returns The member, which always rejects.
 */
function coreOnly(member: string): () => Promise<never> {
  return () => Promise.reject(new Error(`${member} is the core's: the layer asks it through its noun, $.workingAgreement`))
}

/**
 * Reads the model the engine's `/config` Model row holds; the engine resolves every model source (settings files, managed policy,
 * environment) into this row, and its unset value reads as a label.
 * @param rows - The `/config` rows.
 * @returns The model as `--model` takes it, or null for the default or an absent row.
 */
function readModelRow(rows: readonly { key: string; value: unknown }[]): string | null {
  const value = rows.find(row => row.key === 'model')?.value
  return typeof value === 'string' && value && !value.startsWith('Default') ? value : null
}

/**
 * Runs a call of the core's noun, telling a call that never ran from one that failed.
 * @param call - The call, spelled `$.workingAgreement.<op>(...)`, as the engine admits a noun only at its call site.
 * @returns The call's answer.
 * @throws An UncalledCoreError when the core is missing or a hook denied the call; any other error as the call throws it.
 */
export async function callCore<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call()
  } catch (error) {
    throw classifyCoreError(error)
  }
}

/**
 * Judges an error of a noun call by the engine's message first, then by its class: a withheld or absent noun is the missing core, a deny is
 * a refusal with its reason, and any other error is the call's own.
 * @param error - What the call threw.
 * @returns The error to throw.
 */
function classifyCoreError(error: unknown): unknown {
  const message = error instanceof Error ? error.message : String(error)
  // why: a deny's reason is free text, so both forms match from the message's start only, and a host error's class reaches a plugin as a plain Error, which tells nothing.
  const isWithheld = /^\$\.workingAgreement\.\w+: removed by plugin /.test(message)
  const reason = /^\S+: \$\.workingAgreement\.\w+: ([\s\S]*)$/.exec(message)?.[1]
  if (reason !== undefined && !isWithheld) return new UncalledCoreError(`the core refused the call: ${reason.replace(/\.$/, '')}; ${coreWayOut}`, { cause: error })
  // why: the type declares the noun on every `$`, but only a core whose `engine.create` hook ran puts it there, and the engine lets no hook inspect `$`, so its absence shows only as a TypeError at the call site.
  if (!isWithheld && !(error instanceof TypeError)) return error
  return new UncalledCoreError(`the working-agreement core is missing (${message}), so nothing ran: ${coreWayOut}`, { cause: error })
}
