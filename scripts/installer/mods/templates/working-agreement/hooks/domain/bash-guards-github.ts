import { markForAgent } from './messages'
import { dropGhRepository } from './shell-parse'
import type { SimpleCommand, Word } from './shell-parse'
import { nameHead } from './shell-walk'
import { isGhApiWrite, listTexts, findInLine, quoteToken } from './bash-guards'

/** A field a gh api call sends: its option and pair as written, whether gh reads it typed, where a value starting with @ names a file, its key and its value. */
interface GhField {
  written: string
  isTyped: boolean
  key: string
  value: Word
}

const readOnlyPr = new Set(['view', 'list', 'checks', 'diff', 'status'])
// why: a gh api write to a repository's pulls opens, edits or merges a PR, as gh pr would.
const pullsPath = /(^|\/)pulls(\/|$)/

const issueWrites = new Set(['create', 'edit', 'close', 'reopen', 'comment', 'develop', 'transfer', 'delete'])
const labelWrites = new Set(['create', 'edit', 'delete', 'clone'])

/** Where an issue write is told to go instead of a raw gh call, with the tool each third-party skill uses. */
const issueBashDeny = markForAgent('Raw GitHub issue, label, milestone and dependency writes are denied — use the mod\'s tools: ' +
  'issue_create (to-spec: kind spec; to-tickets: kind ticket with parent and blockedBy; wayfinder: labels wayfinder:* with kind decision; triage: kind bug), ' +
  'issue_edit (triage label, type, priority, assignees, parent, milestone, blockedBy, title, body, reopen; removeLabels, removeAssignees, removeParent, ' +
  'removeMilestone, removeBlockedBy), issue_comment (triage briefs, wayfinder resolutions), issue_close (state reason), milestone (create, close); ' +
  'missing labels come from /flow setup-labels, which the user runs.')

/**
 * Tells whether a simple command is a gh call that writes issues, labels, milestones, sub-issues or dependencies.
 * @param entry - The command.
 * @returns Whether it writes one of them.
 */
function isIssueWrite(entry: SimpleCommand): boolean {
  const subcommand = entry.subcommand?.text
  const action = dropGhRepository(entry.args)[0]?.text ?? ''
  if (nameHead(entry) !== 'gh') return false
  if (subcommand === 'issue') return issueWrites.has(action)
  if (subcommand === 'label') return labelWrites.has(action)
  if (subcommand !== 'api') return false
  const args = listTexts(entry.args)
  const text = args.join(' ')
  if (args.some(arg => arg.replace(/^\//, '') === 'graphql')) return /\bmutation\b/.test(text) && /issue|label|milestone/i.test(text)
  return /\b(issues|labels|milestones|sub_issues?|dependencies)\b/.test(text) && isGhApiWrite(args)
}

/**
 * Tells whether a Bash command writes issues, labels, milestones, sub-issues or dependencies on GitHub, judging gh wherever the walker
 * finds it running.
 * @param command - The command line as the model wrote it.
 * @returns The deny reason, or undefined when it writes none of them.
 */
export function judgeIssueBash(command: string): string | undefined {
  return findInLine(command, entry => isIssueWrite(entry) ? issueBashDeny : undefined)
}

/**
 * Lists the fields a gh api call sends, from -f, -F, --field and --raw-field.
 * @param args - The words after `gh api`.
 * @returns Each field as written, its key and value, and whether gh reads it typed, where a value starting with @ is a file.
 */
function listGhFields(args: readonly Word[]): GhField[] {
  return args.flatMap((word, index) => {
    const long = /^(-f|-F|--field|--raw-field)(?:=(.*))?$/.exec(word.text)
    const short = long ? null : /^(-[fF])(.+)$/.exec(word.text)
    const flag = long?.[1] ?? short?.[1]
    const pair = long ? (long[2] === undefined ? args[index + 1] : { ...word, text: long[2] }) : short ? { ...word, text: short[2]! } : undefined
    if (flag === undefined || pair === undefined) return []
    const equals = pair.text.indexOf('=')
    return [{
      written: `${flag} ${pair.text}`, isTyped: flag === '-F' || flag === '--field',
      key: equals < 0 ? pair.text : pair.text.slice(0, equals), value: { ...pair, text: pair.text.slice(equals + 1) },
    }]
  })
}

/**
 * Names why a gh api graphql call may write. It passes only with an inline literal query that is no mutation; a raw `-f` field is a literal
 * even when it starts with @, and other typed fields beside that query pass unless one reads a file.
 * @param args - The words after `gh api`.
 * @returns The call and its cause, tokens in backticks, or undefined when it only reads.
 */
export function findGraphqlWrite(args: readonly Word[]): string | undefined {
  const call = quoteToken('gh api graphql')
  const fields = listGhFields(args)
  const query = fields.find(field => field.key === 'query')
  const fromFile = fields.find(field => field.isTyped && field.value.text.startsWith('@'))
  if (args.some(word => /^--input(=|$)/.test(word.text))) return `${call} with ${quoteToken('--input')}, whose body the guard cannot read`
  if (fromFile) return `${call} with a field read from a file (${quoteToken(fromFile.written)})`
  if (query === undefined) return `${call} with no inline ${quoteToken('query')} field`
  if (query.value.expansion !== undefined) return `${call} whose query holds ${quoteToken(query.value.expansion)}`
  return /\bmutation\b/.test(query.value.text) ? `${call} with a ${quoteToken('mutation')}` : undefined
}

/**
 * Names a PR write, a gh pr call beyond view, list, checks, diff and status or a gh api write to pulls, which a delegated unit leaves to the user.
 * @param command - The raw Bash command.
 * @returns The offending call, its tokens in backticks, or undefined when the command may run.
 */
export function findUnitPrWrite(command: string): string | undefined {
  const isGh = (entry: SimpleCommand, subcommand: string): boolean => nameHead(entry) === 'gh' && entry.subcommand?.text === subcommand
  return findInLine(command, entry => {
    if (isGh(entry, 'pr') && !readOnlyPr.has(dropGhRepository(entry.args)[0]?.text ?? '')) return quoteToken('gh pr')
    // why: gh's built-in alias co is pr checkout.
    if (isGh(entry, 'co')) return quoteToken('gh co')
    return isGh(entry, 'api') && entry.args.some(word => pullsPath.test(word.text)) && isGhApiWrite(listTexts(entry.args)) ? quoteToken('gh api') : undefined
  })
}
