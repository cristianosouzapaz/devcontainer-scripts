import type { Register } from 'claude-code'

import { commitCheck } from './core/delegated-commits'
import { logLayerDoubt, logLayerGuardTimeout } from './core/delegation-log'
import { guardCatch, measureGuard } from './core/delegation-memory'
import { sendTyped } from './core/mail-send'
import { mergeParent } from './core/parent-merge'
import { setAutoHandoff, setContinueAtUsageLimit, setSpawnLimit } from './core/spawn-config'
import { callKey, runStoppable } from './core/tool-run-pure'
import { coreToolRules } from './delegation-catalog'
import { unitTools } from './domain/coordinator'
import { issueTools } from './domain/issue-fields'
import { answerSettledTool, answerTool, describeHookError, failedToolAnswer, markForAgent, unknownToolAnswer } from './domain/messages'
import { corePane, coreToolPrefix, toolPrefix } from './domain/plugin'
import { callCore, createEnginePort } from './engine-adapter'
import { handleAgentSpawn, handleMergeChildCall, handlePlanCall, handleToolCheck, mergeChildCheck } from './handlers/coordinator'
import { answerLayerDropped, answerLayerVerifyFailure, describeLayerFlow, dispatches, guardLayerCall, handleCommitCall, handleLayerPostToolUse, handleLayerPrompt, handleLayerTurnComplete, handleLayerTurnStart, handlePermissionDialog, isAnsweredByLayer, passesOnDoubt, stamped, wrapVerify } from './handlers/delegation'
import { answerFailedLayerFlow, handleLayerFlowCommand } from './handlers/delegation-flow'
import { answerFailedIssueCall, handleLayerIssueCall } from './handlers/delegation-issues'
import { appendUnitLines, handleLayerPromptSubmit, unreadDelegationLine } from './handlers/delegation-prompt'
import { handleClearedStart, handleDelegationStart } from './handlers/delegation-session'
import { handleLayerStop, handleMailboxStart } from './handlers/mail'
import { handleUnitCall, unitCheck } from './handlers/units'
import { settle } from './lib/result'
import { drawSection } from './ui/section'

// why: a reload with no session start reaches the layer first through one of these hooks, so each stamps the session's host record once a load.
const enterPrompt = stamped(handleLayerPrompt)
const guard = stamped(guardLayerCall)
const postToolUse = stamped(handleLayerPostToolUse)
const runFlow = stamped(handleLayerFlowCommand)
const stop = stamped(handleLayerStop)
const submitPrompt = stamped(handleLayerPromptSubmit)
const turnComplete = stamped(handleLayerTurnComplete)
const turnStart = stamped(handleLayerTurnStart)

/**
 * Registers the delegation layer around the core it depends on: the engine nests a dependent plugin outside its dependency, so each `next`
 * runs the core's hook on the same event, and the layer's own tools answer without it.
 *
 * @param on - Adds a hook for an engine event.
 * @param options - The user's plugin configuration.
 */
export const register: Register = (on, options): void => {
  setAutoHandoff(options.autoHandoff)
  setSpawnLimit(options.spawnLimit)
  setContinueAtUsageLimit(options.continueAtUsageLimit)

  on('session.start', ($, e, next) => handleDelegationStart(createEnginePort($, 'session start'), e, next))
  on('turn.start', ($, e, next) => turnStart(createEnginePort($, 'turn start'), e, next))
  on('turn.complete', ($, e, next) => turnComplete(createEnginePort($, 'turn end'), e, next))

  // why: a failed hook on a classic event leaves the core's answer standing, as the engine does by itself; the .catch says so because the checks refuse a gating hook of the layer with none.
  on('classic.Stop', ($, e, next) => stop(createEnginePort($, 'stop'), e, next, next.signal)).catch((_$, e, next) => next(e))
  on('classic.PostToolUse', ($, e, next) => postToolUse(createEnginePort($, 'post tool use'), e, next)).catch((_$, e, next) => next(e))
  on('classic.Notification', ($, e, next) => handlePermissionDialog(createEnginePort($, 'notification'), e, next)).catch((_$, e, next) => next(e))
  // why: the mailboxes open at every session start but /clear, whose hook below opens them, so a unit's first send finds its own.
  for (const source of ['startup', 'resume', 'fork', 'compact'] as const) {
    on('classic.SessionStart', { source }, ($, e, next) => handleMailboxStart(createEnginePort($, 'session start'), e, next)).catch((_$, e, next) => next(e))
  }
  on('classic.SessionStart', { source: 'clear' }, ($, e, next) => handleClearedStart(createEnginePort($, 'session start'), e, next)).catch((_$, e, next) => next(e))
  // why: the classic event, unlike prompt.submit, fires for the core's own prompts too, so the mail rides on it.
  on('classic.UserPromptSubmit', ($, e, next) => enterPrompt(createEnginePort($, 'mail'), e, next)).catch((_$, e, next) => next(e))
  // why: the read-only side fails open: a failed read submits the prompt with a line that says so; a chain already called is passed through.
  on('prompt.submit', ($, e, next) => submitPrompt(createEnginePort($, 'prompt'), e, next))
    .catch((_$, e, next) => next.called ? next(e) : next({ ...e, context: [...(e.context ?? []), unreadDelegationLine(describeHookError(next.error))] }))
  // why: the core's handoff arguments carry the user's path; a delegated unit's own lines follow them into the handoff document.
  on('skill.prompt', { skill: 'handoff' }, async ($, e, next) => next({ ...e, text: await appendUnitLines(createEnginePort($, 'skill handoff'), e.text) }))
    .catch((_$, e, next) => next(e))

  // why: registration order nests hooks, so the guard precedes every tool hook of the layer, which answers without next. Its .catch also answers a call re-entered beneath the hook's own $ calls (next.called false): the check never ran on it, so it is denied; a timed-out check is retried once inside the grace before it denies, but for a tool a hook of the layer answers; a failure that is not a timeout denies at once. The engine runs the layer's hooks on this event as one, so this .catch answers for every tool hook below too, whose own .catch runs only if this one answers nothing.
  on('tool.call', ($, e, next) => measureGuard<typeof e, Awaited<ReturnType<typeof next>>>('tool.call', proceed => guard(createEnginePort($, `tool ${e.tool}`), e, proceed))(e, next))
    .catch(($, e, next) => guardCatch<typeof e, Awaited<ReturnType<typeof next>>>({ guard: 'tool.call', label: 'pre-call', check: proceed => guard(createEnginePort($, `tool ${e.tool}`), e, proceed),
      deny: reason => ({ deny: reason }), sleep: (delayMs, signal) => $.clock.sleep(delayMs, { signal }),
      onTimeout: timeout => { logLayerGuardTimeout(createEnginePort($, 'guard timeout'), timeout) },
      isAnsweredBeneath: isAnsweredByLayer,
      // why: on doubt a call that may move a ref, write the tracker or the default branch, act on another session, or that is a tool of either plugin not classed read is refused; a tool a hook of the layer answers is refused before this is asked.
      passesOnDoubt,
      onDoubtPass: event => { logLayerDoubt(createEnginePort($, 'guard timeout'), event.tool, true) },
      onDoubtRefuse: event => { logLayerDoubt(createEnginePort($, 'guard timeout'), event.tool, false) },
      // why: a layer tool's hook beneath answers it, and once that hook overran a replay reaches the engine, which says no hook answered; a replay of an issue tool or of verify reaches the core's tool, which would write again or run unchecked; any other call gets what the core answered.
      answerDropped: async (event, error) => {
        const issueTool = issueTools.find(tool => event.tool === `${coreToolPrefix}${tool}`)
        if (issueTool) return answerFailedIssueCall(issueTool, event, next, () => next(event))
        if (event.tool === `${coreToolPrefix}verify`) return answerLayerVerifyFailure(event, error, () => next(event))
        const text = answerLayerDropped(event, error)
        return text === undefined ? undefined : { result: markForAgent(text), isError: true }
      } })(e, next))

  on('command.run', { command: 'flow' }, ($, e, next) => runFlow(createEnginePort($, `/flow ${e.args.trim().split(/\s+/)[0] ?? ''}`.trim()), e, next))
    .catch((_$, e, next) => answerFailedLayerFlow(e, next))

  // why: the core describes only its own subcommands and what its own tools do; the layer's follow.
  on('command.describe', { command: 'flow' }, (_$, e, next) => next(describeLayerFlow(e)))
  for (const [tool, rule] of Object.entries(coreToolRules)) {
    on('tool.describe', { tool: `${coreToolPrefix}${tool}` }, (_$, e, next) => next({ ...e, description: `${e.description} ${rule}` }))
  }

  on('tool.call', { tool: `${toolPrefix}merge_child` }, ($, e, next) =>
    runStoppable(dispatches.stoppable, callKey(e), next.signal, signal => handleMergeChildCall(createEnginePort($, 'merge child'), e, signal)))
    .catch((_$, _e, next) => unknownToolAnswer('merge_child', next.error, mergeChildCheck))
  on('tool.call', { tool: `${toolPrefix}commit` }, ($, e) => handleCommitCall(createEnginePort($, 'commit'), e))
    .catch((_$, _e, next) => unknownToolAnswer('commit', next.error, commitCheck))
  on('tool.call', { tool: `${coreToolPrefix}verify` }, ($, e, next) => wrapVerify(createEnginePort($, 'verify'), e, () => next(e)))
    .catch((_$, e, next) => answerLayerVerifyFailure(e, next.error, () => next(e)))
  // why: a write made before the guard passed the call on would leave the guard's .catch unable to tell that it may have landed, so the layer's issue writes run in hooks of their own beneath it.
  for (const tool of issueTools) {
    on('tool.call', { tool: `${coreToolPrefix}${tool}` }, ($, e, next) => handleLayerIssueCall(createEnginePort($, tool), tool, e, () => next(e)))
      .catch((_$, e, next) => answerFailedIssueCall(tool, e, next, () => next(e)))
  }
  on('tool.call', { tool: `${toolPrefix}merge_parent` }, async $ => answerSettledTool('merge_parent', await settle(mergeParent(createEnginePort($, 'merge parent'))), commitCheck))
    .catch((_$, _e, next) => unknownToolAnswer('merge_parent', next.error, commitCheck))
  on('tool.call', { tool: `${toolPrefix}send` }, async ($, e) => answerTool('send', await sendTyped(createEnginePort($, 'send'), { ...e } as Record<string, unknown>)))
    .catch((_$, _e, next) => failedToolAnswer('send failed, so the message may not have been sent', next.error))
  on('tool.call', { tool: `${toolPrefix}plan` }, $ => handlePlanCall(createEnginePort($, 'plan'), () => callCore(() => $.workingAgreement.beat())))
    .catch((_$, _e, next) => failedToolAnswer('plan could not run', next.error))
  for (const tool of unitTools) {
    on('tool.call', { tool: `${toolPrefix}${tool}` }, ($, e) => handleUnitCall(createEnginePort($, tool), tool, e))
      .catch((_$, _e, next) => unknownToolAnswer(tool, next.error, unitCheck))
  }

  // why: a coordinator's role must hold in every loop, so a check that cannot read the role denies.
  on('tool.check', ($, e, next) => measureGuard<typeof e, Awaited<ReturnType<typeof next>>>('tool.check', proceed => handleToolCheck(createEnginePort($, `check ${e.tool}`), e, proceed))(e, next))
    .catch(($, e, next) => guardCatch<typeof e, Awaited<ReturnType<typeof next>>>({ guard: 'tool.check', check: proceed => handleToolCheck(createEnginePort($, `check ${e.tool}`), e, proceed),
      deny: reason => ({ decision: 'deny' as const, reason }), sleep: (delayMs, signal) => $.clock.sleep(delayMs, { signal }),
      onTimeout: timeout => { logLayerGuardTimeout(createEnginePort($, 'guard timeout'), timeout) } })(e, next))
  on('agent.spawn', ($, e, next) => measureGuard<typeof e, Awaited<ReturnType<typeof next>>>('agent.spawn', proceed => handleAgentSpawn(createEnginePort($, 'agent spawn'), e, proceed))(e, next))
    .catch(($, e, next) => guardCatch<typeof e, Awaited<ReturnType<typeof next>>>({ guard: 'agent.spawn', check: proceed => handleAgentSpawn(createEnginePort($, 'agent spawn'), e, proceed),
      deny: reason => ({ deny: reason }), sleep: (delayMs, signal) => $.clock.sleep(delayMs, { signal }),
      onTimeout: timeout => { logLayerGuardTimeout(createEnginePort($, 'guard timeout'), timeout) } })(e, next))

  // why: a matcher that names no plugin hears its own plugin's panes alone, and the pane drawn on is the core's; a failed drawing leaves the core's own.
  on('ui.render', { component: 'Pane', requestId: corePane, plugin: '*' }, async ($, e, next) => {
    const rows = await createEnginePort($, 'pane').readSection()
    return rows ? drawSection($.ui.resolve(e), rows, e.props, scroll => next({ ...e, props: { ...e.props, scroll } })) : next(e)
  }).catch((_$, e, next) => next(e))
}
