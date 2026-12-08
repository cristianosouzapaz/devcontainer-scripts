import { quoteIfNeeded } from '../lib/shell'
import { isGhApiWrite } from './bash-guards'
import { findGraphqlWrite } from './bash-guards-github'
import { markForAgent } from './messages'
import { dropGhRepository } from './shell-parse'
import type { SimpleCommand, Word } from './shell-parse'
import { ghAllowed, ghBuiltins, ghVersion } from './shell-table'
import { createDirectoryTrack, gitBuiltins, nameHead, quoteWord, walkLine } from './shell-walk'
import type { Directory, DirectoryCause, GitAliases, Judged, Unresolved } from './shell-walk'

/** How git answered whether an operand names a commit in a directory: it does, it does not, or the read failed. */
export type Resolution = 'commit' | 'none' | 'failed'

/** What the judge reads beyond the line: the git aliases, and how each `git reset` or `git checkout` operand resolved, as far as it was. */
export interface ClosedListFacts {
  aliases: GitAliases
  /** Each resolution, keyed by `resolutionKey`. */
  commits: ReadonlyMap<string, Resolution>
}

/** The judge's answer: the deny reason, or an operand to resolve in a directory before it can answer, or neither when the line may run. */
export interface ClosedListVerdict {
  deny?: string
  unresolved?: Unresolved
}

/** An operand's lookup: how it resolved, or the judge's answer before it can be: a request to resolve it, or a refusal. */
type Lookup = { kind: 'resolved'; resolution: Resolution } | { kind: 'pending'; judged: Judged }

/** What a git command is judged in: the facts, and the directory git reads the repository from, '' for the session's. */
interface GitContext {
  commits: ReadonlyMap<string, Resolution>
  directory: Directory
}

// why: each of these rewrites history, moves a ref or writes objects and refs other than through the unit's own commit tool, whatever its options.
const deniedGit = new Set(['commit', 'commit-tree', 'push', 'pull', 'merge', 'rebase', 'cherry-pick', 'revert', 'am', 'filter-branch', 'replace', 'update-ref',
  'send-pack', 'fast-import'])
// why: git branch's flags that delete, rename, copy or force a branch, alone or bundled after other letters.
const branchWrite = /^-[a-zA-Z]*[dDmMcCf]|^--(delete|move|copy|force)$/
// why: git tag lists, and creates nothing, with any of these.
const tagList = /^(-l|--list|-n\d*|--contains|--no-contains|--points-at|--merged|--no-merged|--column|--sort|--format)(=|$)/
const tagWrite = /^(-[a-zA-Z]*[dasufFme]|--(delete|annotate|sign|local-user|force|file|message|edit))(=|$)/
const notesWrites = new Set(['add', 'copy', 'append', 'edit', 'merge', 'remove', 'prune'])
const configReads = /^(--get|--get-all|--get-regexp|--get-urlmatch|-l|--list|get|list)(=|$)/
const configWriteFlags = /^(--add|--unset|--unset-all|--replace-all|--rename-section|--remove-section|-e|--edit)$/
const configWriteActions = new Set(['set', 'unset', 'rename-section', 'remove-section', 'edit'])
// why: these keys make a later git command run something other than what its line shows.
const configRunsKey = /^(alias(\.|$)|core\.hookspath$)/i
// why: git reads config from these variables (git-config ENVIRONMENT), aliases included, which the judge never sees.
const configEnvironment = /^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)(\+?=|$)/
const exporters = new Set(['export', 'declare', 'typeset', 'local', 'readonly'])
const resetModes = /^--(hard|merge|keep)$/
// why: these reset modes move the branch to the commit their operand names, which a path form never has.
const resetMoves = /^--(soft|mixed)$/
// why: a short option bundle holding -f, or the long form, forces a command past the check that keeps local changes.
const forced = /^-[a-zA-Z]*f[a-zA-Z]*$|^--force$/
// why: git checkout's options that take the next word as a branch name, which is never a path or a start point.
const checkoutNamed = /^(-b|-B|--orphan)$/
// why: git fetch's options that take the next word as their value, so it is never read as a remote or a refspec.
const fetchValued = /^(--depth|--deepen|--shallow-since|--shallow-exclude|-j|--jobs|--upload-pack|-o|--server-option|--negotiation-tip|--filter)$/
// why: a fetch refspec may store only into remote-tracking refs and tags; any other destination moves a local branch or ref.
const fetchStores = /^refs\/(remotes|tags)\//
// why: gh api's options that take the next word as their value, so it is never read as the endpoint.
const ghApiValued = /^(-X|--method|-H|--header|-f|-F|--field|--raw-field|--input|-q|--jq|-t|--template|-p|--preview|--hostname|--cache)$/

/**
 * Quotes a token the way every refusal names it.
 * @param token - The token as written.
 * @returns The token in backticks.
 */
const quoteToken = (token: string): string => `\`${token}\``

/**
 * Lists the words of a command as written, after quote removal.
 * @param words - The words.
 * @returns Their texts.
 */
const listTexts = (words: readonly Word[]): string[] => words.map(word => word.text)

/**
 * Tells whether a word is not a literal: the shell still expands it.
 * @param word - The word.
 * @returns Whether it expands.
 */
const isDynamic = (word: Word): boolean => word.expansion !== undefined || word.isGlob

/**
 * Keys a resolution by the directory it was read in and its operand.
 * @param directory - The directory, '' for the session's.
 * @param operand - The operand.
 * @returns The key.
 */
export const resolutionKey = (directory: string, operand: string): string => `${directory}\0${operand}`

/**
 * Words why the judge does not know a directory, never naming a path it would resolve to.
 * @param cause - The cause.
 * @returns The wording.
 */
function describeCause(cause: DirectoryCause): string {
  switch (cause.kind) {
    case 'expansion': return `the judge cannot verify what ${quoteToken(cause.word)} names`
    case 'bare': return cause.command === 'cd' ? '`cd` with no directory goes to HOME, which the judge cannot verify'
      : `${quoteToken(cause.command)} with no directory swaps the directory stack, which the judge does not track`
    case 'git-dir': return `the judge reads a repository only by its directory, not by ${quoteToken(cause.word)}`
    case 'stack': return 'the judge does not track the directory stack'
  }
}

/**
 * Reads how an operand resolved in the command's directory, or asks for it; a directory the judge does not know cannot be read in.
 * @param operand - The operand.
 * @param context - The resolutions and the directory.
 * @param form - The form, named when the directory is unknown.
 * @returns The resolution, or the request to resolve it or the refusal.
 */
function resolveIn(operand: string, context: GitContext, form: string): Lookup {
  if (!context.directory.isKnown) {
    const rewrite = quoteToken(`git -C <absolute directory> ${form.replace(/^git /, '')} ${quoteIfNeeded(operand)}`)
    return { kind: 'pending', judged: `${quoteToken(`${form} ${operand}`)} in a directory that is not a literal: ${describeCause(context.directory.cause)}; ${rewrite} lets the judge resolve ${quoteToken(operand)}` }
  }
  const resolution = context.commits.get(resolutionKey(context.directory.path, operand))
  return resolution === undefined ? { kind: 'pending', judged: { operand, directory: context.directory.path } } : { kind: 'resolved', resolution }
}

/**
 * Names what a `git reset` does that the closed list denies: a mode that discards work, a mode that moves the branch to an operand, or
 * one operand, with no path after it, that names a commit other than HEAD; a read git cannot make counts as a commit.
 * @param words - The words after `reset`.
 * @param context - The resolutions and the directory.
 * @returns The denied form, the operand to resolve first, or undefined for a path form.
 */
function findDeniedReset(words: readonly Word[], context: GitContext): Judged {
  const args = listTexts(words)
  const named = (form: string): string => quoteToken(`git reset ${form}`)
  const split = args.indexOf('--')
  const before = split < 0 ? words : words.slice(0, split)
  if (before.some(isDynamic)) return `${quoteToken('git reset')} with an operand that is not a literal`
  const operands = listTexts(before).filter(arg => !arg.startsWith('-'))
  const paths = split < 0 ? [] : args.slice(split + 1)
  const mode = args.find(arg => resetModes.test(arg))
  if (mode) return named(mode)
  const moves = args.find(arg => resetMoves.test(arg))
  if (moves && operands.length > 0) return named(`${moves} ${operands[0]}`)
  // why: two operands, or an operand before paths, reset only paths in the index; neither moves HEAD.
  if (operands.length !== 1 || paths.length > 0 || operands[0] === 'HEAD') return undefined
  const lookup = resolveIn(operands[0]!, context, 'git reset')
  if (lookup.kind === 'pending') return lookup.judged
  return lookup.resolution === 'none' ? undefined : named(operands[0]!)
}

/**
 * Names what a `git checkout` does that the closed list denies: -B, a forced checkout, a path form, which overwrites files, or one
 * operand that git does not resolve to a commit, which is a path or a branch only on the remote; a read git cannot make refuses it.
 * @param words - The words after `checkout`.
 * @param context - The resolutions and the directory.
 * @returns The denied form, the operand to resolve first, or undefined when it only switches.
 */
function findDeniedCheckout(words: readonly Word[], context: GitContext): Judged {
  const args = listTexts(words)
  const named = (form: string): string => quoteToken(`git checkout ${form}`)
  if (args.includes('-B')) return named('-B')
  const force = args.find(arg => forced.test(arg))
  if (force) return named(force)
  if (args.some(arg => /^--pathspec-from-file(=|$)/.test(arg))) return named('--pathspec-from-file')
  const split = args.indexOf('--')
  if (split >= 0) return named('-- <path>')
  const operands = words.filter((word, index) => !word.text.startsWith('-') && !checkoutNamed.test(args[index - 1] ?? ''))
  if (operands.length >= 2) return named('<commit> <path>')
  const operand = operands[0]
  if (operand === undefined) return undefined
  if (isDynamic(operand)) return `${quoteToken('git checkout')} with an operand that is not a literal, which may be a path`
  if (operand.text === '.') return named('.')
  const lookup = resolveIn(operand.text, context, 'git checkout')
  if (lookup.kind === 'pending') return lookup.judged
  return lookup.resolution === 'commit' ? undefined
    : `${named(operand.text)}, which overwrites a path or creates a branch from the remote; to switch branches run ${quoteToken(`git switch ${operand.text}`)}`
}

/**
 * Names what a `git fetch` writes beyond remote-tracking refs and tags: a refspec storing elsewhere, a refmap, refspecs from stdin, or
 * an update of the checked-out branch.
 * @param words - The words after `fetch`.
 * @returns The denied form, or undefined when it stores only remote-tracking refs and tags.
 */
function findDeniedFetch(words: readonly Word[]): string | undefined {
  const args = listTexts(words)
  const named = (form: string): string => quoteToken(`git fetch ${form}`)
  const option = args.find(arg => /^--(refmap|update-head-ok|stdin)(=|$)|^-[a-zA-Z0-9]*u/.test(arg))
  if (option) return named(option)
  if (args.includes('--multiple')) return undefined
  const operands = words.filter((word, index) => !word.text.startsWith('-') && !fetchValued.test(args[index - 1] ?? ''))
  for (const refspec of operands.slice(1)) {
    if (isDynamic(refspec)) return `${quoteToken('git fetch')} with a refspec that is not a literal`
    const colon = refspec.text.indexOf(':')
    const destination = colon < 0 ? '' : refspec.text.slice(colon + 1)
    if (destination !== '' && !refspec.text.startsWith('^') && !fetchStores.test(destination)) return named(refspec.text)
  }
  return undefined
}

/**
 * Names what a git subcommand with its arguments does that the closed list denies.
 * @param subcommand - The subcommand.
 * @param words - The words after it.
 * @param context - The resolutions and the directory.
 * @returns The denied form, its tokens in backticks, an operand to resolve first, or undefined when the list allows it.
 */
function findDeniedGit(subcommand: string, words: readonly Word[], context: GitContext): Judged {
  const args = listTexts(words)
  const named = (form: string): string => quoteToken(`git ${form}`)
  const first = args.find(arg => !arg.startsWith('-'))
  const operands = (args.includes('--') ? args.slice(0, args.indexOf('--')) : args).filter(arg => !arg.startsWith('-'))
  const force = args.find(arg => forced.test(arg))
  if (deniedGit.has(subcommand)) return named(subcommand)
  switch (subcommand) {
    case 'symbolic-ref':
      return args.some(arg => /^(-d|--delete)$/.test(arg)) || operands.length > 1 ? named('symbolic-ref') : undefined
    case 'reflog':
      return first === 'expire' || first === 'delete' ? named(`reflog ${first}`) : undefined
    case 'tag':
      if (args.some(arg => tagWrite.test(arg))) return named('tag')
      return args.some(arg => tagList.test(arg)) || operands.length === 0 ? undefined : named('tag')
    case 'branch': {
      const flag = args.find(arg => branchWrite.test(arg))
      return flag ? named(`branch ${flag}`) : undefined
    }
    case 'checkout':
      return findDeniedCheckout(words, context)
    case 'switch': {
      if (args.some(arg => arg === '-C' || arg === '--force-create')) return named('switch -C')
      const discard = args.find(arg => forced.test(arg) || arg === '--discard-changes')
      return discard ? named(`switch ${discard}`) : undefined
    }
    case 'mv':
    case 'checkout-index':
      return force ? named(`${subcommand} ${force}`) : undefined
    case 'read-tree':
      return args.includes('--reset') ? named('read-tree --reset') : undefined
    case 'submodule':
      return (first === 'update' || first === 'deinit') && force ? named(`submodule ${first} ${force}`) : undefined
    case 'fetch':
      return findDeniedFetch(words)
    case 'notes':
      return first !== undefined && notesWrites.has(first) ? named(`notes ${first}`) : undefined
    case 'reset':
      return findDeniedReset(words, context)
    case 'stash':
      return first === 'drop' || first === 'clear' ? named(`stash ${first}`) : undefined
    case 'clean':
      return args.some(arg => /^-[a-zA-Z]*f|^--force$/.test(arg)) ? named('clean -f') : undefined
    case 'restore':
      return !args.some(arg => /^(-S|--staged)$/.test(arg)) || args.some(arg => /^(-W|--worktree)$/.test(arg)) ? named('restore <path>') : undefined
    case 'worktree':
      return first === 'remove' && args.some(arg => /^(-f|--force)$/.test(arg)) ? named('worktree remove --force') : undefined
    case 'config': {
      const isWrite = !args.some(arg => configReads.test(arg))
        && (args.some(arg => configWriteFlags.test(arg)) || configWriteActions.has(operands[0] ?? '') || operands.length >= 2)
      const key = operands.find(arg => configRunsKey.test(arg))
      return isWrite && key !== undefined ? named(`config ${key}`) : undefined
    }
    default:
      return undefined
  }
}

/**
 * Names a git global option the closed list denies: `-c` or `--config-env` setting an alias or core.hooksPath.
 * @param globals - The words between git and its subcommand.
 * @returns The option, its tokens in backticks, or undefined.
 */
function findDeniedGlobal(globals: readonly string[]): string | undefined {
  const values = globals.flatMap((word, index) => {
    if (word === '-c' || word === '--config-env') return [{ option: word, value: globals[index + 1] ?? '' }]
    if (/^--config-env=/.test(word)) return [{ option: '--config-env', value: word.slice('--config-env='.length) }]
    return /^-c./.test(word) ? [{ option: '-c', value: word.slice(2) }] : []
  })
  const found = values.find(entry => configRunsKey.test(entry.value.split('=')[0] ?? ''))
  return found === undefined ? undefined : quoteToken(`git ${found.option} ${found.value.split('=')[0]}=`)
}

/**
 * Reads the directory git reads the repository from: the shell's, then each `-C` in turn; a `-C` that is not a literal, or a
 * `--git-dir` or `--work-tree`, which point elsewhere, leaves it unknown.
 * @param globals - The words between git and its subcommand.
 * @param from - The directory the shell stands in.
 * @returns The directory.
 */
function readGitDirectory(globals: readonly Word[], from: Directory): Directory {
  const pointer = globals.find(word => /^--(git-dir|work-tree)(=|$)/.test(word.text))
  if (pointer) return { path: '', isKnown: false, cause: { kind: 'git-dir', word: pointer.text } }
  return globals.reduce<Directory>((directory, word, index) => {
    if (globals[index - 1]?.text !== '-C' || !directory.isKnown) return directory
    if (isDynamic(word)) return { path: '', isKnown: false, cause: { kind: 'expansion', word: word.text } }
    return { path: word.text.startsWith('/') || directory.path === '' ? word.text : `${directory.path}/${word.text}`, isKnown: true }
  }, from)
}

/**
 * Names the endpoint a gh api call writes to when the closed list denies it: every REST call but a GET, or a GraphQL mutation or a query
 * the judge cannot read; one leading `/` is dropped before the endpoint is read.
 * @param args - The words after `gh api`.
 * @returns The denied call, its tokens in backticks, or undefined when it reads.
 */
function findDeniedApi(args: readonly Word[]): string | undefined {
  const endpoint = args.find((word, index) => !word.text.startsWith('-') && !ghApiValued.test(args[index - 1]?.text ?? ''))
  const path = endpoint?.text.replace(/^\//, '').replace(/\?.*$/, '')
  if (path === 'graphql' && endpoint?.expansion === undefined) return findGraphqlWrite(args)
  if (!isGhApiWrite(listTexts(args))) return undefined
  return endpoint === undefined || isDynamic(endpoint) ? `${quoteToken('gh api')} writing to a path that is not a literal` : quoteToken(`gh api ${path}`)
}

/**
 * Names what a gh command does that the closed list denies: any form outside the allowlist, whose action words must follow the
 * subcommand, a first word that is no builtin, which is an alias or an extension, a forced PR checkout, or a gh api write. Help passes
 * in any form, when its flag follows a word that is no option.
 * @param entry - The command.
 * @returns The denied form, its tokens in backticks, or undefined.
 */
function findDeniedGh(entry: SimpleCommand): string | undefined {
  const subcommand = entry.subcommand
  if (subcommand === undefined || subcommand.text === '--version') return undefined
  if (isDynamic(subcommand)) return `${quoteToken('gh')} with a subcommand that is not a literal`
  const args = dropGhRepository(entry.args)
  const words = [subcommand.text, ...listTexts(args)]
  // why: gh gives a flag that takes a value the next word even when it starts with `-`, so only a help flag after a word that is no option asks for help.
  if (words.some((word, index) => /^(--help|-h)$/.test(word) && !(words[index - 1] ?? '').startsWith('-'))) return undefined
  if (!ghBuiltins.has(subcommand.text)) return `${quoteToken(`gh ${subcommand.text}`)}, no command of gh ${ghVersion}: an alias or an extension`
  if (subcommand.text === 'api') return findDeniedApi(args)
  // why: the action word must follow the subcommand, since an option before it may take the next word as its value and leave gh another action.
  const form = ghAllowed.find(allowed => allowed.split(' ').every((part, index) => words[index] === part))
  const named = quoteToken(`gh ${words.slice(0, 2).join(' ')}`)
  if (form === undefined) return named
  return (form === 'pr checkout' || form === 'co') && args.some(word => forced.test(word.text)) ? `${named} --force` : undefined
}

/**
 * Names what a git command does that the closed list denies by its own forms: a global option, a subcommand that is not a literal, a
 * denied subcommand, or, with the aliases unreadable, a word that is no builtin and may hide any denied command.
 * @param entry - The command.
 * @param facts - The aliases and resolved operands.
 * @param from - The directory the shell stands in.
 * @returns The denied form, an operand to resolve first, or undefined.
 */
function judgeGit(entry: SimpleCommand, facts: ClosedListFacts, from: Directory): Judged {
  const subcommand = entry.subcommand
  const globals = entry.argv.slice(1).filter(word => subcommand === undefined || word.at < subcommand.at)
  const global = findDeniedGlobal(listTexts(globals))
  if (global) return global
  if (subcommand === undefined) return undefined
  if (isDynamic(subcommand)) return `${quoteToken('git')} with a subcommand that is not a literal`
  const denied = findDeniedGit(subcommand.text, entry.args, { commits: facts.commits, directory: readGitDirectory(globals, from) })
  if (denied) return denied
  return facts.aliases === null && !gitBuiltins.has(subcommand.text) ? `${quoteToken(`git ${subcommand.text}`)} (its aliases are unreadable)` : undefined
}

/**
 * Tells whether a command sets, or exports, a variable git reads its config from.
 * @param entry - The command.
 * @returns Whether it does.
 */
function setsConfigEnvironment(entry: SimpleCommand): boolean {
  const exported = exporters.has(nameHead(entry)) ? entry.args : []
  return [...entry.assignments, ...exported].some(word => configEnvironment.test(word.text))
}

/**
 * Tells whether a Bash line names git, gh or herdr where the doubt rule reads it: as the program of a command the walker reaches, inner
 * commands and shell-fed scripts included, or in what the walker cannot read; a heredoc body and an interpreter's code are data.
 * @param command - The raw Bash command.
 * @returns Whether the line is dangerous on doubt.
 */
export function namesDangerousTool(command: string): boolean {
  const visit = (entry: SimpleCommand): Judged => /^(git|gh|herdr)$/.test(nameHead(entry)) ? nameHead(entry) : undefined
  return walkLine(command, { visit, isStructural: true, aliases: {} }) !== undefined
}

/**
 * Writes an argv as a command line whose every word stays literal, for the judge.
 * @param argv - The program and its arguments.
 * @returns The command line.
 */
export const quoteArgv = (argv: readonly string[]): string => argv.map(quoteWord).join(' ')

/**
 * Judges a Bash command against the closed list of git and gh commands no agent session runs, in every session: commits, pushes,
 * history and ref rewrites, commands that destroy uncommitted work, any gh form outside its allowlist, and git once the line sets git's
 * config from the environment. Every command the walker reaches is judged, inner commands, git aliases and shell-fed scripts included,
 * in the directory its shell stands in, and what the walker cannot read is refused. A `git reset` or `git checkout` with one operand
 * needs that operand resolved first, which the verdict asks for.
 * @param command - The raw Bash command.
 * @param facts - The aliases, null when they could not be read, which denies every git word that is no builtin, and the resolved operands.
 * @returns The deny reason, the operand to resolve, or neither when the command may run.
 */
export function judgeClosedList(command: string, facts: ClosedListFacts): ClosedListVerdict {
  const track = createDirectoryTrack()
  const line = { isConfigSet: false }
  const judged = walkLine(command, {
    visit: (entry, scope) => {
      if (track.follow(entry, scope)) return undefined
      line.isConfigSet ||= setsConfigEnvironment(entry)
      const name = nameHead(entry)
      if (name === 'git' && line.isConfigSet) return `${quoteToken('git')} on a line that sets its config from the environment (${quoteToken('GIT_CONFIG_*')})`
      return name === 'git' ? judgeGit(entry, facts, track.read(scope)) : name === 'gh' ? findDeniedGh(entry) : undefined
    },
    isStructural: true,
    aliases: facts.aliases,
  })
  if (judged === undefined) return {}
  if (typeof judged !== 'string') return { unresolved: judged }
  return { deny: markForAgent(`This command is refused before it runs (it runs ${judged}): commits, pushes, merges, history and ref rewrites, `
    + 'commands that destroy uncommitted work, GitHub writes and PR merges are the user\'s, in every session. Prepare the command for the user to run; '
    + 'a delegated unit commits through the commit tool. If the line only reads, split it so each git or gh command is a plain command with literal words.') }
}
