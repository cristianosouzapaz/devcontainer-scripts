import type { Args, EventResult, Frozen } from 'claude-code'

import { bestEffort, logFailure } from '../core/best-effort'
import { judgeToolCall } from '../core/call-judgement'
import { judgePonytail } from '../core/ponytail-gate'
import { denyClosedListArgv, denyClosedListCommand, judgeEarlyBash } from '../core/command-judge'
import { markBashRan } from '../core/default-branch-watch'
import type { EnginePort } from '../core/engine-port'
import { createFeaturePort } from '../core/feature-port'
import { logEvent } from '../core/flow-log'
import { isJudgedTool } from '../core/judged-tools'
import { refreshView, reread, rereadAtCallStart } from '../core/pane-view'
import { readSession, updateSession } from '../core/session-records'
import { judgeInert } from '../core/record-paths'
import { answerBoundary } from '../core/boundary'
import { readLiveCopy } from '../core/live-copy'
import { sessionMemory, withRecordLock } from '../core/session-memory'
import { forgetCandidates } from '../core/unit-github'
import { flowDefinitions } from '../domain/flow-definitions'
import { describeDeclareFirst, isUserStepSkill, judgeSkillCall } from '../domain/step-guards'
import { isDecisionProse } from '../domain/decision-prose'
import { judgeUserStepSkill } from '../core/user-step-guard'
import { judgeMailboxWrite } from '../domain/bash-guards-records'
import { describeNotLive, markForAgent, modToolPrefix } from '../domain/messages'
import { noteToolCall } from '../core/turn-state'
import { recordHandoffDocument } from '../features/handoff'
import { toStringOrEmpty } from '../lib/json'
import { fail, formatError } from '../lib/result'

/** The chain beneath the guard, which runs the tool: the hook's `next`, or a guard retry's stand-in for it. */
type ToolChain = (event: Frozen<Args<'tool.call'>>) => Promise<EventResult<'tool.call'>>

// why: `gh` counts only as a command word, at the start or after a separator, a subshell or a substitution, so a word merely ending in gh does not match.
const ghCommand = /(^|[\s;&|(`])gh\s/

const agentWorktreeNote = 'a subagent with isolation: worktree does not see the unit\'s uncommitted changes (a kit worktree, or one with worktree.baseRef: "head", holds only the committed HEAD); bring its changes back as an uncommitted patch (git -C <wt> diff --binary | git apply), never as a commit; with agent teams on, pass isolation on the Agent call itself, even for a subagent with a name.'

/**
 * Checks a tool call, runs it, and records what it did for the unit.
 *
 * @param port - The engine calls.
 * @param event - The tool call.
 * @param next - The rest of the chain, which runs the tool.
 * @returns The tool's result, or a deny.
 */
export async function handleToolCall(port: EnginePort, event: Frozen<Args<'tool.call'>>, next: ToolChain): Promise<EventResult<'tool.call'>> {
  // why: noted before any read, so a call that later passes on doubt still makes its turn's Stop hold a stale Verify.
  noteToolCall(event)
  // why: this guard nests outside every mod tool's own hook, so the boundary answers in front of them here, before any gate reads a session.
  const inactive = event.tool.startsWith(modToolPrefix) ? await answerBoundary(port, event.tool.slice(modToolPrefix.length)) : undefined
  if (inactive) return { result: markForAgent(inactive), isError: true }
  // why: marked before any I/O, so a Bash call that later passes on doubt still makes its turn's default-branch change count.
  if (event.tool === 'Bash') markBashRan()
  try {
    return await handleGatedCall(port, event, next)
  } finally {
    rereadAfterCall(port, event)
  }
}

/**
 * Tells whether a hook of the core answers a call beneath its guard, as it does every tool of its own.
 * @param event - The call.
 * @returns Whether one does.
 */
export const isAnsweredByCore = (event: Frozen<Args<'tool.call'>>): boolean => event.tool.startsWith(modToolPrefix)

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
 * Enforces flow prerequisites before dispatch and records successful handoff writes.
 * @param port - The engine calls.
 * @param event - The tool call being gated.
 * @param next - The remaining tool dispatch chain.
 * @returns The refusal or dispatched tool result.
 */
async function handleGatedCall(port: EnginePort, event: Frozen<Args<'tool.call'>>, next: ToolChain): Promise<EventResult<'tool.call'>> {
  // why: the run tool runs its argv as the user's shell would, so the closed list judges it as it judges Bash.
  const callArgs: Readonly<Record<string, unknown>> = event
  const runArgv = event.tool === `${modToolPrefix}run` && Array.isArray(callArgs.argv) ? callArgs.argv.map(String) : undefined
  const runDeny = runArgv ? await denyClosedListArgv(port, runArgv) : undefined
  if (runDeny) return { deny: runDeny }
  if (event.tool.startsWith(modToolPrefix)) return next(event)
  const args: Record<string, unknown> = { ...event }
  if (event.tool === 'Skill') {
    const name = toStringOrEmpty(args.skill).split(':').pop() ?? ''
    const steps = Object.values(flowDefinitions.flows).flatMap(flow => flow.steps.filter(step => !step.isFreeWithoutFlow).map(step => step.skill))
    // why: outside every repository the user may run any skill with no ceremony, so an inert session's flow step needs no flow.
    if (steps.includes(name) && !(await readSession(port)).flow && (await judgeInert(port)).kind !== 'inert') {
      // why: a user step's skill is the user's to type even with no flow.
      if (isUserStepSkill(name)) return { deny: markForAgent(judgeSkillCall(name, event.agentId, [], []) ?? '') }
      if (!event.agentId) return { deny: markForAgent(describeDeclareFirst(name)) }
    }
    // why: a user step's skill is the user's to start; a failed check throws to the guard's doubt, which refuses it.
    const refusal = isUserStepSkill(name) ? await judgeUserStepSkill(port, name, event.agentId) : undefined
    return refusal ? { deny: markForAgent(refusal) } : next(event)
  }
  const mailboxDeny = isJudgedTool(event.tool) ? judgeMailboxWrite(toStringOrEmpty(args.file_path ?? args.notebook_path)) : undefined
  const earlyDeny = event.tool === 'Bash' ? await judgeEarlyBash(port, toStringOrEmpty(args.command)) : mailboxDeny === undefined ? undefined : { deny: mailboxDeny, isWriteGuard: true }
  if (earlyDeny) return { deny: earlyDeny.isWriteGuard ? await guardCopy(port, earlyDeny.deny) : earlyDeny.deny }
  // why: commits, pushes and ref rewrites are the user's in every session, so the closed list is judged before the call, not detected after it.
  const closedListDeny = event.tool === 'Bash' ? await denyClosedListCommand(port, toStringOrEmpty(args.command)) : undefined
  if (closedListDeny) return { deny: await guardCopy(port, closedListDeny) }
  // why: a Bash command may change the tree, so the view is recomputed before it runs, from the tree as it stands, unless a read is in flight.
  if (event.tool === 'Bash') await bestEffort(port, 'call start reread', () => rereadAtCallStart(port), undefined)
  if (!isJudgedTool(event.tool)) return event.tool === 'Agent' ? appendAgentWorktreeNote(args, await next(event)) : next(event)
  const placed = await judgeToolCall(port, args)
  // why: the branch rule judges first, so a default-branch write gets its refusal; the ponytail rule then gates a repository write in a declared flow, except decision prose, judged by its resolved target.
  const isGated = placed.decision === 'allow' && placed.isRepositoryWrite && !isDecisionProse(placed.path ?? '')
  const verdict = isGated && (await readSession(port)).flow ? await judgePonytail(port, event) : placed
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
 * Words a write guard's deny on a copy that is not live as that copy's refusal, which names the marker's state; the guards run in every
 * session, an inert one included, so the marker is read here and not at the boundary an inert session skips.
 * @param port - The engine calls.
 * @param deny - The guard's deny.
 * @returns The not-live refusal, or the guard's own deny on a live copy.
 */
async function guardCopy(port: EnginePort, deny: string): Promise<string> {
  const live = await readLiveCopy(port)
  return live.kind === 'live' ? deny : markForAgent(describeNotLive(live.state, 'this command, which a write guard judges,'))
}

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
