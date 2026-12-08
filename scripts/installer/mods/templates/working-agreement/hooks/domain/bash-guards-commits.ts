import { interpreter } from './shell-parse'
import type { SimpleCommand } from './shell-parse'
import { nameHead, walkLine } from './shell-walk'
import type { GitAliases } from './shell-walk'
import { listTexts, findInLine } from './bash-guards'

/**
 * Tells whether a line runs a git commit anywhere the walker reaches, inner commands, git aliases and shell-fed scripts included, as the
 * closed list reads it; a word that may be an alias the guard cannot read is left to the closed list, which refuses it naming that cause.
 * @param command - The raw Bash command.
 * @param aliases - The configured git aliases, null when they could not be read.
 * @returns Whether it commits.
 */
export function isGitCommit(command: string, aliases: GitAliases): boolean {
  const visit = (entry: SimpleCommand): string | undefined => nameHead(entry) === 'git' && entry.subcommand?.text === 'commit' ? 'commit' : undefined
  return walkLine(command, { visit, isStructural: false, aliases }) !== undefined
}

/**
 * Lists, for each simple command the line runs that runs an interpreter, its operands that are not options and the file it reads as
 * stdin: the first of them that is a file is its script.
 * @param command - The raw Bash command.
 * @returns One candidate list per interpreter run.
 */
export function listScriptCandidates(command: string): string[][] {
  const lists: string[][] = []
  findInLine(command, entry => {
    if (nameHead(entry) !== '.' && !interpreter.test(nameHead(entry))) return undefined
    lists.push([...listTexts(entry.argv.slice(1)).filter(word => !word.startsWith('-')),
      ...entry.redirects.filter(redirect => /^0?<$/.test(redirect.operator)).map(redirect => redirect.target.text)])
    return undefined
  })
  return lists
}
