import type { VerifyStage } from '../../types'
import { diffPaths, runGit } from '../lib/git'
import { readJson } from '../lib/json'
import { fail, formatError, formatErrorLine, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { configPath, describeUnreadable, firstLine, parseConfig, readConfigText } from './config-reader'
import type { ConfigResult, VerifyConfig } from './config-reader'
import type { EnginePort } from './engine-port'
import { readCommonDir, recordsPath } from './record-paths'
import { facts } from '../domain/facts'
import { describeReadFailure } from '../domain/read-direction'
import type { SliceRead } from '../domain/step-states'
export { configPath, defaultVerifyTimeoutMinutes } from './config-reader'

/**
 * The commands selected for this exact slice at one stage, with the selected rules' path globs, each once; `stageNote` names the stage
 * and the matching rules of the other stage it leaves out.
 */
interface VerifySelection { commands: string[][]; description: string; isLeftToCi: boolean; paths: string[]; stageNote: string }

/** Why a change no rule matches still runs `always`: the targeted checks a rule would add are the ones left to CI. */
const alwaysOnly = 'no rule matched, so only always runs; targeted checks are left to CI'
/** The content of an approval record; any other content approves nothing. */
const approvalText = '{"v":1}'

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
  const text = await readConfigText(port.processes, tree)
  if (!text.isOk) return describeUnreadable(text.error, `git cat-file -p ${ref}`)
  if (text.value === null) return { kind: 'missing', fact: facts.verifyConfigMissing }
  const config = text.value
  const parsed = ((): Result<VerifyConfig> => { try { return succeed(parseConfig(config)) } catch (error) { return fail(formatError(error)) } })()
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
