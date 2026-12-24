import type { Args, EventResult, Frozen } from 'claude-code'
import { releaseClaim } from '../core/produced'

import { describeInactive, judgeBoundary } from '../core/boundary'
import { declareFlow } from '../core/declaration'
import { isCorePort } from '../core/core-port'
import type { EnginePort } from '../core/engine-port'
import { createFeaturePort } from '../core/feature-port'
import { setUpLabels } from '../core/issue-write'
import { refreshView } from '../core/pane-view'
import { readSession } from '../core/session-records'
import { readTurn } from '../core/turn-state'
import { readCommonDir } from '../core/record-paths'
import { openProgressView } from '../core/progress-publish'
import { previewVerify } from '../core/verify'
import { withRecordLock } from '../core/session-memory'
import { coreFlowSubcommands, isAnswered } from '../domain/flow-subcommands'
import type { FlowSubcommands } from '../domain/flow-subcommands'
import { describeInactiveAnswer, describeNotLive, markForAgent } from '../domain/messages'
import { refuseOrigin, remoteNote } from '../domain/remote-commands'
import { runHandoffCommand } from '../features/handoff'
import { formatErrorLine } from '../lib/result'
import { describeReadFailure } from '../domain/read-direction'
import type { Result } from '../lib/result'
import { renderStatusText } from '../ui/status-text'
import { renderFlowStatus } from '../core/status'
import { runApproveStep, runFollowUpStep, runSkipStep, startStep } from '../core/user-steps'

/** What `/flow` answers: its text, and whether the mod marks the text display-only; the engine keeps it out of requests only between turns (known limit). */
interface FlowAnswer { text: string; isTextDisplayOnly?: true }

/** Runs one `/flow` subcommand of a hook's set once its origin was accepted, with what a delegated-step record adds after the command. */
type FlowRunner = (port: EnginePort, event: Frozen<Args<'command.run'>>, via: string) => Promise<string>

const noFlowMessage = 'No flow declared (talk). The agent declares one before writing; you can run /flow trivial or /flow follow-up #n.'

/**
 * Runs `/flow`: opens the pane, prints its status, or runs one of the core's subcommands only the user may issue; a subcommand the core
 * does not know is answered so, and that nothing ran.
 *
 * @param port - The engine calls.
 * @param event - The command run.
 * @returns The answer.
 */
export async function handleFlowCommand(port: EnginePort, event: Frozen<Args<'command.run'>>): Promise<EventResult<'command.run'>> {
  const [subcommand = ''] = event.args.trim().split(/\s+/)
  if (isAnswered(coreFlowSubcommands, subcommand)) return answerFlowCommand(port, event, coreFlowSubcommands, runSubcommand)
  return { text: `/flow ${subcommand} is not a subcommand the core knows: nothing ran.` }
}

/**
 * Answers a `/flow` subcommand of a hook's set: an inactive session's status shows only its inactive line, and every other subcommand
 * answers inactive and changes nothing. On a copy that is not live, a subcommand that may write is refused, naming the marker's state, and
 * the status leads with that line. A subcommand only the user may issue runs at the local terminal or, while the user allows it, through
 * Remote Control. The display-only subcommands and a mid-turn refusal answer for the person alone (honoured between turns only): neither
 * changes anything the model should read. An origin refusal is unmarked, like every refusal of a subcommand that may write: it may be
 * addressed to the agent that typed it.
 *
 * @param port - The engine calls.
 * @param event - The command run.
 * @param subcommands - The hook's set.
 * @param run - Runs one of its subcommands.
 * @returns The answer.
 */
async function answerFlowCommand(port: EnginePort, event: Frozen<Args<'command.run'>>, subcommands: FlowSubcommands, run: FlowRunner): Promise<FlowAnswer> {
  const answer = await answerFlow(port, event, subcommands, run)
  return typeof answer === 'string' ? markDisplayOnly(answer, isDisplayOnlyFlow(event.args, subcommands)) : answer
}

/**
 * Builds a `/flow` answer.
 * @param text - Its text.
 * @param isDisplayOnly - Whether the text is for the person alone.
 * @returns The answer.
 */
function markDisplayOnly(text: string, isDisplayOnly: boolean): FlowAnswer {
  return isDisplayOnly ? { text, isTextDisplayOnly: true } : { text }
}

/**
 * Runs `/flow` up to its text; a refusal comes already marked.
 * @param port - The engine calls.
 * @param event - The command run.
 * @param subcommands - The hook's set.
 * @param run - Runs one of its subcommands.
 * @returns The text the command answers, or a refusal's answer.
 */
async function answerFlow(port: EnginePort, event: Frozen<Args<'command.run'>>, subcommands: FlowSubcommands, run: FlowRunner): Promise<string | FlowAnswer> {
  const [subcommand = ''] = event.args.trim().split(/\s+/)
  const boundary = await judgeBoundary(port)
  if (boundary.kind === 'inactive') return subcommand === 'status' ? describeInactive(boundary.directory) : describeInactiveAnswer(`/flow ${event.args.trim()}`.trim())
  const isRead = subcommands.reads.includes(subcommand)
  if (boundary.kind === 'not-live' && !isRead) return markForAgent(describeNotLive(boundary.state, `/flow ${event.args.trim()}`))
  const lead = boundary.kind === 'not-live' && subcommand === 'status' ? `${describeNotLive(boundary.state, 'every write')}\n\n` : ''
  const isHumanOnly = subcommands.humanOnly.includes(subcommand)
  const refusal = isHumanOnly ? await refuseOrigin(subcommand, event.origin, () => port.readAllowRemoteCommands()) : null
  if (refusal) return { text: markForAgent(refusal) }
  const midTurn = await refuseMidTurn(port, event.args, subcommands)
  if (midTurn) return markDisplayOnly(midTurn, true)
  if (!isHumanOnly || event.origin.kind !== 'bridge') return `${lead}${await run(port, event, '')}`
  return `${lead}${await run(port, event, remoteNote)}${remoteNote}`
}

/**
 * Tells whether a `/flow` answer is for the person alone: the status-only subcommands, which change nothing the model should read.
 * @param args - The command's arguments.
 * @param subcommands - The hook's set.
 * @returns Whether its text is display-only.
 */
export function isDisplayOnlyFlow(args: string, subcommands: FlowSubcommands = coreFlowSubcommands): boolean {
  return subcommands.displayOnly.includes(args.trim())
}

/**
 * Refuses, mid-turn, a subcommand that changes this session's own flow, step or role: `/flow` runs at once, and the running turn's
 * guards judge against what it would change. A turn this load saw start decides alone; one it cannot rule out, as after a reload, is
 * ruled out only by the engine's `idle` status, and any other answer asks for a prompt, which starts a turn this load sees.
 * @param port - The engine calls.
 * @param args - The command's arguments.
 * @param subcommands - The hook's set.
 * @returns The refusal, or null when the subcommand may run.
 */
async function refuseMidTurn(port: EnginePort, args: string, subcommands: FlowSubcommands): Promise<string | null> {
  const [subcommand = '', next] = args.trim().split(/\s+/)
  const isOwnState = subcommands.ownState.includes(subcommand) && !(subcommand === 'approve' && next === 'verify') && !(subcommand === 'claim' && next !== 'release')
  const turn = readTurn()
  if (!isOwnState || turn === null) return null
  const name = `/flow ${subcommand}${subcommand === 'claim' || (subcommand === 'handoff' && next === 'cancel') ? ` ${next}` : ''}`
  const why = `${name} changes this session's own flow, step or role, which the running turn's guards judge`
  if (turn.isVouched) return `Refused: ${why}, and a turn is running. Run it again once the turn ends.`
  // read site: flow-command.refuseMidTurn
  const read = await (port.readSessionStatus?.() ?? Promise.resolve(undefined))
    .then(status => ({ status }), (error: unknown) => ({ failure: describeReadFailure({ what: 'the session status', error: formatErrorLine(error), check: '/flow status' }) }))
  if ('status' in read && read.status === 'idle') return null
  const seen = 'status' in read ? `session status ${typeof read.status === 'string' ? read.status : 'absent'}` : read.failure
  return `Refused: ${why}, and since the mod reloaded it cannot tell whether a turn is running (${seen}). Send any prompt, then run it again.`
}

/**
 * Runs one `/flow` subcommand once its origin was accepted.
 *
 * @param port - The engine calls.
 * @param event - The command run.
 * @param via - What a delegated-step record adds after the command, such as the Remote Control note.
 * @returns The text the command answers.
 */
async function runSubcommand(port: EnginePort, event: Frozen<Args<'command.run'>>, via: string): Promise<string> {
  const [subcommand = '', ...rest] = event.args.trim().split(/\s+/)
  const tail = rest.join(' ')
  if (subcommand === 'skip') return unwrap(await runSkipStep(port, tail, via))
  if (subcommand === 'setup-labels') return unwrap(await setUpLabels(port))
  if (subcommand === 'claim') return rest[0] === 'release' ? unwrap(await releaseClaim(port, rest.slice(1).join(' '))) : 'Usage: /flow claim release <reason>'
  if (subcommand === 'handoff') return runHandoffCommand(createFeaturePort(port), tail)
  if (subcommand === 'trivial') return unwrap(await startStep(port, await withRecordLock(() => declareFlow(port, 'trivial', [], 'human'))))
  if (subcommand === 'follow-up') return unwrap(await runFollowUpStep(port, tail, via))
  // why: Any agent can type into any pane through the unit host, so no command typed in a session approves the config: it only shows it and the terminal command that does, whatever id it is given.
  if (subcommand === 'approve' && rest[0] === 'verify') return rest.length > 2 ? 'Usage: /flow approve verify [blob id].' : unwrap(await previewVerify(port))
  if (subcommand === 'approve') return unwrap(await runApproveStep(port, tail, via))
  if (subcommand === 'progress') {
    await openProgressView(port)
    return 'Progress view opened.'
  }
  // why: the session read below can need the common directory, so a failure there would abort the status before its Repository row.
  // read site: flow-command.runSubcommand.common
  if (subcommand === 'status' && (await readCommonDir(port)).kind === 'unreadable') return renderFlowStatus(port)
  const session = await readSession(port)
  if (subcommand === 'status') {
    const facts = await renderFlowStatus(port)
    const view = await port.readView()
    return `${session.flow && view ? renderStatusText(view) : noFlowMessage}\n\n${facts}`
  }
  await refreshView(port)
  // why: the pane may still show Progress or the Run log, and a bare /flow answers for the Flow view.
  if (isCorePort(port)) await port.writePaneView('flow')
  await port.openPane()
  return session.flow ? 'Flow pane opened.' : noFlowMessage
}

/**
 * Exposes both successful command replies and failures as user-facing text: the user reads a refusal as plainly as an answer.
 * @param result - The command result.
 * @returns The reply or failure text.
 */
function unwrap(result: Result<string>): string {
  return result.isOk ? result.value : result.error
}
