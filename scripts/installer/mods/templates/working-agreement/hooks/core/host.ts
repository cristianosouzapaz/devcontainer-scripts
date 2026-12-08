import { isAbsent } from '../lib/files'
import { moduleState } from '../lib/module-state'
import { hasExitedZero, runProcess } from '../lib/process'
import { settle } from '../lib/result'
import type { ProcessHost } from '../../types'
import type { SessionLiveness } from '../domain/process-host'
import type { EnginePort } from './engine-port'
import { clearFault, raiseFault, readFault } from './fault-registry'

/** The pid namespace and boot a process runs in: each is null where the host does not expose it, with why a read failed. */
interface HostFrame { pidns: string | null; bootId: string | null; why: string }

/** A session judged running or ended. */
interface KnownLiveness { liveness: 'live' | 'gone' }

/** A session whose state could not be judged, with why. */
interface UnknownLiveness { liveness: 'unknown'; why: string }

/** A session's liveness, with why it is unknown when it is. */
export type LivenessJudgement = KnownLiveness | UnknownLiveness

/** This process's own stat line, empty with why when it cannot be read. */
interface OwnStat { stat: string; why: string }

/** The fault this load holds while its own process identity cannot be read. */
const faultKey = 'host-identity'

/** This load's own identity by session, once a read found it whole: it never changes within a load, so a later failed read keeps it. */
const known = moduleState((): Record<string, ProcessHost> => ({}))

/**
 * Reads the pid namespace and boot this process runs in; a host without /proc yields nulls.
 * @param port - The engine calls.
 * @returns The frame, with why each failed read failed.
 */
async function readFrame(port: EnginePort): Promise<HostFrame> {
  const ns = hasExitedZero(await runProcess(port.processes, ['readlink', '/proc/self/ns/pid']))
  const boot = await settle(port.files.read('/proc/sys/kernel/random/boot_id'))
  const why = [ns.isOk ? '' : ns.error, boot.isOk ? '' : boot.error].filter(Boolean).join('; ')
  return { pidns: ns.isOk ? ns.value.stdout.trim() || null : null, bootId: boot.isOk ? boot.value.trim() || null : null, why }
}

/**
 * Reads this process's own /proc stat line: directly where the engine allows it, else through a child process given the pid the
 * /proc/self link resolves to, since the engine may refuse reads under its own /proc folder.
 * @param port - The engine calls.
 * @returns The stat line, or an empty one with why it cannot be read.
 */
async function readOwnStat(port: EnginePort): Promise<OwnStat> {
  const direct = await port.files.read('/proc/self/stat').catch(() => '')
  if (direct) return { stat: direct, why: '' }
  const self = await settle(port.files.stat('/proc/self'))
  if (!self.isOk) return { stat: '', why: self.error }
  const pid = self.value.realPath?.match(/^\/proc\/(\d+)$/)?.[1]
  if (!pid) return { stat: '', why: `/proc/self resolves to ${self.value.realPath ?? 'no path'}` }
  // why: the child's own /proc/self names the child, so the engine's stat is read by its pid, and a line naming another pid is refused.
  const cat = hasExitedZero(await runProcess(port.processes, ['cat', `/proc/${pid}/stat`]))
  if (!cat.isOk) return { stat: '', why: cat.error }
  return cat.value.stdout.split(' ')[0] === pid ? { stat: cat.value.stdout, why: '' } : { stat: '', why: `cat read another process than ${pid}` }
}

/**
 * Reads a process's start time from its /proc stat line, whose second field may hold spaces inside parentheses.
 * @param stat - The stat line, empty when the process is gone.
 * @returns The start time in clock ticks, or null.
 */
function readStartTime(stat: string): string | null {
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] || null
}

/**
 * Reads this process's full identity, the one a record names so another session can judge whether it still runs.
 * @param port - The engine calls.
 * @param session - The session the identity is kept for, when the caller already read it.
 * @returns The identity, or null where the host does not expose all of it.
 */
export async function stampHost(port: EnginePort, session?: string): Promise<ProcessHost | null> {
  const id = session ?? await port.readSessionId()
  const memo = known[id]
  if (memo) return memo
  const [frame, own] = await Promise.all([readFrame(port), readOwnStat(port)])
  const { pidns, bootId } = frame
  const { stat } = own
  const why = [frame.why, own.why].filter(Boolean).join('; ')
  const pid = Number(stat.split(' ')[0]) || null
  const pidStart = readStartTime(stat)
  const host = pidns && pid && pidStart && bootId ? { pidns, pid, pidStart, bootId } : null
  const missing = [pidns ? '' : 'pid namespace', stat ? '' : 'stat line', bootId ? '' : 'boot id'].filter(Boolean).join(', ')
  noteIdentity(port, host ? null : `its ${missing || 'stat line'} cannot be read${why ? ` (${why})` : ''}`)
  if (host) known[id] = host
  return host
}

/**
 * Keeps why this process's identity cannot be read where the pane and `/flow status` show it, logging a new cause once, since other
 * sessions then cannot judge this one live; it clears with the next full read.
 * @param port - The engine calls.
 * @param cause - Why, or null once the identity was read.
 */
function noteIdentity(port: EnginePort, cause: string | null): void {
  if (cause === null) { clearFault(faultKey); return }
  const text = `this session's process identity is incomplete: ${cause}, so other sessions cannot judge it live`
  if (cause !== readFault(faultKey)) port.logDebug(`working-agreement: ${text}`)
  raiseFault(faultKey, { kind: 'host-fault', cause, text })
}

/**
 * Judges whether a recorded process still runs.
 * @param port - The engine calls.
 * @param recorded - The process a record names, if any.
 * @returns `live` for a running recorded process, `gone` once its stat file is absent or its pid was reused, and `unknown`, with why,
 * without a recorded process, outside its pid namespace and boot, or when its stat file is present but cannot be read.
 */
async function judgeHost(port: EnginePort, recorded: ProcessHost | undefined): Promise<LivenessJudgement> {
  const host = await readFrame(port)
  if (!recorded) return { liveness: 'unknown', why: 'no process is recorded for it' }
  if (recorded.pidns !== host.pidns || recorded.bootId !== host.bootId) {
    return { liveness: 'unknown', why: 'its recorded process cannot be matched to this session\'s pid namespace and boot' }
  }
  const path = `/proc/${recorded.pid}/stat`
  const stat = await port.files.read(path).then(text => text, () => null)
  if (stat === null) return await isAbsent(port.files, path) ? { liveness: 'gone' } : { liveness: 'unknown', why: `${path} cannot be read and is not proven absent` }
  return { liveness: readStartTime(stat) === recorded.pidStart ? 'live' : 'gone' }
}

/**
 * Judges whether a session still runs: this session always does, another one by the process it recorded.
 * @param port - The engine calls.
 * @param sessionId - The session.
 * @param recorded - Reads the process the session's record names, if any; never read for this session.
 * @returns `live` for this session or a running recorded process, else as judgeHost judges it.
 */
export async function judgeSession(port: EnginePort, sessionId: string, recorded: () => Promise<ProcessHost | undefined>): Promise<SessionLiveness> {
  return (await explainSession(port, sessionId, recorded)).liveness
}

/**
 * Judges whether a session still runs, as judgeSession does, keeping why the judgement is unknown when it is.
 * @param port - The engine calls.
 * @param sessionId - The session.
 * @param recorded - Reads the process the session's record names, if any; never read for this session.
 * @returns The judgement, with why when it is unknown.
 */
export async function explainSession(port: EnginePort, sessionId: string, recorded: () => Promise<ProcessHost | undefined>): Promise<LivenessJudgement> {
  return sessionId === await port.readSessionId() ? { liveness: 'live' } : judgeHost(port, await recorded())
}
