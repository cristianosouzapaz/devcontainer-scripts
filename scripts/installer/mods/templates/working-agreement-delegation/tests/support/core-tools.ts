import type { Args, EventResult, Frozen, On } from 'claude-code'
import { answerBoundary } from '../../.claude-plugin/types/working-agreement/hooks/core/boundary'
import { callRef } from '../../.claude-plugin/types/working-agreement/hooks/core/command-calls'
import { readMilestoneInput, writeMilestone } from '../../.claude-plugin/types/working-agreement/hooks/core/milestone-write'
import { withStoppableDispatch } from '../../.claude-plugin/types/working-agreement/hooks/core/tool-run'
import { callKey } from '../../.claude-plugin/types/working-agreement/hooks/core/tool-run-pure'
import { issueTools } from '../../.claude-plugin/types/working-agreement/hooks/domain/issue-fields'
import { answerTool, markForAgent } from '../../.claude-plugin/types/working-agreement/hooks/domain/messages'
import { handleDeclareFlowCall } from '../../.claude-plugin/types/working-agreement/hooks/handlers/declare-flow'
import { handleFlowCommand } from '../../.claude-plugin/types/working-agreement/hooks/handlers/flow-command'
import { handleIssueCall } from '../../.claude-plugin/types/working-agreement/hooks/handlers/issues'
import { handleRun } from '../../.claude-plugin/types/working-agreement/hooks/handlers/run'
import { handleVerify } from '../../.claude-plugin/types/working-agreement/hooks/handlers/verify'
import type { EnginePort } from '../../hooks/core/engine-port'
import { coreToolPrefix } from '../../hooks/domain/plugin'

/** One of the core's tools, as the core answers its call. */
type CoreTool = (port: EnginePort, event: Frozen<Args<'tool.call'>>, signal: AbortSignal) => Promise<EventResult<'tool.call'>>

/** The core's tools but the issue tools, each run by the core's own handler. */
const coreTools: Readonly<Record<string, CoreTool>> = {
  declare_flow: (port, event) => handleDeclareFlowCall(port, event),
  verify: (port, event, signal) => withStoppableDispatch(callKey(event), signal, stop => handleVerify(port, stop, callRef(event))),
  run: (port, event, signal) => withStoppableDispatch(callKey(event), signal, stop => handleRun(port, { argv: ({ ...event } as Record<string, unknown>).argv }, stop, callRef(event))),
  milestone: async (port, event) => {
    const input = readMilestoneInput({ ...event })
    return answerTool('milestone', input.isOk ? await writeMilestone(port, input.value) : input)
  },
  ...Object.fromEntries(issueTools.map((tool): [string, CoreTool] => [tool, (port, event) => handleIssueCall(port, tool, event)])),
}

/**
 * Puts the core's tools and its `/flow` beneath the layer, answered by the core's own handlers, behind its boundary but without its other
 * guards, which have their rows in the core's own suite. Called before the world is built, whose own hooks on these events end the chain.
 * @param on - The test's hook registrar.
 * @param buildPort - Builds a core port of the world, for each call.
 */
export function installCoreTools(on: On, buildPort: () => EnginePort): void {
  for (const [tool, answer] of Object.entries(coreTools)) {
    on('tool.call', { tool: `${coreToolPrefix}${tool}` }, async (_$, e, next) => {
      const held = await answerBoundary(buildPort(), tool)
      return held === undefined ? answer(buildPort(), e, next.signal) : { result: markForAgent(held), isError: true }
    })
  }
  on('command.run', { command: 'flow' }, (_$, e) => handleFlowCommand(buildPort(), e))
}
