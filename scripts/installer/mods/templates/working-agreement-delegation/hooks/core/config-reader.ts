import type { VerifyStage } from '../../types'
import { parseIssuesConfig } from '../domain/issue-fields'
import type { IssuesConfig } from '../domain/issue-fields'
import { hashObject, hasTreePath, runGit } from '../lib/git'
import { isFiniteNumber, isNonEmptyString, isRecord, rejectUnknownFields } from '../lib/guards'
import { parseJson } from '../lib/json'
import type { ProcessPort } from '../lib/process'
import type { Read } from '../lib/read'
import { fail, firstLineOf, formatError, formatErrorLine, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { facts } from '../domain/facts'
import { bestEffort } from './best-effort'
import type { EnginePort } from './engine-port'
import { readRepositoryRoot } from './repository-pure'

/** A rule's stage: which Verify runs it, both when the config leaves it out. */
type RuleStage = VerifyStage | 'both'
/** A rule: the path globs that select it, the argv it runs, and the Verify stage it runs at. */
interface VerifyRule { paths: string[]; run: string[]; stage: RuleStage }
/** The validated config: Verify's argv and git pathspecs, and the issue-write rules. */
export interface VerifyConfig { always: string[][]; rules: VerifyRule[]; timeoutMinutes: number; waitForCiLabels: string[]; issues: IssuesConfig }
interface ValidConfig { kind: 'valid'; blob: string; config: VerifyConfig }
interface MissingConfig { kind: 'missing'; fact: string }
interface InvalidConfig { kind: 'invalid'; fact: string }
/** A config whose tree holds its path, or that could not be listed, yet could not be read. */
interface UnreadableConfig { kind: 'unreadable'; fact: string }
/** A config as read: valid with its blob id, missing, invalid with the error naming the field, or unreadable with git's error. */
export type ConfigResult = ValidConfig | MissingConfig | InvalidConfig | UnreadableConfig

/** The stages a rule may name. */
const ruleStages: readonly RuleStage[] = ['unit', 'gate', 'both']
/** The timeout used when a Verify config does not specify one. */
export const defaultVerifyTimeoutMinutes = 30
/** Where the config lives, relative to the repository root. */
export const configPath = '.claude/working-agreement.json'

/**
 * Rejects malformed command arrays with a configuration field location.
 * @param value - The untrusted command value.
 * @param path - The field location for validation failures.
 * @returns The validated non-empty command arguments.
 */
function argv(value: unknown, path: string): string[] {
  if (!Array.isArray(value) || !value.length) throw new Error(`${path}: expected a non-empty argv array`)
  return value.map((item: unknown, index: number) => {
    if (!isNonEmptyString(item)) throw new Error(`${path}[${index}]: expected a non-empty string`)
    return item
  })
}

/**
 * Restricts selection patterns to non-empty relative git globs.
 * @param value - The untrusted glob list.
 * @param path - The field location for validation failures.
 * @returns The validated glob patterns.
 */
function globs(value: unknown, path: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${path}: expected an array of globs`)
  return value.map((item: unknown, index: number) => {
    if (!isNonEmptyString(item) || /^[:/]/.test(item) || item.includes('..') || item.includes('\\')) throw new Error(`${path}[${index}]: invalid git glob`)
    return item
  })
}

/**
 * Validates Verify configuration and supplies defaults for omitted options.
 * @param text - The untrusted configuration JSON.
 * @returns The validated Verify configuration, rejecting malformed fields.
 */
export function parseConfig(text: string): VerifyConfig {
  const parsed = parseJson(text)
  if (!parsed.isOk) throw new Error('$: invalid JSON')
  const data = parsed.value
  if (!isRecord(data)) throw new Error('$: expected an object')
  // why: a retired field fails instead of being ignored, so an approved config that relied on it is edited and approved again.
  const retired = ['verify', 'full'].find(key => key in data)
  if (retired !== undefined) throw new Error(`${retired}: retired field in ${configPath}, local Verify runs only rule-selected checks and leaves full suites to CI; regenerate the config, or move per-change checks into rules`)
  rejectUnknownFields(data, ['$schema', 'always', 'rules', 'timeoutMinutes', 'waitForCiLabels', 'issues'], '')
  if (data.always !== undefined && !Array.isArray(data.always)) throw new Error('always: expected an array of argv arrays')
  if (data.rules !== undefined && !Array.isArray(data.rules)) throw new Error('rules: expected an array')
  const always = (data.always ?? []).map((item, index) => argv(item, `always[${index}]`))
  const rules = (data.rules ?? []).map((rule, index) => {
    const path = `rules[${index}]`
    if (!isRecord(rule)) throw new Error(`${path}: expected an object`)
    rejectUnknownFields(rule, ['paths', 'run', 'stage'], path)
    const stage = rule.stage === undefined ? 'both' : rule.stage
    if (!ruleStages.includes(stage as RuleStage)) throw new Error(`${path}.stage: expected unit, gate or both, got ${JSON.stringify(stage)}`)
    return { paths: globs(rule.paths, `${path}.paths`), run: argv(rule.run, `${path}.run`), stage: stage as RuleStage }
  })
  const timeoutMinutes = data.timeoutMinutes === undefined ? defaultVerifyTimeoutMinutes : data.timeoutMinutes
  if (!isFiniteNumber(timeoutMinutes) || timeoutMinutes <= 0) throw new Error('timeoutMinutes: expected a positive finite number')
  const waitForCiLabels = data.waitForCiLabels === undefined ? [] : data.waitForCiLabels
  if (!Array.isArray(waitForCiLabels) || !waitForCiLabels.every(isNonEmptyString)) throw new Error('waitForCiLabels: expected an array of non-empty strings')
  return { always, rules, timeoutMinutes, waitForCiLabels, issues: parseIssuesConfig(data.issues) }
}

/**
 * Keeps the first of each identical command.
 * @param commands - The commands.
 * @returns The commands, each once.
 */
export const dedupeCommands = (commands: string[][]): string[][] => [...new Map(commands.map(command => [JSON.stringify(command), command])).values()]

/**
 * Lists the commands a config runs, each once: a runner with its script arguments, so `npm test` is told from `npm install`.
 * @param config - A validated config.
 * @returns The commands.
 */
export const listConfigCommands = (config: VerifyConfig): string[][] => dedupeCommands([...config.always, ...config.rules.map(rule => rule.run)])

/**
 * Reads the config text a tree or commit holds, with no fetch; the config is absent only when a listing of the tree git completed has no
 * config path, so a failed read, or a revision that does not resolve, is never taken for an absent config.
 * @param processes - The process runner.
 * @param tree - The tree, commit or full ref.
 * @returns The text, null when the tree holds no config, or git's error.
 */
export async function readConfigText(processes: ProcessPort, tree: string): Promise<Result<string | null>> {
  const read = await runGit(processes, ['cat-file', 'blob', `${tree}:${configPath}`]).catch((error: unknown) => formatErrorLine(error))
  if (typeof read !== 'string' && read.exitCode === 0) return succeed(read.stdout)
  const listed = await hasTreePath(processes, tree, configPath)
  if (listed.isOk && !listed.value) return succeed(null)
  const error = typeof read === 'string' ? read : firstLineOf(read.stderr.trim()) || `git cat-file exited ${read.exitCode}`
  return fail(listed.isOk ? error : `${error}; listing the tree failed too: ${listed.error}`)
}

/**
 * Lists the commands of the config a tree or commit holds.
 * @param processes - The process runner.
 * @param tree - The tree, commit or full ref.
 * @returns The commands, none when the tree holds no config, or why the config could not be read or is invalid.
 */
export async function readTreeCommands(processes: ProcessPort, tree: string): Promise<Result<string[][]>> {
  const text = await readConfigText(processes, tree)
  if (!text.isOk) return fail(text.error)
  if (text.value === null) return succeed([])
  try {
    return succeed(listConfigCommands(parseConfig(text.value)))
  } catch (error) {
    return fail(formatError(error))
  }
}

/**
 * Takes the first line of git's error output.
 * @param stderr - The error output.
 * @returns The line, empty when there is none.
 */
export const firstLine = (stderr: string): string => stderr.trim().split('\n')[0] ?? ''

/**
 * Words a config that could not be read, never as absent.
 * @param error - Why the read failed.
 * @param check - The command or path that verifies it.
 * @returns The unreadable config.
 */
export const describeUnreadable = (error: string, check: string): UnreadableConfig =>
  ({ kind: 'unreadable', fact: `Verify config unreadable — \`${error}\`; check \`${check}\`` })

/**
 * Parses the working tree's config afresh on every call, so an edit shows at the next refresh; only an exists check that answers no
 * proves it missing.
 * @param port - Engine calls.
 * @param repositoryRoot - The repository root as read: absent outside a repository reads as missing, unreadable as unreadable.
 * @returns The config with the blob id its text hashes to, missing, invalid with the error naming the field, or unreadable with the
 * failed check or read.
 */
export async function readRepositoryConfig(port: EnginePort, repositoryRoot: Read<string>): Promise<ConfigResult> {
  if (repositoryRoot.kind === 'absent') return { kind: 'missing', fact: facts.verifyConfigMissing }
  if (repositoryRoot.kind === 'unreadable') return describeUnreadable(`${repositoryRoot.failure.what} is unreadable: ${repositoryRoot.failure.error}`, repositoryRoot.failure.check)
  const root = repositoryRoot.value
  // read site: verify-config.readRepositoryConfig
  const path = `${root}/${configPath}`
  const exists = await settle(port.files.exists(path))
  if (!exists.isOk) return describeUnreadable(exists.error, path)
  if (!exists.value) return { kind: 'missing', fact: facts.verifyConfigMissing }
  const text = await settle(port.files.read(path))
  if (!text.isOk) return describeUnreadable(text.error, path)
  const config = ((): Result<VerifyConfig> => { try { return succeed(parseConfig(text.value)) } catch (error) { return fail(formatError(error)) } })()
  if (!config.isOk) return { kind: 'invalid', fact: config.error }
  const blob = await settle(hashObject(port.processes, text.value))
  if (!blob.isOk) return describeUnreadable(blob.error, `git hash-object ${path}`)
  if (blob.value.exitCode !== 0 || !blob.value.stdout.trim()) return describeUnreadable(firstLine(blob.value.stderr) || 'git hash-object gave no id', `git hash-object ${path}`)
  return { kind: 'valid', config: config.value, blob: blob.value.stdout.trim() }
}

/**
 * Reads the working tree's config at a hook's start, where a failed read must not stop the hook.
 * @param port - Engine calls.
 * @param root - The repository root a caller already read, so one judgement never reads it twice; read here when omitted.
 * @returns The config as read, or null when the read itself failed.
 */
export const readWorkingTreeConfig = (port: EnginePort, root?: Read<string>): Promise<ConfigResult | null> =>
  bestEffort(port, 'config read', async () => readRepositoryConfig(port, root ?? await readRepositoryRoot(port)), null)
