import type { ReadFailure } from '../lib/read'
import { describeReadFailure } from '../domain/read-direction'
import { fail, formatErrorLine, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'
import { outsideHerdr } from './herdr-worktrees'
import { createSpawnEffects } from './spawn-effects'
import { closeWorkspace, describeRecovery } from './workspace-close'
import { stop, unknown } from '../domain/outcome'
import { describeHerdrFailure, readUnitHost } from './unit-host'
import type { FoundWorkspace, UnitHost, UnitWorkspace } from './unit-host'
import { describeUnfinished } from './retire'
import { progressPath, readProgressFile, withSpawnLock, writeProgress } from './spawn-record'
import type { UnitLevel } from './spawn-record'
import { UnansweredRenameError } from './host-lock'
import type { HeldLock } from './host-lock'
import { pickLevel, isTopLevel, escalateLevel } from './unit-level'
import { spawnLocked } from './spawn'
import type { Resumed } from './spawn'

/**
 * What the mod saw of a unit's session once its escalation's resume failed: closed by it, running from the resume's start, running though
 * the host's start failed and is unproven, not running, or unread.
 */
type SessionSeen = { kind: 'closed' | 'runs' | 'unproven' | 'not-running' } | { kind: 'unknown'; failure: ReadFailure }
/**
 * An escalation under way on the unit's record: the level it recorded, which its resume and every later start pass, whether its new
 * level was recorded, how the resume ended, and the session as seen once the resume failed.
 */
export interface Escalation { level: UnitLevel; isLevelRecorded: boolean; resumed: Resumed; seen: SessionSeen }

/** How long a unit's working agent is given to go idle before an escalation is put off. */
export const busyWaitMs = 1000

/**
 * Raises an idle unit to the escalation target: closes its session through its host, records the target's model, with effort high only
 * from low or medium, and resumes the same conversation on it under the spawn lock; every later start passes that recorded level too.
 * A unit that works, or already runs at the target, is left as it is.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @param signal - What triggered the escalation, recorded as the level's reason.
 * @param target - The escalation target's model, as the coordinator published it.
 * @param isRetry - Whether this call is escalate_unit's own, which retries a close it dispatched before; the sweep's never does.
 * @returns The escalation under way, its resume failed included, with the level recorded; the recorded level when the unit already runs at the target,
 * as when another sweep raised it first; a stop or an unknown when its session's close did not end; or why it was not escalated, when
 * nothing changed.
 */
export async function escalateUnit(port: EnginePort, issue: number, signal: string, target: string, isRetry: boolean): Promise<Result<Escalation | { raised: UnitLevel }>> {
  const host = await readUnitHost(port)
  if (!host) return fail(outsideHerdr)
  return withSpawnLock(port, async (common, root, held) => {
    // read site: unit-escalate.escalateUnit
    const progress = await readProgressFile(port, common, issue)
    if (progress.retiring) return fail(`${await describeUnfinished(port, common, issue, progress)}\nNothing was escalated.`)
    if (!progress.isStarted) return fail(`#${issue} has no unit spawn started`)
    if (isTopLevel(progress, { model: target })) return succeed({ raised: pickLevel(progress) })
    const standing = progress.closeDispatched
    // why: only escalate_unit retries a close it dispatched; any other close is its own tool's to retry, and the sweep never closes twice.
    if (standing && (standing.origin !== 'escalate' || !isRetry)) {
      return fail(`#${issue}'s close is unconfirmed since ${standing.since}; ${describeRecovery(issue, standing.origin)}; nothing escalated`)
    }
    // read site: unit-escalate.escalateUnit.session
    const found: FoundWorkspace = {}
    const read = await settle((async () => {
      const all = await host.list(port)
      const listed = all.find(workspace => workspace.issue === issue)
      found.workspaceId = listed?.workspaceId
      return { all, own: listed, state: await host.state(port, listed, busyWaitMs) }
    })())
    if (!read.isOk) return fail(`${describeReadFailure(describeHerdrFailure(issue, read.error, found.workspaceId))}; nothing escalated`)
    const { all, own, state } = read.value
    // why: a standing close of its own is retried whatever runs in the workspace, as its session may be the one it closed.
    if (!standing && state === 'working') return fail(`#${issue}'s unit works, so it is not escalated now`)
    // why: a standing close names its own workspace, which another listed workspace of the same issue never stands in for.
    const closing = standing ? all.find(workspace => workspace.workspaceId === standing.workspaceId) ?? { issue, workspaceId: standing.workspaceId, path: '' }
      : state === 'none' ? undefined : own
    // why: restarting a session that does not run is spawn's, which resumes a sessionless worktree; escalate_unit never starts one.
    if (!closing) return fail(`#${issue} has no running session; nothing escalated: spawn ${issue} resumes it, then escalate_unit raises it`)
    const closed = await closeForEscalation(port, host, common, issue, closing, held, isRetry)
    if (closed) return closed
    // read site: unit-escalate.escalateUnit.closed
    // why: the confirmed close cleared its dispatched close on disk, so the level is written on the record as it stands now.
    const current = await readProgressFile(port, common, issue)
    const { model, effort, reason, escalation, escalationFailure, ...rest } = current
    const level = escalateLevel(progress, target, signal)
    const written = await writeProgress(port, common, issue, { ...rest, ...level }, held, `#${issue}'s escalated level in its spawn record`).then(() => null, (error: unknown) => error)
    // why: a rename the lock holder never answered may have landed, so the level is neither recorded nor left as it was.
    if (written instanceof UnansweredRenameError) {
      return unknown(`#${issue}'s escalation closed its session, and whether its escalated level was recorded is unknown (${written.message})`,
        `the model, effort and reason of ${progressPath(common, issue)}, then run escalate_unit for #${issue} again`)
    }
    const recorded: Result<undefined> = written === null ? succeed(undefined) : fail(formatErrorLine(written))
    const effects = createSpawnEffects(issue)
    // why: the escalation's notice names the close and the level write itself; recorded here, a resume that fails after them is never a refusal.
    effects.establish({ kind: 'escalation', clause: `closed #${issue}'s session for its escalation`, isNamed: true })
    if (recorded.isOk) effects.establish({ kind: 'level', clause: 'recorded its escalated level', isNamed: true })
    const started = recorded.isOk ? await spawnLocked(port, host, common, root, issue, '', {}, effects) : recorded
    // why: the level may be raised and the session closed by now, so a failed resume is part of the escalation, never its absence; only a host start still unresolved is looked at again, and a session seen then is not proven its start.
    const looked = effects.isPending('start') && !started.isOk ? await seeSession(port, host, issue) : null
    const seen: SessionSeen = started.isOk ? { kind: 'runs' } : looked ? looked.kind === 'runs' ? { kind: 'unproven' } : looked
      : effects.has('start') ? { kind: 'runs' } : effects.has('workspace') || effects.has('opened') ? { kind: 'not-running' } : { kind: 'closed' }
    return succeed({ level, isLevelRecorded: recorded.isOk, resumed: started, seen })
  })
}

/**
 * Closes a unit's idle session for its escalation through the close module, which confirms its workspace gone.
 * @param port - The engine calls.
 * @param host - The session host.
 * @param common - The git common directory.
 * @param issue - The issue.
 * @param own - The unit's workspace.
 * @param held - The held spawn lock.
 * @param isRetry - Whether this call is escalate_unit's own retry of a close it dispatched before.
 * @returns Null once confirmed; a refusal when nothing changed; a stop or an unknown naming escalate_unit as the retry while the close is
 * unconfirmed, the level not raised.
 */
async function closeForEscalation(port: EnginePort, host: UnitHost, common: string, issue: number, own: UnitWorkspace, held: HeldLock, isRetry: boolean): Promise<Result<never> | null> {
  const closed = await closeWorkspace(port, { host, common, issue, workspace: own, origin: 'escalate', isRetry, held })
  if (closed.kind === 'confirmed') return null
  if (closed.kind === 'refused') return fail(`#${issue}'s close for its escalation was refused: ${closed.error}; nothing escalated`)
  const recovery = describeRecovery(issue, 'escalate')
  if (closed.kind === 'stopped') return stop(`#${issue}'s close unconfirmed since ${closed.since}: ${closed.error}, so its level was not raised; ${recovery}`)
  return unknown(`#${issue}'s close unconfirmed: ${closed.error}, so its level was not raised; ${recovery}`, closed.check)
}

/**
 * Looks at a unit's session again after its escalation's resume failed past its host start, with reads that fail rather than guess.
 * @param port - The engine calls.
 * @param host - The session host.
 * @param issue - The issue.
 * @returns What runs in its workspace, or why it could not be read.
 */
async function seeSession(port: EnginePort, host: UnitHost, issue: number): Promise<SessionSeen> {
  // read site: unit-escalate.seeSession
  const found: FoundWorkspace = {}
  const seen = await settle((async () => {
    const own = (await host.list(port)).find(workspace => workspace.issue === issue)
    found.workspaceId = own?.workspaceId
    return own ? await host.state(port, own, 0) : 'none'
  })())
  if (!seen.isOk) return { kind: 'unknown', failure: describeHerdrFailure(issue, seen.error, found.workspaceId) }
  return { kind: seen.value === 'none' ? 'not-running' : 'runs' }
}
