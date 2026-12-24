import { locateWorktreeRoot, readGitState, readGitText, readParentBranch } from '../lib/git'
import { matchRead } from '../lib/read'
import type { Judgement, Read, ReadFailure } from '../lib/read'
import { describeReadFailure } from '../domain/read-direction'
import { settle, succeed } from '../lib/result'
import type { EnginePort } from './engine-port'
import { readRecordsCommonDir } from './delegation-records'
import { readGitShared } from './repository-pure'
import { isSameLayerProcess, readLayerLiveness } from './delegation-host'
import { findUnit, readUnitHost } from './unit-host'
import type { FoundWorkspace } from './unit-host'
import { neverStarted, readSpawnRecord } from './spawn-record'
import type { Progress } from './spawn-record'
import type { WorkingAgreementFlow } from '../../types'

/**
 * Tells whether Claude Code saved a session's conversation, wherever it filed it under the projects directory.
 * @param port - The engine calls.
 * @param session - The session id.
 * @returns Whether its transcript exists, or null when the Claude config directory is unknown.
 */
export async function hasConversation(port: EnginePort, session: string): Promise<boolean | null> {
  const directory = await port.readClaudeDir()
  if (!directory) return null
  // why: the projects directory exists only once a session saved something.
  const projects = await port.files.list(`${directory}/projects`).catch(() => [])
  const found = await Promise.all(projects.map(entry => port.files.stat(`${directory}/projects/${entry.name}/${session}.jsonl`).then(() => true, () => false)))
  return found.includes(true)
}

/**
 * Reads another session that runs and has declared an issue, so no second unit for it starts beside that session.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @param known - The declarers the caller already read through the core's noun, read here when not given.
 * @returns The session id; absent when only the issue's own unit session, a session a handoff superseded that shares its process, or none,
 * declares it; unreadable when the issue's spawn record, a session mirror or the git common directory could not be read.
 */
export async function readDeclaringSession(port: EnginePort, issue: number, known?: WorkingAgreementFlow['declarers']): Promise<Read<string>> {
  const read = await readRecordsCommonDir(port)
  if (read.kind === 'unreadable') return read
  const common = read.value
  return matchRead<Progress, Promise<Read<string>>>(await readSpawnRecord(port, common, issue), {
    found: progress => findDeclaring(port, issue, progress, known),
    absent: () => findDeclaring(port, issue, neverStarted, known),
    unreadable: failure => Promise.resolve({ kind: 'unreadable', failure }),
  })
}

/**
 * Finds another session that runs and has declared an issue, beside the issue's own unit session as its spawn record names it.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @param progress - The issue's spawn record.
 * @param known - The declarers the caller already read, read here when not given.
 * @returns The declaring session, absent, or the mirror read that failed.
 */
async function findDeclaring(port: EnginePort, issue: number, progress: Progress, known: WorkingAgreementFlow['declarers']): Promise<Read<string>> {
  const own = progress.sessionId ?? null
  const declarers = await readDeclarers(port, issue, known)
  if (declarers.kind === 'unreadable') return declarers
  const git = await readGitShared(port)
  if (git.kind === 'unreadable') return git
  // why: a declaration on the default branch holds nothing, so its session never keeps a unit from starting.
  const base = git.kind === 'found' ? git.value.base : null
  for (const { id, branch } of declarers.value) {
    if (branch === base) continue
    // why: a session a handoff superseded still declares the unit, and is the unit's own only while its process is the one the unit went on in.
    if (own && progress.predecessors?.includes(id) && await isSameLayerProcess(port, id, own)) continue
    if (id !== own && await readLayerLiveness(port, id) === 'live') return { kind: 'found', value: id }
  }
  return { kind: 'absent' }
}

/**
 * Reads, through the core's noun, every session whose mirror declares an issue, with the branch it declares it on: the session form's
 * declarers, filtered to the issue.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @param known - The session form's declarers the caller already read, read here when not given.
 * @returns The sessions, or why they cannot be read.
 */
async function readDeclarers(port: EnginePort, issue: number, known: WorkingAgreementFlow['declarers']):
Promise<{ kind: 'found'; value: { id: string; branch: string }[] } | { kind: 'unreadable'; failure: ReadFailure }> {
  const read = known ?? (await port.readFlow({ form: 'session', fields: ['declarers'] })).declarers
  if (read?.kind === 'found') return { kind: 'found', value: read.value.filter(({ issues }) => issues.includes(issue)).map(({ id, branch }) => ({ id, branch })) }
  return { kind: 'unreadable', failure: { what: `the sessions declaring #${issue}`, error: read?.kind === 'unreadable' ? read.why : 'the core gave no answer', check: '/flow status' } }
}

/**
 * Names the running sessions that declare an issue on the default branch, where a declaration holds nothing, as information.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @param known - The declarers the caller already read through the core's noun, read here when not given.
 * @returns One line per such session, each led by ` · `, or empty when none runs or a read fails.
 */
export async function describeDefaultDeclarers(port: EnginePort, issue: number, known?: WorkingAgreementFlow['declarers']): Promise<string> {
  const [declarers, git] = await Promise.all([readDeclarers(port, issue, known), readGitShared(port)])
  if (declarers.kind !== 'found' || git.kind !== 'found') return ''
  const { base } = git.value
  const running = await Promise.all(declarers.value.filter(({ branch }) => branch === base)
    .map(async ({ id }) => await readLayerLiveness(port, id) === 'live' ? [id] : []))
  return running.flat().map(id => ` · session ${id} on ${base} also declares #${issue}; it holds nothing`).join('')
}

/**
 * Says why an issue another session declares gets no unit.
 * @param issue - The issue.
 * @param session - The declaring session.
 * @returns The refusal.
 */
export function describeDeclaring(issue: number, session: string): string {
  return `#${issue} is declared by session ${session}, which still runs: no unit starts for it until session ${session} ends or declares a flow without #${issue}`
}

/**
 * Describes how a resumed unit stands: how far its branch is behind its parent's current tip and whether its worktree holds
 * uncommitted changes, so the coordinator decides up front instead of finding out at merge_child.
 * @param port - The engine calls.
 * @param branch - The unit branch.
 * @returns The clauses to append, empty when the branch holds its parent's tip and its worktree is clean.
 */
export async function describeStanding(port: EnginePort, branch: string): Promise<string> {
  // read site: unit-session.describeStanding
  const unreadable = (what: string, error: string, check: string): string => `; ${describeReadFailure({ what, error, check })}`
  const git = await readGitState(port.processes, await port.readPluginRoot())
  if (git.kind === 'unreadable') return `; ${describeReadFailure(git.failure)}`
  const read = git.kind === 'found' ? await readParentBranch(port.processes, branch, git.value.base) : succeed(null)
  const parent = read.isOk ? read.value : null
  const behind = parent ? await readGitText(port.processes, ['rev-list', '--count', `${branch}..${parent}`]) : succeed('0')
  const root = await locateWorktreeRoot(port.processes, branch)
  const status = root.isOk && root.value ? await readGitText(port.processes, ['-C', root.value, 'status', '--porcelain=v2', '-z', '--untracked-files=all']) : succeed('')
  return [
    // why: readParentBranch already words its failure as an unreadable read with its check.
    !read.isOk ? `; ${read.error}`
      : !behind.isOk ? unreadable(`how far ${branch} is behind ${parent}`, behind.error, `git rev-list --count ${branch}..${parent}`)
      : behind.value && behind.value !== '0' ? `; ${branch} is ${behind.value} commit(s) behind ${parent}'s tip` : '',
    !root.isOk ? unreadable('the worktree list', root.error, 'git worktree list --porcelain')
      : !status.isOk ? unreadable(`the status of ${root.value}`, status.error, `git -C ${root.value} status`)
      : status.value ? `; ${root.value} has uncommitted changes` : '',
  ].join('')
}

/**
 * Judges whether a unit's session is in one state, idle or working, as its host reports it now.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @param state - The state asked about.
 * @returns Yes when its host reports that state; no without a host, without a running session, or in the other state;
 * unreadable, naming the host's answer, when its workspace or session cannot be read.
 */
export async function judgeUnitSession(port: EnginePort, issue: number, state: 'idle' | 'working'): Promise<Judgement> {
  const host = await readUnitHost(port)
  if (!host) return { kind: 'no' }
  const seen: FoundWorkspace = {}
  const read = await settle((async () => {
    const own = await findUnit(port, host, issue)
    seen.handle = own?.handle
    return host.state(port, own?.handle)
  })())
  if (!read.isOk) return { kind: 'unreadable', failure: host.describeFailure(issue, read.error, seen.handle) }
  return { kind: read.value === state ? 'yes' : 'no' }
}
