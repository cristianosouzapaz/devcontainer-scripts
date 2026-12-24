import type { SimpleCommand, Word } from './shell-parse'
import { nameHead, walkLine } from './shell-walk'
import type { Scope } from './shell-walk'

// why: The approval is the user's alone, and herdr lets any agent type into any pane: a pane holding a shell gives an agent the terminal the script asks for, and a pane holding a session takes its prompt; the socket API and a workspace started with a command reach a session the same way. Like every guard here it is an accident guard.
const herdrTypingArgs = /(^|\s)(pane\s+(send-text|send-keys|run)\b|agent\s+prompt\b|api\b|workspace\s+create\b[\s\S]*\s--(\s|$))/

/**
 * Tells a `gh api` call that writes: an input body, more than one method option, an explicit method other than GET, or, since gh then
 * sends POST, any field without one; a short option bundle such as `-iXPOST` or `-iFk=v` carries a method or a field too.
 * @param words - The call's words.
 * @returns Whether the call writes.
 */
export function isGhApiWrite(words: readonly string[]): boolean {
  const methodOption = /^(?:--method(?:=|$)|-[a-zA-Z]*X)(.*)$/
  const indexes = words.flatMap((word, index) => methodOption.test(word) ? [index] : [])
  // why: gh sends an --input body whatever the method; fields under an explicit GET go out as query parameters (cli.github.com/manual/gh_api).
  if (words.some(word => /^--input(=|$)/.test(word))) return true
  if (indexes.length === 0) return words.some(word => /^(--field|--raw-field)(=|$)|^-[a-zA-Z]*[fF]/.test(word))
  // why: gh takes the last method given, so a second one may override a GET the judge reads first.
  if (indexes.length > 1) return true
  const attached = methodOption.exec(words[indexes[0]!]!)?.[1] ?? ''
  const method = attached === '' ? words[indexes[0]! + 1] ?? '' : attached
  return method.toUpperCase() !== 'GET'
}

/**
 * Lists the words of a command as written, after quote removal.
 * @param words - The words.
 * @returns Their texts.
 */
export const listTexts = (words: readonly Word[]): string[] => words.map(word => word.text)

/**
 * Walks a line for a guard whose question is about the commands it runs: the walker's own refusals of what it cannot read are the
 * closed list's, which every session obeys.
 * @param command - The raw Bash command.
 * @param visit - The guard's answer for one command.
 * @param unreadable - The guard's answer for a segment the parse cannot read, if it has one.
 * @returns The first answer, or undefined.
 */
export function findInLine(command: string, visit: (entry: SimpleCommand, scope: Scope) => string | undefined,
  unreadable?: (line: string, construct: string) => string | undefined): string | undefined {
  const judged = walkLine(command, { visit, unreadable, isStructural: false, aliases: {} })
  return typeof judged === 'string' ? judged : undefined
}

/**
 * Tells whether a herdr command types text or runs a command in another terminal or session, which runs there unseen by the guards.
 * @param entry - The command.
 * @returns Whether it types or runs there.
 */
export const isHerdrTyping = (entry: SimpleCommand): boolean => nameHead(entry) === 'herdr' && herdrTypingArgs.test(listTexts(entry.args).join(' '))

/**
 * Quotes a token the way every refusal names it.
 * @param token - The token as written.
 * @returns The token in backticks.
 */
export const quoteToken = (token: string): string => `\`${token}\``
