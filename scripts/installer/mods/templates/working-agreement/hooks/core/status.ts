import { createReadPort } from './read-port'
import type { IssueInfo } from '../../types'
import { readJson } from '../lib/json'
import { isRecord } from '../lib/guards'
import { bestEffort } from './best-effort'
import { readProcessState } from './process-state'
import type { ErrorWindow } from './session-memory'
import { describeViolation } from '../domain/violations'
import { describeReadFailure } from '../domain/read-direction'
import type { EnginePort } from './engine-port'
import { readGithubFailure, readGithubStatus } from './github-sync'
import { describeProcessRows, reread } from './pane-view'
import { locatePosition } from './position'
import { readGit, readRepositoryRoot } from './repository'
import { readSession } from './session-records'
import { describeRepositoryRow, readCommonDir, unitLogPath } from './record-paths'
import { readUnrecordedRunDisplay, sessionMemory } from './session-memory'
import { describeLevel, readSpawnOrigin } from './unit-level'
import { matchRead } from '../lib/read'
import type { ReadFailure } from '../lib/read'
import { composeApprovalCommand } from './verify'
import { configPath, isVerifyApproved, readRepositoryConfig, readSliceConfig, selectVerify } from './verify-config'
import { readBranchProtection, readBranchRulesets } from '../lib/github'
import { locateWorktreeRoot } from '../lib/git'
import { describeBaseMismatch, readCandidates, selectBasePullRequest } from './unit-github'
import { readDismissals } from './violation-store'
import { fail } from '../lib/result'
import { describeGuardChecks } from './check-retry'
import { listOwedNotices } from './mail-retry'
import { listStuckDones } from './owed-done'
import { AddressReadError } from './mailbox'
import { keyedLine, rowLine } from '../ui/status-text'
import { handoffNotes } from '../ui/view-model'
import type { KeyLabel } from '../ui/theme'
import { keyWidth } from '../ui/theme'
import { formatAction } from '../ui/pane-layout'
import { rowKinds, toFlowRow } from '../domain/rows'
import { formatLocalTime } from '../lib/time'

/**
 * Keeps object identifiers compact in diagnostic status rows.
 * @param value - The full identifier.
 * @returns The identifier's first seven characters.
 */
const short = (value: string): string => value.slice(0, 7)
/**
 * Makes diagnostic timestamps readable in the user's local timezone.
 * @param at - The observation time in milliseconds, or null if never observed.
 * @returns The local timestamp with timezone offset, or never.
 */
const time = (at: number | null): string => at === null ? 'never' : formatLocalTime(at, true)

/**
 * Keeps repeated failures and their observation window visible in status output.
 * @param label - The status row label.
 * @param operation - The operation that failed.
 * @param window - The accumulated failure window, if any.
 * @returns The aligned failure row, or null without failures.
 */
function formatErrorWindow(label: KeyLabel, operation: string, window: ErrorWindow | null): string | null {
  return window ? keyedLine(label, `${operation} · ${time(window.lastSeen)} · since ${time(window.firstSeen)} · ×${window.failures} · ${window.error}`) : null
}

/**
 * Distinguishes unreadable issue facts from unknown GitHub state.
 * @param info - The issue facts or read failure, if available.
 * @returns The lowercase state or an unreadable or unknown marker.
 */
function issueState(info: IssueInfo | undefined): string {
  return !info || 'error' in info ? 'unreadable' : (info.state ?? 'unknown').toLowerCase()
}

/**
 * Names the branch the session unit's PR merges into.
 * @param port - The engine calls.
 * @param defaultBranch - The default branch, which applies without a single selected PR.
 * @returns The PR's base, or the default branch.
 */
async function readUnitBase(port: EnginePort, defaultBranch: string): Promise<string> {
  const session = await readSession(port)
  const candidates = session.unit ? await readCandidates(port, session.unit.branch) : null
  const chosen = candidates?.isOk ? selectBasePullRequest(candidates.value) : null
  return chosen?.isOk && chosen.value ? chosen.value.baseRefName : defaultBranch
}

/**
 * Renders what stays known while the common directory cannot be read: the Repository row, this chat's own run, the session's violations,
 * shown open since their reviews are records, this load's faults and the mod's own rows. Every fact derived from a record is left out, never shown as none.
 * @param port - The engine calls.
 * @param failure - The failed common-directory read.
 * @returns Keyed status groups as plain text.
 */
async function renderWithoutRecords(port: EnginePort, failure: ReadFailure): Promise<string> {
  const held = (await port.readSessionState()).value
  const violations = held?.violations ?? []
  const display = await readUnrecordedRunDisplay(port, held?.unit)
  const own = display?.live ?? display?.last ?? null
  // why: this chat's run needs no record, so its id, state and log stay named; the recorded ones are named unread, never none.
  const runs = held?.unit ? [...own ? [keyedLine('Run', `${own.runId} · ${own.kind} · ${own.status}${own.log ? ` · ${own.log}` : ''}`)] : [],
    keyedLine('Records', `recorded runs and the unit log unreadable: ${describeReadFailure(failure)}`)] : []
  await readProcessState(port)
  const errors = [formatErrorWindow('Records', 'record write', sessionMemory.recordError), formatErrorWindow('Log', 'log append', sessionMemory.logError),
    ...describeProcessRows().map(rowLine)].filter((value): value is string => value !== null)
  const ahead = sessionMemory.modulesAhead
  return [[rowLine(toFlowRow({ kind: 'repository', value: describeRepositoryRow(failure) })), ...runs],
    violations.map(record => {
      const kind = record.kind === 'unchecked' ? 'unchecked' as const : 'violation' as const
      return `${keyedLine(rowKinds[kind].key, `${describeViolation(record)} · ${time(record.end)} · ${record.toolUseIds.join(', ')}${kind === 'unchecked' ? '' : ' · open'}`)}\n${' '.repeat(keyWidth)}${formatAction(rowKinds[kind].action)}`
    }),
    errors,
    [keyedLine('Guards', ahead === null ? 'module order unknown after a plugin refresh · coordinator and delegation refused until the session restarts'
      : ahead.length ? `overridden by ${ahead.join(', ')}, hooks modules ahead · coordinator and delegation refused` : 'outermost hooks module'),
    keyedLine('Checks', describeGuardChecks())]].filter(group => group.length).map(group => group.join('\n')).join('\n\n')
}

/**
 * Refreshes and renders the facts that are deliberately outside the pane.
 * @param port - The engine calls.
 * @returns Keyed status groups as plain text.
 */
export async function renderFlowStatus(port: EnginePort): Promise<string> {
  const statusPort = createReadPort(port)
  // why: checked before the session read, which can need the common directory, so a failure there is named instead of aborting the status.
  const common = await readCommonDir(statusPort)
  // read site: status.renderFlowStatus.common
  if (common.kind === 'unreadable') return renderWithoutRecords(port, common.failure)
  const gitRead = await readGit(statusPort)
  // read site: status.renderFlowStatus.root
  const unread = gitRead.kind === 'unreadable' ? describeReadFailure(gitRead.failure) : 'not in a repository'
  const git = gitRead.kind === 'found' ? gitRead.value : null
  const control = new AbortController()
  // why: an abort rejects the sleep, which ends the wait as not timed out.
  const deadline = port.clock.sleep(30000, control.signal).then(() => true).catch(() => false)
  const shown = { base: git?.base }
  // why: the unit's PR base, once it has a PR, is the branch whose rules apply.
  const target = git ? readUnitBase(statusPort, git.base).then(base => { shown.base = base; return base }) : null
  const reads = Promise.all([
    bestEffort(port, 'status reread', () => reread(statusPort, true, true), undefined),
    readGithubStatus(statusPort, true),
    target ? target.then(base => readBranchRulesets(statusPort.processes, base)) : Promise.resolve(fail(unread)),
    target ? target.then(base => readBranchProtection(statusPort.processes, base)) : Promise.resolve(fail(unread)),
  ]).then(([, github, rules, classic]) => ({ github, rules, classic }))
  const result = await Promise.race([deadline, reads])
  const timedOut = typeof result === 'boolean'
  control.abort()
  const session = await readSession(port)
  const position = session.flow ? await locatePosition(statusPort, session, true) : null
  const groups: string[][] = []
  if (position && session.unit) {
    const issues = session.issues.map(issue => `#${issue} ${issueState(session.info[String(issue)])}`).join(' · ')
    const slice = position.slice
    const candidate = [...sessionMemory.candidates.values()].flatMap(value => value.result.isOk ? value.result.value : []).find(pr => pr.number === position.pullRequest?.number)
    const mismatch = describeBaseMismatch(position.unit, candidate) ? ` · base from ${position.unit.baseBranch}, PR into ${candidate?.baseRefName}` : ''
    const sliceText = position.sliceFailure ? `unreadable — ${position.sliceFailure.error}` : !slice ? 'none' : `${slice.base ? short(slice.base) : 'none'}..${short(slice.end)}${slice.base && slice.isRewritten ? ' · base not in history' : slice.commits === 0 ? ' · empty' : ''}${mismatch}`
    const history = position.sliceFailure?.read === 'ancestry' ? position.sliceFailure : null
    const rows = [...(issues ? [keyedLine('Issue', issues)] : []), keyedLine('Slice', sliceText), ...(history ? [keyedLine('Branch',
      `history unreadable: whether ${history.base} is still in ${session.unit.branch}'s history is unknown — ${history.failure.error}; check git merge-base --is-ancestor ${history.base} ${history.tip}`)] : [])]
    const root = await locateWorktreeRoot(statusPort.processes, session.unit.branch)
    if (!root.isOk) rows.push(keyedLine('Worktree', `unreadable — ${root.error}; check git worktree list --porcelain`))
    else if (root.value) rows.push(keyedLine('Worktree', root.value))
    if (candidate) rows.push(keyedLine('PR', candidate.url))
    if (position.verify.run) rows.push(keyedLine('Run', position.verify.run))
    // read site: status.renderFlowStatus
    const spawned = matchRead(await readSpawnOrigin(statusPort, session.issues), { found: start => `in ${start.mode} mode, ${describeLevel(start.level)}`,
      absent: () => null, unreadable: failure => `unreadable (${failure.check})` })
    if (spawned) rows.push(keyedLine('Spawned', spawned))
    rows.push(keyedLine('Log', await unitLogPath(statusPort, session.unit)))
    const checks = slice ? sessionMemory.checks.get(slice.end)?.result : undefined
    if (slice && checks?.isOk && checks.value.length) rows.push(keyedLine('CI', `${short(slice.end)} · ${checks.value.map(check => `${check.name}: ${check.state}`).join(' · ')}`))
    groups.push(rows)
    const config = await readSliceConfig(statusPort, position.sliceFailure ?? { isOk: true, value: slice })
    if (config.kind === 'valid') {
      const approved = await isVerifyApproved(port, config.blob)
      const selection = await selectVerify(statusPort, config.config, slice?.baseTree ?? null, slice?.tree ?? '', 'unit')
      // why: code spans keep a glob's `**` from reading as markdown bold.
      const reason = selection.paths.length ? `rules ${selection.paths.map(path => `\`${path}\``).join(', ')} · ${selection.stageNote}` : selection.description
      groups.push([keyedLine('Config', `${configPath} @ blob ${short(config.blob)} · ${approved ? 'approved' : `needs approval from your own terminal: ${await composeApprovalCommand(port, config.blob)}`}`), keyedLine('Selection', selection.commands.length ? `${selection.commands.map(command => command.join(' ')).join(' · ')} · ${reason}` : `none: ${reason}`)])
    } else groups.push([keyedLine('Config', `${configPath} · ${config.kind === 'missing' ? 'not found in the unit tree' : config.kind === 'unreadable' ? `unreadable — ${config.fact}` : `invalid: ${config.fact}`}`), keyedLine('Selection', config.kind === 'unreadable' ? 'unknown until the config can be read' : 'none: verify refuses until a config exists')])
  }
  const root = await readRepositoryRoot(statusPort)
  const repository = await readRepositoryConfig(statusPort, root)
  // why: the pane flags the working tree's file with or without a unit, so it gets its own row; the unit tree's copy is the Config row above.
  if (repository.kind === 'invalid') groups.push([keyedLine('Config', `${configPath} in the working tree · invalid: ${repository.fact} · fix that field, or update the mod to the version the file was written for`)])
  else if (repository.kind === 'unreadable') groups.push([keyedLine('Config', `${configPath} in the working tree · unreadable — ${repository.fact}`)])
  else if (repository.kind === 'valid' && !await isVerifyApproved(port, repository.blob)) {
    groups.push([keyedLine('Issues', `${configPath} in the working tree is not approved · issue writes use the built-in defaults until it is approved · /flow approve verify shows it and the command that approves it`)])
  }
  const lastOk = `last ok ${time(sessionMemory.githubLastOk)}`
  const failure = timedOut ? null : readGithubFailure(result.github)
  const github = timedOut ? `${lastOk} · timed out after 30 s` : !failure ? lastOk
    : `${lastOk} · read failed (${failure.reason})${failure.readAt === null ? '' : ` · facts from ${time(failure.readAt)}`}`
  const base = shown.base
  const rules = timedOut ? fail('timed out after 30 s') : result.rules
  const classic = timedOut ? fail('timed out after 30 s') : result.classic
  groups.push([keyedLine('GitHub', github), ...(rules.isOk ? (rules.value.length ? rules.value.map(rule => keyedLine('Rulesets', `${base} · ${rule.types.join(', ')} · you can bypass: ${rule.bypass ?? 'unknown'}`)) : [keyedLine('Rulesets', `${base} · no active rules`)]) : [keyedLine('Rulesets', `not read: ${rules.error}`)]), keyedLine('Classic', classic.isOk ? `${base} · protection ${classic.value ? 'on' : 'off'}` : `not read: ${classic.error}`)])
  const dismissed = await readDismissals(port)
  const violations = [...(session.violations ?? [])].sort((left, right) => Number(dismissed.has(left.factId) || left.kind === 'unchecked') - Number(dismissed.has(right.factId) || right.kind === 'unchecked') || right.end - left.end)
  if (violations.length) groups.push(violations.map(record => {
    const kind = record.kind === 'unchecked' ? 'unchecked' as const : 'violation' as const
    const line = keyedLine(rowKinds[kind].key, `${describeViolation(record)} · ${time(record.end)} · ${record.toolUseIds.join(', ')}`
      + `${dismissed.has(record.factId) ? ' · reviewed' : kind === 'unchecked' ? '' : ' · open'}`)
    return dismissed.has(record.factId) ? line : `${line}\n${' '.repeat(keyWidth)}${formatAction(rowKinds[kind].action)}`
  }))
  // why: /flow status prints the pane's view above these, which may be another load's, older than this load's rows, so a row is left out only when the printed view holds it word for word.
  const view = session.flow ? await port.readView() : null
  const printed = new Set((view?.notes ?? []).map(rowLine))
  // why: the process state is read so a fault of its read reaches the rows below.
  await readProcessState(port)
  const paneRows = [...describeProcessRows(), ...handoffNotes(session)].map(rowLine).filter(line => !printed.has(line))
  // why: an address read that failed raised the Mail fault shown below, so the owed dones are left out; any other failure stays one.
  const stuck = await listStuckDones(port).catch((error: unknown) => { if (error instanceof AddressReadError) return []; throw error })
  const errors = [formatErrorWindow('herdr', 'report-metadata', sessionMemory.herdrError),
    formatErrorWindow('herdr', 'worktree create', sessionMemory.worktreeError),
    formatErrorWindow('Records', 'record write', sessionMemory.recordError),
    formatErrorWindow('Log', 'log append', sessionMemory.logError), ...stuck.map(line => keyedLine('Records', line)), ...(await listOwedNotices(port)).map(line => keyedLine('Inbox', line)), ...paneRows]
    .filter((value): value is string => value !== null)
  if (errors.length) groups.push(errors)
  // why: A missing or unreadable manifest shows the version unknown, the safe direction for a display-only record; bestEffort logs a failure.
  const manifest = await bestEffort(port, 'manifest read', async () => readJson(port.files, `${await port.readPluginRoot()}/.claude-plugin/plugin.json`), undefined)
  const ahead = sessionMemory.modulesAhead
  groups.push([keyedLine('Mod', isRecord(manifest) && typeof manifest.version === 'string' ? manifest.version : 'unknown'),
    keyedLine('Guards', ahead === null ? 'module order unknown after a plugin refresh · coordinator and delegation refused until the session restarts'
      : ahead.length ? `overridden by ${ahead.join(', ')}, hooks modules ahead · coordinator and delegation refused` : 'outermost hooks module'),
    keyedLine('Checks', describeGuardChecks()), keyedLine('Retries', `${sessionMemory.githubRetries} GitHub call${sessionMemory.githubRetries === 1 ? '' : 's'} retried`)])
  return groups.map(group => group.join('\n')).join('\n\n')
}
