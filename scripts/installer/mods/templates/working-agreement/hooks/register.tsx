import type { EngineInterface, Register } from 'claude-code'
import { issueTools } from './domain/issue-fields'
import { readModulesAhead } from './domain/modules-ahead'
import { allowRemoteCommandsKey, refuseRemoteSettingChange } from './domain/remote-commands'
import { answerTool, describeHookError, failedToolAnswer, markForAgent, modToolPrefix, unknownToolAnswer } from './domain/messages'
import { describeUnknown } from './domain/outcome'
import { sessionMemory } from './core/session-memory'
import { refuseVerifySlots, setVerifySlots, verifySlotsKey } from './core/verify-slots'
import { setHandoffThreshold } from './features/handoff'
import { readMilestoneInput, writeMilestone } from './core/milestone-write'
import { handleDeclareFlowCall } from './handlers/declare-flow'
import { handleFlowCommand, isDisplayOnlyFlow } from './handlers/flow-command'
import { handleIssueCall } from './handlers/issues'
import { judgeTypedStep } from './core/user-step-guard'
import { userStepSkills } from './domain/step-guards'
import { handlePaneClose, handlePaneRender } from './handlers/pane-render'
import { handleOwnPromptEntry, handlePromptSubmit } from './handlers/prompt'
import { handleClassicSessionStart, handleFileChanged, handleSessionStart } from './handlers/session'
import { handleSkillPrompt } from './handlers/skill'
import { handleToolCall, isAnsweredByCore } from './handlers/tool-call'
import { noteToolCall } from './core/turn-state'
import { handleRun } from './handlers/run'
import { handleVerify } from './handlers/verify'
import { withStoppableDispatch } from './core/tool-run'
import { callKey } from './core/tool-run-pure'
import { answerCommandHook, callRef, settleToolRuns, stopDroppedCall } from './core/command-calls'
import { handleStopFailure, handleTurnComplete, handleTurnStart, notePromptEntry } from './handlers/turn'
import { handleStop, handleWorktreeCreate, handleWorktreeRemove } from './handlers/worktree'
import { guardCatch, measureGuard } from './core/check-retry'
import { reportDoubt, reportGuardTimeout } from './core/guard-log'
import { classifyDoubt } from './domain/doubt'
import { markBashRan } from './core/default-branch-watch'
import { paneId, createDispatchPort, createEnginePort } from './engine-adapter'
import { answerBoundary, judgeBoundary } from './core/boundary'
import { toolClasses } from './tool-catalog'
import { createWorkingAgreement, readRemoteCommands } from './core/noun'
import { readFlow } from './core/noun-flow'
import { enqueueRun, readRun, readTreeVerdict } from './core/gate-runs'
import { releaseUnit } from './core/unit-release'
import { formatErrorLine } from './lib/result'
import { applyUserStep } from './core/noun-step'
import { unknownAnswers } from './core/noun-unknown'
import { writeThroughIssueTool } from './core/noun-issue'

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
 * Marks a Bash call before any check reads anything, so a call that later passes on doubt still makes its turn's default-branch change count,
 * then runs the checks.
 * @param event - The tool call.
 * @param check - The guards' checks of the call.
 * @returns What the checks answer.
 */
function markThenGuard<R>(event: { readonly tool: string }, check: () => Promise<R>): Promise<R> {
  if (event.tool === 'Bash') markBashRan()
  return check()
}

/**
 * Registers the hooks that enforce the working agreement's flows and draw the Flow pane.
 *
 * @param on - Adds a hook for an engine event.
 * @param options - The user's plugin configuration, read for the handoff threshold.
 */
export const register: Register = (on, options): void => {
  on('session.start', ($, e, next) => handleSessionStart(createEnginePort($, 'session start'), e, next))
  on('classic.Stop', ($, e, next) => handleStop(createEnginePort($, 'stop'), e, next))
  on('turn.complete', ($, e, next) => handleTurnComplete(createEnginePort($, 'turn end'), e, next))
  on('turn.start', ($, e, next) => handleTurnStart(createEnginePort($, 'turn start'), e, next))
  on('engine.create', async (_$, e, next) => {
    const beneath: Omit<EngineInterface, 'workingAgreement'> = await next(e)
    sessionMemory.modulesAhead = readModulesAhead(e.plugins, sessionMemory.modulesAhead)
    return { ...beneath, workingAgreement: createWorkingAgreement() }
  })
  // why: the classic event, unlike prompt.submit, fires for the mod's own prompts, so their lines ride on it.
  on('classic.UserPromptSubmit', async ($, e, next) => {
    if ((await judgeBoundary(createEnginePort($, 'prompt'))).kind !== 'open') return next(e)
    await notePromptEntry(createEnginePort($, 'prompt'), e)
    return handleOwnPromptEntry(createEnginePort($, 'prompt'), e, next)
  })
  // why: the read-only side fails open: a failed read submits the prompt with the notice instead of the flow line; a chain already called is passed through.
  on('prompt.submit', ($, e, next) => handlePromptSubmit(createEnginePort($, 'prompt'), e, next))
    .catch((_$, e, next) => next.called ? next(e) : next({ ...e, context: [...(e.context ?? []), describeUnreadState(describeHookError(next.error))] }))

  // why: registration order nests hooks, so the guard precedes every tool hook, which answers without next; its .catch also answers a call re-entered beneath the hook's own $ calls (next.called false): the check never ran on it, so it is denied; a timed-out check is retried once inside the grace before it denies (core/check-retry), but for the core's own tools; a failure that is not a timeout denies at once. The engine runs the core's hooks on this event as one, so this .catch answers for every tool hook below too, whose own .catch runs only if this one answers nothing.
  on('tool.call', ($, e, next) => measureGuard<typeof e, Awaited<ReturnType<typeof next>>>('tool.call', proceed => markThenGuard(e, () => handleToolCall(createEnginePort($, `tool ${e.tool}`), e, proceed)))(e, next))
    .catch(($, e, next) => guardCatch<typeof e, Awaited<ReturnType<typeof next>>>({ guard: 'tool.call', label: 'pre-call', check: proceed => markThenGuard(e, () => handleToolCall(createEnginePort($, `tool ${e.tool}`), e, proceed)),
      deny: reason => ({ deny: reason }), sleep: (delayMs, signal) => $.clock.sleep(delayMs, { signal }),
      onTimeout: timeout => { reportGuardTimeout(createEnginePort($, 'guard timeout'), timeout) },
      isAnsweredBeneath: isAnsweredByCore,
      // why: on doubt only a call that may move a ref, write the tracker or the default branch, or that is a mod tool not classed read is refused; a tool of the core's own is refused before this is asked.
      passesOnDoubt: event => classifyDoubt(event.tool, { ...event }, 'other', name => toolClasses.get(name) === 'read') === 'pass',
      onDoubtPass: event => { noteToolCall(event); reportDoubt(createEnginePort($, 'guard timeout'), 'tool.call', event.tool, true) },
      onDoubtRefuse: event => { reportDoubt(createEnginePort($, 'guard timeout'), 'tool.call', event.tool, false) },
      // why: a mod tool's hook beneath answers it, and once that hook overran a replay reaches core, which says no hook answered.
      answerDropped: async (event, error) => event.tool.startsWith(modToolPrefix)
        ? { result: markForAgent(stopDroppedCall(event.tool.slice(modToolPrefix.length), await $.session.id(), callRef(event), error)), isError: true } : undefined })(e, next))

  on('command.run', { command: 'flow' }, ($, e) => handleFlowCommand(createEnginePort($, `/flow ${e.args.trim().split(/\s+/)[0] ?? ''}`.trim()), e))
    .catch((_$, e, next) => ({ ...(isDisplayOnlyFlow(e.args) ? { isTextDisplayOnly: true as const } : {}),
      text: describeUnknown(`/flow ${e.args.trim().split(/\s+/)[0] ?? ''}`.trim(), describeHookError(next.error), '/flow status', next.error.kind === 'timeout') }))
  setHandoffThreshold(options.handoffTokens)
  setVerifySlots(options.verifySlots)

  // why: a call from another plugin, its timers included, is answered here on its own `$`; the core itself calls none of these ops. Each hook's .catch answers the op's unknown kind, since a hook that throws or overruns is otherwise skipped and the base answers, whose text would not name the real cause.
  on('workingAgreement.flow', async ($, e) => ({ value: await readFlow(createEnginePort($, 'noun flow'), e) }))
    .catch((_$, e, next) => ({ value: unknownAnswers.flow(e, describeHookError(next.error)) }))
  on('workingAgreement.verifyRun', async ($, e) => ({ value: await readRun(createEnginePort($, 'noun verifyRun'), e.runId) }))
    .catch((_$, _e, next) => ({ value: unknownAnswers.verifyRun(describeHookError(next.error)) }))
  on('workingAgreement.verifyTree', async ($, e) => ({ value: await readTreeVerdict(createEnginePort($, 'noun verifyTree'), e) }))
    .catch((_$, _e, next) => ({ value: unknownAnswers.verifyTree(describeHookError(next.error)) }))
  on('workingAgreement.enqueueRun', async ($, e) => ({ value: await enqueueRun(createEnginePort($, 'noun enqueueRun'), e) }))
    .catch((_$, _e, next) => ({ value: unknownAnswers.enqueueRun(describeHookError(next.error)) }))
  on('workingAgreement.step', async ($, e) => ({ value: await applyUserStep(createEnginePort($, 'noun step'), e) }))
    .catch((_$, _e, next) => ({ value: unknownAnswers.step(describeHookError(next.error)) }))
  on('workingAgreement.writeIssue', async ($, e) => ({ value: await writeThroughIssueTool(createEnginePort($, 'noun writeIssue'), e) }))
    .catch((_$, _e, next) => ({ value: unknownAnswers.writeIssue(describeHookError(next.error)) }))
  on('workingAgreement.release', async ($, e) => ({ value: await releaseUnit(createEnginePort($, 'noun release'), e)
    .catch((error: unknown) => ({ kind: 'failed' as const, error: formatErrorLine(error) })) }))
    .catch((_$, _e, next) => ({ value: unknownAnswers.release(describeHookError(next.error)) }))
  on('workingAgreement.allowRemoteCommands', async $ => ({ value: await readRemoteCommands(createEnginePort($, 'noun allowRemoteCommands')) }))
    .catch(() => ({ value: unknownAnswers.allowRemoteCommands() }))

  on('session.end', async ($, e, next) => {
    await settleToolRuns(createEnginePort($, 'session end'), next.budget.remainingMs - sessionEndMarginMs, next.signal)
    return next(e)
  })

  on('classic.SessionStart', ($, e, next) => handleClassicSessionStart(createEnginePort($, 'session start'), e, next))

  on('classic.FileChanged', ($, e, next) => handleFileChanged(createEnginePort($, 'ref change'), e, next))

  on('classic.WorktreeCreate', ($, e, next) => handleWorktreeCreate(createEnginePort($, 'worktree create'), e, next))

  on('classic.WorktreeRemove', ($, e, next) => handleWorktreeRemove(createEnginePort($, 'worktree remove'), e, next))

  // why: fails open: a hook past its budget is answered with the skill's own text, unchanged; a chain already called is passed through.
  on('skill.prompt', ($, e, next) => handleSkillPrompt(createEnginePort($, `skill ${e.skill}`), e, next))
    .catch((_$, e, next) => next.called ? { text: e.text } : next(e))

  // why: the engine names an API error's kind only here, which the handoff needs to tell a transient error from a lasting one.
  on('classic.StopFailure', ($, e, next) => handleStopFailure(createEnginePort($, 'stop failure'), e, next))

  // why: this hook answers without next; the guard wraps it, and the boundary answers in front of it here too.
  on('tool.call', { tool: declareTool }, async ($, e) => {
    const port = createEnginePort($, 'declare_flow')
    const inactive = await answerBoundary(port, 'declare_flow')
    return inactive ? { result: markForAgent(inactive), isError: true } : handleDeclareFlowCall(port, e)
  }).catch((_$, _e, next) => unknownToolAnswer('declare_flow', next.error, '/flow status'))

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

  on('tool.call', { tool: `${modToolPrefix}milestone` }, async ($, e) => {
    const input = readMilestoneInput({ ...e })
    return answerTool('milestone', input.isOk ? await writeMilestone(createEnginePort($, 'milestone'), input.value) : input)
  }).catch((_$, _e, next) => failedToolAnswer('milestone could not run, so nothing is confirmed written', next.error))

  for (const tool of issueTools) {
    on('tool.call', { tool: `${modToolPrefix}${tool}` }, ($, e) => handleIssueCall(createEnginePort($, tool), tool, e))
      .catch((_$, _e, next) => failedToolAnswer(`${tool} could not run, so nothing is confirmed written`, next.error))
  }

  on('config.set', { key: allowRemoteCommandsKey }, (_$, e, next) => {
    const refusal = refuseRemoteSettingChange(e.origin)
    return refusal ? { deny: refusal } : next(e)
  }).catch((_$, e, next) => next.called ? next(e) : { deny: `${allowRemoteCommandsKey} could not be checked: ${describeHookError(next.error)}` })

  on('config.set', { key: verifySlotsKey }, (_$, e, next) => {
    const refusal = refuseVerifySlots(e.value)
    return refusal ? { deny: refusal } : next(e)
  }).catch((_$, e, next) => next.called ? next(e) : { deny: `${verifySlotsKey} could not be checked: ${describeHookError(next.error)}` })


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
