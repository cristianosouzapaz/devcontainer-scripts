import type { FlowRow } from '../../types'
import { listDecisions } from '../domain/delegated-decision'
import { describeSigning } from '../domain/delegated-commits'
import { coordinatorStates, describeEmptyScope, describeNoDelegation, describeUnreadableRole, describeUnreadableScope, scopeRows } from '../domain/delegation'
import type { DelegationScope } from '../domain/delegation'
import { formatIdentity } from '../domain/records'
import { facts } from '../domain/facts'
import { describeReadFailure } from '../domain/read-direction'
import { toFlowRow } from '../domain/rows'
import { readGitOutput, runGit } from '../lib/git'
import type { ProcessPort } from '../lib/process'
import { keyedLine, rowLine } from '../ui/status-text'
import type { KeyLabel } from '../ui/theme'
import { bestEffort } from './best-effort'
import { decisionBucket, readListedDecision } from './decision-record'
import { readNotices, readSentToolsNotice } from './coordinator-notice'
import { readDelegatedCommits, readSigning } from './delegated-commits'
import type { DelegatedRecords } from './delegated-commits'
import { judgeOwnCoordinator, readOwnScope, readOwnScopeRecord } from './delegation'
import { coversUnit, freshParents, lookUpDelegation, lookUpParents, recordedParents } from './delegation-coverage'
import { describeLayerFaults } from './delegation-faults'
import { readLiveness } from './delegation-liveness'
import { describeGuardChecks } from './delegation-memory'
import { layerPath, readRecordsCommonDir } from './delegation-records'
import { listRecordNames } from './delegation-store'
import { readOwnRecord } from './core-read'
import type { EnginePort } from './engine-port'
import { readMarkedComments } from '../lib/github'
import { AddressReadError } from './mailbox'
import { listStuckDones } from './owed-done'
import { readArchives, retiredBucket } from './retire-archives'
import { describeLevel, readSpawnOrigin } from './unit-level'
import { readUnitSession } from './spawn-record'
import { resolveSpawnedBranch } from './unit-resolver'
import { matchRead } from '../lib/read'
import type { Judgement } from '../lib/read'
import { firstLineOf, formatErrorLine, settle } from '../lib/result'

/** The issues a scope covers through a parent that have something to report, and why others may be missing. */
interface CoveredIssues { issues: number[]; failures: string[] }

const unknown = 'unknown'

/**
 * Lists one issue's facts: its unit's step and Verify result, the unit's delegated commits and merge, the issue's decisions, the notices its unit sent,
 * and each retired unit with its restore command.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @param commits - The delegated-commit records with the unreadable files, or null when they could not be listed.
 * @returns The issue's lines; a fact that cannot be read shows as unknown.
 */
async function reportIssue(port: EnginePort, issue: number, commits: DelegatedRecords | null): Promise<string[]> {
  // why: a finished unit still reports, so the spawned session is read whatever its liveness, and whatever unit it declares, so a broken binding is named.
  const read = await bestEffort(port, 'report unit', () => readUnitSession(port, issue, { isAnyUnit: true }), null)
  const record = read?.isOk && read.value.unit.issues.includes(issue) ? read.value : undefined
  const broken = read?.isOk && !record
    ? `${unknown} (#${issue}'s spawned unit session ${read.value.sessionId} declares ${formatIdentity(read.value.unit)}: does not include requested issue #${issue})` : null
  // why: a unit spawn never started has no spawned session, so its declaration names it, found as spawn and merge_child find it.
  const branch = read && !read.isOk ? await bestEffort(port, 'report branch', () => resolveSpawnedBranch(port, issue), { kind: 'unknown' as const, reason: unknown }) : undefined
  const declared = branch?.kind === 'found' && branch.value.how === 'declared'
    ? await bestEffort(port, 'report declaration', async () => (await port.readFlow({ form: 'issue', issue, resolved: branch, fields: ['unit.declaration'] }))['unit.declaration'], { kind: 'unreadable' as const, why: unknown }) : null
  const unit = record?.unit ?? (declared?.kind === 'found' ? declared.value.identity : undefined)
  // why: only an issue proven to have no unit reports none; a broken binding, a failed lookup or a declaration that cannot be read is unknown.
  const resolved = read && !broken && branch?.kind !== 'unknown' && (declared === null || unit)
  // why: a unit with no declaration, or whose declaration or position cannot be read, has no position, so its facts are unknown.
  const position = unit ? await bestEffort(port, 'report position', async () => {
    const answer = await port.readFlow({ form: 'unit', identity: unit, session: record ?? null, fields: ['unit.declaration', 'unit.position'] })
    const located = answer['unit.position']
    return answer['unit.declaration']?.kind === 'found' && located?.kind === 'found' ? located.value : null
  }, null) : null
  const step = broken ?? (!resolved ? unknown : !unit ? 'no unit' : !position ? unknown : position.current?.step.label ?? (position.finished === 'yes' ? 'finished' : unknown))
  const shas = unit && commits ? commits.records.filter(entry => entry.branch === unit.branch).map(entry => entry.sha.slice(0, 7)) : null
  const parent = position?.baseBranch
  const merge = !unit ? resolved ? 'none' : unknown : !position ? unknown : !parent ? 'none' : await describeMerge(port.processes, unit.branch, parent)
  const comments = await readMarkedComments(port.processes, issue)
  const decisions = comments.isOk ? listDecisions(comments.value) : null
  // why: a unit's tools notice is kept by its mail address, which a unit has before it declares a branch, so it is listed with or without one.
  const notices = unit || read ? await bestEffort(port, 'report notices', async () => [...unit ? (await readNotices(port, unit.branch))?.sent ?? [] : [],
    ...await readSentToolsNotice(port, issue)], null) : null
  const archives = await bestEffort(port, 'report retirements', () => readArchives(port, issue), null)
  // read site: report.reportIssue
  const level = await bestEffort(port, 'report level', async () => matchRead(await readSpawnOrigin(port, [issue]), { found: start => describeLevel(start.level),
    absent: () => undefined, unreadable: failure => `${unknown} (${failure.check})` }), unknown)
  return [
    `#${issue}${unit ? ` · ${unit.branch}` : ''}`,
    keyedLine('Step', step),
    ...level === undefined ? [] : [keyedLine('Level', level)],
    keyedLine('Verify', position ? position.verify.fact || facts.verifyNotRun : !unit && resolved ? 'none' : unknown),
    keyedLine('Commits', !unit ? resolved ? 'none' : unknown : !shas ? unknown : `${shas.join(' ') || 'none'}${commits?.unreadable.length ? ` · ${commits.unreadable.length} record(s) unreadable, see Signing` : ''}`),
    keyedLine('Merge', merge),
    ...listRows('Decision', decisions, entry => `${entry.cost} · ${entry.isRoutine ? 'routine' : entry.isOpen ? 'required, open' : 'required'} · ${entry.question} · ${entry.url}`),
    ...listRows('Notice', notices, text => text),
    ...archives ? archives.map(archive => keyedLine('Retired', `${archive.ref} · resume: ${archive.restore}${archive.reclaim ? ` · reclaim: ${archive.reclaim}` : ''}`)) : [keyedLine('Retired', unknown)],
  ]
}

/**
 * Words whether a unit's branch is merged into its parent: a branch inside its parent counts as merged only when its reflog proves it
 * moved past the commit it was cut at, since a branch with no commit since its cut is inside its parent too.
 * @param processes - The engine's process runner.
 * @param branch - The unit's branch.
 * @param parent - The branch it was cut from.
 * @returns `into <parent>`, `none`, `none (no commits since the cut)`, or the unknown state with how to check it.
 */
async function describeMerge(processes: ProcessPort, branch: string, parent: string): Promise<string> {
  const unproven = `merge state unknown (branch history unavailable); check with git log ${parent}..${branch}`
  // why: --is-ancestor exits 1 for a branch outside its parent; any other failure says nothing either way.
  const ancestry = await runGit(processes, ['merge-base', '--is-ancestor', `refs/heads/${branch}`, `refs/heads/${parent}`]).catch(() => null)
  if (ancestry?.exitCode === 1) return 'none'
  if (ancestry?.exitCode !== 0) return unproven
  const reflog = await readGitOutput(processes, ['log', '--walk-reflogs', '--format=%H%x09%gs', `refs/heads/${branch}`, '--'])
  const tip = await readGitOutput(processes, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
  // why: only the creation entry names the cut; an expired or rewritten reflog's oldest entry is some later move.
  const cut = /^(\S+)\tbranch: Created from \S/.exec(reflog?.split('\n').at(-1) ?? '')?.[1]
  if (!tip || !cut) return unproven
  return tip === cut ? 'none (no commits since the cut)' : `into ${parent}`
}

/**
 * Words a list of facts as one keyed row each, `none` for an empty list and unknown for an unreadable one.
 * @param key - The rows' key.
 * @param values - The facts, or null when they could not be read.
 * @param render - Words one fact.
 * @returns The rows.
 */
function listRows<T>(key: KeyLabel, values: T[] | null, render: (value: T) => string): string[] {
  if (!values) return [keyedLine(key, unknown)]
  return values.length ? values.map(value => keyedLine(key, render(value))) : [keyedLine(key, 'none')]
}

/**
 * Lists the issues a scope covers through a parent that this clone holds a spawn, retirement or decision record of, or that a session
 * declares a unit of, whatever the issue's state on GitHub.
 * @param port - The engine calls.
 * @param scope - The scope.
 * @returns The issues, and each read that failed, which may hide more of them.
 */
async function listCovered(port: EnginePort, scope: DelegationScope): Promise<CoveredIssues> {
  const common = await readRecordsCommonDir(port)
  // read site: report.listCovered
  if (common.kind === 'unreadable') return { issues: [], failures: [describeReadFailure(common.failure)] }
  const failures = new Set<string>()
  const list = async (bucket: 'spawn' | typeof retiredBucket | typeof decisionBucket): Promise<string[]> => {
    const names = await settle(listRecordNames(port, layerPath(common.value, bucket)))
    if (!names.isOk) failures.add(`${layerPath(common.value, bucket)} could not be listed: ${names.error}`)
    return names.isOk ? names.value.filter(name => name.endsWith('.json')) : []
  }
  const units = [...await list('spawn'), ...await list(retiredBucket)].flatMap(name => /^\d+/.exec(name)?.map(Number) ?? [])
  const decided = await Promise.all((await list(decisionBucket)).map(async name => {
    const path = layerPath(common.value, decisionBucket, name)
    const record = await readListedDecision(port, path)
    if (!record) failures.add(`${path} could not be read`)
    return record ? [record.issue] : []
  }))
  const { declarers } = await port.readFlow({ form: 'session', fields: ['declarers'] })
  if (declarers?.kind !== 'found') failures.add(declarers?.kind === 'unreadable' ? declarers.why : 'the core gave no answer for the sessions that declare a unit')
  const recorded = [...units, ...decided.flat()]
  const declared = declarers?.kind === 'found' ? declarers.value.flatMap(each => each.issues) : []
  const candidates = [...new Set([...recorded, ...declared])].filter(issue => !scope.issues.includes(issue))
  const parents = lookUpParents(port, freshParents(true))
  // why: asked together first, so the parents of all of them take the fewest GitHub calls.
  if (candidates.length) await parents.parentOf(candidates)
  const issues: number[] = []
  for (const issue of candidates) {
    const judged = await coversUnit(scope, [issue], parents)
    // why: a session on the default branch, or one whose unit no longer holds the issue, declares no unit of it.
    if (judged.kind === 'yes' && (recorded.includes(issue) || (await resolveSpawnedBranch(port, issue)).kind !== 'absent')) issues.push(issue)
    if (judged.kind === 'unreadable') failures.add(describeReadFailure(judged.failure))
  }
  return { issues, failures: [...failures] }
}

/**
 * Gathers, for each issue this coordinator delegates by number or through a parent, in number order, the facts of its unit and
 * decisions, then the signing commands.
 * @param port - The engine calls.
 * @returns The report, the same text for the same records.
 */
async function composeReport(port: EnginePort): Promise<string> {
  const scope = await bestEffort(port, 'report scope', () => readOwnScope(port), undefined)
  // read site: report.composeReport
  const read = await bestEffort(port, 'report commits', () => readDelegatedCommits(port), null)
  const commits = read?.kind === 'found' ? read.value : null
  const covered = scope?.issues.length ? await listCovered(port, scope) : { issues: [], failures: [] }
  const issues = scope === undefined ? null : [...scope?.issues ?? [], ...covered.issues].sort((a, b) => a - b)
  const sections = issues === null ? [`Delegated issues: ${unknown}`] : issues.length
    ? await Promise.all(issues.map(async issue => (await reportIssue(port, issue, commits)).join('\n')))
    : [describeEmptyScope(scope)]
  if (covered.failures.length) sections.push(`Delegated issues: ${unknown} (${covered.failures.join('; ')})`)
  return `${sections.join('\n\n')}${describeSigning(await readSigning(port))}`
}

/**
 * Answers `/flow report` in any session: this session's own delegation and the faults the layer holds, then, in a coordinator, the report
 * of the issues it delegates. A session whose role cannot be read says so and gets no such report.
 * @param port - The engine calls.
 * @returns The answer.
 */
export async function composeFlowReport(port: EnginePort): Promise<string> {
  const role = await judgeOwnCoordinator(port)
  const own = (await composeOwnRows(port, role)).join('\n')
  return role.kind === 'yes' ? `${own}\n\n${await composeReport(port)}` : own
}

/**
 * Lists this session's own rows: the delegation it gives or is under, the dones it could not send, the layer's faults and guard checks.
 * @param port - The engine calls.
 * @param role - Whether the session is a coordinator.
 * @returns The rows.
 */
async function composeOwnRows(port: EnginePort, role: Judgement): Promise<string[]> {
  const unread = role.kind === 'unreadable' ? [keyedLine('Flow', describeUnreadableRole(describeReadFailure(role.failure)))] : []
  // why: a coordinator holds no unit, so its own delegation is the scope it gives; any other session's, one whose role is unknown included, is its unit's.
  const own = role.kind === 'yes' ? await composeScopeRows(port) : await composeUnitRows(port)
  // why: before the faults, since an address read that fails raises the Mail fault they then list, which says it once.
  const stuck = await listStuckDones(port).catch((error: unknown) => error instanceof AddressReadError ? [] : [`owed dones unreadable: ${formatErrorLine(error)}`])
  return [...unread, ...own, ...stuck.map(line => keyedLine('Records', line)), ...describeLayerFaults().map(rowLine), keyedLine('Checks', describeGuardChecks())]
}

/**
 * Lists what this coordinator delegates.
 * @param port - The engine calls.
 * @returns The scope's rows, none with no scope, or that it cannot be read.
 */
async function composeScopeRows(port: EnginePort): Promise<string[]> {
  // read site: report.composeScopeRows
  return matchRead<DelegationScope, FlowRow[]>(await readOwnScopeRecord(port), { found: scopeRows, absent: () => [],
    unreadable: failure => [toFlowRow({ kind: 'scope-fault', value: describeUnreadableScope(failure) })] }).map(rowLine)
}

/**
 * Lists how this session's unit is delegated and how it was spawned.
 * @param port - The engine calls.
 * @returns The Delegation row, and the Spawned row of a unit with a spawn record.
 */
async function composeUnitRows(port: EnginePort): Promise<string[]> {
  const own = await settle(readOwnRecord(port))
  if (!own.isOk) return [keyedLine('Delegation', `unreadable · ${firstLineOf(own.error)}`)]
  const { issues } = own.value
  const state = await settle(describeOwnDelegation(port, issues))
  // read site: report.composeUnitRows
  const spawned = matchRead(await readSpawnOrigin(port, issues), { found: start => `in ${start.mode} mode, ${describeLevel(start.level)}`,
    absent: () => null, unreadable: failure => `unreadable (${failure.check})` })
  return [keyedLine('Delegation', state.isOk ? state.value : `unreadable · ${firstLineOf(state.error)}`), ...spawned === null ? [] : [keyedLine('Spawned', spawned)]]
}

/**
 * Words this session's delegation: how its coordinator stands, or why none delegates it, then the steps the unit took.
 * @param port - The engine calls.
 * @param issues - The unit's issues.
 * @returns The Delegation row's text.
 * @throws When a parent, a record or op 1 cannot be read.
 */
async function describeOwnDelegation(port: EnginePort, issues: number[]): Promise<string> {
  // read site: report.describeOwnDelegation
  const lookup = await lookUpDelegation(port, issues, recordedParents('read'))
  // why: every unit logs its steps, so a session no spawn record names shows none here.
  if (lookup.kind === 'no-record') return 'not delegated'
  const state = lookup.kind === 'scope' ? coordinatorStates[await readLiveness(port, lookup.scope)] : describeNoDelegation(lookup)
  const { steps } = await port.readFlow({ form: 'session', fields: ['steps'] })
  const taken = steps?.kind === 'unreadable' ? [`steps taken unreadable: ${steps.why}`] : steps?.kind === 'found' && steps.value.length ? [`took ${steps.value.join(', ')}`] : []
  return [state, ...taken].join(' · ')
}
