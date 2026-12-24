import { fail, formatErrorLine, settle, succeed } from '../lib/result'
import { describeOutcome, isStopped, isUnfinished, stop, unknown } from '../domain/outcome'
import type { Result } from '../lib/result'
import { readOwnScope } from './delegation'
import { publishTarget } from './delegation-write'
import { judgeEscalator } from './delegation-liveness'
import type { Publication } from './delegation-write'
import type { EscalationTarget, KnownEscalationTarget, WorkingAgreementForm } from '../../types'
import type { EnginePort } from './engine-port'
import { coordinatorAddress } from '../domain/mail'
import { logFailure } from './best-effort'
import { UnansweredRenameError } from './host-lock'
import { sendMail } from './mailbox'
import { readOwnRecord } from './core-read'
import { readCommonDir, readRecordsCommonDir } from './delegation-records'
import { delegationMemory } from './delegation-memory'
import { describeUnfinished } from './retire'
import { readUnitHost, noUnitHost } from './unit-host'
import { describeMessage, describeUnsent } from './spawn'
import { escalateUnit } from './unit-escalate'
import { judgeUnitSession } from './unit-session'
import { describeLevel, isTopLevel } from './unit-level'
import { withSpawnLock } from './spawn-record'
import { progressPath, readProgressFile, readSpawnRecord, readUnitSession, writeProgress } from './spawn-record'
import type { Escalation } from './unit-escalate'
import type { Progress, UnitLevel } from './spawn-record'
import { matchJudgement, matchRead } from '../lib/read'
import type { Judgement } from '../lib/read'
import { describeReadFailure } from '../domain/read-direction'

/**
 * What the sweep did for one unit, with its notice: escalated it; told an outcome that changed nothing, such as a failed read or a
 * refusal, which never goes on a record; or kept an outcome that changed something, such as a stop or a failed resume.
 */
interface Escalated { kind: 'escalated' | 'told' | 'kept'; issue: number; notice: string }

/** Verify refused so a live coordinator's sweep can escalate the unit once its turn ends. */
interface EscalationRefusal { kind: 'refused'; text: string }

/** Verify runs: its answer leads with the facts the mod could not read, and ends with why no escalation is awaited. */
interface EscalationNote { kind: 'note'; leading: string[]; trailing: string[] }

/** What two red Verifies below the escalation target mean for this session's next Verify. */
export type EscalationStop = EscalationRefusal | EscalationNote

/** What a write through the spawn lock's fenced rename established: written, or unknown when its rename went unanswered. */
type FencedWrite = { kind: 'written' } | { kind: 'unknown'; error: string }

/** A unit found already at the escalation target, with its recorded level. */
interface Raised { kind: 'raised'; level: UnitLevel }

/** Why a request was not recorded: a retirement marks the unit, with its text; no started unit is left; or the unit is already at the target. */
type Unrequested = { kind: 'retiring'; text: string } | { kind: 'gone' } | Raised

/** The signal two red Verifies in a row give. */
const redSignal = 'two consecutive red Verifies'
/**
 * Judges this session's Verify once the unit was spawned below its coordinator's escalation target and its last two own Verify calls ran
 * red: refused while a live coordinator's sweep can escalate it, which it does only for an idle unit; otherwise Verify runs, with a note
 * saying why no escalation is awaited. The target is the one the live coordinators covering the unit published in their scopes.
 * @param port - The engine calls.
 * @returns The refusal or the note, or null when the unit is not red below the target.
 */
export async function describeEscalationStop(port: EnginePort): Promise<EscalationStop | null> {
  const identity = (await readOwnRecord(port)).unit
  if (!identity?.issues.length || !isRed(await readRedVerifies(port, { form: 'session' }))) return null
  const unknowns: string[] = []
  const targets: string[] = []
  const unescalated: number[] = []
  const unread: string[] = []
  const common = await readRecordsCommonDir(port)
  for (const issue of identity.issues) {
    // read site: escalation.describeEscalationStop
    const progress = matchRead(common.kind === 'unreadable' ? common : await readSpawnRecord(port, common.value, issue), { found: record => record, absent: () => null,
      unreadable: failure => { unread.push(`Note: whether #${issue} runs below the escalation target is unknown — ${describeReadFailure(failure)}.`); return null } })
    if (!progress?.isStarted) continue
    const escalator = await judgeEscalator(port, issue)
    if (escalator.liveness === 'live') {
      if ('unknown' in escalator.target) {
        targets.push(`#${issue}: ${escalator.target.unknown}`)
        continue
      }
      if (isTopLevel(progress, escalator.target)) continue
      // why: an issue read before this one may have failed, and the refusal still says so, since its unit's level stays unknown.
      return { kind: 'refused', text: [...unread, `Verify refused: ${redSignal} below the escalation target (${describeTarget(escalator.target)}). End the turn now: `
        + 'the coordinator\'s mod will try to resume this session on that model, keeping the conversation. If it cannot, the coordinator is told, not this session: while this '
        + 'session stays below the target and that coordinator runs, its next Verify is refused again.'].join('\n') }
    }
    if (escalator.liveness === 'unknown') unknowns.push(escalator.why)
    else unescalated.push(issue)
  }
  const trailing = [...targets.length ? [`Note: ${redSignal}, but whether this session runs below its coordinator's escalation target is unknown (${targets.join('; ')}), `
    + 'so it does not wait for an escalation.'] : [],
  ...unknowns.length ? [`Note: ${redSignal}, but the mod cannot tell whether a coordinator is running (${unknowns.join('; ')}), so it does not wait for an escalation.`] : []]
  if (trailing.length) return { kind: 'note', leading: unread, trailing }
  if (!unescalated.length) return unread.length ? { kind: 'note', leading: unread, trailing: [] } : null
  const commands = unescalated.map(issue => `\`escalate_unit ${issue}\``).join(' or ')
  return { kind: 'note', leading: unread, trailing: [`Note: ${redSignal}, but no live coordinator can escalate this session. Tell the user, who can run \`/flow coordinate\`, then `
    + `\`/flow delegate ${unescalated.join(' ')}\` there, then ${commands} (its sweep also escalates this session on its own while two Verifies are red), `
    + 'or resume this session on a stronger model.'] }
}

/**
 * Escalates every unit of this coordinator's scope that has a signal and is idle now: a coordinator request recorded while it worked,
 * or its last two Verify runs red. A unit that works keeps its signal for a later sweep.
 * @param port - The engine calls.
 * @returns One notice per unit escalated, or per escalation that failed.
 */
export async function escalateIdleUnits(port: EnginePort): Promise<Escalated[]> {
  const scope = await readOwnScope(port)
  const notices: Escalated[] = []
  const common = await readRecordsCommonDir(port)
  // why: the target is published before it is judged, so a unit judges against the target this sweep judges against.
  const published: Publication = scope ? await publishTarget(port) : { kind: 'unchanged' }
  // why: a unit spawn admitted through an ancestor waits on this sweep as one the scope lists does, and the sweep reads no GitHub.
  for (const issue of [...new Set([...scope?.issues ?? [], ...scope?.admitted ?? []])].sort((a, b) => a - b)) {
    if (common.kind === 'unreadable') {
      notices.push({ kind: 'told', issue, notice: `#${issue}: ${describeReadFailure(common.failure)}; not escalated` })
      continue
    }
    // why: a throw while sweeping one unit stops only that unit; its notice reaches the coordinator and the sweep goes on to the next.
    notices.push(...await sweepIssue(port, common.value, issue, published).catch((error: unknown) => [{ kind: 'told' as const, issue,
      notice: `#${issue}: the escalation sweep could not finish for it (${formatErrorLine(error)}); not escalated` }]))
  }
  return notices
}

/**
 * Sweeps one unit of the scope: escalates it when it has a signal and is idle now, or says why not.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The issue.
 * @param published - Whether this sweep's publication of the escalation target landed, or why not.
 * @returns The unit's notices, none when it needs no word.
 * @throws When a read the sweep makes throws, such as the host's environment.
 */
async function sweepIssue(port: EnginePort, common: string, issue: number, published: Publication): Promise<Escalated[]> {
  const notices: Escalated[] = []
  // read site: escalation.escalateIdleUnits
  const progress = matchRead(await readSpawnRecord(port, common, issue), { found: record => record, absent: () => null,
    unreadable: failure => { notices.push({ kind: 'told', issue, notice: `#${issue}: ${describeReadFailure(failure)}; not escalated` }); return null } })
  if (!progress?.isStarted) return notices
  // why: a close still unconfirmed is retried only by the tool that dispatched it, so the sweep leaves the unit, its request and its notice as they stand.
  if (progress.closeDispatched) return notices
  // read site: escalation.escalateIdleUnits.red
  const readSignal = async (): Promise<string | null> => progress.escalation ? coordinatorSignal(progress.escalation)
    : matchJudgement(await judgeTwoRedVerifies(port, common, issue), { yes: () => redSignal, no: () => null,
      unreadable: failure => { notices.push({ kind: 'told', issue, notice: `#${issue}: ${describeReadFailure(failure)}; not escalated` }); return null } })
  const target = await judgeTarget(port, issue, published)
  if ('unknown' in target) {
    const unjudged = await readSignal()
    if (unjudged) notices.push({ kind: 'told', issue, notice: `#${issue} not escalated (${unjudged}): ${target.unknown}, so whether it runs below the escalation target is unknown` })
    return notices
  }
  if (isTopLevel(progress, target)) {
    // why: a request left on a unit already at the target would raise it again if it were later respawned lower.
    const cleared = progress.escalation ? await clearEscalation(port, issue) : null
    // why: a request left on the record would raise a later lower respawn, so a clear not proven reaches the coordinator; the next sweep clears it again.
    if (cleared && !cleared.isOk) notices.push({ kind: 'told', issue, notice: `#${issue} is at the escalation target, but its escalation request could not be cleared `
      + `(${cleared.error}); the next sweep tries again; check the escalation field of its spawn record` })
    if (cleared?.isOk && cleared.value) notices.push({ kind: 'kept', issue, notice: `#${issue} is at the escalation target, and whether its escalation request was cleared `
      + `is unknown (${cleared.value}); the next sweep clears it again if it remains; check the escalation field of its spawn record` })
    return notices
  }
  const signal = await readSignal()
  if (!signal) return notices
  // why: without a host the unit is never seen idle, so a silent skip would leave a refused unit waiting on an attempt never made.
  if (!await readUnitHost(port)) {
    notices.push({ issue, notice: `#${issue} not escalated (${signal}): ${noUnitHost}, so the mod cannot see whether its session is idle or `
      + 'restart it. Run this coordinator inside a unit host, or have the user resume that session on a stronger model.', kind: 'told' })
    return notices
  }
  // read site: escalation.escalateIdleUnits.idle
  const isIdle = matchJudgement(await judgeUnitSession(port, issue, 'idle'), { yes: () => true, no: () => false,
    unreadable: failure => { notices.push({ kind: 'told', issue, notice: `${describeReadFailure(failure)}; not escalated` }); return false } })
  if (!isIdle) return notices
  const done = await escalateUnit(port, issue, signal, target, false)
  if (!done.isOk) {
    // why: a close that did not end changed the session, so only a plain refusal says the unit was not escalated.
    const isChanged = isStopped(done) || 'isUnknown' in done
    notices.push({ kind: isChanged ? 'kept' : 'told', issue, notice: isChanged ? describeOutcome(`#${issue}'s escalation`, done) : `#${issue} not escalated: ${done.error}` })
    return notices
  }
  // why: a prompt's sweep and the tick's can both see the unit idle; the one that runs second finds it already raised, which is no failure.
  if ('raised' in done.value) return notices
  notices.push({ kind: isResumed(done.value) ? 'escalated' : 'kept', issue, notice: describeEscalation(issue, signal, done.value) })
  return notices
}

/**
 * Judges whether a unit waits for its coordinator's sweep to escalate it, by that sweep's own predicate short of idleness: a started unit
 * with a coordinator request or its last two Verify runs red, below the escalation target the live coordinators covering it publish.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The unit's issue.
 * @returns Yes when it waits; no when it has no signal, is at the target, or the target is unknown, since no sweep escalates it then;
 * unreadable, naming the read, when its spawn record or its Verify runs cannot be read.
 */
export async function judgeAwaitingEscalation(port: EnginePort, common: string, issue: number): Promise<Judgement> {
  const progress = await readSpawnRecord(port, common, issue)
  // read site: escalation.judgeAwaitingEscalation
  if (progress.kind === 'unreadable') return progress
  if (progress.kind === 'absent' || !progress.value.isStarted) return { kind: 'no' }
  const signal = progress.value.escalation ? { kind: 'yes' as const } : await judgeTwoRedVerifies(port, common, issue)
  if (signal.kind !== 'yes') return signal
  const target = await judgeTarget(port, issue, { kind: 'unchanged' })
  return 'unknown' in target || isTopLevel(progress.value, target) ? { kind: 'no' } : { kind: 'yes' }
}

/**
 * Runs the escalation sweep on the coordinator's tick, where no prompt carries its notices, and a success needs no word, since the unit's
 * pane shows its restart. An outcome that changed something is kept on the unit's spawn record and sent to the coordinator's own mailbox
 * once until another takes its place; one that changed nothing goes straight to that mailbox, told once per load, never kept on a record
 * nor told to the user, since the record may be the very one that could not be read.
 * @param port - The engine calls.
 * @returns Once every notice was told or kept and every kept one sent, or left for the next tick.
 */
export async function escalateIdleUnitsOnTick(port: EnginePort): Promise<void> {
  const read = await readCommonDir(port)
  // read site: escalation.escalateIdleUnitsOnTick
  if (read.kind !== 'found') return
  const common = read.value
  const escalated = await escalateIdleUnits(port)
  const to = coordinatorAddress(await port.readSessionId())
  for (const { issue, notice } of escalated.filter(each => each.kind === 'kept')) await keepNotice(port, common, issue, notice)
  const told = new Map(escalated.filter(each => each.kind === 'told').map(each => [each.issue, each.notice]))
  // why: a unit the sweep tells nothing about now read and ran cleanly, so a later recurrence of its notice is news again.
  for (const issue of delegationMemory.escalationTold.keys()) if (!told.has(issue)) delegationMemory.escalationTold.delete(issue)
  for (const [issue, notice] of told) await tellNotice(port, issue, notice, to)
  const own = await readOwnScope(port)
  for (const issue of [...own?.issues ?? [], ...own?.admitted ?? []]) await sendKeptNotice(port, common, issue, to)
}

/**
 * Tells the coordinator's mailbox a sweep notice of an outcome that changed nothing, unless this load already told that text for the unit.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @param notice - The notice.
 * @param to - The coordinator's address.
 * @returns Once it is told, or its send left for the next tick.
 */
async function tellNotice(port: EnginePort, issue: number, notice: string, to: string): Promise<void> {
  if (delegationMemory.escalationTold.get(issue) === notice) return
  const sent = await sendMail(port, { kind: 'inform', author: 'mod', to, issue, body: notice })
  logFailure(port, 'escalation notice', sent)
  if (sent.isOk) delegationMemory.escalationTold.set(issue, notice)
}

/**
 * Keeps an escalation failure notice for the tick to send: in memory, and on the unit's spawn record before any send, so a failed send,
 * a reload or a crash leaves it for a later tick. A notice already told or kept is left alone.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The issue.
 * @param notice - The failure notice.
 * @returns Once it is kept, or its record write left for the next tick.
 */
async function keepNotice(port: EnginePort, common: string, issue: number, notice: string): Promise<void> {
  // why: the tick retries a failed escalation every period, so each failure is told once, until another takes its place.
  if (delegationMemory.escalationNotices.get(issue)?.notice === notice) return
  const progress = await settle(readProgressFile(port, common, issue))
  if (progress.isOk && (progress.value.escalationFailure === notice || progress.value.escalationUndelivered === notice)) {
    delegationMemory.escalationNotices.set(issue, { notice, isRecorded: true, isSent: progress.value.escalationFailure === notice, isWarned: false })
    return
  }
  delegationMemory.escalationNotices.set(issue, { notice, isRecorded: false, isSent: false, isWarned: false })
  await recordNotice(port, common, issue)
}

/**
 * Writes a kept, unsent notice to the unit's spawn record under the spawn lock, merged into the record read there so no concurrent spawn
 * write is lost; a write that fails is retried at each tick, and the coordinator's own mailbox is told once that the notice lives only in memory meanwhile.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The issue.
 * @returns Once it is recorded, or its failure told.
 */
async function recordNotice(port: EnginePort, common: string, issue: number): Promise<void> {
  const kept = delegationMemory.escalationNotices.get(issue)
  if (!kept || kept.isRecorded || kept.isSent) return
  const written = await withSpawnLock(port, async (_common, _root, held) => {
    // read site: escalation.recordNotice
    await writeProgress(port, common, issue, { ...await readProgressFile(port, common, issue), escalationUndelivered: kept.notice }, held, `#${issue}'s escalation failure notice in its spawn record`)
    return succeed(undefined)
  })
  if (written.isOk) {
    delegationMemory.escalationNotices.set(issue, { ...kept, isRecorded: true })
    return
  }
  logFailure(port, 'escalation failure notice record', written)
  if (kept.isWarned) return
  // why: a write whose rename went unanswered may have landed, so the coordinator is told it is unknown, never that it could not be recorded.
  const opening = 'isUnknown' in written ? `Whether the coordinator recorded #${issue}'s escalation failure notice on its spawn record ${progressPath(common, issue)} is unknown`
    : `The coordinator could not record #${issue}'s escalation failure notice on its spawn record`
  const warned = await sendMail(port, { kind: 'inform', author: 'mod', to: coordinatorAddress(await port.readSessionId()), issue, body: `${opening} (${written.error}). It retries at each tick; until the notice is recorded or sent, it lives `
    + `only in this session's memory and is lost if the session ends. Check ${progressPath(common, issue)}. The notice: ${kept.notice}` })
  logFailure(port, 'escalation failure notice warning', warned)
  if (warned.isOk) delegationMemory.escalationNotices.set(issue, { ...kept, isWarned: true })
}

/**
 * Sends a unit's kept escalation failure notice to the coordinator's mailbox, then records it as told under the spawn lock; memory keeps
 * it told when that record cannot be written, so a failed clear is retried but the notice is never sent again in this process.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The issue.
 * @param to - The coordinator's address.
 * @returns Once it was sent and recorded, or left for the next tick.
 */
async function sendKeptNotice(port: EnginePort, common: string, issue: number, to: string): Promise<void> {
  await recordNotice(port, common, issue)
  const progress = await settle(readProgressFile(port, common, issue))
  const remembered = delegationMemory.escalationNotices.get(issue)
  const notice = (progress.isOk ? progress.value.escalationUndelivered : undefined) ?? (remembered && !remembered.isSent ? remembered.notice : undefined)
  if (!notice) return
  if (!(remembered?.notice === notice && remembered.isSent)) {
    const sent = await sendMail(port, { kind: 'inform', author: 'mod', to, issue, body: notice })
    logFailure(port, 'escalation failure notice', sent)
    if (!sent.isOk) return
    delegationMemory.escalationNotices.set(issue, { notice, isRecorded: true, isWarned: false, ...remembered?.notice === notice ? remembered : {}, isSent: true })
  }
  const cleared = await withSpawnLock(port, async (_common, _root, held) => {
    // read site: escalation.sendKeptNotice
    const { escalationUndelivered, ...rest } = await readProgressFile(port, common, issue)
    // why: a later notice kept while this one was sent stays for its own send.
    const later = escalationUndelivered && escalationUndelivered !== notice ? { escalationUndelivered } : {}
    await writeProgress(port, common, issue, { ...rest, ...later, escalationFailure: notice }, held, `#${issue}'s told escalation failure notice in its spawn record`)
    return succeed(undefined)
  })
  // why: an unanswered clear may have landed; memory keeps the notice told, so it is never sent again, and the next tick clears it again.
  logFailure(port, 'escalation failure notice record', cleared)
}

/**
 * Raises a unit to the escalation target, now when it is idle, else once it is; the target is published in this coordinator's scope
 * first, so the unit judges against it too.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param reason - Why the coordinator raises the unit.
 * @returns The escalation, the recorded request, or the refusal.
 */
export async function escalateOrRequest(port: EnginePort, issue: number, reason: string): Promise<Result<string>> {
  const published = await publishTarget(port)
  // why: the publication rewrote what every unit judges its escalation against, so what follows it is never a refusal that changed nothing.
  const judged = await settle(escalatePublished(port, issue, reason, published))
  return mergePublication(judged.isOk ? judged.value : fail(judged.error), published)
}

/**
 * Words an escalate_unit outcome with its publication of the escalation target: an outcome that stopped or did not finish keeps its kind
 * and names the publication; a refusal after a written publication stops, and after an unknown one did not finish; an unchanged or
 * unwritten publication leaves the outcome as it is.
 * @param outcome - What the escalation did.
 * @param published - What its publication did.
 * @returns The outcome.
 */
function mergePublication(outcome: Result<string>, published: Publication): Result<string> {
  if (outcome.isOk || published.kind === 'unchanged' || published.kind === 'not written') return outcome
  const scope = `this coordinator's delegation scope ${published.path ?? ''}`.trimEnd()
  if (published.kind === 'written') {
    const clause = `before that, escalate_unit published the escalation target ${published.target} in ${scope}`
    if (isUnfinished(outcome)) return unknown(`${outcome.error}; ${clause}`, outcome.check)
    return stop(`${outcome.error}; ${clause}`)
  }
  const clause = `whether escalate_unit published the escalation target${published.target ? ` ${published.target}` : ''} in ${scope} is unknown (${published.error})`
  if (isUnfinished(outcome)) return unknown(`${outcome.error}; ${clause}`, `${outcome.check}, and ${published.path ?? 'its delegation scope file'}`)
  if (isStopped(outcome)) return stop(`${outcome.error}; ${clause}; check ${published.path ?? 'its delegation scope file'}`)
  return unknown(`${outcome.error}; ${clause}`, published.path ?? 'its delegation scope file')
}

/**
 * Raises a unit to the escalation target once its publication was tried.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param reason - Why the coordinator raises the unit.
 * @param published - What the publication did.
 * @returns The escalation, the recorded request, or the refusal.
 */
async function escalatePublished(port: EnginePort, issue: number, reason: string, published: Publication): Promise<Result<string>> {
  const common = await readRecordsCommonDir(port)
  // read site: escalation.escalateOrRequest
  const read = matchRead<Progress, Result<Progress>>(common.kind === 'unreadable' ? common : await readSpawnRecord(port, common.value, issue), { found: succeed,
    absent: () => fail(`#${issue} has no unit spawn started`), unreadable: failure => fail(`${describeReadFailure(failure)}; nothing escalated`) })
  if (!read.isOk) return read
  const progress = read.value
  // why: only a fast refusal; the locked reads of escalateUnit and requestEscalation are what keep a marked unit unescalated.
  if (progress.retiring && common.kind === 'found') return fail(`${await describeUnfinished(port, common.value, issue, progress)}\nNothing was escalated.`)
  if (!progress.isStarted) return fail(`#${issue} has no unit spawn started`)
  const target = await judgeTarget(port, issue, published)
  if ('unknown' in target) return fail(`${target.unknown}, so whether #${issue} is below the escalation target is unknown; nothing escalated`)
  if (isTopLevel(progress, target)) return fail(alreadyRaised(issue, progress))
  const signal = coordinatorSignal(reason)
  // read site: escalation.escalateOrRequest.idle
  // why: only a session that works gets a request; an idle one or none goes to escalateUnit, whose locked read refuses a session that does not run.
  return matchJudgement<Promise<Result<string>>>(await judgeUnitSession(port, issue, 'working'), {
    yes: () => requestWhileWorking(port, issue, reason, target), no: () => escalateNow(port, issue, signal, target),
    unreadable: failure => Promise.resolve(fail(`${describeReadFailure(failure)}; nothing escalated`)) })
}

/**
 * Records the escalation request of a unit that works, for the sweep to apply once it is idle.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param reason - Why the coordinator raises the unit.
 * @param target - The escalation target.
 * @returns The recorded request, or why it was not or may not be recorded.
 */
async function requestWhileWorking(port: EnginePort, issue: number, reason: string, target: KnownEscalationTarget): Promise<Result<string>> {
  const requested = await requestEscalation(port, issue, reason, target)
  if (!requested.isOk) return fail(`#${issue}'s unit works, and its escalation request was not recorded: ${requested.error}; nothing was changed, so run escalate_unit again`)
  if (requested.value.kind === 'retiring') return fail(requested.value.text)
  if (requested.value.kind === 'raised') return fail(alreadyRaised(issue, requested.value.level))
  if (requested.value.kind === 'gone') {
    return fail(`#${issue} has no unit spawn started any more: its spawn record was removed, or no longer names a started unit, since escalate_unit first `
      + 'read it, so no escalation request was recorded; check it with plan')
  }
  if (requested.value.kind === 'unknown') {
    return unknown(`#${issue}'s unit works, and whether its escalation request was recorded is unknown: its write was not answered (${requested.value.error})`,
      'the escalation field of its spawn record, then run escalate_unit again if it is missing')
  }
  return succeed(`#${issue}'s unit works, so the escalation is recorded and applied once it is idle, at one of this session's next prompts.`)
}

/**
 * Raises a unit that does not work now.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param signal - What triggered the escalation.
 * @param target - The escalation target.
 * @returns The escalation, a stop or an unfinished resume, or the refusal.
 */
async function escalateNow(port: EnginePort, issue: number, signal: string, target: KnownEscalationTarget): Promise<Result<string>> {
  const done = await escalateUnit(port, issue, signal, target, true)
  if (!done.isOk) return done
  if ('raised' in done.value) return fail(alreadyRaised(issue, done.value.raised))
  // why: a resume whose outcome is not established did not finish, with its check, which the answer then names once; any other incomplete resume stopped part-way, never refused.
  const check = readCheck(done.value.resumed)
  const notice = describeEscalation(issue, signal, done.value, !!check)
  if (check) return unknown(notice, check)
  return isResumed(done.value) && done.value.resumed.isOk ? succeed(`${notice}\n${done.value.resumed.value.text}`) : stop(notice)
}

/**
 * Records a coordinator's escalation request on a unit that works, so the next sweep applies it once the unit is idle; under the spawn
 * lock, from the record read there and through the lock's fenced rename, so a handoff's rebind or a spawn writing the record meanwhile,
 * or after this process lost the lock, keeps its change.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @param reason - Why the coordinator raises the unit.
 * @param target - The escalation target.
 * @returns Written; retiring, with the retirement text, when a retirement marks the unit; gone when the record no longer holds a started
 * unit; raised, with its level, when it is already at the target, which the sweep would clear unapplied; unknown when the rename went
 * unanswered; a failure when the lock, the read or the write failed before the record was replaced.
 */
function requestEscalation(port: EnginePort, issue: number, reason: string, target: KnownEscalationTarget): Promise<Result<FencedWrite | Unrequested>> {
  return withSpawnLock(port, async (common, _root, lock): Promise<Result<FencedWrite | Unrequested>> => {
    // read site: escalation.requestEscalation
    const progress = await readProgressFile(port, common, issue)
    if (progress.retiring) return succeed({ kind: 'retiring', text: `${await describeUnfinished(port, common, issue, progress)}\nNothing was escalated.` })
    if (!progress.isStarted) return succeed({ kind: 'gone' })
    if (isTopLevel(progress, target)) return succeed({ kind: 'raised', level: progress })
    return judgeFencedWrite(writeProgress(port, common, issue, { ...progress, escalation: reason }, lock))
  })
}

/**
 * Drops a pending escalation request from a unit's spawn record, under the spawn lock, from the record read there and through the
 * lock's fenced rename.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @returns Null once dropped or with none to drop, or the error of a rename that went unanswered, whose outcome is unknown; a failure
 * when the lock, the read or the write failed before the record was replaced.
 */
async function clearEscalation(port: EnginePort, issue: number): Promise<Result<string | null>> {
  const cleared = await withSpawnLock(port, async (common, _root, lock): Promise<Result<FencedWrite>> => {
    // read site: escalation.clearEscalation
    const { escalation, ...rest } = await readProgressFile(port, common, issue)
    return escalation ? judgeFencedWrite(writeProgress(port, common, issue, rest, lock)) : succeed({ kind: 'written' })
  })
  return cleared.isOk ? succeed(cleared.value.kind === 'unknown' ? cleared.value.error : null) : fail(cleared.error)
}

/**
 * Judges a write through the spawn lock's fenced rename by what is established of it.
 * @param write - The write.
 * @returns Written; unknown when the holder never answered the rename; a failure when the write was refused before or by the rename.
 */
async function judgeFencedWrite(write: Promise<void>): Promise<Result<FencedWrite>> {
  const error = await write.then(() => null, (thrown: unknown) => thrown)
  if (error === null) return succeed({ kind: 'written' })
  // why: a rename asked for and left unanswered may have landed; a lost lock or an answered failure left the record as it was.
  if (error instanceof UnansweredRenameError) return succeed({ kind: 'unknown', error: error.message })
  return fail(formatErrorLine(error))
}

/**
 * Words the signal of an escalation the coordinator asked for.
 * @param reason - The coordinator's reason.
 * @returns The signal, recorded as the escalated level's reason.
 */
function coordinatorSignal(reason: string): string {
  return `coordinator request: ${reason}`
}

/**
 * Words the refusal of an escalation whose unit already runs at the target.
 * @param issue - The issue.
 * @param level - The unit's recorded level.
 * @returns The refusal.
 */
function alreadyRaised(issue: number, level: UnitLevel): string {
  return `#${issue}'s recorded level (${describeLevel(level)}) is already the escalation target, which every start of it passes, so it is not escalated`
}

/**
 * Words an escalation target as a level.
 * @param target - The escalation target.
 * @returns Such as `model opus, effort high` or `the account's default model, effort max`.
 */
function describeTarget(target: KnownEscalationTarget): string {
  return describeLevel({ model: target.model, effort: target.effort ?? 'high' })
}

/**
 * Publishes this coordinator's escalation target in its scope through the given outcome, then reads the target an issue's unit is
 * judged against: the one every live coordinator covering it published.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @param published - Whether the publication landed, or why not.
 * @returns The target's model, or why it is unknown: a failed publication, a failed read, a conflict, or no live covering coordinator.
 */
async function judgeTarget(port: EnginePort, issue: number, published: Publication): Promise<EscalationTarget> {
  if (published.kind === 'not written') return { unknown: `the escalation target could not be published in this coordinator's delegation scope (${published.error})` }
  if (published.kind === 'unknown') return { unknown: `whether the escalation target was published in this coordinator's delegation scope is unknown (${published.error})` }
  const escalator = await judgeEscalator(port, issue)
  if (escalator.liveness === 'live') return escalator.target
  return { unknown: escalator.liveness === 'unknown' ? escalator.why : `no live coordinator's delegation scope covers #${issue}` }
}

/**
 * Words the notice of an escalation.
 * @param issue - The issue.
 * @param signal - What triggered it.
 * @param escalated - The escalation: the level it recorded, how the resume ended and the session seen then.
 * @param isCheckNamed - Whether the answer around the notice names a resume's check already, as escalate_unit's did-not-finish answer does.
 * @returns The notice, which says whether the unit resumed, what a later spawn does, and whether a message told it of the escalation.
 */
function describeEscalation(issue: number, signal: string, escalated: Escalation, isCheckNamed = false): string {
  const { level, isLevelRecorded, resumed, seen } = escalated
  // why: the notice names the signal already, which the level's reason repeats.
  const { reason, ...bare } = level
  const words = describeLevel(bare)
  if (!resumed.isOk && !isLevelRecorded) {
    return `#${issue}'s session was closed for its escalation (${signal}), but its new level could not be recorded: `
      + `${resumed.error}. \`spawn ${issue}\` resumes it on its old level; run escalate_unit for #${issue} again to raise it.`
  }
  // why: a resume that stopped only on an unread mailbox, its session seen running, resumed; any other failure, an unresolved start included, did not.
  const shown = resumed.isOk ? resumed.value : 'spawned' in resumed && (seen.kind === 'runs' || seen.kind === 'unproven') ? resumed.spawned : null
  if (!shown) {
    const failure = resumed.isOk ? '' : resumed.error
    const check = readCheck(resumed)
    const head = `#${issue}'s escalation to ${words} was recorded (${signal}), but`
    const first = check && !isCheckNamed ? `Check ${check} first; then ` : ''
    const reuses = `Check unit_read ${issue}; \`spawn ${issue}\` reuses the live session and does not restart it.`
    if (seen.kind === 'unproven') return `${head} its resume attempted --model ${level.model}; a session is seen running, but its start is unproven: ${failure}. ${reuses}`
    if (seen.kind === 'runs') return `${head} its resume started a session with --model ${level.model}, but the start did not finish: ${failure}. ${reuses}`
    if (seen.kind === 'unknown') {
      return `${head} whether a session runs is unknown (${describeReadFailure(seen.failure)}): ${failure}. ${first}Check unit_read ${issue}: if none runs, `
        + `\`spawn ${issue}\` restarts it on ${words}; if one runs, \`spawn ${issue}\` reuses it and does not restart it.`
    }
    return `${head} its session ${seen.kind === 'closed' ? 'was closed' : 'is not running'}: ${failure}. ${first}\`spawn ${issue}\` restarts it on ${words}.`
  }
  const { disposition } = shown
  // why: no start message names the level, since a later resume may reuse it unread, so the notice never says the unit was told.
  const mail = disposition.kind === 'sent' ? `; its ${describeMessage(disposition.message)} was sent, which does not name the escalation` : `; ${describeUnsent(disposition)}`
  return `#${issue} escalated: ${signal}. It resumed on ${words}${mail}.`
}

/**
 * Reads what to check before retrying a resume that did not finish.
 * @param resumed - How the resume ended.
 * @returns The check, or null for a resume whose outcome is established.
 */
function readCheck(resumed: Escalation['resumed']): string | null {
  return !resumed.isOk && 'isUnknown' in resumed && 'check' in resumed && typeof resumed.check === 'string' ? resumed.check : null
}

/**
 * Tells whether an escalation's resume completed with its start message settled.
 * @param escalated - The escalation.
 * @returns Whether the resume completed, proved its session runs and knows its mailbox state.
 */
function isResumed(escalated: Escalation): boolean {
  return escalated.resumed.isOk
}

/**
 * Judges whether an issue's unit ran its own Verify red twice in a row since its last pass.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The issue.
 * @returns Yes when it did; no without a declared unit; unreadable, naming the read, when its spawn record, session record or unit entries could not be read.
 */
async function judgeTwoRedVerifies(port: EnginePort, common: string, issue: number): Promise<Judgement> {
  const read = await settle((async () => {
    const resolved = await readUnitSession(port, issue)
    return resolved.isOk && isRed(await readRedVerifies(port, { form: 'unit', identity: resolved.value.unit }))
  })())
  if (read.isOk) return { kind: read.value ? 'yes' : 'no' }
  return { kind: 'unreadable', failure: { what: `#${issue}'s Verify evidence`, error: read.error,
    check: `its spawn record ${progressPath(common, issue)} and the session record it names` } }
}

/**
 * Tells whether a unit's own Verify calls ran red twice in a row.
 * @param redVerifies - How many of its Verify calls in a row ran red.
 * @returns Whether its red count reached two.
 */
function isRed(redVerifies: number): boolean {
  return redVerifies >= 2
}

/**
 * Reads how many Verify runs in a row the unit a form names failed, through the core's op 1.
 * @param port - The engine calls.
 * @param form - The form naming the unit.
 * @returns The count, 0 for a unit with no record.
 * @throws When the core cannot read it, with its reason.
 */
async function readRedVerifies(port: EnginePort, form: WorkingAgreementForm): Promise<number> {
  const read = (await port.readFlow({ ...form, fields: ['unit.redVerifies'] }))['unit.redVerifies']
  if (!read || read.kind === 'unreadable') throw new Error(read?.why ?? 'the core gave no answer for unit.redVerifies')
  return read.kind === 'found' ? read.value : 0
}
