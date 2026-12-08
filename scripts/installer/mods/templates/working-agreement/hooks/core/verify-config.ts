import type { VerifyStage } from '../../types'
import { parseIssuesConfig } from '../domain/issue-fields'
import type { IssuesConfig } from '../domain/issue-fields'
import { diffPaths, hashObject, hasTreePath, runGit } from '../lib/git'
import { parseJson, readJson } from '../lib/json'
import { fail, formatError, formatErrorLine, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { Read } from '../lib/read'
import { isFiniteNumber, isNonEmptyString, isRecord, rejectUnknownFields } from '../lib/guards'
import { bestEffort } from './best-effort'
import type { EnginePort } from './engine-port'
import { readCommonDir, recordsPath } from './record-paths'
import { readRepositoryRoot } from './repository'
import { facts } from '../domain/facts'
import { describeReadFailure } from '../domain/read-direction'
import type { SliceRead } from '../domain/step-states'

/** A rule's stage: which Verify runs it, both when the config leaves it out. */
type RuleStage = VerifyStage | 'both'
interface VerifyRule { paths: string[]; run: string[]; stage: RuleStage }
/** The validated config: Verify's argv and git pathspecs, and the issue-write rules. */
interface VerifyConfig { always: string[][]; rules: VerifyRule[]; timeoutMinutes: number; waitForCiLabels: string[]; issues: IssuesConfig }
interface ValidConfig { kind: 'valid'; blob: string; config: VerifyConfig }
interface MissingConfig { kind: 'missing'; fact: string }
interface InvalidConfig { kind: 'invalid'; fact: string }
/** A config whose tree holds its path, or that could not be listed, yet could not be read. */
interface UnreadableConfig { kind: 'unreadable'; fact: string }
/** A config as read: valid with its blob id, missing, invalid with the error naming the field, or unreadable with git's error. */
export type ConfigResult = ValidConfig | MissingConfig | InvalidConfig | UnreadableConfig
/**
 * The commands selected for this exact slice at one stage, with the selected rules' path globs, each once; `stageNote` names the stage
 * and the matching rules of the other stage it leaves out.
 */
interface VerifySelection { commands: string[][]; description: string; isLeftToCi: boolean; paths: string[]; stageNote: string }

/** The commands the approved configs run, and why the working tree's own commands are unknown when its config, or its root, cannot be read. */
interface ApprovedCommands { commands: string[][]; unknown: string | null }

/** Why a change no rule matches still runs `always`: the targeted checks a rule would add are the ones left to CI. */
const alwaysOnly = 'no rule matched, so only always runs; targeted checks are left to CI'
/** The stages a rule may name. */
const ruleStages: readonly RuleStage[] = ['unit', 'gate', 'both']
/** The timeout used when a Verify config does not specify one. */
export const defaultVerifyTimeoutMinutes = 30
/** Where the config lives, relative to the repository root. */
export const configPath = '.claude/working-agreement.json'
/** The content of an approval record; any other content approves nothing. */
const approvalText = '{"v":1}'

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
function parseConfig(text: string): VerifyConfig {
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
 * Reads immutable config content, never the chat checkout's file; the config is missing only when a listing of the tree git completed
 * has no config path, so a failed read is never taken for an absent config.
 * @param port - Engine calls.
 * @param tree - The unit's content tree.
 * @returns A validated config with its blob id, or a short failing fact.
 */
export async function readVerifyConfig(port: EnginePort, tree: string): Promise<ConfigResult> {
  // read site: verify-config.readVerifyConfig
  const ref = `${tree}:${configPath}`
  const check = `git cat-file -p ${ref}`
  const read = await runGit(port.processes, ['cat-file', 'blob', ref]).catch((error: unknown) => formatErrorLine(error))
  if (typeof read === 'string' || read.exitCode !== 0) {
    const listed = await hasTreePath(port.processes, tree, configPath)
    if (listed.isOk && !listed.value) return { kind: 'missing', fact: facts.verifyConfigMissing }
    const error = typeof read === 'string' ? read : firstLine(read.stderr) || `git cat-file exited ${read.exitCode}`
    return describeUnreadable(listed.isOk ? error : `${error}; listing the tree failed too: ${listed.error}`, check)
  }
  const parsed = ((): Result<VerifyConfig> => { try { return succeed(parseConfig(read.stdout)) } catch (error) { return fail(formatError(error)) } })()
  if (!parsed.isOk) return { kind: 'invalid', fact: parsed.error }
  const blob = await runGit(port.processes, ['rev-parse', ref]).catch((error: unknown) => formatErrorLine(error))
  if (typeof blob === 'string' || blob.exitCode !== 0 || !blob.stdout.trim()) {
    return describeUnreadable(typeof blob === 'string' ? blob : firstLine(blob.stderr) || 'its blob id did not resolve', `git rev-parse ${ref}`)
  }
  return { kind: 'valid', config: parsed.value, blob: blob.stdout.trim() }
}

/**
 * Reads the config of a unit's slice, as status and the approval preview show it.
 * @param port - Engine calls.
 * @param slice - The slice as read: the slice, null for a unit without one, or the failure that left it unknown.
 * @param readConfig - Reads a tree's config; a fresh read when omitted.
 * @returns The config as read; missing without a slice; unreadable with the slice's failure, or when the slice has no tree.
 */
export async function readSliceConfig(port: EnginePort, slice: SliceRead, readConfig = (tree: string) => readVerifyConfig(port, tree)): Promise<ConfigResult> {
  if (!slice.isOk) return describeUnreadable(slice.error, slice.failure.check)
  if (!slice.value) return { kind: 'missing', fact: facts.verifyConfigMissing }
  return slice.value.tree ? readConfig(slice.value.tree) : describeUnreadable(`the tree of ${slice.value.end} is unknown`, `git rev-parse ${slice.value.end}^{tree}`)
}

/**
 * Takes the first line of git's error output.
 * @param stderr - The error output.
 * @returns The line, empty when there is none.
 */
const firstLine = (stderr: string): string => stderr.trim().split('\n')[0] ?? ''

/**
 * Words a config that could not be read, never as absent.
 * @param error - Why the read failed.
 * @param check - The command or path that verifies it.
 * @returns The unreadable config.
 */
const describeUnreadable = (error: string, check: string): UnreadableConfig =>
  ({ kind: 'unreadable', fact: `Verify config unreadable — \`${error}\`; check \`${check}\`` })

/**
 * Reads a config by the blob id an approval names, whatever tree holds it now; only git's `missing` answer proves it absent.
 * @param port - Engine calls.
 * @param blob - The config blob id.
 * @returns A validated config, missing when git reports the repository does not hold the blob, invalid with the error naming the field,
 * or unreadable with git's error.
 */
export async function readConfigBlob(port: EnginePort, blob: string): Promise<ConfigResult> {
  // read site: verify-config.readConfigBlob
  const read = await runGit(port.processes, ['cat-file', 'blob', blob]).catch((error: unknown) => formatErrorLine(error))
  if (typeof read === 'string' || read.exitCode !== 0) {
    const probe = await settle(runGit(port.processes, ['cat-file', '--batch-check'], `${blob}\n`))
    if (probe.isOk && probe.value.exitCode === 0 && probe.value.stdout.trim() === `${blob} missing`) return { kind: 'missing', fact: facts.verifyConfigMissing }
    return describeUnreadable(typeof read === 'string' ? read : firstLine(read.stderr) || `git cat-file exited ${read.exitCode}`, `git cat-file -p ${blob}`)
  }
  try { return { kind: 'valid', config: parseConfig(read.stdout), blob } } catch (error) { return { kind: 'invalid', fact: formatError(error) } }
}

/**
 * Lists the commands a config runs, each once: a runner with its script arguments, so `npm test` is told from `npm install`.
 * @param config - A validated config.
 * @returns The commands.
 */
const listConfigCommands = (config: VerifyConfig): string[][] => dedupeCommands([...config.always, ...config.rules.map(rule => rule.run)])

/**
 * Keeps the first of each identical command.
 * @param commands - The commands.
 * @returns The commands, each once.
 */
const dedupeCommands = (commands: string[][]): string[][] => [...new Map(commands.map(command => [JSON.stringify(command), command])).values()]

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

/**
 * Uses git's case-sensitive glob semantics, preserving NUL-delimited filenames.
 * @param port - Engine calls.
 * @param base - Base tree.
 * @param tree - Unit tree.
 * @param paths - Optional glob filter.
 * @returns The changed paths.
 */
export async function changedPaths(port: EnginePort, base: string, tree: string, paths: string[] = []): Promise<string[]> {
  const run = await diffPaths(port.processes, base, tree, paths)
  if (run.exitCode !== 0) throw new Error(run.stderr || 'cannot read the unit change set')
  return run.stdout.split('\0').filter(Boolean)
}

/**
 * Tells a repository runner script taking only test paths, whose commands can merge into one run.
 * @param command - A selected argv.
 * @returns Whether the runner is a path and no argument is an option.
 */
const isPathRunner = ([runner, ...args]: string[]): boolean => runner!.includes('/') && !args.some(arg => arg.startsWith('-'))

/**
 * Runs each repository runner script once: its arguments name the test paths to run, so its commands merge theirs, a path inside
 * another one is dropped, and a bare run, which runs everything, absorbs the rest. Any other command runs as written, once.
 * @param commands - The selected argv in config order.
 * @returns The argv to run, each merged runner where it first appears.
 */
function mergeByRunner(commands: string[][]): string[][] {
  const unique = commands.filter((command, index) => commands.findIndex(other => JSON.stringify(other) === JSON.stringify(command)) === index)
  return unique.flatMap(command => {
    if (!isPathRunner(command)) return [command]
    const runner = command[0]!
    const runs = unique.filter(other => other[0] === runner && isPathRunner(other))
    if (runs[0] !== command) return []
    if (runs.some(run => run.length === 1)) return [[runner]]
    const args = [...new Set(runs.flatMap(([, ...rest]) => rest))]
    return [[runner, ...args.filter(arg => !args.some(other => arg.startsWith(`${other}/`)))]]
  })
}

/**
 * Tells whether a run's commands ran everything a selection asks for: each selected argv ran as written, or its runner ran bare
 * or on paths that include each selected path.
 * @param ran - The argv of the recorded run.
 * @param selected - The argv the current selection would run.
 * @returns Whether the run covers the selection.
 */
export function coversSelection(ran: string[][], selected: string[][]): boolean {
  return selected.every(command => ran.some(run => JSON.stringify(run) === JSON.stringify(command)
    || (isPathRunner(command) && isPathRunner(run) && run[0] === command[0] && (run.length === 1
      || (command.length > 1 && command.slice(1).every(path => run.slice(1).some(other => path === other || path.startsWith(`${other}/`))))))))
}

/**
 * Selects `always` plus every rule matching a changed path whose stage runs at this one; full suites are CI's, so nothing falls back
 * to them. A matching rule of the other stage is named as left out, so a reader sees what did not run and where it runs instead.
 * @param port - Engine calls.
 * @param config - Validated config.
 * @param base - Base tree, or null for a unit without a base, whose change set no rule can match.
 * @param tree - Unit tree.
 * @param stage - The Verify selecting: a unit's own, or the merge_child gate's.
 * @returns One argv per runner in config order and the selection reason.
 */
export async function selectVerify(port: EnginePort, config: VerifyConfig, base: string | null, tree: string, stage: VerifyStage): Promise<VerifySelection> {
  const isUnchanged = base !== null && !(await changedPaths(port, base, tree)).length
  const matches = await Promise.all(config.rules.map(rule => base && !isUnchanged && rule.paths.length ? changedPaths(port, base, tree, rule.paths) : []))
  const matched = config.rules.filter((_rule, index) => matches[index]!.length)
  const selected = matched.filter(rule => rule.stage === 'both' || rule.stage === stage)
  const leftOut = [...new Set(matched.filter(rule => !selected.includes(rule)).map(rule => rule.run.join(' ')))]
  const commands = mergeByRunner([...config.always, ...selected.map(rule => rule.run)])
  // why: with always commands running, a check was selected, so only a change that selects nothing at all is left wholly to CI.
  const isLeftToCi = !isUnchanged && !matched.length && !commands.length
  const paths = [...new Set(selected.flatMap(rule => rule.paths))]
  const stageNote = `${stage} stage${!leftOut.length ? '' : `${stage === 'unit' ? ' · left to the gate: ' : ' · left out as unit-only: '}${leftOut.join(', ')}`}`
  const reason = isUnchanged ? 'no change from the base' : isLeftToCi ? facts.leftToCi : !matched.length ? alwaysOnly : paths.length ? `rules ${paths.join(', ')}` : 'no rule of this stage'
  return { commands, isLeftToCi, paths, stageNote, description: `${reason} · ${stageNote}` }
}

/**
 * Checks clone-local trust for the immutable blob, across units and chats.
 * @param port - Engine calls.
 * @param blob - Config blob id.
 * @returns Whether the user approved this blob; never outside a repository.
 * @throws When the common directory holding the approvals cannot be read, naming that read.
 */
export async function isVerifyApproved(port: EnginePort, blob: string): Promise<boolean> {
  const read = await readCommonDir(port)
  // read site: verify-config.isVerifyApproved
  if (read.kind === 'unreadable') throw new Error(describeReadFailure(read.failure))
  if (read.kind === 'absent') return false
  return JSON.stringify(await readJson(port.files, approvalPath(read.value, blob))) === approvalText
}

/**
 * Names a config blob's approval record.
 * @param common - The git common directory.
 * @param blob - The config blob id.
 * @returns The file path.
 */
const approvalPath = (common: string, blob: string): string => recordsPath(common, 'ok', `${blob}.json`)

/**
 * Lists the commands the user's approved Verify configs run, which a delegated unit may only start through the queue.
 * @param port - Engine calls.
 * @returns The commands, and why the working tree's commands are unknown when its config was needed and it, or its root, could not be
 * read, or why every command is unknown when the common directory holding the approvals could not be read; the working tree's config
 * adds its own commands when an approval cannot be read back to a valid config.
 */
export async function readApprovedCommands(port: EnginePort): Promise<ApprovedCommands> {
  const read = await readCommonDir(port)
  // read site: verify-config.readApprovedCommands.common
  if (read.kind === 'unreadable') return { commands: [], unknown: describeReadFailure(read.failure) }
  const names = read.kind === 'found' ? await port.files.list(recordsPath(read.value, 'ok')).then(entries => entries.map(entry => entry.name), () => null) : null
  const blobs = (names ?? []).filter(name => /^[0-9a-f]+\.json$/.test(name)).map(name => name.slice(0, -'.json'.length))
  const approved = (await Promise.all(blobs.map(async blob => await isVerifyApproved(port, blob) ? readConfigBlob(port, blob) : null))).filter(loaded => loaded !== null)
  const configs = approved.flatMap(loaded => loaded.kind === 'valid' ? [loaded.config] : [])
  // why: a unit can edit its own tree's config, so that copy only ever adds commands, and only when the approved ones cannot all be read.
  const isTreeNeeded = names === null || !configs.length || configs.length !== approved.length
  const tree = isTreeNeeded ? await readWorkingTreeConfig(port) : null
  // read site: verify-config.readApprovedCommands
  const unknown = !isTreeNeeded ? null : !tree ? 'the working tree\'s Verify config could not be read' : tree.kind === 'unreadable' ? tree.fact : null
  return { commands: dedupeCommands([...configs, ...tree?.kind === 'valid' ? [tree.config] : []].flatMap(listConfigCommands)), unknown }
}
