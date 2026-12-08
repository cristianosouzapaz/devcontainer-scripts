import type { Args, EventResult, Frozen } from 'claude-code'

import { denyUnapprovedCommit } from '../core/approval-gate'
import { bestEffort, logFailure } from '../core/best-effort'
import { denyCancelledCall } from '../core/cancel-gate'
import { judgeToolCall } from '../core/call-judgement'
import { denyClosedListArgv, denyClosedListCommand, runsGitCommit } from '../core/command-judge'
import { markBashRan } from '../core/default-branch-watch'
import { denyDelegatedCommand } from '../core/delegated-commits'
import type { EnginePort } from '../core/engine-port'
import { createFeaturePort } from '../core/feature-port'
import { logEvent } from '../core/flow-log'
import { isJudgedTool } from '../core/judged-tools'
import { isRegisteredNudge } from '../core/nudge'
import { refreshView, reread, rereadAtCallStart } from '../core/pane-view'
import { noteWorked } from '../core/turn-evidence'
import { readSession, updateSession } from '../core/session-records'
import { sessionMemory, withRecordLock } from '../core/session-memory'
import { isInsideHerdr, spawnGuide } from '../core/herdr-worktrees'
import { forgetCandidates } from '../core/unit-github'
import { flowDefinitions } from '../domain/flow-definitions'
import { isUserStepSkill } from '../domain/step-guards'
import { judgeUserStepSkill } from '../core/user-step-guard'
import { judgeMailboxWrite, judgeRecordsBash } from '../domain/bash-guards-records'
import { judgeApprovalBash, judgeHeredocBash, judgeReservedFlowBash } from '../domain/bash-guards-flow'
import { judgeIssueBash } from '../domain/bash-guards-github'
import { markForAgent, modToolPrefix } from '../domain/messages'
import { recordHandoffDocument } from '../features/handoff'
import { toStringOrEmpty } from '../lib/json'
import { fail, formatError } from '../lib/result'
import { denyCoordinatorCall } from './coordinator'

/** The chain beneath the guard, which runs the tool: the hook's `next`, or a guard retry's stand-in for it. */
type ToolChain = (event: Frozen<Args<'tool.call'>>) => Promise<EventResult<'tool.call'>>

// why: `gh` counts only as a command word, at the start or after a separator, a subshell or a substitution, so a word merely ending in gh does not match.
const ghCommand = /(^|[\s;&|(`])gh\s/

const agentWorktreeNote = 'a subagent with isolation: worktree does not see the unit\'s uncommitted changes (inside herdr, or with worktree.baseRef: "head", it sees only the committed HEAD); bring its changes back as an uncommitted patch (git -C <wt> diff --binary | git apply), never as a commit; with agent teams on, pass isolation on the Agent call itself, even for a subagent with a name.'

/**
 * Checks a tool call, runs it, and records what it did for the unit.
 *
 * @param port - The engine calls.
 * @param event - The tool call.
 * @param next - The rest of the chain, which runs the tool.
 * @returns The tool's result, or a deny.
 */
export async function handleToolCall(port: EnginePort, event: Frozen<Args<'tool.call'>>, next: ToolChain): Promise<EventResult<'tool.call'>> {
  // why: the mod's own nudge rides the sender's SendMessage tool path; it is no work of the turn, so it passes untouched and records nothing.
  if (isNudgeCall(event.tool, callArgsOf(event).message)) return next(event)
  // why: marked before any I/O, so a Bash call that later passes on doubt still makes its turn's default-branch change count.
  if (event.tool === 'Bash') markBashRan()
  // why: a model that works after an empty doorbell makes it a work turn, which its Stop holds like any other.
  if (!event.agentId) noteWorked()
  try {
    return await handleGatedCall(port, event, next)
  } finally {
    rereadAfterCall(port, event)
  }
}

/**
 * Tells whether a call may have changed the unit's issues: a Bash command that runs `gh`, or another server's MCP tool.
 * @param event - The finished call.
 * @returns Whether the issues need a fresh read.
 */
function mayChangeIssues(event: Frozen<Args<'tool.call'>>): boolean {
  if (event.tool === 'Bash') return ghCommand.test(event.command)
  return event.tool.startsWith('mcp__') && !event.tool.startsWith(modToolPrefix)
}

/**
 * Drops what a finished call may have made stale: the PR candidates after a Bash or MCP call, and the issues after one that may change them.
 * @param port - The engine calls.
 * @param event - The finished call, interrupted ones included.
 */
function rereadAfterCall(port: EnginePort, event: Frozen<Args<'tool.call'>>): void {
  // why: a Bash or MCP call can open or close a PR without moving a local ref, which would otherwise wait out the cache.
  if (event.tool === 'Bash' || event.tool.startsWith('mcp__')) forgetCandidates()
  // why: the skill or call that follows repaints from the stored issue info, which only a full read refreshes; it runs on a timer's dispatch so the call never waits, and yields nothing the call reads, so a failure is only logged.
  if (mayChangeIssues(event)) port.defer(() => { void reread(port, true).catch((error: unknown) => logFailure(port, 'issue reread', fail(formatError(error)))) })
}

/**
 * Tells whether a tool call is a nudge this load is sending now.
 * @param tool - The called tool.
 * @param message - Its message argument.
 * @returns Whether it is a SendMessage carrying a registered nudge text.
 */
const isNudgeCall = (tool: string, message: unknown): boolean => tool === 'SendMessage' && isRegisteredNudge(message)

/**
 * Enforces flow prerequisites before dispatch and records successful handoff writes.
 * @param port - The engine calls.
 * @param event - The tool call being gated.
 * @param next - The remaining tool dispatch chain.
 * @returns The refusal or dispatched tool result.
 */
async function handleGatedCall(port: EnginePort, event: Frozen<Args<'tool.call'>>, next: ToolChain): Promise<EventResult<'tool.call'>> {
  // why: the mod's own tools answer without next, so no permission check reaches them, and the coordinator guard must run first.
  const coordinatorDeny = await denyCoordinatorCall(port, event)
  if (coordinatorDeny) return { deny: coordinatorDeny }
  // why: a cancel gates every tool but send, the mod's own included, until the unit replies or the user lifts it.
  const cancelDeny = await denyCancelledCall(port, event.tool, event.agentId)
  if (cancelDeny) return { deny: cancelDeny }
  // why: the run tool runs its argv as the user's shell would, so the closed list judges it as it judges Bash.
  const callArgs: Readonly<Record<string, unknown>> = event
  const runArgv = event.tool === `${modToolPrefix}run` && Array.isArray(callArgs.argv) ? callArgs.argv.map(String) : undefined
  const runDeny = runArgv ? await denyClosedListArgv(port, runArgv) : undefined
  if (runDeny) return { deny: runDeny }
  if (event.tool.startsWith(modToolPrefix)) return next(event)
  const args: Record<string, unknown> = { ...event }
  if (event.tool === 'Skill') {
    const name = toStringOrEmpty(args.skill).split(':').pop() ?? ''
    const steps = Object.values(flowDefinitions.flows).flatMap(flow => flow.steps.map(step => step.skill))
    if (!event.agentId && steps.includes(name) && !(await readSession(port)).flow) {
      return { deny: markForAgent(`${name} is a flow step and no flow is declared — classify the work per AGENTS.md (read the issue if there is one), call declare_flow, then run ${name} again.`) }
    }
    // why: a user step's skill is the user's to start; a failed check throws to the guard's doubt, which refuses it.
    const refusal = isUserStepSkill(name) ? await judgeUserStepSkill(port, name, event.agentId) : undefined
    return refusal ? { deny: markForAgent(refusal) } : next(event)
  }
  // why: the Verify config approval and the user's /flow steps are the user's, from their own terminal, in every session: no agent command names the script or types a step.
  const approvalDeny = event.tool === 'Bash'
    ? judgeApprovalBash(toStringOrEmpty(args.command)) ?? judgeReservedFlowBash(toStringOrEmpty(args.command), (await port.readHerdrEnv()).socketPath)
    : undefined
  if (approvalDeny) return { deny: approvalDeny }
  // why: a heredoc that ends early runs the rest of its body as shell, in any session.
  const heredocDeny = event.tool === 'Bash' ? judgeHeredocBash(toStringOrEmpty(args.command)) : undefined
  if (heredocDeny) return { deny: heredocDeny }
  // why: every GitHub issue write goes through the issue tools, which check its fields; a raw one is refused before it runs.
  const issueDeny = event.tool === 'Bash' ? judgeIssueBash(toStringOrEmpty(args.command)) : undefined
  if (issueDeny) return { deny: issueDeny }
  // why: the records, the mailbox among them, are written only through the mod's own code; this guard is a best effort.
  const mailDeny = event.tool === 'Bash' ? judgeRecordsBash(toStringOrEmpty(args.command))
    : isJudgedTool(event.tool) ? judgeMailboxWrite(toStringOrEmpty(args.file_path ?? args.notebook_path)) : undefined
  if (mailDeny) return { deny: mailDeny }
  const delegatedDeny = event.tool === 'Bash' ? await denyDelegatedCommand(port, toStringOrEmpty(args.command)) : undefined
  if (delegatedDeny) return { deny: delegatedDeny }
  const unapprovedDeny = event.tool === 'Bash' && await runsGitCommit(port, toStringOrEmpty(args.command)) ? await denyUnapprovedCommit(port) : undefined
  if (unapprovedDeny) return { deny: unapprovedDeny }
  // why: commits, pushes and ref rewrites are the user's in every session, so the closed list is judged before the call, not detected after it.
  const closedListDeny = event.tool === 'Bash' ? await denyClosedListCommand(port, toStringOrEmpty(args.command)) : undefined
  if (closedListDeny) return { deny: closedListDeny }
  const herdrDeny = await denyOutsideHerdr(port, event.tool)
  if (herdrDeny) return { deny: herdrDeny }
  // why: a Bash command may change the tree, so the view is recomputed before it runs, from the tree as it stands, unless a read is in flight.
  if (event.tool === 'Bash') await bestEffort(port, 'call start reread', () => rereadAtCallStart(port), undefined)
  if (!isJudgedTool(event.tool)) return event.tool === 'Agent' ? appendAgentWorktreeNote(args, await next(event)) : next(event)
  const verdict = await judgeToolCall(port, args)
  if (verdict.decision === 'deny') {
    // why: the deny never waits for the lock: a hook past its budget fails, and its .catch denies without the verdict's reason.
    void bestEffort(port, 'blocked edit record', () => withRecordLock(async () => {
      const written = await updateSession(port, session => ({ ...session, blocked: { ...session.blocked, edits: session.blocked.edits + 1 } }))
      if (written) logEvent(port, written.session, 'deny', { tool: event.tool, reason: verdict.reason })
      await refreshView(port, { isQuiet: true })
    }), undefined)
    return { deny: verdict.reason }
  }
  const ran = await runWrite(port, () => next(event))
  if (ran.deny !== undefined) return ran
  await bestEffort(port, 'handoff document record', () => recordHandoffDocument(createFeaturePort(port), event.tool, toStringOrEmpty(args.file_path), ran.isError === true), undefined)
  return ran
}

/**
 * Reads a tool call's arguments, which the engine spreads onto the call.
 * @param event - The tool call.
 * @returns Its fields.
 */
const callArgsOf = (event: Frozen<Args<'tool.call'>>): Readonly<Record<string, unknown>> => event

/**
 * Runs a file write with the view already showing its tree as changed, then lets the real tree decide again, so a failed or no-op write goes back.
 * @param port - The engine calls.
 * @param write - The dispatched write.
 * @returns The write's result.
 */
async function runWrite(port: EnginePort, write: () => Promise<EventResult<'tool.call'>>): Promise<EventResult<'tool.call'>> {
  sessionMemory.pendingWrites += 1
  try {
    await bestEffort(port, 'call start reread', () => rereadAtCallStart(port), undefined)
    return await write()
  } finally {
    sessionMemory.pendingWrites -= 1
    // why: deferred so the next call starts without waiting on this read.
    port.defer(() => { void bestEffort(port, 'call end reread', () => reread(port, false), undefined) })
  }
}

/**
 * Refuses, inside herdr, the chat moving into a worktree herdr would not own.
 * @param port - The engine calls.
 * @param tool - The called tool.
 * @returns The deny reason, or undefined when the call may run.
 */
async function denyOutsideHerdr(port: EnginePort, tool: string): Promise<string | undefined> {
  if (tool !== 'EnterWorktree' || !await isInsideHerdr(port)) return undefined
  return markForAgent(`EnterWorktree is refused inside herdr: a parallel unit never runs in this chat — ${spawnGuide}.`)
}

/**
 * Adds worktree ownership guidance when an agent starts in an isolated checkout.
 * @param args - The agent call arguments.
 * @param result - The dispatched tool result.
 * @returns The result with guidance when a worktree was requested or created.
 */
function appendAgentWorktreeNote(args: Record<string, unknown>, result: EventResult<'tool.call'>): EventResult<'tool.call'> {
  if (result.deny !== undefined) return result
  const isTeammateStart = typeof result.result === 'object' && result.result !== null
    && 'status' in result.result && result.result.status === 'teammate_spawned'
  if (args.isolation !== 'worktree' && !(args.isolation === undefined && isTeammateStart)) return result
  return { ...result, context: [...(result.context ?? []), markForAgent(agentWorktreeNote)] }
}
