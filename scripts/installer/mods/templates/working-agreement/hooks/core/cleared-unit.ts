import { isSameHost } from '../domain/process-host'
import type { Read } from '../lib/read'
import type { EnginePort } from './engine-port'
import { stampHost } from './host'
import { readCommonDir } from './record-paths'
import { readRepositoryRoot } from './repository-pure'
import { readMirrorsUnseeded } from './session-records'

/**
 * Finds the unit a handoff cleared this session for: the one this session's own record already carried, else the one claim on another
 * session's mirror that no other record carried yet, made in this worktree. The claiming load mirrors its claim, with its worktree's top
 * level, before /clear, and the host starts the cleared chat's process state empty, so the mirror is what reaches here; the worktree keys
 * it whatever is checked out. Of several such claims, the one this process made wins, as /clear keeps the process.
 * @param port - The engine calls of the start.
 * @returns The unit's issues; absent when no claim matches or outside a repository; unreadable when a read failed or several claims match.
 */
export async function findClearedUnit(port: EnginePort): Promise<Read<number[]>> {
  const common = await readCommonDir(port)
  if (common.kind !== 'found') return common
  const own = (await port.readSessionState()).value
  // why: the carrying load marks this record carried right after /clear returns, which may come before this read; read raw, as readSession and readMirrors would seed a record into a chat no handoff cleared.
  if (own?.carried && own.unit) return { kind: 'found', value: own.unit.issues }
  const root = await readRepositoryRoot(port)
  if (root.kind !== 'found') return root
  const mirrors = await readMirrorsUnseeded(port)
  if (mirrors.kind !== 'found') return mirrors
  const others = mirrors.value.slice(1)
  const carried = new Set(others.flatMap(({ session }) => session.carried ? [session.carried] : []))
  const matches = others.filter(({ session }) => session.claim?.root === root.value && session.unit && !carried.has(session.claim.key))
  if (!matches.length) return { kind: 'absent' }
  // why: a claim whose handoff died before its carry-over stays uncarried, so the one this process made is told from it by the host.
  const host = matches.length > 1 ? await stampHost(port) : null
  const kept = host ? matches.filter(({ session }) => session.claim?.host && isSameHost(session.claim.host, host)) : matches
  const unit = kept.length === 1 ? kept[0]?.session.unit : undefined
  if (unit) return { kind: 'found', value: unit.issues }
  return { kind: 'unreadable', failure: { what: 'the unit a handoff cleared this session for', error: `${matches.length} uncarried handoff claims name this worktree, ${root.value}`,
    check: matches.map(({ path }) => `\`jq '.claim,.unit' ${path}\``).join(', ') } }
}
