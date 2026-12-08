import type { Register } from 'claude-code'
import { issueTools, readModulesAhead, suggestCoordinateTool, unitTools } from './domain/coordinator'
import { suggestDelegateTool } from './domain/delegation'
import { allowRemoteCommandsKey, refuseRemoteSettingChange } from './domain/remote-commands'
import { answerSettledTool, answerTool, describeHookError, failedToolAnswer, markForAgent, modToolPrefix, unknownToolAnswer } from './domain/messages'
import { settle } from './lib/result'
import { describeUnknown } from './domain/outcome'
import { sessionMemory } from './core/session-memory'
import { setContinueAtUsageLimit, setSpawnLimit } from './core/spawn-config'
import { setAutoHandoff, setHandoffThreshold } from './features/handoff'
import { commitCheck, commitDelegated } from './core/delegated-commits'
import { mergeParent } from './core/parent-merge'
import { readMilestoneInput, writeMilestone } from './core/milestone-write'
import { sendTyped } from './core/mail-send'
import { denyCoordinatorCall, handleAgentSpawn, handleMergeChildCall, handlePlanCall, handleSuggestCall, handleSuggestDelegateCall, handleToolCheck, mergeChildCheck } from './handlers/coordinator'
import { handleDeclareFlowCall } from './handlers/declare-flow'
import { handleFlowCommand } from './handlers/flow-command'
import { handleIssueCall } from './handlers/issues'
import { judgeTypedStep } from './core/user-step-guard'
import { userStepSkills } from './domain/step-guards'
import { handleMailPromptSubmit } from './handlers/mail'
import { handlePaneClose, handlePaneRender } from './handlers/pane-render'
import { handleOwnPromptEntry, handlePromptSubmit } from './handlers/prompt'
import { handleClassicSessionStart, handleFileChanged, handleSessionStart } from './handlers/session'
import { handleSkillPrompt } from './handlers/skill'
import { handleToolCall } from './handlers/tool-call'
import { handleRun } from './handlers/run'
import { handleVerify } from './handlers/verify'
import { callKey, withStoppableDispatch } from './core/tool-run'
import { answerCommandHook, callRef, settleToolRuns, stopDroppedCall } from './core/command-calls'
import { handleNotification, handleStopFailure, handleTurnComplete, handleTurnStart, notePromptEntry } from './handlers/turn'
import { handleUnitCall, unitCheck } from './handlers/units'
import { handleStop, handleWorktreeCreate, handleWorktreeRemove } from './handlers/worktree'
import { describeCheckFailure, guardCatch, measureGuard } from './core/check-retry'
import { reportDoubt, reportGuardTimeout } from './core/guard-log'
import { classifyDoubt } from './domain/doubt'
import { paneId, createDispatchPort, createEnginePort } from './engine-adapter'

const declareTool = `${modToolPrefix}declare_flow`
/** What the session-end wait for runs in flight leaves of the exit's bound, so the engine's own end step still runs within it. */
const sessionEndMarginMs = 200

/**
 * Creates the prompt notice used when flow state cannot be read.
 * @param cause - The read failure.
 * @returns The notice for the agent.
 */
function describeUnreadState(cause: string): string {
  return markForAgent(`The flow state could not be read (${cause}), so this prompt carries no flow instruction — if it keeps happening, stop and tell the user.`)
}

/**
 * Registers the hooks that enforce the working agreement's flows and draw the Flow pane.
 *
 * @param on - Adds a hook for an engine event.
 * @param options - The user's plugin configuration, read for the handoff threshold.
 */
export const register: Register = (on, options): void => {
  setHandoffThreshold(options.handoffTokens)
  setAutoHandoff(options.autoHandoff)
  setSpawnLimit(options.spawnLimit)
  setContinueAtUsageLimit(options.continueAtUsageLimit)

  on('engine.create', (_$, e, next) => {
    sessionMemory.modulesAhead = readModulesAhead(e.plugins, sessionMemory.modulesAhead)
    return next(e)
  })

  on('session.start', ($, e, next) => handleSessionStart(createEnginePort($, 'session start'), e, next))

  on('session.end', async ($, e, next) => {
    await settleToolRuns(createEnginePort($, 'session end'), next.budget.remainingMs - sessionEndMarginMs, next.signal)
    return next(e)
  })

  on('classic.SessionStart', ($, e, next) => handleClassicSessionStart(createEnginePort($, 'session start'), e, next))

  on('classic.FileChanged', ($, e, next) => handleFileChanged(createEnginePort($, 'ref change'), e, next))

  on('classic.WorktreeCreate', ($, e, next) => handleWorktreeCreate(createEnginePort($, 'worktree create'), e, next))

  on('classic.WorktreeRemove', ($, e, next) => handleWorktreeRemove(createEnginePort($, 'worktree remove'), e, next))

  on('classic.Stop', ($, e, next) => handleStop(createEnginePort($, 'stop'), e, next))

  // why: no engine call reads the permission mode, so spawn takes the one the session last reported, at most one tool call old; the classic event, unlike prompt.submit, fires for the mod's own prompts, so their mail and lines ride on it.
  on('classic.UserPromptSubmit', async ($, e, next) => {
    sessionMemory.permissionMode = e.permission_mode ?? null
    await notePromptEntry(createEnginePort($, 'prompt'), e)
    return handleOwnPromptEntry(createEnginePort($, 'prompt'), e, event => handleMailPromptSubmit(createEnginePort($, 'mail'), event, next))
  })
  on('classic.PostToolUse', (_$, e, next) => { sessionMemory.permissionMode = e.permission_mode ?? null; return next(e) })

  // why: the read-only side fails open: a failed read submits the prompt with the notice instead of the flow line; a chain already called is passed through.
  on('prompt.submit', ($, e, next) => handlePromptSubmit(createEnginePort($, 'prompt'), e, next))
    .catch((_$, e, next) => next.called ? next(e) : next({ ...e, context: [...(e.context ?? []), describeUnreadState(describeHookError(next.error))] }))

  // why: fails open: a hook past its budget is answered with the skill's own text, unchanged; a chain already called is passed through.
  on('skill.prompt', ($, e, next) => handleSkillPrompt(createEnginePort($, `skill ${e.skill}`), e, next))
    .catch((_$, e, next) => next.called ? { text: e.text } : next(e))

  on('turn.start', ($, e, next) => handleTurnStart(createEnginePort($, 'turn start'), e, next))
  on('turn.complete', ($, e, next) => handleTurnComplete(createEnginePort($, 'turn end'), e, next))
  // why: the engine names an API error's kind only here, which the handoff needs to tell a transient error from a lasting one.
  on('classic.StopFailure', ($, e, next) => handleStopFailure(createEnginePort($, 'stop failure'), e, next))
  // why: a permission dialog holds a delegated unit mid-turn, so its coordinator hears of it here rather than at the turn end.
  on('classic.Notification', ($, e, next) => handleNotification(createEnginePort($, 'notification'), e, next))

  // why: a coordinator never declares a flow, and this hook answers without next, so the coordinator guard must run inside it.
  on('tool.call', { tool: declareTool }, async ($, e) => {
    const port = createEnginePort($, 'declare_flow')
    const deny = await denyCoordinatorCall(port, e)
    return deny ? { deny } : handleDeclareFlowCall(port, e)
  }).catch((_$, _e, next) => ({ deny: describeCheckFailure('declare_flow', next.error) }))

  // why: registration order nests hooks, so the window must precede Verify and Run, which answer without next; its .catch also answers a call re-entered beneath the hook's own $ calls (next.called false): the check never ran on it, so it is denied; a timed-out check is retried once inside the grace before it denies (core/check-retry); a failure that is not a timeout denies at once.
  on('tool.call', ($, e, next) => measureGuard<typeof e, Awaited<ReturnType<typeof next>>>('tool.call', proceed => handleToolCall(createEnginePort($, `tool ${e.tool}`), e, proceed))(e, next))
    .catch(($, e, next) => guardCatch<typeof e, Awaited<ReturnType<typeof next>>>({ guard: 'tool.call', label: 'pre-call', check: proceed => handleToolCall(createEnginePort($, `tool ${e.tool}`), e, proceed),
      deny: reason => ({ deny: reason }), sleep: (delayMs, signal) => $.clock.sleep(delayMs, { signal }),
      onTimeout: timeout => { reportGuardTimeout(createEnginePort($, 'guard timeout'), timeout) },
      // why: on doubt only a call that may move a ref, write the tracker or the default branch, or act on another session is refused.
      passesOnDoubt: event => classifyDoubt(event.tool, { ...event }, sessionMemory.role) === 'pass',
      onDoubtPass: event => { reportDoubt(createEnginePort($, 'guard timeout'), 'tool.call', event.tool, true) },
      onDoubtRefuse: event => { reportDoubt(createEnginePort($, 'guard timeout'), 'tool.call', event.tool, false) },
      // why: a mod tool's hook beneath answers it, and once that hook overran a replay reaches core, which says no hook answered.
      answerDropped: async event => event.tool.startsWith(modToolPrefix)
        ? { result: markForAgent(stopDroppedCall(event.tool.slice(modToolPrefix.length), await $.session.id(), callRef(event))), isError: true } : undefined })(e, next))

  on('tool.call', { tool: `${modToolPrefix}verify` }, ($, e, next) => {
    const port = createDispatchPort($, 'verify', next.budget)
    return withStoppableDispatch(callKey(e), next.signal, signal => handleVerify(port, signal, callRef(e)))
  })
    .catch(($, e, next) => answerCommandHook('verify', () => $.session.id(), callRef(e), next.error))

  on('tool.call', { tool: `${modToolPrefix}run` }, ($, e, next) => {
    const port = createDispatchPort($, 'run', next.budget)
    return withStoppableDispatch(callKey(e), next.signal, signal => handleRun(port, { argv: e.argv }, signal, callRef(e)))
  })
    .catch(($, e, next) => answerCommandHook('run', () => $.session.id(), callRef(e), next.error))

  on('tool.call', { tool: suggestCoordinateTool }, $ => handleSuggestCall(createEnginePort($, 'suggest coordinate')))
    .catch((_$, _e, next) => failedToolAnswer('Nothing was put in the prompt box', next.error))

  on('tool.call', { tool: suggestDelegateTool }, ($, e) => handleSuggestDelegateCall(createEnginePort($, 'suggest delegate'), e))
    .catch((_$, _e, next) => failedToolAnswer('Nothing was put in the prompt box', next.error))

  on('tool.call', { tool: `${modToolPrefix}merge_child` }, ($, e, next) => {
    const port = createDispatchPort($, 'merge child', next.budget)
    return withStoppableDispatch(callKey(e), next.signal, signal => handleMergeChildCall(port, e, signal))
  })
    .catch((_$, _e, next) => unknownToolAnswer('merge_child', next.error, mergeChildCheck))

  on('tool.call', { tool: `${modToolPrefix}commit` }, async ($, e) => {
    const message: unknown = ({ ...e } as Record<string, unknown>).message
    const paths: unknown = ({ ...e } as Record<string, unknown>).paths
    if (typeof message !== 'string' || !message.trim()) return { result: markForAgent('message must be the commit message.'), isError: true }
    if (paths !== undefined && (!Array.isArray(paths) || !paths.length || !paths.every(path => typeof path === 'string' && path))) {
      return { result: markForAgent('paths must be a non-empty list of file paths.'), isError: true }
    }
    return answerSettledTool('commit', await settle(commitDelegated(createEnginePort($, 'commit'), message, paths as string[] | undefined)), commitCheck)
  }).catch((_$, _e, next) => unknownToolAnswer('commit', next.error, commitCheck))
  on('tool.call', { tool: `${modToolPrefix}merge_parent` }, async $ => answerSettledTool('merge_parent', await settle(mergeParent(createEnginePort($, 'merge parent'))), commitCheck))
    .catch((_$, _e, next) => unknownToolAnswer('merge_parent', next.error, commitCheck))
  on('tool.call', { tool: `${modToolPrefix}send` }, async ($, e) => answerTool('send', await sendTyped(createEnginePort($, 'send'), { ...e } as Record<string, unknown>)))
    .catch((_$, _e, next) => failedToolAnswer('send failed, so the message may not have been sent', next.error))
  on('tool.call', { tool: `${modToolPrefix}plan` }, $ => handlePlanCall(createEnginePort($, 'plan')))
    .catch((_$, _e, next) => failedToolAnswer('plan could not run', next.error))

  on('tool.call', { tool: `${modToolPrefix}milestone` }, async ($, e) => {
    const input = readMilestoneInput({ ...e })
    return answerTool('milestone', input.isOk ? await writeMilestone(createEnginePort($, 'milestone'), input.value) : input)
  }).catch((_$, _e, next) => failedToolAnswer('milestone could not run, so nothing is confirmed written', next.error))

  for (const tool of issueTools) {
    on('tool.call', { tool: `${modToolPrefix}${tool}` }, ($, e) => handleIssueCall(createEnginePort($, tool), tool, e))
      .catch((_$, _e, next) => failedToolAnswer(`${tool} could not run, so nothing is confirmed written`, next.error))
  }

  for (const tool of unitTools) {
    on('tool.call', { tool: `${modToolPrefix}${tool}` }, ($, e) => handleUnitCall(createEnginePort($, tool), tool, e))
      .catch((_$, _e, next) => unknownToolAnswer(tool, next.error, unitCheck))
  }

  // why: a coordinator's role must hold in every loop, so a check that cannot read the role denies.
  on('tool.check', ($, e, next) => measureGuard<typeof e, Awaited<ReturnType<typeof next>>>('tool.check', proceed => handleToolCheck(createEnginePort($, `check ${e.tool}`), e, proceed))(e, next))
    .catch(($, e, next) => guardCatch<typeof e, Awaited<ReturnType<typeof next>>>({ guard: 'tool.check', check: proceed => handleToolCheck(createEnginePort($, `check ${e.tool}`), e, proceed),
      deny: reason => ({ decision: 'deny' as const, reason }), sleep: (delayMs, signal) => $.clock.sleep(delayMs, { signal }),
      onTimeout: timeout => { reportGuardTimeout(createEnginePort($, 'guard timeout'), timeout) } })(e, next))

  on('agent.spawn', ($, e, next) => measureGuard<typeof e, Awaited<ReturnType<typeof next>>>('agent.spawn', proceed => handleAgentSpawn(createEnginePort($, 'agent spawn'), e, proceed))(e, next))
    .catch(($, e, next) => guardCatch<typeof e, Awaited<ReturnType<typeof next>>>({ guard: 'agent.spawn', check: proceed => handleAgentSpawn(createEnginePort($, 'agent spawn'), e, proceed),
      deny: reason => ({ deny: reason }), sleep: (delayMs, signal) => $.clock.sleep(delayMs, { signal }),
      onTimeout: timeout => { reportGuardTimeout(createEnginePort($, 'guard timeout'), timeout) } })(e, next))

  on('config.set', { key: allowRemoteCommandsKey }, (_$, e, next) => {
    const refusal = refuseRemoteSettingChange(e.origin)
    return refusal ? { deny: refusal } : next(e)
  }).catch((_$, e, next) => next.called ? next(e) : { deny: `${allowRemoteCommandsKey} could not be checked: ${describeHookError(next.error)}` })

  on('command.run', { command: 'flow' }, async ($, e) => ({ text: await handleFlowCommand(createEnginePort($, `/flow ${e.args.trim().split(/\s+/)[0] ?? ''}`.trim()), e) }))
    .catch((_$, e, next) => ({ text: describeUnknown(`/flow ${e.args.trim().split(/\s+/)[0] ?? ''}`.trim(), describeHookError(next.error), '/flow status', next.error.kind === 'timeout') }))

  // why: a typed user-step skill waits for the earlier steps of the declared flow; a check that fails answers in the skill's place, so it never runs unchecked.
  for (const skill of userStepSkills) {
    on('command.run', { command: skill }, async ($, e, next) => {
      const refusal = await judgeTypedStep(createEnginePort($, `/${skill}`), skill)
      return refusal ? { text: refusal } : next(e)
    }).catch((_$, e, next) => next.called ? next(e) : { text: `/${skill} could not be checked: ${describeHookError(next.error)} — it did not run; type it again, and if it keeps failing, see /flow status.` })
  }

  on('ui.render', { component: 'Pane', requestId: paneId }, ($, e, next) => handlePaneRender(createEnginePort($, 'pane'), $.ui.resolve(e), e.props, next.signal))
  on('ui.close', { id: paneId }, ($, e, next) => handlePaneClose(createEnginePort($, 'pane close'), e, next))
}
