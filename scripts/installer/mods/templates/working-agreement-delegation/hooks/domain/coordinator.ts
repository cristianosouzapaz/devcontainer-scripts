import { issueTools } from './issue-fields'
import { appendInstructions, markForAgent } from './messages'
import { coreToolPrefix, toolPrefix } from './plugin'

/** Claude Code's tool a subagent returns its report with. Matched by exact name, so a rename fails closed. */
export const handbackTool = 'SubagentHandback'
/** The coordinator's tools that start, message, escalate, retire and unblock unit sessions, by the name after the mod's prefix. */
export const unitTools = ['spawn', 'unit_prompt', 'unit_read', 'approve_unit', 'skip_unit', 'follow_up_unit', 'retire_unit', 'escalate_unit'] as const

// why: These tools write nothing in the repository but the engine does not mark them read-only; Agent is safe here because every call of the subagent it starts is checked again under its agentId. The issue tools are the coordinator's only GitHub write channel, spawn starts the unit sessions that do write, unit_prompt and send are its only channels to them, approve_unit, skip_unit and follow_up_unit send a unit only a step whose delegated decision they checked, retire_unit deletes none of a delegated unit's work, moving its checkout aside and keeping its tip before it removes its records, escalate_unit only resumes a unit's own session on a higher level, and send only writes a reply into a mailbox under the legal-reply map, a subagent's handback only returns its report, and merge_child is its one repository write, which the mod itself runs only for a delegated child/parent pair it knows; plan only reads.
const modTools = [...issueTools.map(name => `${coreToolPrefix}${name}`), ...[...unitTools, 'send', 'merge_child', 'plan'].map(name => `${toolPrefix}${name}`)]
const allowedTools = ['Agent', 'Skill', 'ToolSearch', 'AskUserQuestion', 'TodoWrite', handbackTool, ...modTools]

// why: Reads the engine cannot recognize as read-only; each is matched as an exact argv prefix, so a write subcommand never matches.
/** The coordinator's read allowlist of Bash commands, each an argv prefix. */
export const allowedCommands: readonly (readonly string[])[] = [
  'gh issue view', 'gh issue list', 'gh pr view', 'gh pr list', 'gh pr checks', 'gh pr diff', 'gh repo view', 'gh run view', 'gh run list',
  'shellcheck',
].map(command => command.split(' '))

// why: Any of these lets a simple-looking command chain, redirect or substitute another one.
const shellMetacharacters = /[;|&><$`\n]/

/** Where a denied coordinator call is told the writing happens instead. */
export const coordinatorDeny = markForAgent('This session is the coordinator, which never writes in the repository — ' +
  'reads, analysis and read-only subagents are allowed; any write belongs to a unit session in its own worktree (spawn one), never to the coordinator or its subagents.')
// why: The allowlist cannot tell a chain of reads from a chain hiding a write, so it is refused without being called a write.
const compoundDeny = markForAgent('This command was not recognized as read-only: the coordinator\'s read allowlist accepts only a simple command, ' +
  'without ; | & > < $ backticks or newlines. If every part is a read, run each part on its own; a write belongs to a unit session in its own worktree (spawn one).')

/**
 * Writes the prompt `/flow coordinate` submits; the same text always writes the same bytes.
 * @param instructions - The user's free text, appended verbatim; empty appends nothing.
 * @returns The prompt, which asks the user before anything starts.
 */
export function composeCoordinatePrompt(instructions: string): string {
  return appendInstructions('Show the open ready-for-agent issues, the running unit sessions (plan) and the delegated decisions awaiting review ' +
    '(open issues labelled delegated-review), then ask the user what to coordinate. Start nothing: spawn no unit and prompt none until the user answers.', instructions)
}

/**
 * Tells whether a Bash command is a simple command on the coordinator's read allowlist.
 * @param command - The command line as the model wrote it.
 * @param hostCommands - The unit host's read-only commands, which join the allowlist.
 * @returns True when it carries no shell metacharacter and starts with an allowed argv.
 */
function isAllowedCommand(command: string, hostCommands: readonly (readonly string[])[]): boolean {
  if (shellMetacharacters.test(command)) return false
  const argv = command.trim().split(/\s+/)
  return [...allowedCommands, ...hostCommands].some(prefix => prefix.every((word, index) => argv[index] === word))
}

/**
 * Tells whether the coordinator may run a call the engine does not hold read-only.
 * @param tool - The called tool.
 * @param input - The call's arguments.
 * @param hostCommands - The unit host's read-only commands, none without a host.
 * @returns True for an allowlisted tool or an allowlisted simple Bash command.
 */
export function isAllowedForCoordinator(tool: string, input: unknown, hostCommands: readonly (readonly string[])[] = []): boolean {
  if (allowedTools.includes(tool)) return true
  const command = tool === 'Bash' ? readCommand(input) : undefined
  return command !== undefined && isAllowedCommand(command, hostCommands)
}

/**
 * Names why the coordinator's permission check refuses a call it does not allow.
 * @param tool - The called tool.
 * @param input - The call's arguments.
 * @param hostCommands - The unit host's read-only commands, named with the allowlist.
 * @returns The compound-command reason for a Bash command with a shell metacharacter, the off-allowlist reason for any other Bash command, else the coordinator's deny.
 */
export function explainCoordinatorDeny(tool: string, input: unknown, hostCommands: readonly (readonly string[])[] = []): string {
  const command = readCommand(input)
  if (tool !== 'Bash' || command === undefined) return coordinatorDeny
  if (shellMetacharacters.test(command)) return compoundDeny
  // why: A simple command off the list may well be a read, so naming it a write would mislead; the mod refuses neither the read tools nor a read-only subagent outside the repository, though the engine may still ask the user.
  return markForAgent(`This command is not on the coordinator's read allowlist (${[...allowedCommands, ...hostCommands].map(argv => `\`${argv.join(' ')}\``).join(', ')}, `
    + 'each matched as the start of the command), so it is refused without being judged a write. To read files, use the Read, Grep or Glob tools or a read-only '
    + 'subagent, which the mod does not refuse; a write belongs to a unit session (spawn one).')
}

/**
 * Reads a Bash call's command from its untyped arguments.
 * @param input - The call's arguments.
 * @returns The command, or undefined when the arguments carry no string command.
 */
function readCommand(input: unknown): string | undefined {
  return typeof input === 'object' && input !== null && 'command' in input && typeof input.command === 'string' ? input.command : undefined
}

/**
 * Names what the coordinator's tool call guard refuses before any tool runs, the mod's own tools included.
 * @param tool - The called tool.
 * @param args - The call's arguments.
 * @returns The deny reason, or undefined when the permission check decides.
 */
export function judgeCoordinatorCall(tool: string, args: Record<string, unknown>): string | undefined {
  if (tool === 'Workflow') return coordinatorDeny
  if (tool === 'Agent' && (args.isolation === 'worktree' || args.isolation === 'remote')) return coordinatorDeny
  if (tool.startsWith('mcp__') && !modTools.includes(tool)) return coordinatorDeny
  return undefined
}
