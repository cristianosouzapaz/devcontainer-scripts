import { parseScope } from '../domain/delegation'
import { userAddress } from '../domain/mail'
import { isAbsent } from '../lib/files'
import { moduleState } from '../lib/module-state'
import { readRecordFile } from '../lib/json'
import { fail, formatErrorLine, settle, succeed } from '../lib/result'
import type { EnginePort } from './engine-port'
import { clearFault, raiseFault } from './fault-registry'
import { sendMail } from './mailbox'
import { readCommonDir, recordsPath } from './record-paths'
import { tickMs } from './timing'

/** What the coordinator's tick judges of its monitor's wake: on, off, or unknown with why; never alive or dead on doubt. */
type WakeJudgement = { kind: 'on' } | { kind: 'off'; why: string } | { kind: 'unknown'; why: string }

/** The fault key the wake's row is held under. */
const faultKey = 'monitor-wake'

/**
 * What this load knows of its monitor: when its failure notification entered, how many ticks in a row found the heartbeat stale, and
 * whether the user's inbox was told of the off episode under way; module memory alone, so a reload may tell once more.
 */
const memory = moduleState(() => ({ failedAt: null as number | null, staleTicks: 0, isTold: false }))

/**
 * Notes that this mod's monitor failed, as its task notification said; the wake stays off until a heartbeat written after it.
 * @param at - When the notification entered.
 */
export function noteMonitorFailed(at: number): void {
  memory.failedAt = at
}

/**
 * Judges, at the coordinator's tick and only while its scope exists, whether its monitor still wakes it for its own stall reports; while
 * the wake is off it keeps a pane row and tells the user's inbox once per off episode; it never submits a prompt.
 * @param port - The engine calls.
 * @returns Once judged and told.
 */
export async function judgeMonitorWake(port: EnginePort): Promise<void> {
  const read = await readCommonDir(port)
  // read site: monitor-wake.judgeMonitorWake.common
  if (read.kind !== 'found') return
  const common = read.value
  const session = await port.readSessionId()
  const scopePath = recordsPath(common, 'delegation', `${session}.json`)
  const scope = await settle(port.files.stat(scopePath))
  if (!scope.isOk) {
    if (await isAbsent(port.files, scopePath)) {
      memory.staleTicks = 0
      endEpisode()
    }
    return
  }
  // read site: monitor-wake.judgeMonitorWake
  const judged = await judgeHeartbeat(port, common, session, scope.value.mtimeMs, await port.now())
  if (judged.kind === 'on') {
    endEpisode()
    return
  }
  if (judged.kind === 'unknown') {
    raiseFault(faultKey, { kind: 'wake-unknown', cause: judged.why, text: `whether this coordinator's automatic wake for its own stall reports still runs is unknown: ${judged.why}` })
    return
  }
  const text = `this coordinator's automatic wake for its own stall reports is off (${judged.why}); mail from other sessions still wakes it through their nudge, `
    + 'and resuming the coordinator (/exit, then claude --resume) restores it'
  raiseFault(faultKey, { kind: 'wake-off', cause: judged.why, text })
  if (!memory.isTold) memory.isTold = await tellUser(port, common, session, text)
}

/**
 * Judges the monitor's heartbeat: off on its failure until a heartbeat written after it, on a heartbeat stale at two ticks in a row, or
 * on none while the scope is older than a tick; unknown when the heartbeat cannot be read for any reason but its absence.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param session - This coordinator's session.
 * @param scopeAt - When the scope record was last written.
 * @param now - The time.
 * @returns The judgement.
 */
async function judgeHeartbeat(port: EnginePort, common: string, session: string, scopeAt: number, now: number): Promise<WakeJudgement> {
  const path = recordsPath(common, 'rung', `heartbeat-${session}`)
  const beat = await settle(port.files.stat(path))
  // why: a dying monitor's last heartbeat is still fresh at the next tick, so only one written after its failure ends the failure.
  const isFresh = beat.isOk && now - beat.value.mtimeMs <= tickMs && (memory.failedAt === null || beat.value.mtimeMs > memory.failedAt)
  if (isFresh) {
    memory.failedAt = null
    memory.staleTicks = 0
    return { kind: 'on' }
  }
  if (memory.failedAt !== null) return { kind: 'off', why: 'its monitor reported that it failed' }
  if (beat.isOk) {
    // why: one stale tick may be a host suspend, which stops the monitor and the tick alike.
    memory.staleTicks += 1
    return memory.staleTicks >= 2 ? { kind: 'off', why: 'its monitor\'s heartbeat stayed older than a tick at two ticks in a row' } : { kind: 'on' }
  }
  if (!await isAbsent(port.files, path)) return { kind: 'unknown', why: `${path} cannot be read: ${beat.error}` }
  return now - scopeAt > tickMs ? { kind: 'off', why: 'its monitor wrote no heartbeat since the scope began' } : { kind: 'on' }
}

/**
 * Ends the off episode: the row goes, and a later off judgement tells the user again; the count of stale ticks is the heartbeat's to reset.
 */
function endEpisode(): void {
  memory.isTold = false
  clearFault(faultKey)
}

/**
 * Tells the user's inbox that the wake is off, as an inform about the scope's first issue.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param session - This coordinator's session.
 * @param text - The notice.
 * @returns Whether it was written; a failure is tried again at the next tick.
 */
async function tellUser(port: EnginePort, common: string, session: string, text: string): Promise<boolean> {
  const scope = await readRecordFile(port.files, recordsPath(common, 'delegation', `${session}.json`), 'delegation scope', value => {
    const parsed = parseScope(value)
    return parsed ? succeed(parsed) : fail('it is no scope')
  })
  const issue = scope.kind === 'found' ? scope.value.issues[0] : undefined
  if (!issue) return false
  const sent = await sendMail(port, { kind: 'inform', author: 'mod', to: userAddress, issue, body: `The coordinator's ${text}.` }).catch((error: unknown) => fail(formatErrorLine(error)))
  if (!sent.isOk) port.logDebug(`working-agreement: the wake-off notice was not written: ${sent.error}`)
  return sent.isOk
}
