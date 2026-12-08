import { humanOnlyFlowCommands } from './coordinator'
import { markForAgent } from './messages'
import { commandName, interpreter } from './shell-parse'
import type { SimpleCommand } from './shell-parse'
import { nameHead } from './shell-walk'
import { listTexts, findInLine, isHerdrTyping } from './bash-guards'

/** A heredoc whose body the command line is reading: where it opened, and where its body opened another with the same delimiter. */
interface Heredoc {
  delimiter: string
  isTabStripped: boolean
  opened: number
  reopened?: number
}

/** The file name of the script, shipped in the mod, that approves a Verify config from the user's own terminal. */
export const approvalScript = 'approve-verify.sh'

const approvalBashDeny =markForAgent(`The Verify config approval is the user's alone: ${approvalScript} runs only from the user's own terminal, ` +
  'never from an agent session, and no agent command may name it. Stop and tell the user the command the pane and the refusal name.')

const reservedFlow = new RegExp(`/flow\\s+(${humanOnlyFlowCommands.join('|')})\\b`, 'g')
// why: A live probe plays the user's setup in its own throwaway herdr session; only these two subcommands set one up.
const probeSetupCommands = new Set(['coordinate', 'delegate'])

// why: The exemption holds only for one whole command that names its probe target outside the typed text: no chaining, no substitution, one literal quoted prompt, so neither the target nor a second command can hide in it.
const probePrompt = /^\s*(?:HERDR_SOCKET_PATH=(\S+)\s+)?herdr\s+(?:--session(?:=|\s+)(\S+)\s+)?agent\s+prompt\s+[\w:.-]+\s+("[^"`$\\]*"|'[^']*')\s*$/

const probeSession = /^probe-[\w-]+$/
const probeSocket = /^[^\s'"]*\/sessions\/(probe-[\w-]+)\/[^/\s'"]+$/
const herdrApprovalDeny = markForAgent('The Verify config approval is the user\'s alone: no agent types it into a pane through herdr. ' +
  'Stop and tell the user the command the pane and the refusal name.')

// why: `<<<` is a here-string, which has no body.
const heredocOperator = /(?<!<)<<(?!<)(-?)\s*(['"]?)\\?([^\s;&|<>()'"]+)\2/g

/**
 * Tells whether a position of a command falls inside a quoted string; escaped quotes are not read, as befits an accident guard.
 * @param command - The raw command.
 * @param index - The position.
 * @returns Whether an opened quote is still unclosed at that position.
 */
function isQuoted(command: string, index: number): boolean {
  const open = [...command.slice(0, index)].reduce<string | undefined>((quote, char) => {
    if (quote) return char === quote ? undefined : quote
    return char === '"' || char === '\'' ? char : undefined
  }, undefined)
  return open !== undefined
}

/**
 * Tells whether a simple command runs the approval script: as its program, or as an operand or stdin of an interpreter.
 * @param entry - The command.
 * @returns Whether it runs the script.
 */
function runsApprovalScript(entry: SimpleCommand): boolean {
  const argv = listTexts(entry.argv)
  const name = nameHead(entry)
  const isInterpreter = name === '.' || interpreter.test(name)
  const stdin = entry.redirects.filter(redirect => /^0?<$/.test(redirect.operator)).map(redirect => redirect.target.text)
  // why: any operand of an interpreter may be its script, since an option before it can take a value.
  const scripts = isInterpreter ? [...argv.slice(1).filter(word => !word.startsWith('-')), ...stdin] : argv.slice(0, 1)
  return scripts.some(word => commandName(word) === approvalScript)
}

/**
 * Refuses an agent command that runs the approval script, or types it through herdr into a pane or an agent's prompt.
 * @param command - The raw Bash command.
 * @returns The deny reason, or undefined when the command does not run the script.
 */
export function judgeApprovalBash(command: string): string | undefined {
  if (!command.includes(approvalScript)) return undefined
  // why: herdr types text that runs in another terminal, so a typed word that names the script, or one the guard cannot expand, may run it there.
  const typesScript = (entry: SimpleCommand): boolean => isHerdrTyping(entry) && entry.args.some(word => word.text.includes(approvalScript) || word.expansion !== undefined)
  return findInLine(command, entry => typesScript(entry) ? herdrApprovalDeny : runsApprovalScript(entry) ? approvalBashDeny : undefined,
    line => line.includes(approvalScript) ? approvalBashDeny : undefined)
}

/**
 * Names the probe session a command prompts, when it targets exactly one explicit probe session that is not the caller's own.
 * @param command - The raw Bash command.
 * @param callerSocket - The caller's own HERDR_SOCKET_PATH, if any.
 * @returns The probe session's name, or undefined when the command is not one agent prompt into another probe session.
 */
function findProbeTarget(command: string, callerSocket: string | undefined): string | undefined {
  const [, socket, session] = probePrompt.exec(command) ?? []
  if ((socket === undefined) === (session === undefined)) return undefined
  const name = socket === undefined ? probeSession.exec(session!)?.[0] : socket.includes('..') ? undefined : probeSocket.exec(socket)?.[1]
  const own = callerSocket === undefined ? undefined : probeSocket.exec(callerSocket)?.[1]
  return name === undefined || name === own || socket === callerSocket ? undefined : name
}

/**
 * Refuses an agent command that types one of the user's `/flow` subcommands into a pane or an agent's prompt through herdr: a coordinator
 * takes a user's step for a unit only through its checked tools, and never lifts its own cancel. One agent prompt that sets up another
 * explicit probe session, with coordinate or delegate only, is exempt.
 * @param command - The raw Bash command.
 * @param callerSocket - The caller's own HERDR_SOCKET_PATH, which no exemption reaches.
 * @returns The deny reason, or undefined when the command types no reserved subcommand or only sets up another probe session.
 */
export function judgeReservedFlowBash(command: string, callerSocket?: string): string | undefined {
  const names: string[] = []
  const expansion = { isFound: false }
  findInLine(command, entry => {
    if (!isHerdrTyping(entry)) return undefined
    const typed = entry.args.map(word => word.text).join(' ')
    names.push(...[...typed.matchAll(reservedFlow)].map(match => match[1]!))
    // why: an ANSI-C word may spell anything in escapes, and an expansion right after `/flow` may spell its step, as `"/flow $(echo approve)"` does.
    expansion.isFound ||= entry.args.some(word => word.expansion?.startsWith('$\'') === true) || /\/flow\s+["']?[$`]/.test(typed)
    return undefined
  })
  const step = names.find(name => !probeSetupCommands.has(name))
  if (!expansion.isFound && (names.length === 0 || (step === undefined && findProbeTarget(command, callerSocket) !== undefined))) return undefined
  const name = step ?? names[0] ?? 'with a subcommand the guard cannot expand'
  return markForAgent(`/flow ${name} is the user's alone, typed in their own prompt: no agent types it into a pane through herdr. `
    + (name === 'lift' ? 'The unit replies to its cancel with send instead.'
      : 'A coordinator takes a delegated approve, skip or follow-up only with approve_unit, skip_unit or follow_up_unit, which record its delegated decision themselves; anything else is the user\'s.'))
}

/**
 * Lists the heredocs a line opens.
 * @param text - The line.
 * @param line - Its 1-based number in the command.
 * @param isShell - Whether the line is shell, where a quoted operator is only text; a body line's quotes belong to another language.
 * @returns One heredoc per operator, in order.
 */
function listHeredocs(text: string, line: number, isShell: boolean): Heredoc[] {
  // why: `<<` inside `((`, `$((` or `$[` is a shift, which opens no heredoc; blanking the expression keeps every other position.
  const plain = text.replace(/\$?\(\([^)]*\)\)|\$\[[^\]]*\]/g, expression => ' '.repeat(expression.length))
  return [...plain.matchAll(heredocOperator)].filter(match => !isShell || !isQuoted(text, match.index))
    .map(match => ({ delimiter: match[3]!, isTabStripped: match[1] === '-', opened: line }))
}

/**
 * Refuses a command whose heredoc body opens another heredoc with the same delimiter and goes on after its first closing line: the outer
 * heredoc closes at the first line that is its delimiter alone, so the lines after it are no longer its body. The guard reads `<<` line by
 * line, so an operator inside a multi-line string may look like an opener Bash never sees; the refusal says so.
 * @param command - The raw Bash command.
 * @returns The deny reason, naming the line where the heredoc closes and the first non-empty line after it, or undefined when none follows.
 */
export function judgeHeredocBash(command: string): string | undefined {
  const lines = command.split('\n')
  const bodies: Heredoc[] = []
  for (const [index, text] of lines.entries()) {
    const body = bodies[0]
    if (body === undefined) {
      bodies.push(...listHeredocs(text, index + 1, true))
    } else if ((body.isTabStripped ? text.replace(/^\t+/, '') : text) === body.delimiter) {
      // why: Bash runs a line of any character but space and tab, a carriage return among them.
      const next = lines.findIndex((line, after) => after > index && /[^ \t]/.test(line))
      if (body.reopened !== undefined && next >= 0) {
        return markForAgent(`Line ${body.opened} reads as opening a heredoc with the delimiter ${body.delimiter}. If it does, that heredoc closes at line ${index + 1}, `
          + `the first line that is ${body.delimiter} alone, though its body opens another heredoc with the same delimiter on line ${body.reopened}; `
          + `non-empty lines follow from line ${next + 1}, and Bash no longer reads them as that heredoc's body. `
          + 'Write the file with the Edit or Write tool, or give the outer heredoc a delimiter its body does not contain.')
      }
      bodies.shift()
    } else if (body.reopened === undefined && listHeredocs(text, index + 1, false).some(inner => inner.delimiter === body.delimiter)) {
      body.reopened = index + 1
    }
  }
  return undefined
}
