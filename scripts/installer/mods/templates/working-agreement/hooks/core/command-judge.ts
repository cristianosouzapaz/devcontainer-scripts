import { isGitCommit } from '../domain/bash-guards-commits'
import { judgeClosedList, quoteArgv, resolutionKey } from '../domain/closed-list'
import type { Resolution } from '../domain/closed-list'
import { reachesGit } from '../domain/shell-walk'
import type { GitAliases } from '../domain/shell-walk'
import { runProcess } from '../lib/process'
import type { EnginePort } from './engine-port'

// why: each round resolves one `git reset` or `git checkout` operand; a line holds few, and a bound keeps a pathological one from looping.
const maxResolutions = 8

/**
 * Reads the configured git aliases with their expansions, keyed by their lower-cased names, as git looks them up.
 * @param port - The engine calls.
 * @returns Each alias name with its expansion, or null when git could not read them or a key holds a subsection, which the judge does not model.
 */
async function readAliases(port: EnginePort): Promise<GitAliases> {
  // why: a git that cannot run leaves the aliases unreadable, which refuses only words that are no builtin, never the whole call.
  const run = await runProcess(port.processes, ['git', 'config', '--get-regexp', '^alias\\.'])
  // why: git config exits 1 when no alias is set, so that exit means no aliases rather than a failed read.
  if (run.isOk && run.value.exitCode === 1) return {}
  if (!run.isOk || run.value.exitCode !== 0) return null
  const entries = run.value.stdout.split('\n').filter(Boolean).map((line): [string, string] => {
    const cut = line.indexOf(' ')
    return cut < 0 ? [line.slice('alias.'.length).toLowerCase(), ''] : [line.slice('alias.'.length, cut).toLowerCase(), line.slice(cut + 1)]
  })
  // why: a dotted key, as the subsection form alias.<name>.command writes, names an alias the judge would key wrongly.
  return entries.some(([name]) => name.includes('.')) ? null : Object.fromEntries(entries)
}

/**
 * Resolves an operand in a directory: git names a commit, names none, or could not read it; each form judges a failed read its own way.
 * @param port - The engine calls.
 * @param operand - The operand.
 * @param directory - The directory git reads it in, '' for the session's.
 * @returns How it resolved.
 */
async function resolveOperand(port: EnginePort, operand: string, directory: string): Promise<Resolution> {
  const at = directory === '' ? [] : ['-C', directory]
  const run = await runProcess(port.processes, ['git', ...at, 'rev-parse', '-q', '--verify', '--end-of-options', `${operand}^{commit}`])
  if (!run.isOk) return 'failed'
  return run.value.exitCode === 0 ? 'commit' : run.value.exitCode === 1 ? 'none' : 'failed'
}

/**
 * Judges a line against the closed list, resolving each operand the judge asks about in its directory.
 * @param port - The engine calls.
 * @param command - The line.
 * @param aliases - The configured git aliases.
 * @param commits - The operands resolved so far.
 * @returns The deny reason, or undefined when the line may run.
 */
async function judgeResolving(port: EnginePort, command: string, aliases: GitAliases, commits: ReadonlyMap<string, Resolution>): Promise<string | undefined> {
  const verdict = judgeClosedList(command, { aliases, commits })
  if (verdict.unresolved === undefined) return verdict.deny
  const { operand, directory } = verdict.unresolved
  // why: past the bound the read counts as failed, which refuses both a reset and a checkout.
  const resolution = commits.size >= maxResolutions ? 'failed' : await resolveOperand(port, operand, directory)
  return judgeResolving(port, command, aliases, new Map([...commits, [resolutionKey(directory, operand), resolution]]))
}

/**
 * Tells whether a line's git aliases are worth reading: it runs git where the walker reaches it, or its text names git where the
 * walker cannot read it.
 * @param command - The raw Bash command.
 * @returns Whether to read them.
 */
const needsAliases = (command: string): boolean => reachesGit(command) || /\bgit\b/.test(command)

/**
 * Refuses, in every session, a Bash command on the closed list of git and gh commands that are the user's; the aliases are read only
 * for a line that runs or names git.
 * @param port - The engine calls.
 * @param command - The raw Bash command.
 * @returns The deny reason, or undefined when the command may run.
 */
export async function denyClosedListCommand(port: EnginePort, command: string): Promise<string | undefined> {
  const aliases = needsAliases(command) ? await readAliases(port) : {}
  return judgeResolving(port, command, aliases, new Map())
}

/**
 * Refuses, in every session, a `run` tool argv on the closed list, judged as the command line it is.
 * @param port - The engine calls.
 * @param argv - The program and its arguments.
 * @returns The deny reason, or undefined when the argv may run.
 */
export function denyClosedListArgv(port: EnginePort, argv: readonly string[]): Promise<string | undefined> {
  return denyClosedListCommand(port, quoteArgv(argv))
}

/**
 * Tells whether a Bash line runs a git commit, following the configured aliases as the closed list does; they are read only for a
 * line that runs or names git.
 * @param port - The engine calls.
 * @param command - The raw Bash command.
 * @returns Whether it commits.
 */
export async function runsGitCommit(port: EnginePort, command: string): Promise<boolean> {
  return isGitCommit(command, needsAliases(command) ? await readAliases(port) : {})
}
