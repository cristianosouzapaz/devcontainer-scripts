import { locateWorktreeRoot, readGitState, readGitText, readParentBranch } from '../lib/git'
import { matchRead } from '../lib/read'
import type { Judgement, Read } from '../lib/read'
import { describeReadFailure } from '../domain/read-direction'
import { settle, succeed } from '../lib/result'
import type { EnginePort } from './engine-port'
import { readMirrors } from './session-records'
import { readRecordsCommonDir } from './record-paths'
import { isSameProcess, readSessionLiveness } from './session-host'
import { describeHerdrFailure, readUnitHost } from './unit-host'
import type { FoundWorkspace } from './unit-host'
import { neverStarted, readSpawnRecord } from './spawn-record'
import type { Progress } from './spawn-record'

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
 * @returns The session id; absent when only the issue's own unit session, a session a handoff superseded that shares its process, or none,
 * declares it; unreadable when the issue's spawn record, a session mirror or the git common directory could not be read.
 */
export async function readDeclaringSession(port: EnginePort, issue: number): Promise<Read<string>> {
  const read = await readRecordsCommonDir(port)
  if (read.kind === 'unreadable') return read
  const common = read.value
  return matchRead<Progress, Promise<Read<string>>>(await readSpawnRecord(port, common, issue), {
    found: progress => findDeclaring(port, issue, progress),
    absent: () => findDeclaring(port, issue, neverStarted),
    unreadable: failure => Promise.resolve({ kind: 'unreadable', failure }),
  })
}

/**
 * Finds another session that runs and has declared an issue, beside the issue's own unit session as its spawn record names it.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @param progress - The issue's spawn record.
 * @returns The declaring session, absent, or the mirror read that failed.
 */
async function findDeclaring(port: EnginePort, issue: number, progress: Progress): Promise<Read<string>> {
  const own = progress.sessionId ?? null
  const mirrors = await readMirrors(port)
  if (mirrors.kind === 'unreadable') return mirrors
  for (const { session } of mirrors.kind === 'found' ? mirrors.value : []) {
    // why: a session a handoff superseded still declares the unit, and is the unit's own only while its process is the one the unit went on in.
    if (own && progress.predecessors?.includes(session.sessionId) && await isSameProcess(port, session.sessionId, own)) continue
    if (session.sessionId !== own && session.unit?.issues.includes(issue) && await readSessionLiveness(port, session.sessionId) === 'live') return { kind: 'found', value: session.sessionId }
  }
  return { kind: 'absent' }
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
 * Judges whether a unit's session is in one state, idle or working, waiting briefly for a turn that is ending.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @param waitMs - How long a working session is given to go idle.
 * @param state - The state asked about.
 * @returns Yes when its host reports that state within that time; no without a host, without a running session, or in the other state;
 * unreadable, naming herdr's answer, when its workspace or session cannot be read.
 */
export async function judgeUnitSession(port: EnginePort, issue: number, waitMs: number, state: 'idle' | 'working'): Promise<Judgement> {
  const host = await readUnitHost(port)
  if (!host) return { kind: 'no' }
  const seen: FoundWorkspace = {}
  const read = await settle((async () => {
    const own = (await host.list(port)).find(workspace => workspace.issue === issue)
    seen.workspaceId = own?.workspaceId
    return host.state(port, own, waitMs)
  })())
  if (!read.isOk) return { kind: 'unreadable', failure: describeHerdrFailure(issue, read.error, seen.workspaceId) }
  return { kind: read.value === state ? 'yes' : 'no' }
}
