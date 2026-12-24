import { markForAgent } from './messages'
import type { SimpleCommand, Word } from './shell-parse'
import { describeOutsideTable, findWriteCommand, listWrittenOperands, recordsPath } from './shell-table'
import { createDirectoryTrack, nameHead } from './shell-walk'
import type { Directory } from './shell-walk'
import { findInLine, isHerdrTyping } from './bash-guards'

const mailboxPath = /\/working-agreement\/mail(\/|\b)/
// why: These redirections open their target for writing; `>&` and `<&` with a descriptor only duplicate it.
const writeRedirect = /^(\d*(>|>>|>\||<>|>&)|&>|&>>)$/

const recordsRule = 'The mod\'s records, the mailbox among them, are written only by the mod: send messages and take steps with the mod\'s tools, '
  + 'and never write, move or remove a file under the working-agreement records directory directly.'

const recordsDeny = markForAgent(recordsRule)
// why: a shell construct the parser does not read can be split away from the commands that name the records; a program or form outside the table cannot, so the way out is a known reader.
const splitAdvice = 'If it only reads, split it so each command that names the records is a plain command with literal operands.'

const readAdvice = 'If it only reads, read the records with cat, grep or jq, or with the Read tool.'
// why: a form outside the table, such as git commit, may name the records only as text, which a file carries instead.
const formAdvice = 'If it only names the records as text, such as in a commit message, pass that text from a file (git commit -F) or split it '
  + 'onto a line of its own; if it reads them, use cat, grep or jq, or the Read tool.'

/**
 * Tells whether a path names the records directory, after collapsing the `//` and `/./` that would hide it.
 * @param path - The path as written.
 * @returns Whether it lies under the records directory.
 */
const namesRecords = (path: string): boolean => recordsPath.test(path.replace(/\/(\.?\/)+/g, '/'))

/**
 * Names what a word holds that the guard cannot resolve to a path: an expansion, or the word itself when it is a glob.
 * @param word - The word.
 * @returns The expansion or the glob as written, or undefined when the word is literal.
 */
const describeDynamic = (word: Word): string | undefined => word.expansion ?? (word.isGlob ? word.text : undefined)

/**
 * Explains a refusal of a write under the records that the parsed command makes.
 * @param token - The command or redirection that writes, as written.
 * @returns The deny reason.
 */
const writesRecordsDeny = (token: string): string => markForAgent(`${recordsRule} This command writes there through \`${token}\`.`)

/**
 * Explains a refusal of a line that names the records but holds what the guard does not analyse: it says no write was seen, only
 * that none can be ruled out.
 * @param reason - What the line holds, naming the construct.
 * @param advice - What to do instead, true for that construct.
 * @returns The deny reason.
 */
const unanalysedRecordsDeny = (reason: string, advice = splitAdvice): string => markForAgent(`${recordsRule} This line names the records directory and ${reason}, `
  + `so a write under the records cannot be ruled out. ${advice}`)

/**
 * Judges one command against the records: a write redirection, or a written operand of a command in the table, under them is refused,
 * naming its token; after a directory change the guard cannot rule out of the records, a relative one counts as under them. An expansion
 * or a glob there, inline code or code a heredoc feeds an interpreter, which may write wherever it likes, typing through herdr, or a
 * command outside the closed table is refused as unanalysed, naming it. A shell's fed script is walked as commands of its own.
 * @param entry - The command.
 * @param where - The directory the shell stands in at this command; one the guard does not know may lie under the records.
 * @returns The deny reason, or undefined when the command writes nothing under the records.
 */
function judgeRecordsCommand(entry: SimpleCommand, where: Directory): string | undefined {
  // why: only a literal path is known to be written; one the shell still expands may match nothing, so it is refused as unanalysed.
  const isRelativeRecord = (path: string): boolean => !/^[/~]/.test(path) && (!where.isKnown || (where.path !== '' && namesRecords(`${where.path}/${path}`)))
  const isLiteralRecord = (word: Word): boolean => describeDynamic(word) === undefined && (namesRecords(word.text) || isRelativeRecord(word.text))
  for (const redirect of entry.redirects) {
    const isDuplicate = redirect.operator.endsWith('>&') && /^(\d+-?|-)$/.test(redirect.target.text)
    if (!writeRedirect.test(redirect.operator) || isDuplicate) continue
    if (isLiteralRecord(redirect.target)) return writesRecordsDeny(redirect.operator)
    const dynamic = describeDynamic(redirect.target)
    if (dynamic) return unanalysedRecordsDeny(`the target of \`${redirect.operator}\` holds \`${dynamic}\`, which the guard does not expand`)
  }
  if (isHerdrTyping(entry)) return unanalysedRecordsDeny('types text through `herdr`, which then runs in another terminal the guard does not analyse')
  if (entry.script?.isShell && !entry.script.isUnknown) return undefined
  const outside = describeOutsideTable(entry)
  const write = outside === undefined ? findWriteCommand(entry) : undefined
  const written = write === undefined ? [] : listWrittenOperands(entry)
  if (write !== undefined && written.some(isLiteralRecord)) return writesRecordsDeny(write)
  const dynamic = written.map(describeDynamic).find(Boolean)
  if (dynamic) return unanalysedRecordsDeny(`an operand of \`${write}\` holds \`${dynamic}\`, which the guard does not expand`)
  const inline = entry.inlineCode
  if (inline) return unanalysedRecordsDeny(`runs inline code through \`${inline.flag}\`, which the guard does not analyse`)
  if (entry.script?.isUnknown) return unanalysedRecordsDeny(`runs \`${nameHead(entry)}\` on a script a pipe feeds it, which the guard does not analyse`)
  if (entry.script) {
    const fed = entry.redirects.findLast(redirect => /^0?(<<-?|<<<)$/.test(redirect.operator))?.operator.replace(/^0/, '') ?? '|'
    return unanalysedRecordsDeny(`runs code fed through \`${fed}\`, which the guard does not analyse`)
  }
  if (outside === undefined) return undefined
  return outside.isProgram
    ? unanalysedRecordsDeny(`runs \`${outside.construct}\`, which is not in the guard's table of known commands`, readAdvice)
    : unanalysedRecordsDeny(`uses \`${outside.construct}\`, a form outside the guard's table of known commands`, formAdvice)
}

/**
 * Refuses a command that writes under the records directory, as a best effort: a shell can always reach the file some other way.
 * Only a line that names the records path, heredoc bodies included, is judged, command by command as the walker reaches them, and a
 * mention of the path is never a write. A cd or pushd into the records, or to a directory the guard cannot resolve, makes the relative
 * paths written after it in the same shell count as under the records, and a cd in a nested shell, as a subshell, a substitution, a group
 * a pipe joins or another process's code, never moves the shell around it; a segment the parse cannot read is refused, naming its construct, since no write
 * can be ruled out. A line that hides the path, as `.gi?/working-agreement` or `$d/working-agreement` do, is not judged at all.
 * @param command - The raw Bash command.
 * @returns The deny reason, or undefined when the command does not write there.
 */
export function judgeRecordsBash(command: string): string | undefined {
  if (!recordsPath.test(command)) return undefined
  // why: the walker reaches the commands in the order they run, so each write is judged in the directory its shell stands in then.
  const track = createDirectoryTrack()
  return findInLine(command, (entry, scope) => track.follow(entry, scope) ? undefined : judgeRecordsCommand(entry, track.read(scope)),
    (_line, construct) => unanalysedRecordsDeny(`contains \`${construct}\`, which the guard does not analyse`))
}

/**
 * Refuses a file tool's write under the mailbox directory; the file tools' own judgement refuses the rest of the records directory.
 * @param path - The path the tool writes.
 * @returns The deny reason, or undefined when the path is elsewhere.
 */
export function judgeMailboxWrite(path: string): string | undefined {
  return mailboxPath.test(path) ? recordsDeny : undefined
}
