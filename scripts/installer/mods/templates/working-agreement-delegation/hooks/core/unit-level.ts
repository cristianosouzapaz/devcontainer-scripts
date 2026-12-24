import { isRecord } from '../lib/guards'
import { parseJson } from '../lib/json'
import { matchRead } from '../lib/read'
import type { Read, ReadFailure } from '../lib/read'
import { runProcess } from '../lib/process'
import { fail, succeed, unwrapOr } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'
import { readRecordsCommonDir } from './delegation-records'
import { levelEfforts, readSpawnRecord } from './spawn-record'
import type { UnitLevel } from './spawn-record'
import type { EscalationTarget, KnownEscalationTarget } from '../../types'

/**
 * How spawn started a unit: the permission mode it recorded, the level the unit runs on, and the branch spawn cut its unit branch from,
 * absent when spawn did not create that branch.
 */
interface SpawnStart { mode: string; level: UnitLevel; base?: string }

// why: bypassPermissions would lift every engine check in a session nobody watches; plan would stall it; anything unknown fails closed.
const inheritedModes = ['default', 'acceptEdits', 'auto']
// why: an unknown model still opens an interactive session, which fails only at its first prompt; a one-turn print run fails up front, and with no settings source but the project's, run from /, the probe loads no plugin or hook and touches no repository.
const probeTimeoutMs = 60000

/**
 * Keeps only a level's own fields, so a record or a call never carries more into the start command.
 * @param level - The level, as recorded or given.
 * @returns The model, effort and reason that are set.
 */
export function pickLevel(level: UnitLevel): UnitLevel {
  return { ...level.model ? { model: level.model } : {}, ...level.effort ? { effort: level.effort } : {}, ...level.reason ? { reason: level.reason } : {} }
}

/**
 * Turns a level into the claude flags that start a session on it.
 * @param level - The level.
 * @returns `--model` with the level's model, and `--effort` when one is set.
 * @throws When the level names no model.
 */
export function levelFlags(level: UnitLevel): string[] {
  // why: a started spawn record without a model is unreadable and a first spawn always pins one, so a start with none is a bug, never an older record.
  if (!level.model) throw new Error('a unit start names no model to pass with --model')
  return ['--model', level.model, ...level.effort ? ['--effort', level.effort] : []]
}

/**
 * Words the level a unit runs on, which is what its starts pass, with its reason.
 * @param level - The level.
 * @returns Such as `model haiku, effort low (a typo fix)` or `the account's default model, no effort override`.
 */
export function describeLevel(level: UnitLevel): string {
  const model = level.model === 'default' ? 'the account\'s default model' : `model ${level.model}`
  const effort = level.effort ? `effort ${level.effort}` : 'no effort override'
  return `${model}, ${effort}${level.reason ? ` (${level.reason})` : ''}`
}

/**
 * Tells whether the claude CLI accepts a model name, by one print turn that loads no plugin, MCP server or hook.
 * @param port - The engine calls.
 * @param model - The model name or alias.
 * @returns Nothing, or why the model is refused.
 */
export async function probeModel(port: EnginePort, model: string): Promise<Result<undefined>> {
  const run = await runProcess(port.processes, ['claude', '--setting-sources', 'project', '--strict-mcp-config', '--no-session-persistence',
    '--model', model, '--max-turns', '1', '--output-format', 'json', '-p', 'Reply with OK.'], probeTimeoutMs, { cwd: '/' })
  if (!run.isOk) return fail(`the model ${model} could not be checked, so nothing is started: ${run.error}`)
  const reply = unwrapOr(parseJson(run.value.stdout), undefined)
  if (run.value.exitCode === 0 && isRecord(reply) && reply.is_error === false) return succeed(undefined)
  const said = isRecord(reply) && typeof reply.result === 'string' ? reply.result : run.value.stderr.trim() || `exit ${run.value.exitCode}`
  return fail(`the claude CLI does not run model ${model}, so nothing is started: ${said}`)
}

/**
 * Picks the permission mode a unit starts in from the coordinator's.
 * @param mode - The coordinator's mode, if the engine reported one.
 * @returns The same mode when a unit may run in it, else default.
 */
export function inheritMode(mode: string | null | undefined): string {
  return mode && inheritedModes.includes(mode) ? mode : 'default'
}

/**
 * Reads how spawn started a unit of these issues, from the first started record.
 * @param port - The engine calls.
 * @param issues - The unit's issues.
 * @returns The recorded mode, level and base of the first issue with a started record; else unreadable when any record or the git
 * common directory could not be read; else absent, as spawn never started one.
 */
export async function readSpawnOrigin(port: EnginePort, issues: number[]): Promise<Read<SpawnStart>> {
  const read = await readRecordsCommonDir(port)
  if (read.kind === 'unreadable') return read
  const common = read.value
  const failures: ReadFailure[] = []
  for (const issue of issues) {
    const started = matchRead(await readSpawnRecord(port, common, issue), {
      found: progress => progress.isStarted ? progress : null,
      absent: () => null,
      unreadable: failure => { failures.push(failure); return null },
    })
    if (started?.mode) return { kind: 'found', value: { mode: started.mode, level: pickLevel(started), ...started.base ? { base: started.base } : {} } }
  }
  const [failure] = failures
  return failure ? { kind: 'unreadable', failure } : { kind: 'absent' }
}

/**
 * Tells whether a level is at the escalation target already, by exact model string, as passed and as read: the coordinator and the unit
 * both judge by it, so they agree on the same record and target.
 * @param level - The unit's recorded level, which every start passes.
 * @param target - The escalation target.
 * @returns Whether the target is known, the level runs on its model, and its effort is at or above the target's; no effort override counts
 * as below it, since the machine's own default effort is not known.
 */
export function isTopLevel(level: UnitLevel, target: EscalationTarget): boolean {
  return 'model' in target && level.model === target.model && !!level.effort && levelEfforts.indexOf(level.effort) >= levelEfforts.indexOf(target.effort ?? 'high')
}

/**
 * Raises a level to the escalation target: its model, and its effort, high unless the target names a higher one, or the level's own
 * when that is higher still, so an escalation never lowers a unit.
 * @param current - The effort the unit's level records, if any.
 * @param target - The escalation target.
 * @param signal - What triggered the escalation.
 * @returns The escalated level.
 */
export function escalateLevel(current: UnitLevel['effort'], target: KnownEscalationTarget, signal: string): UnitLevel {
  const wanted = target.effort ?? 'high'
  const effort = current && levelEfforts.indexOf(current) > levelEfforts.indexOf(wanted) ? current : wanted
  return { model: target.model, effort, reason: `escalated: ${signal}` }
}
