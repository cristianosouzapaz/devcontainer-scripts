import type { WorkingAgreementRelease, WorkingAgreementReleaseArgs } from '../../types'
import { executeProcess } from '../lib/process'
import { formatErrorLine, settle } from '../lib/result'
import { describeReadFailure } from '../domain/read-direction'
import { formatIdentity, sameIdentity } from '../domain/records'
import type { EnginePort } from './engine-port'
import { isConfirmedAbsent, temporaryPath } from './record-store'
import { probeAll } from './path-probe'
import { readDeclarations } from './record-declarations'
import { listIdentityRecords, mirrorRevisionPath, readCommonDir, recordsPath, reportedPath } from './record-paths'
import { explainSession } from './host-judge'
import { readHostRecord, recordedHost } from './session-host'
import { withRecordLock } from './session-memory'
import { readMirrors } from './session-records'

/**
 * Answers op 6: drops every core record of a unit, its unit and end records and then, last, the mirrors of its sessions with their
 * revision files, each moved aside and removed, in that order, re-read from disk on every call; with `max`, it moves at most that many and
 * answers the rest as left, so its caller can check its own fence before each call. It refuses, removing nothing, while a session of the unit runs, while another unit is
 * declared on the branch, while a session's host record cannot be read or names a process not proven ended, or while a core path cannot be read. The probe form makes every
 * check, the host records included, but a live session's, which its caller may still end, and removes nothing.
 * @param port - The engine calls of the noun's hook.
 * @param args - The unit's issue, its branch and its sessions, whether it only probes, and how many paths it may move.
 * @returns Released with the removed paths, the set-aside copies it could not delete and the paths still left, clear for a probe that
 * found nothing to refuse, refused with why, or stopped at the path whose removal failed or went unanswered.
 */
export function releaseUnit(port: EnginePort, args: WorkingAgreementReleaseArgs): Promise<WorkingAgreementRelease> {
  // why: the core holds no host lock of its own; a caller fences each call with its own lock, so `max` bounds how much one call moves.
  return withRecordLock(async () => {
    const { issue, branch, sessions, probe: isProbe, max = Infinity } = args
    const common = await readCommonDir(port)
    if (common.kind !== 'found') return { kind: 'refused', why: `${common.kind === 'absent' ? 'this session is not in a git repository' : describeReadFailure(common.failure)}; nothing was removed` }
    const declared = await settle(readDeclarations(port, { branch }))
    if (!declared.isOk) return { kind: 'refused', why: `the declaration records cannot be read (${declared.error}); nothing was removed` }
    const others = declared.value.filter(record => record.identity.branch === branch && !record.identity.issues.includes(issue))
    if (others.length) return { kind: 'refused', why: `${branch} also holds the declared unit ${others.map(record => formatIdentity(record.identity)).join(', ')}, whose records a release of #${issue} would remove; integrate ${branch} first; nothing was removed` }
    for (const session of sessions) {
      // why: a session with no host record never recorded a process, which its caller judged already (a closed workspace, or a session not gone refused); a record that cannot be read or matched may name one that still writes the mirror the release removes.
      const hostPath = recordsPath(common.value, 'host', `${session}.json`)
      const record = await readHostRecord(port, session)
      if (record.kind === 'unreadable') {
        return { kind: 'refused', why: `whether #${issue}'s session ${session} ended is unknown, as its host record cannot be read (${describeReadFailure(record.failure)}); check ${hostPath}; nothing was removed` }
      }
      const judged = await explainSession(port, session, async () => recordedHost(record))
      if (judged.liveness === 'live' && !isProbe) return { kind: 'refused', why: `#${issue}'s session ${session} still runs: end that session first; nothing was removed` }
      if (judged.liveness === 'unknown' && record.kind === 'found') {
        return { kind: 'refused', why: `whether #${issue}'s session ${session} ended is unknown: ${judged.why}; end that session, or check its host record ${hostPath}; nothing was removed` }
      }
    }
    const mirrors = await readMirrors(port)
    if (mirrors.kind === 'unreadable') return { kind: 'refused', why: `#${issue}'s session records cannot be listed: ${describeReadFailure(mirrors.failure)}; nothing was removed` }
    const named = (mirrors.kind === 'found' ? mirrors.value : []).map(entry => entry.session).filter(mirror => sessions.includes(mirror.sessionId))
      .sort((a, b) => a.sessionId.localeCompare(b.sessionId))
    const identities = [{ branch, issues: [issue] }, ...named.flatMap(mirror => [...mirror.units.map(entry => entry.identity), ...mirror.unit ? [mirror.unit] : []])]
      .filter((identity, index, all) => identity.branch === branch && all.findIndex(other => sameIdentity(other, identity)) === index)
    // why: no other unit is declared on the branch, so its list of settled handoff notices is this unit's alone.
    const owned = [...(await Promise.all(identities.map(identity => listIdentityRecords(port, identity)))).flat(), reportedPath(common.value, branch)]
    // why: the mirrors go last, as they name the identities whose records go first; a stop before them leaves the names a retry needs.
    const mirrored = sessions.flatMap(session => [recordsPath(common.value, 's', `${session}.json`), mirrorRevisionPath(common.value, session)])
    const probed = await probeAll(port, [...owned, ...mirrored], isConfirmedAbsent)
    const unread = probed.find(entry => entry.state === 'unknown')
    if (unread) return { kind: 'refused', why: `${unread.path} could not be read, so whether the release must remove it is unknown; check ${unread.path}; nothing was removed` }
    if (isProbe) return { kind: 'clear' }
    const removed: string[] = []
    const leftovers: string[] = []
    for (const [index, { path }] of probed.entries()) {
      const left = probed.slice(index).map(entry => entry.path)
      if (removed.length >= max) return { kind: 'released', removed, leftovers, left }
      const moved = await removeAside(port, path)
      if (moved.kind !== 'moved') return { kind: 'stopped', removed, leftovers, path, left, stop: moved.kind, text: moved.text }
      removed.push(path)
      if (moved.leftover) leftovers.push(moved.leftover)
    }
    return { kind: 'released', removed, leftovers, left: [] }
  })
}

/**
 * Moves a path aside under a name of this load's own, then removes the copy; a copy left behind is harmless, as no reader reads it.
 * @param port - The engine calls.
 * @param path - The path.
 * @returns Moved once the path is gone, with the copy it could not delete; failed when the move failed and the path is still there or
 * unproven gone; unknown when the move's call went unanswered.
 */
async function removeAside(port: EnginePort, path: string): Promise<{ kind: 'moved'; leftover: string | null } | { kind: 'failed' | 'unknown'; text: string }> {
  const aside = await temporaryPath(port, path.slice(0, path.lastIndexOf('/')))
  const moved = await settle(executeProcess(port.processes, ['mv', '-f', '--', path, aside]))
  if (!moved.isOk) return { kind: 'unknown', text: `the move of ${path} went unanswered (${moved.error}), so whether it is still in place is unknown; check ${path}` }
  // why: a path another process removed since the probe is as removed as one moved aside here; only an ancestor's listing proves it.
  if (moved.value.exitCode !== 0) {
    return await isConfirmedAbsent(port, path) ? { kind: 'moved', leftover: null } : { kind: 'failed', text: `cannot move ${path}: ${formatErrorLine(moved.value.stderr.trim() || `mv exited ${moved.value.exitCode}`)}; check ${path}` }
  }
  const removed = await settle(executeProcess(port.processes, ['rm', '-rf', '--', aside]))
  return { kind: 'moved', leftover: removed.isOk && removed.value.exitCode === 0 ? null : aside }
}
