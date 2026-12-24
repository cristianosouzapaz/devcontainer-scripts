import { processPlaceholder, splitLenient } from './lenient-split'
import { commandName, findShellCode, listShellOperands, parseShell, shellNames } from './shell-parse'
import type { SimpleCommand, Word } from './shell-parse'

/** The configured git aliases, each name with its expansion, or null when they could not be read. */
export type GitAliases = Readonly<Record<string, string>> | null

/** A `git reset` or `git checkout` operand the closed list needs resolved, in the directory git reads it in, '' for the session's. */
export interface Unresolved { operand: string; directory: string }

/** The shell a command runs in: a nested one, as a subshell or another process's shell, has the shell it started from as its parent. */
export interface Scope { parent?: Scope }

/**
 * Why the guards do not know a directory: a word that names it through an expansion or a glob, a bare `cd` or `pushd`, a git option
 * that names the repository by more than its directory, or the directory stack.
 */
export type DirectoryCause = { kind: 'expansion'; word: string } | { kind: 'bare'; command: string } | { kind: 'git-dir'; word: string } | { kind: 'stack' }

/** Where a shell stands: its path, '' for the session's directory and relative to it otherwise, or why the guards do not know it. */
export type Directory = { path: string; isKnown: true } | { path: ''; isKnown: false; cause: DirectoryCause }

/** The directory each shell of a line stands in, as its cd, pushd and popd change it. */
export interface DirectoryTrack {
  /** Reads where a shell stands: where its own last directory change left it, or where the shell it started from stood. */
  read: (scope: Scope) => Directory
  /** Follows a command that changes the shell's directory, telling whether it was one. */
  follow: (entry: SimpleCommand, scope: Scope) => boolean
}

/** A guard's answer to a command: why it is refused, an operand to resolve first, or nothing. */
export type Judged = string | Unresolved | undefined

/** What a guard asks of a line through the walker. */
export interface Walk {
  /** Judges one simple command the line runs, in the shell it runs in, before the walker reads the commands it runs in turn. */
  visit: (entry: SimpleCommand, scope: Scope) => Judged
  /** Judges a segment the parse cannot read, by its text without heredoc bodies and the construct that stopped the parse. */
  unreadable?: (line: string, construct: string) => Judged
  /** Whether the walker's own refusals of what it cannot read answer for the guard, as they do for the closed list and the doubt rule. */
  isStructural: boolean
  /** The git aliases whose expansions the walker reads; none for a guard that does not follow them. */
  aliases: GitAliases
}

// why: an alias that expands to itself, or inner commands nested without end, would never finish; a real line nests far less.
const maxDepth = 8
const shell = new RegExp(`^${shellNames}$`)
// why: a segment the parse cannot read that names one of these may move a ref, write the tracker or reach another session.
const dangerousTool = /(^|[^\w.-])(git|gh|herdr)(?![\w.-])/
/** Git's own commands, which no alias can shadow; a word outside them may be an alias or an external git-<word> program. */
export const gitBuiltins = new Set(['add', 'am', 'annotate', 'apply', 'archive', 'bisect', 'blame', 'branch', 'bugreport', 'bundle', 'cat-file', 'check-attr', 'check-ignore',
  'check-mailmap', 'check-ref-format', 'checkout', 'checkout-index', 'cherry', 'cherry-pick', 'clean', 'clone', 'column', 'commit', 'commit-graph', 'commit-tree', 'config',
  'count-objects', 'describe', 'diff', 'diff-files', 'diff-index', 'diff-tree', 'difftool', 'fetch', 'fetch-pack', 'filter-branch', 'fmt-merge-msg', 'for-each-ref',
  'for-each-repo', 'format-patch', 'fsck', 'gc', 'get-tar-commit-id', 'grep', 'hash-object', 'help', 'index-pack', 'init', 'interpret-trailers', 'log', 'ls-files',
  'ls-remote', 'ls-tree', 'mailinfo', 'mailsplit', 'maintenance', 'merge', 'merge-base', 'merge-file', 'merge-index', 'merge-tree', 'mergetool', 'mktag', 'mktree',
  'multi-pack-index', 'mv', 'name-rev', 'notes', 'pack-objects', 'pack-refs', 'patch-id', 'prune', 'prune-packed', 'pull', 'push', 'range-diff', 'read-tree', 'rebase',
  'reflog', 'remote', 'repack', 'replace', 'rerere', 'reset', 'restore', 'rev-list', 'rev-parse', 'revert', 'rm', 'send-pack', 'shortlog', 'show', 'show-branch',
  'show-index', 'show-ref', 'sparse-checkout', 'stash', 'status', 'stripspace', 'submodule', 'switch', 'symbolic-ref', 'tag', 'unpack-objects', 'update-index',
  'update-ref', 'update-server-info', 'var', 'verify-commit', 'verify-pack', 'verify-tag', 'version', 'whatchanged', 'worktree', 'write-tree'])
// why: xargs's options that take the next word as their value, so it is never read as the command xargs runs.
const xargsValued = /^(-[aEeIiLlnPsd]|--(arg-file|eof|replace|max-lines|max-args|max-procs|max-chars|delimiter|process-slot-var))$/
const findExec = new Set(['-exec', '-execdir', '-ok', '-okdir'])
// why: each runs its words, or a word holding a whole line, as a command, past options the walker does not model.
const runners = new Set(['stdbuf', 'flock', 'setsid', 'ionice', 'chrt', 'taskset', 'unbuffer', 'watch', 'script'])
const directoryChangers = new Set(['cd', 'pushd', 'popd'])
/** The word the walker gives the command xargs runs for the input xargs appends: an expansion, so no guard reads it as a literal. */
const xargsInput = '$_xargs'

/**
 * Quotes a token the way every refusal names it.
 * @param token - The token as written.
 * @returns The token in backticks.
 */
const quoteToken = (token: string): string => `\`${token}\``

/**
 * Quotes a word for a line the walker parses again, so its text stays one literal word.
 * @param text - The word's text.
 * @returns The word in single quotes.
 */
export const quoteWord = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`

/**
 * Names the program a simple command runs, without its directory.
 * @param entry - The command.
 * @returns The program's name, empty when the command runs none.
 */
export const nameHead = (entry: SimpleCommand): string => commandName(entry.argv[0]?.text ?? '')

/**
 * Tells whether an inner command's text starts with an expansion, so the walker cannot know what it runs.
 * @param text - The inner command as the outer shell hands it on.
 * @returns Whether its first word is not a literal.
 */
const isNonLiteral = (text: string): boolean => text.trim() === '' || /^\s*["']?[$`]/.test(text)

/**
 * Gives the walker's own refusal to the guards it answers for.
 * @param walk - The guard's walk.
 * @param reason - Why the walker cannot read what the line runs.
 * @returns The reason, or undefined for a guard the walker's refusals do not answer for.
 */
const refuse = (walk: Walk, reason: string): Judged => walk.isStructural ? reason : undefined

/**
 * Opens the shell a nested command runs in.
 * @param scope - The shell it starts from.
 * @returns The nested shell.
 */
const nestScope = (scope: Scope): Scope => ({ parent: scope })

/**
 * Walks an inner command; one whose first word is not a literal cannot be read.
 * @param text - The inner command as the outer command hands it on.
 * @param walk - The guard's walk.
 * @param depth - How deep the walker already reads.
 * @param scope - The shell it runs in.
 * @returns The first answer, or undefined.
 */
function walkInner(text: string, walk: Walk, depth: number, scope: Scope): Judged {
  if (isNonLiteral(text)) return refuse(walk, `an inner command that is not a literal (${quoteToken(text.trim() || '<empty>')}), which the guard cannot read`)
  return walkText(text, walk, depth + 1, false, scope)
}

/**
 * Walks the command words another process runs, as xargs, find -exec, a runner or herdr do, in a shell of its own; a shell's -c code or
 * an eval that holds the replace string runs whatever the input says, so it cannot be read.
 * @param words - The command and its words.
 * @param walk - The guard's walk.
 * @param depth - How deep the walker already reads.
 * @param scope - The shell the process starts from.
 * @param input - How xargs or find hands on its input: the string it replaces, or `append` when xargs appends it as further words.
 * @returns The first answer, or undefined.
 */
function walkWords(words: readonly Word[], walk: Walk, depth: number, scope: Scope, input?: { replace: string } | 'append'): Judged {
  if (words.length === 0) return undefined
  const head = commandName(words[0]!.text)
  const shellCode = shell.test(head) ? findShellCode(words)?.code : undefined
  const code = head === 'eval' ? words.slice(1) : shellCode === undefined ? [] : [shellCode]
  const replace = typeof input === 'object' ? input.replace : undefined
  if (replace !== undefined && code.some(word => word.text.includes(replace))) {
    return refuse(walk, `an inner command built from its input (${quoteToken(replace)}), which the guard cannot read`)
  }
  if (words[0]!.expansion !== undefined) return walkInner(words[0]!.text, walk, depth, nestScope(scope))
  // why: the appended input is one more operand of whatever command runs, behind env and git alike, which no guard may read as a literal.
  const appended = input === 'append' ? ` ${xargsInput}` : ''
  return walkText(`${words.map(word => quoteWord(word.text)).join(' ')}${appended}`, walk, depth + 1, false, nestScope(scope))
}

/**
 * Walks what a git command runs beyond itself: the command of submodule foreach and bisect run, and the expansion of an alias, looked up
 * by its lower-cased name as git does.
 * @param entry - The command.
 * @param walk - The guard's walk.
 * @param depth - How deep the walker already reads.
 * @param scope - The shell git runs in.
 * @returns The first answer, or undefined.
 */
function walkGit(entry: SimpleCommand, walk: Walk, depth: number, scope: Scope): Judged {
  const subcommand = entry.subcommand
  if (subcommand === undefined || subcommand.expansion !== undefined || subcommand.isGlob) return undefined
  const args = entry.args.map(word => word.text)
  // why: these run the rest of their words as a command in each submodule or at each bisection step.
  const runs = subcommand.text === 'submodule' ? args.indexOf('foreach') : subcommand.text === 'bisect' && args[0] === 'run' ? 0 : -1
  if (runs >= 0) {
    const words = entry.args.slice(runs + 1).filter(word => !/^(--recursive|-q|--quiet)$/.test(word.text))
    return words.length === 1 ? walkInner(words[0]!.text, walk, depth, nestScope(scope)) : walkWords(words, walk, depth, scope)
  }
  // why: git never lets an alias shadow a builtin, so only another word may be an alias.
  const expansion = gitBuiltins.has(subcommand.text) ? undefined : walk.aliases?.[subcommand.text.toLowerCase()]
  if (expansion === undefined) return undefined
  const rest = args.map(quoteWord).join(' ')
  const judged = expansion.startsWith('!') ? walkInner(`${expansion.slice(1)} ${rest}`, walk, depth, nestScope(scope))
    : walkText(`git ${expansion} ${rest}`, walk, depth + 1, false, scope)
  return typeof judged === 'string' ? `${quoteToken(`git ${subcommand.text}`)}, an alias that runs ${judged}` : judged
}

/**
 * Reads the string xargs replaces with its input: the value of -I or --replace, or `{}` for a bare -i or --replace.
 * @param args - The words after xargs.
 * @returns The replace string, or undefined when xargs appends its input instead.
 */
function readXargsReplace(args: readonly Word[]): string | undefined {
  const index = args.findIndex(word => /^(-I|-i|--replace)/.test(word.text))
  const word = args[index]?.text
  if (word === undefined) return undefined
  if (word === '-I') return args[index + 1]?.text
  const attached = /^(?:-I|-i|--replace=)(.+)$/.exec(word)?.[1]
  return attached ?? '{}'
}

/**
 * Finds where herdr's subcommand starts: the first word, or, behind leading options whose arity the walker does not know, the first
 * `pane run` or `workspace create`.
 * @param args - The words after herdr.
 * @returns The index of the subcommand, or undefined when leading options hide whether one runs a command.
 */
function findHerdrSubcommand(args: readonly string[]): number | undefined {
  if (!args[0]?.startsWith('-')) return 0
  const index = args.findIndex((arg, at) => (arg === 'pane' && args[at + 1] === 'run') || (arg === 'workspace' && args[at + 1] === 'create'))
  return index < 0 ? undefined : index
}

/**
 * Walks what a herdr command runs: only `pane run` and `workspace create … --` run a command; any other subcommand's text, such as what
 * `pane send-text` types, is data. Leading options with neither after them cannot be read.
 * @param entry - The command.
 * @param walk - The guard's walk.
 * @param depth - How deep the walker already reads.
 * @param scope - The shell herdr runs in.
 * @returns The first answer, or undefined.
 */
function walkHerdr(entry: SimpleCommand, walk: Walk, depth: number, scope: Scope): Judged {
  const all = entry.args.map(word => word.text)
  const start = findHerdrSubcommand(all)
  if (start === undefined) return refuse(walk, `${quoteToken('herdr')} with leading options the guard cannot read past to a command it runs`)
  const args = all.slice(start)
  const split = args.indexOf('--')
  const words = args[0] === 'pane' && args[1] === 'run' ? entry.args.slice(start + 3)
    : args[0] === 'workspace' && args[1] === 'create' && split >= 0 ? entry.args.slice(start + split + 1) : []
  return words.length === 1 ? walkInner(words[0]!.text, walk, depth, nestScope(scope)) : walkWords(words, walk, depth, scope)
}

/**
 * Walks the script a shell or source reads: a fed heredoc or here-string is walked as a script, in a shell of its own unless source
 * reads it, and one that is the output of a process substitution cannot be read.
 * @param entry - The command.
 * @param walk - The guard's walk.
 * @param depth - How deep the walker already reads.
 * @param scope - The shell the command runs in.
 * @returns The first answer, or undefined.
 */
function walkScript(entry: SimpleCommand, walk: Walk, depth: number, scope: Scope): Judged {
  const operand = listShellOperands(entry.argv)[0]
  const stdin = entry.redirects.findLast(redirect => /^0?<$/.test(redirect.operator))?.target
  const substituted = [operand, stdin].find(word => word?.text === processPlaceholder)
  if (substituted) return refuse(walk, `a script that is the output of a command (${quoteToken(`${nameHead(entry)} <(…)`)}), which the guard cannot read`)
  if (entry.script?.isUnknown) return refuse(walk, `a script ${quoteToken(nameHead(entry))} reads from a pipe whose text the line does not hold`)
  const own = shell.test(nameHead(entry)) ? nestScope(scope) : scope
  return entry.script?.isShell ? walkText(entry.script.text, walk, depth + 1, true, own) : undefined
}

/**
 * Walks one simple command: the guard's visit first, then what it runs in turn: git's runs and aliases, herdr's command runs, a shell's
 * fed script and -c code, eval, a runner, xargs and find's -exec; env and the other wrappers are already unwrapped by the parse. What
 * another process runs runs in a shell of its own; eval and source run in the command's own.
 * @param entry - The command.
 * @param walk - The guard's walk.
 * @param depth - How deep the walker already reads.
 * @param scope - The shell the command runs in.
 * @returns The first answer, or undefined.
 */
function walkCommand(entry: SimpleCommand, walk: Walk, depth: number, scope: Scope): Judged {
  const visited = walk.visit(entry, scope)
  if (visited) return visited
  const name = nameHead(entry)
  if (name === 'git') return walkGit(entry, walk, depth, scope)
  if (name === 'herdr') return walkHerdr(entry, walk, depth, scope)
  if (shell.test(name) && entry.inlineCode) return walkInner(entry.inlineCode.code.text, walk, depth, nestScope(scope))
  if (shell.test(name) || name === 'source' || name === '.') return walkScript(entry, walk, depth, scope)
  if (name === 'eval') return entry.args.length === 0 ? undefined : walkInner(entry.args.map(word => word.text).join(' '), walk, depth, scope)
  if (runners.has(name)) {
    const at = entry.args.findIndex(word => word.text === 'git' || word.text === 'gh')
    if (at >= 0) return walkWords(entry.args.slice(at), walk, depth, scope)
    return entry.args.filter(word => /\s/.test(word.text)).map(word => walkText(word.text, walk, depth + 1, false, nestScope(scope))).find(Boolean)
  }
  if (name === 'xargs') {
    const start = entry.args.findIndex((word, index) => !word.text.startsWith('-') && !xargsValued.test(entry.args[index - 1]?.text ?? ''))
    const replace = start < 0 ? undefined : readXargsReplace(entry.args.slice(0, start))
    return start < 0 ? undefined : walkWords(entry.args.slice(start), walk, depth, scope, replace === undefined ? 'append' : { replace })
  }
  if (name !== 'find') return undefined
  return entry.args.flatMap((word, index) => {
    if (!findExec.has(word.text)) return []
    const end = entry.args.findIndex((next, at) => at > index && (next.text === ';' || next.text === '+'))
    return [walkWords(entry.args.slice(index + 1, end < 0 ? undefined : end), walk, depth, scope, { replace: '{}' })]
  }).find(Boolean)
}

/**
 * Walks the commands of one parsed list; a command a pipe joins to another runs in a subshell (Bash manual 3.2.3), so it gets a shell of
 * its own.
 * @param commands - The commands, in line order.
 * @param walk - The guard's walk.
 * @param depth - How deep the walker already reads.
 * @param scope - The shell the list runs in.
 * @returns The first answer, or undefined.
 */
function walkCommands(commands: readonly SimpleCommand[], walk: Walk, depth: number, scope: Scope): Judged {
  return commands.map((entry, index) => {
    const isPiped = entry.isPiped || commands[index + 1]?.isPiped === true
    return walkCommand(entry, walk, depth, isPiped ? nestScope(scope) : scope)
  }).find(Boolean)
}

/**
 * Walks one command of a line the strict parse does not read. It is walked like any command when it parses; otherwise the guard's own
 * rule for an unreadable segment applies, then the walker's: an ANSI-C quoted program anywhere, a program that is not a literal on a line
 * that names git, gh or herdr or in a script a shell reads, and text that names git, gh or herdr cannot be read.
 * @param segment - The command, with and without its heredoc bodies.
 * @param isStrict - Whether a program that is not a literal cannot be read.
 * @param walk - The guard's walk.
 * @param depth - How deep the walker already reads.
 * @param scope - The shell the command runs in.
 * @returns The first answer, or undefined.
 */
function walkSegment(segment: { text: string; line: string }, isStrict: boolean, walk: Walk, depth: number, scope: Scope): Judged {
  const line = parseShell(segment.text)
  const judged = walkCommands(line.commands, walk, depth, scope)
  if (judged || line.kind === 'parsed') return judged
  const own = walk.unreadable?.(segment.line, line.construct)
  if (own) return own
  if (line.head?.expansion?.startsWith('$\'')) return refuse(walk, `a command whose program is ANSI-C quoted (${quoteToken(line.head.expansion)})`)
  if (isStrict && line.head) return refuse(walk, `a command whose program is not a literal (${quoteToken(line.head.text)}) on a line that names git, gh or herdr`)
  return dangerousTool.test(segment.line) ? refuse(walk, `a command the guard cannot parse (at ${quoteToken(line.construct)}) that names git, gh or herdr`) : undefined
}

/**
 * Walks a command line. A line the strict parse does not read, as one with a substitution, a loop, a subshell or a background job, is
 * split into the commands it runs, each walked on its own.
 * @param command - The line.
 * @param walk - The guard's walk.
 * @param depth - How deep the walker already reads.
 * @param isScript - Whether a shell reads the line as its script, where a program that is not a literal cannot be read.
 * @param scope - The shell the line runs in.
 * @returns The first answer, or undefined.
 */
function walkText(command: string, walk: Walk, depth: number, isScript: boolean, scope: Scope): Judged {
  if (depth > maxDepth) return refuse(walk, 'an alias or inner command nested too deep to read')
  const line = parseShell(command)
  if (line.kind === 'parsed') return walkCommands(line.commands, walk, depth, scope)
  const segments = splitLenient(command)
  // why: a body counts, since a heredoc read as a substitution's output and then run is code (Bash manual 3.7.1).
  const isStrict = isScript || dangerousTool.test(segments.map(segment => segment.text).join('\n'))
  const shells = new Map<string, Scope>()
  /**
   * Gives the shell a segment's path names, the same object for the same path.
   * @param path - The path of nested shells.
   * @returns The shell.
   */
  const scopeOf = (path: readonly number[]): Scope => {
    if (path.length === 0) return scope
    const key = path.join('.')
    const known = shells.get(key)
    if (known) return known
    const made = nestScope(scopeOf(path.slice(0, -1)))
    shells.set(key, made)
    return made
  }
  return segments.map(segment => walkSegment(segment, isStrict, walk, depth, scopeOf(segment.scope))).find(Boolean)
}

/**
 * Walks every simple command a Bash line runs, in line order: its own commands, the inner commands of a shell's -c, eval, xargs, find's
 * -exec, a runner, herdr's command runs and git's aliases and runs, and the scripts a here-doc or here-string feeds a shell or source;
 * a quoted heredoc body is data, and so is the code another interpreter runs. The guard's visit answers for each command, and the first
 * answer is the line's; what the walker cannot read answers for the guards that take its refusals.
 * @param command - The raw Bash command.
 * @param walk - The guard's walk.
 * @returns The first answer, or undefined when nothing on the line answers.
 */
export function walkLine(command: string, walk: Walk): Judged {
  return walkText(command, walk, 0, false, {})
}

/**
 * Tracks the directory each shell of a line stands in, as the walker reaches its cd, pushd and popd: a literal target moves it, any
 * other, a bare cd, `cd -` and popd leave it unknown, and a relative one from an unknown directory stays unknown. A shell nested in
 * another starts where that one stood, and its changes never reach it.
 * @returns The track.
 */
export function createDirectoryTrack(): DirectoryTrack {
  const changed = new Map<Scope, Directory>()
  /**
   * Reads where a shell stands.
   * @param scope - The shell.
   * @returns Its directory.
   */
  const read = (scope: Scope): Directory => changed.get(scope) ?? (scope.parent ? read(scope.parent) : { path: '', isKnown: true })
  return {
    read,
    follow: (entry, scope) => {
      if (!directoryChangers.has(nameHead(entry))) return false
      const from = read(scope)
      const target = entry.args.find(word => !word.text.startsWith('-') || word.text === '-')
      const cause: DirectoryCause | undefined = nameHead(entry) === 'popd' || target?.text === '-' ? { kind: 'stack' }
        : target === undefined ? { kind: 'bare', command: nameHead(entry) }
        : target.expansion !== undefined || target.isGlob ? { kind: 'expansion', word: target.text }
        : undefined
      const isAbsolute = !cause && !!target?.text.startsWith('/')
      changed.set(scope, cause ? { path: '', isKnown: false, cause }
        : !isAbsolute && !from.isKnown ? from
        : { path: isAbsolute || from.path === '' ? target?.text ?? '' : `${from.path}/${target?.text ?? ''}`, isKnown: true })
      return true
    },
  }
}

/**
 * Tells whether a line runs git anywhere the walker reaches, however its program word is quoted or escaped, so its aliases are worth
 * reading.
 * @param command - The raw Bash command.
 * @returns Whether a git command runs.
 */
export function reachesGit(command: string): boolean {
  return walkLine(command, { visit: entry => nameHead(entry) === 'git' ? 'git' : undefined, isStructural: false, aliases: {} }) !== undefined
}
