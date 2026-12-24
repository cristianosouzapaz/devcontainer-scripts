import type { HookFailure } from 'claude-code'

import type { Result } from '../lib/result'
import { describeOutcome, describeUnknown } from './outcome'
import { tag, toolPrefix } from './plugin'

/** A mod tool's answer to the agent. */
interface ToolAnswer { result: string; isError?: true }

/** The prefix the engine gives every tool this mod registers. */
export const modToolPrefix = toolPrefix

/** Opens the prompt that continues a handoff in the new session, the mod's only own prompt. */
export const handoffResumeLead = 'Continue from the handoff document at '

/** How a Verify that the unapproved config refused starts, which a hook around Verify may add its own words to. */
export const configNotApproved = 'Config not approved'

/** The route through the user that the ponytail refusal names, which a refusal's reader may drop where it never addresses the user. */
export const ponytailUserRoute = ', or ask the user to type /ponytail'

/**
 * Marks a text as the working agreement's, for text the agent reads (prompt context, denies, tool results).
 *
 * @param text - The sentence the agent reads.
 * @returns The text, prefixed with `[working-agreement]`.
 */
export const markForAgent = (text: string): string => `${tag} ${text}`

/**
 * Appends the user's free text to a prompt the mod writes, verbatim, under its own heading.
 *
 * @param prompt - The mod's fixed prompt.
 * @param instructions - The user's free text; empty appends nothing.
 * @returns The prompt, followed by `User's instructions:` and the text when there is any.
 */
export const appendInstructions = (prompt: string, instructions: string): string => instructions ? `${prompt}\n\nUser's instructions:\n${instructions}` : prompt

/**
 * Formats issue numbers as references.
 *
 * @param issues - The issue numbers.
 * @param separator - What goes between two references.
 * @returns The `#n` references, joined.
 */
export const formatIssueReferences = (issues: number[], separator: string): string => issues.map(number => `#${number}`).join(separator)

/**
 * Counts a noun in English.
 *
 * @param count - The count.
 * @param word - The singular noun.
 * @returns The count and the noun, plural unless the count is one.
 */
export const pluralize = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`

/**
 * Answers a mod tool's call with its outcome: done, or a refusal or a stop naming the tool.
 *
 * @param tool - The tool's name, without the mod's prefix.
 * @param outcome - What the tool did, why it refused, or where it stopped.
 * @returns The result the agent reads, an error unless done.
 */
export const answerTool = (tool: string, outcome: Result<string>): ToolAnswer =>
  ({ result: markForAgent(describeOutcome(tool, outcome)), ...outcome.isOk ? {} : { isError: true as const } })

/**
 * Answers a mod tool's call whose work may have thrown: a throw cannot tell what the work changed, so it is answered as unfinished.
 *
 * @param tool - The tool's name, without the mod's prefix.
 * @param settled - The work's outcome, or its throw's first line.
 * @param check - What to read before retrying after a throw.
 * @returns The result the agent reads, an error unless done.
 */
export const answerSettledTool = (tool: string, settled: Result<Result<string>>, check: string): ToolAnswer =>
  settled.isOk ? answerTool(tool, settled.value) : { result: markForAgent(describeUnknown(tool, settled.error, check)), isError: true }

/**
 * Names why a hook failed, for the answer its .catch gives.
 *
 * @param error - The hook's failure.
 * @returns What was thrown, or the failure's kind when nothing was.
 */
export const describeHookError = (error: HookFailure): string => error.message ?? error.kind

/**
 * Answers the agent when a mod tool's hook failed, naming what could not happen and why; each hook's .catch calls it, since the engine
 * accepts only a function literal there.
 *
 * @param label - What could not happen, as the agent reads it before the failure.
 * @param error - The hook's failure.
 * @returns The error result the agent reads.
 */
export const failedToolAnswer = (label: string, error: HookFailure): ToolAnswer =>
  ({ result: markForAgent(`${label}: ${describeHookError(error)}`), isError: true })

/**
 * Answers the agent when a mod tool's hook threw where the mod cannot establish what changed; each such hook's .catch calls it.
 *
 * @param tool - The tool's name, without the mod's prefix.
 * @param error - The hook's failure.
 * @param check - What to read before retrying.
 * @returns The error result the agent reads.
 */
export const unknownToolAnswer = (tool: string, error: HookFailure, check: string): ToolAnswer =>
  ({ result: markForAgent(describeUnknown(tool, describeHookError(error), check, error.kind === 'timeout')), isError: true })

/**
 * Words the refusal of a write on a copy that is not live, which names the marker's state and where the live machine is named.
 * @param state - The marker's state.
 * @param what - The refused tool, command or work.
 * @returns The refusal.
 */
export const describeNotLive = (state: string, what: string): string =>
  `this copy is not live (its live-copy marker reads ${state}): ${what} is refused here; run devkit-switch status on the PC to see which machine is live.`

/**
 * Words the answer of a mod tool or a `/flow` subcommand in an inert session.
 * @param what - The tool or command.
 * @returns The answer, which says nothing was done.
 */
export const describeInactiveAnswer = (what: string): string => `${what}: inactive: not in a git repository, so it did nothing. Outside every repository the user may work with no flow.`
