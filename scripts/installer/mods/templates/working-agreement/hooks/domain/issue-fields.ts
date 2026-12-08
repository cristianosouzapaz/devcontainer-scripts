import { isIssueNumber, isNonEmptyString, isRecord, isStringArray, rejectUnknownFields } from '../lib/guards'
import { fail, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { costs } from './review-table'

/** A label `/flow setup-labels` creates or updates, with its optional color and description. */
export interface LabelSpec { color?: string; description?: string }

/** The validated `issues` section of `.claude/working-agreement.json`, defaults applied. */
export interface IssuesConfig {
  title: RegExp; sections: Record<string, string[]>; types: string[]; priorities: string[]
  labels: Record<string, LabelSpec>; milestone?: string; project?: string; nativeTypes: Record<string, string>
}

/** The fields an issue write sets, as the tool call carries them; every one is optional until a tool requires it. */
export interface IssueInput {
  number?: number; title?: string; kind?: string; sections?: Record<string, string>; type?: string; priority?: string
  triage?: string; labels?: string[]; assignees?: string[]; milestone?: string; project?: string; parent?: number; blockedBy?: number[]
  state?: string; reason?: string; duplicateOf?: number; comment?: string; body?: string; alternatives?: string; cost?: string
  removeBlockedBy?: number[]; removeParent?: boolean; removeMilestone?: boolean; removeLabels?: string[]; removeAssignees?: string[]
}

/** A label family an issue carries exactly one of. */
interface LabelFamily { family: 'triage' | 'type' | 'priority'; allowed: string[] }

/** The labels an issue write applies and the body it writes, once the fields passed. */
interface CheckedFields { labels: string[]; body?: string }

/** The triage labels; every issue carries exactly one. */
export const triageLabels = ['needs-triage', 'needs-info', 'ready-for-agent', 'ready-for-human', 'wontfix']

/** The label an issue carries while it holds an open delegated decision: required, neither reviewed nor closed. */
export const reviewLabel = 'delegated-review'

const defaultLabels: Record<string, LabelSpec> = {
  'needs-triage': { color: 'd4c5f9', description: 'Needs evaluation before work can start' },
  'needs-info': { color: 'fbca04', description: 'Waiting for more information from the reporter' },
  'ready-for-agent': { color: '0e8a16', description: 'Spec is complete and ready to be implemented' },
  'ready-for-human': { color: '0e8a16', description: 'Ready, but needs a human decision or interview first' },
  wontfix: { color: 'ffffff', description: 'Will not be worked on' },
  [reviewLabel]: { color: 'c5def5', description: 'Has required delegated decisions the user has not reviewed yet' },
  'type::build': { color: '6c757d', description: 'Build system or dependencies' },
  'type::chore': { color: 'adb5bd', description: 'Maintenance, no src/test change' },
  'type::ci': { color: '495057', description: 'CI configuration' },
  'type::config': { color: '795548', description: 'Configuration changes' },
  'type::docs': { color: '1f75cb', description: 'Documentation only' },
  'type::feat': { color: '2da160', description: 'New feature' },
  'type::fix': { color: 'd9534f', description: 'Bug fix' },
  'type::perf': { color: 'f0ab00', description: 'Performance improvement' },
  'type::refactor': { color: '8e44ad', description: 'Code change that neither fixes a bug nor adds a feature' },
  'type::revert': { color: '212529', description: 'Reverts a previous commit' },
  'type::style': { color: 'e91e8c', description: 'Formatting, no logic change' },
  'priority::high': { color: 'c0392b', description: 'Blocks or should merge soon' },
  'priority::medium': { color: 'e67e22', description: 'Normal priority' },
  'priority::low': { color: '7f8c8d', description: 'Nice to have, no rush' },
}
// why: absent lists default to the Conventional Commit types and three priorities, so an unconfigured repository is as strict as a configured one; [] opts out.
const defaultTypes = ['build', 'chore', 'ci', 'config', 'docs', 'feat', 'fix', 'perf', 'refactor', 'revert', 'style']
const defaultPriorities = ['high', 'medium', 'low']

const defaultSections: Record<string, string[]> = {
  spec: ['Problem', 'Solution', 'Acceptance criteria'],
  ticket: ['Parent', 'What to build', 'Acceptance criteria', 'Blocked by'],
  bug: ['Observed', 'Expected', 'Evidence', 'Impact'],
  decision: [],
}

const defaultTitle = '^[a-z]+(\\([^()\\s]+\\))?!?: \\S.*$'
/** The state reasons an issue may close with. */
export const closeReasons = ['completed', 'not planned', 'duplicate']
/** Where a refusal over a missing label sends the agent. */
export const setupHint = 'the user runs /flow setup-labels to create the configured labels'
/** The JSON schema of an issue number. */
export const issueNumber = { type: 'integer', minimum: 1 }
const issueFields = {
  title: { type: 'string', minLength: 1, description: 'Conventional-Commit style "type(scope): summary" unless issues.title says otherwise; issues with a wayfinder:* label are exempt.' },
  kind: { type: 'string', description: 'Which configured sections the body needs: spec, ticket, bug, decision, or a kind from issues.sections.' },
  sections: { type: 'object', additionalProperties: { type: 'string', minLength: 1 }, description: 'The body: each heading mapped to its markdown, in order; the kind\'s sections are required.' },
  type: { type: 'string', description: 'Sets the type::<type> label and the native type it maps to (issues.nativeTypes, else fix -> Bug, feat -> Feature, any other -> Task; '
    + 'one the repository lacks is skipped and named); required when issues.types is configured.' },
  priority: { type: 'string', description: 'Sets the priority::<priority> label; required when issues.priorities is configured.' },
  triage: { type: 'string', enum: triageLabels },
  labels: { type: 'array', items: { type: 'string', minLength: 1 }, description: 'Other labels to add, e.g. wayfinder:map.' },
  assignees: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 }, description: 'Logins to assign; @me by default on create.' },
  milestone: { type: 'string', minLength: 1, description: 'An existing milestone\'s title. Left out when the call gives the issue a new parent, an issue without a milestone takes '
    + 'the parent\'s open milestone; a closed one is named and not taken. On create, issues.milestone applies when neither gives one.' },
  project: { type: 'string', minLength: 1, description: 'A Projects v2 title.' },
  parent: { ...issueNumber, description: 'Makes the issue a native sub-issue of this one; when the call gives it a new parent, an issue without a milestone takes the parent\'s open milestone.' },
  blockedBy: { type: 'array', items: issueNumber, description: 'Native blocked-by dependencies to add.' },
}
const issueDecisionFields = {
  alternatives: { type: 'string', minLength: 1, description: 'For a delegated decision this write records: the alternatives considered.' },
  reason: { type: 'string', minLength: 1, description: 'For a delegated decision this write records: its Reason.' },
  cost: { type: 'string', enum: costs, description: 'For a delegated decision this write records: its cost of going back.' },
}
// why: a removal is its own parameter, never a sentinel value of the field it clears, so a typo cannot clear a field.
const removalFields = {
  removeBlockedBy: { type: 'array', items: issueNumber, description: 'Native blocked-by dependencies to remove.' },
  removeParent: { type: 'boolean', enum: [true], description: 'Removes the native parent.' },
  removeMilestone: { type: 'boolean', enum: [true], description: 'Clears the milestone; the same call does not take the parent\'s.' },
  removeLabels: { type: 'array', items: { type: 'string', minLength: 1 }, description: 'Labels to remove; triage, type, priority, wayfinder:* and delegated-review labels are refused.' },
  removeAssignees: { type: 'array', items: { type: 'string', minLength: 1 }, description: 'Logins to unassign; an edit that would leave no assignee is refused, so a replacement goes in assignees in the same call.' },
}
/** Each issue tool's input schema: the tool registers it, and readIssueInput refuses a field another issue tool takes and it does not. */
export const issueToolSchemas = {
  issue_create: { type: 'object', properties: { ...issueFields, ...issueDecisionFields }, required: ['title', 'kind', 'sections', 'triage'], additionalProperties: false },
  issue_edit: { type: 'object', properties: { number: issueNumber, ...issueFields, ...removalFields, ...issueDecisionFields, state: { type: 'string', enum: ['open'] } },
    required: ['number'], additionalProperties: false },
  issue_close: { type: 'object', properties: { number: issueNumber, reason: { type: 'string', enum: closeReasons },
    duplicateOf: issueNumber, comment: { type: 'string', minLength: 1 } }, required: ['number', 'reason'], additionalProperties: false },
  issue_comment: { type: 'object', properties: { number: issueNumber, body: { type: 'string', minLength: 1 } }, required: ['number', 'body'], additionalProperties: false },
}

/**
 * Reads an optional list of non-empty names.
 * @param value - The untrusted value.
 * @param path - Its JSON path.
 * @returns The names, empty when absent.
 */
function names(value: unknown, path: string): string[] {
  if (value === undefined) return []
  if (!isStringArray(value) || value.some(item => !item)) throw new Error(`${path}: expected an array of non-empty strings`)
  return value
}

/**
 * Reads an optional object whose every value passes a check.
 * @param value - The untrusted value.
 * @param path - Its JSON path.
 * @param check - Validates one entry's value.
 * @returns The object, empty when absent.
 */
function entries<T>(value: unknown, path: string, check: (item: unknown, path: string) => T): Record<string, T> {
  if (value === undefined) return {}
  if (!isRecord(value)) throw new Error(`${path}: expected an object`)
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, check(item, `${path}.${key}`)]))
}

/**
 * Reads an optional non-empty string.
 * @param value - The untrusted value.
 * @param path - Its JSON path.
 * @returns The string, or undefined when absent.
 */
function optionalText(value: unknown, path: string): string | undefined {
  if (value !== undefined && !isNonEmptyString(value)) throw new Error(`${path}: expected a non-empty string`)
  return value
}

/**
 * Compiles the title pattern.
 * @param source - The pattern's source.
 * @returns The pattern; an invalid one throws with its JSON path.
 */
function compileTitle(source: string): RegExp {
  try { return new RegExp(source) } catch { throw new Error('issues.title: invalid regular expression') }
}

/**
 * Validates the `issues` section and supplies the defaults for what it leaves out.
 * @param section - The section, or undefined when the config has none.
 * @returns The config; a malformed section throws with its JSON path.
 */
export function parseIssuesConfig(section: unknown): IssuesConfig {
  const value = section === undefined ? {} : section
  if (!isRecord(value)) throw new Error('issues: expected an object')
  rejectUnknownFields(value, ['title', 'sections', 'types', 'priorities', 'labels', 'milestone', 'project', 'nativeTypes'], 'issues')
  const title = compileTitle(optionalText(value.title, 'issues.title') ?? defaultTitle)
  const labels = entries(value.labels, 'issues.labels', (item, path) => {
    if (!isRecord(item)) throw new Error(`${path}: expected an object`)
    rejectUnknownFields(item, ['color', 'description'], path)
    if (item.color !== undefined && (typeof item.color !== 'string' || !/^[0-9a-fA-F]{6}$/.test(item.color))) throw new Error(`${path}.color: expected six hexadecimal digits`)
    return { ...(item.color === undefined ? {} : { color: item.color }), ...(item.description === undefined ? {} : { description: optionalText(item.description, `${path}.description`) }) }
  })
  const types = value.types === undefined ? defaultTypes : names(value.types, 'issues.types')
  const priorities = value.priorities === undefined ? defaultPriorities : names(value.priorities, 'issues.priorities')
  // why: types and priorities are the values an issue may take; a label key only styles one, so a key naming no value is a typo.
  const declared = new Set(listLabelFamilies({ types, priorities }).flatMap(({ allowed }) => allowed))
  const isUndeclared = (name: string): boolean => /^(type|priority)::/.test(name) && !declared.has(name)
  const stray = Object.keys(labels).find(isUndeclared)
  if (stray !== undefined) throw new Error(`issues.labels.${stray}: not declared in issues.types or issues.priorities`)
  return {
    title,
    sections: { ...defaultSections, ...entries(value.sections, 'issues.sections', names) },
    types,
    priorities,
    labels: Object.fromEntries(Object.entries({ ...defaultLabels, ...labels }).filter(([name]) => !isUndeclared(name))),
    ...(value.milestone === undefined ? {} : { milestone: optionalText(value.milestone, 'issues.milestone') }),
    ...(value.project === undefined ? {} : { project: optionalText(value.project, 'issues.project') }),
    nativeTypes: entries(value.nativeTypes, 'issues.nativeTypes', (item, path) => optionalText(item, path) ?? ''),
  }
}

/**
 * Lists the label families every issue carries exactly one of: triage, then type and priority when any is configured.
 * @param config - The configured types and priorities.
 * @returns Each family with its labels.
 */
function listLabelFamilies(config: Pick<IssuesConfig, 'types' | 'priorities'>): LabelFamily[] {
  return [
    { family: 'triage', allowed: triageLabels },
    ...(config.types.length ? [{ family: 'type' as const, allowed: config.types.map(type => `type::${type}`) }] : []),
    ...(config.priorities.length ? [{ family: 'priority' as const, allowed: config.priorities.map(priority => `priority::${priority}`) }] : []),
  ]
}

/**
 * Tells a wayfinder decision issue, which is exempt from the title pattern and the body sections.
 * @param labels - The issue's labels.
 * @returns Whether a `wayfinder:*` label is among them.
 */
const isDecisionIssue = (labels: string[]): boolean => labels.some(label => label.startsWith('wayfinder:'))

/**
 * Lists every label `/flow setup-labels` creates or updates: the styled ones, then each family label left unstyled.
 * @param config - The issues config.
 * @returns The labels by name, in a stable order.
 */
export function listSetupLabels(config: IssuesConfig): [string, LabelSpec][] {
  const unstyled = listLabelFamilies(config).flatMap(({ allowed }) => allowed).filter(name => !(name in config.labels))
  return [...Object.entries(config.labels), ...unstyled.map((name): [string, LabelSpec] => [name, {}])]
}

/**
 * Reads an issue tool call's fields, refusing a field another issue tool takes and this one does not, and a value of the wrong shape.
 * @param tool - The issue tool called.
 * @param args - The call's arguments.
 * @returns The fields, or the first foreign or malformed one.
 */
export function readIssueInput(tool: keyof typeof issueToolSchemas, args: Record<string, unknown>): Result<IssueInput> {
  const own = Object.keys(issueToolSchemas[tool].properties)
  // why: the event carries the engine's own keys beside the arguments, and the engine may add more, so only another issue tool's field is foreign.
  const foreign = Object.keys(args).find(key => !own.includes(key) && Object.values(issueToolSchemas).some(schema => Object.hasOwn(schema.properties, key)))
  if (foreign !== undefined) return fail(`${foreign} is not a field of ${tool}.`)
  const input: Record<string, unknown> = {}
  for (const key of ['title', 'kind', 'type', 'priority', 'triage', 'milestone', 'project', 'state', 'reason', 'comment', 'body', 'alternatives', 'cost']) {
    if (args[key] === undefined) continue
    if (!isNonEmptyString(args[key])) return fail(`${key} must be a non-empty string.`)
    input[key] = args[key]
  }
  for (const key of ['number', 'parent', 'duplicateOf']) {
    if (args[key] === undefined) continue
    if (!isIssueNumber(args[key])) return fail(`${key} must be an issue number.`)
    input[key] = args[key]
  }
  for (const key of ['labels', 'assignees', 'removeLabels', 'removeAssignees']) {
    if (args[key] === undefined) continue
    if (!isStringArray(args[key]) || args[key].some(item => !item)) return fail(`${key} must be a list of non-empty strings.`)
    input[key] = args[key]
  }
  for (const key of ['blockedBy', 'removeBlockedBy']) {
    const value = args[key]
    if (value === undefined) continue
    if (!Array.isArray(value) || !value.every(isIssueNumber)) return fail(`${key} must be a list of issue numbers.`)
    input[key] = value
  }
  for (const key of ['removeParent', 'removeMilestone']) {
    if (args[key] === undefined) continue
    if (args[key] !== true) return fail(`${key} must be true; leave it out to keep the ${key === 'removeParent' ? 'parent' : 'milestone'}.`)
    input[key] = true
  }
  if (args.sections !== undefined) {
    if (!isRecord(args.sections) || !Object.values(args.sections).every(isNonEmptyString)) return fail('sections must map each heading to non-empty markdown.')
    input.sections = args.sections
  }
  if (input.state !== undefined && input.state !== 'open') return fail('state can only be "open" (reopen); issue_close closes.')
  return succeed(input as IssueInput)
}

/**
 * Writes the body from its sections after checking the kind's configured headings are all there.
 * @param config - The issues config.
 * @param kind - The issue's kind.
 * @param sections - Each heading's markdown, in body order.
 * @returns The body, or the refusal naming the kind's sections.
 */
function composeBody(config: IssuesConfig, kind: string | undefined, sections: Record<string, string>): Result<string> {
  const required = kind === undefined ? undefined : config.sections[kind]
  if (!required) return fail(`kind must be one of: ${Object.keys(config.sections).join(', ')}.`)
  const missing = required.filter(heading => !sections[heading]?.trim())
  if (missing.length) return fail(`A ${kind} body needs the sections ${required.join(' / ')}; missing: ${missing.join(', ')}.`)
  return succeed(Object.entries(sections).map(([heading, text]) => `## ${heading}\n\n${text.trim()}`).join('\n\n'))
}

/**
 * Picks the one label of a family the issue ends with: the requested one, or the one it keeps.
 * @param family - What the label is, for the refusal.
 * @param allowed - The family's labels.
 * @param requested - The label the call sets, if any.
 * @param current - The labels the issue has now.
 * @returns The labels it ends with from this family.
 */
function pickOne(family: string, allowed: string[], requested: string | undefined, current: string[]): Result<string[]> {
  if (requested !== undefined && !allowed.includes(requested)) return fail(`${family} must be one of: ${allowed.join(', ')}.`)
  const kept = requested === undefined ? current.filter(label => allowed.includes(label)) : [requested]
  return kept.length === 1 ? succeed(kept) : fail(`Exactly one ${family} label is required (one of: ${allowed.join(', ')}).`)
}

/**
 * Checks an issue's fields against the config and the repository's live labels, and lists the labels it ends with.
 * @param config - The issues config.
 * @param input - The call's fields.
 * @param repoLabels - The repository's label names.
 * @param current - The issue's labels now, empty for a new issue.
 * @returns The final labels and the body to write, or the refusal.
 */
export function checkIssueFields(config: IssuesConfig, input: IssueInput, repoLabels: ReadonlySet<string>, current: string[] = []): Result<CheckedFields> {
  const extra = input.labels ?? []
  if (input.title !== undefined && !isDecisionIssue([...extra, ...current]) && !config.title.test(input.title)) return fail(`The title must match ${config.title.source} (e.g. "feat(scope): summary").`)
  const requested = { triage: input.triage, type: input.type && `type::${input.type}`, priority: input.priority && `priority::${input.priority}` }
  const families = listLabelFamilies(config)
  if (input.type !== undefined && !config.types.length) return fail('No issue types are configured (issues.types), so type cannot be set.')
  if (input.priority !== undefined && !config.priorities.length) return fail('No priorities are configured (issues.priorities), so priority cannot be set.')
  const owned = families.flatMap(({ allowed }) => allowed)
  const stray = extra.find(label => owned.includes(label))
  if (stray) return fail(`${stray} is set through triage, type or priority, not labels.`)
  const labels: string[] = []
  for (const { family, allowed } of families) {
    const absent = allowed.filter(label => !repoLabels.has(label))
    if (family !== 'triage' && absent.length) return fail(`The repository lacks the configured ${family} labels ${absent.join(', ')} — ${setupHint}.`)
    const picked = pickOne(family, allowed, requested[family], current)
    if (!picked.isOk) return picked
    labels.push(...picked.value)
  }
  const missing = [...labels, ...extra].filter(label => !repoLabels.has(label))
  if (missing.length) return fail(`The repository lacks the labels ${missing.join(', ')} — ${setupHint}.`)
  const kept = current.filter(label => !owned.includes(label))
  const final = [...new Set([...kept, ...labels, ...extra])]
  if (input.sections === undefined) return input.kind === undefined ? succeed({ labels: final }) : fail('kind is given without sections.')
  const body = composeBody(config, input.kind, input.sections)
  return body.isOk ? succeed({ labels: final, body: body.value }) : body
}

/**
 * Refuses an edit that both adds and removes the same thing, or removes a label only its own field or a delegated review changes.
 * @param config - The issues config.
 * @param input - The call's fields.
 * @returns The refusal, or undefined when the removals stand.
 */
export function findRemovalConflict(config: IssuesConfig, input: IssueInput): string | undefined {
  if (input.parent !== undefined && input.removeParent) return 'parent and removeParent contradict each other: pass one of them.'
  if (input.milestone !== undefined && input.removeMilestone) return 'milestone and removeMilestone contradict each other: pass one of them.'
  const blocker = input.blockedBy?.find(number => input.removeBlockedBy?.includes(number))
  if (blocker !== undefined) return `#${blocker} is in both blockedBy and removeBlockedBy: pass it in one of them.`
  const label = input.labels?.find(name => input.removeLabels?.includes(name))
  if (label !== undefined) return `${label} is in both labels and removeLabels: pass it in one of them.`
  const login = input.assignees?.find(name => input.removeAssignees?.some(each => each.toLowerCase() === name.toLowerCase()))
  if (login !== undefined) return `${login} is in both assignees and removeAssignees: pass it in one of them.`
  const owned = listLabelFamilies(config).flatMap(({ allowed }) => allowed)
  const family = input.removeLabels?.find(name => owned.includes(name) || /^(type|priority)::/.test(name))
  if (family !== undefined) return `removeLabels cannot remove ${family}: triage, type and priority labels change only through their own fields.`
  // why: the label exempts a decision issue from the title pattern and the body sections, which the issue does not record, so nothing could re-check it.
  const decision = input.removeLabels?.find(name => isDecisionIssue([name]))
  if (decision !== undefined) return `removeLabels cannot remove ${decision}: a decision issue's wayfinder label is the user's to change, on GitHub.`
  if (input.removeLabels?.includes(reviewLabel)) return `removeLabels cannot remove ${reviewLabel}: only the mod removes it, once the issue holds no open delegated decision.`
  return undefined
}
