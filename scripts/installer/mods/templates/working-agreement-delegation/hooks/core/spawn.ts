import { readExactRef, readWorktrees, runGit } from '../lib/git'
import { bodyLimit, coordinatorAddress, drawMailEpoch, unitAddress } from '../domain/mail'
import { appendInstructions } from '../domain/messages'
import { identifyDialog } from '../domain/dialogs'
import { isRecord } from '../lib/guards'
import { parseJson, readText } from '../lib/json'
import { matchRead } from '../lib/read'
import { describeReadFailure } from '../domain/read-direction'
import { executeProcess } from '../lib/process'
import { fail, formatErrorLine, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { WorkingAgreementDeclaration } from '../../types'
import { deleteRemedy } from './decision-branch-pure'
import type { EnginePort } from './engine-port'
import { describeDeliveredLabel, judgeIssueDelivered } from './delivered-label'
import type { DeliveredContext } from './delivered-label'
import { readIssueFields, readIssueStarts } from './issue-start'
import type { IssueFields } from './issue-start'
import { createUnitMailbox, isMailAnswered, mailPath, readMailState, readUnreadStrictly, sendNudged } from './mailbox'
import { describeNudge } from './nudge'
import type { NudgeOutcome } from './nudge'
import { atomicReplace, removeFenced } from './delegation-store'
import { readCommonDir } from './delegation-records'
import { UnwrittenError } from './record-paths-pure'
import { bracketEffect, createSpawnEffects } from './spawn-effects'
import { closeWorkspace, describeRecovery } from './workspace-close'
import type { Effect, EffectKind, Failure, SpawnEffects } from './spawn-effects'
import { isStopped } from '../domain/outcome'
import { pluginName } from '../domain/plugin'
import { delegationMemory } from './delegation-memory'
import { unitArgs } from './unit-args'
import { canonicalPath, findUnit, listUnitsAround, noUnitHost, readUnitHost, UnitHostError } from './unit-host'
import type { HostOutcome } from './unit-host'
import type { UnitHost, UnitWorkspace } from './unit-host'
import { describeUnfinished } from './retire'
import { nameUnitBranch } from './unit-state-pure'
import { resolveSpawnedBranch } from './unit-resolver'
import { deriveSessionId, isAwaitingRestore, neverStarted, progressPath, readProgressFile, readSpawnRecord, withSpawnLock, writeProgress } from './spawn-record'
import type { Progress, UnitLevel } from './spawn-record'
import type { HeldLock } from './host-lock'
import { spawnConfig } from './spawn-config'
import { pickLevel, probeModel, inheritMode, levelFlags, describeLevel } from './unit-level'
import { readCapacity, createCapacityContext, judgeSlot, describeFull } from './unit-capacity'
import { describeBase } from './spawn-record'
import { readDeclaringSession, describeDeclaring, describeDefaultDeclarers, hasConversation, describeStanding } from './unit-session'

/**
 * What a spawn decided before its unit's session starts: the record and level it starts from, its workspace, branch and base, whether a
 * close merge_child put off is pending, whether its session already runs, and the start assignment.
 */
interface UnitStart {
  escalation?: string; progress: Progress; level: UnitLevel; own?: UnitWorkspace; branch: string; cutFrom?: string
  isClosing: boolean; isLive: boolean; body: string; disagreement?: string
}

/** A spawn step's outcome: its value, or its failure, which the effect state classifies once the steps settle. */
type Step<T> = { isOk: true; value: T } | { isOk: false; failure: Failure }
/**
 * How a host start ended: the session reported started, or a start error, with the host's outcome, with a workspace open, each with the
 * call that settles the start and the checkout it recorded; or a start that did not happen or opened no workspace, with why.
 */
type StartOutcome = { kind: 'started'; path?: string; close: (effect?: Effect) => void; unrecorded?: string } | { kind: 'failed'; error: string; outcome?: HostOutcome; path?: string; close: (effect?: Effect) => void }
  | { kind: 'not-started'; failure: Failure }

/** What the host's start takes. */
type StartRequest = Parameters<UnitHost['start']>[1]

/** The message a starting session takes first: its start assignment, the inform that resumes it while that assignment is open, or other mail already waiting. */
interface StartMessage { kind: 'assign' | 'inform' | 'mail'; id: string }

/**
 * What a spawn plans for the message its unit's session takes first: one to write ahead with its body, one already waiting, none, or
 * unknown when the unit's mailbox could not be read.
 */
type StartPlan = { kind: 'write'; message: StartMessage; body: string } | { kind: 'wait'; message: StartMessage } | { kind: 'none' } | { kind: 'unknown'; detail: string }

/** A unit branch spawn created, with the branch it cut it from, absent when another spawn created it first. */
interface CreatedBranch { branch: string; base?: string }

/**
 * What a spawn did about its start message: wrote one ahead now, waited on one already in the unit's mailbox, sent none because the
 * session was live or nothing waits or is open, or started nothing because the unit's mailbox could not be read.
 */
type StartDisposition = { kind: 'sent' | 'reused'; message: StartMessage } | { kind: 'live' | 'closed' } | { kind: 'unknown'; detail: string }

/** What a spawn answered, and what it did about the unit's start message. */
interface Spawned { text: string; disposition: StartDisposition }

/** A spawn stopped because the unit's mailbox could not be read, its session settled: the stop, with what the spawn did, for an escalation's notice. */
interface Withheld { isOk: false; error: string; isStopped: true; spawned: Spawned }

/** How a spawn's locked steps ended, as the effect state classifies them. */
export type Resumed = Result<Spawned> | Withheld
/**
 * What closing an integrated unit's open start assignment did: none open; closed; not closed, its write proven not to land; or unknown,
 * its write unanswered; each with the assignment's message id and why.
 */
export type AssignClosing = { kind: 'none' } | { kind: 'closed'; id: string } | { kind: 'unclosed' | 'unknown'; id: string; error: string }

// why: a unit acks its assign in the first turn a ring or the tick starts after its session start, which a loaded machine can bring later than the host's own start wait.
/** How long after its send, which follows its session's host start, a unit's start assignment must get its transport ack. */
const assignAckMs = 120000
/** The changes an ack timeout's answer names itself: the message, its records and a closed workspace. */
const ackTimeout: EffectKind[] = ['message', 'assign', 'record', 'workspace']
/** How a spawn refusal made before any change ends. */
const nothingChanged = '; nothing was changed; spawn it again'

/**
 * Opens, reopens or reuses the unit session of an issue in its own worktree; every step first checks whether it is done,
 * so a re-run after a crash completes a half-created unit.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param instructions - The coordinator's text for this unit, appended verbatim to its start prompt; empty appends nothing.
 * @param level - The model and effort the coordinator picks for a unit not yet started, with its reason; a started unit keeps its recorded one.
 * @returns What the unit is now, or why it is not: refused only when nothing changed, stopped naming what changed, or not finished.
 */
export async function spawnUnit(port: EnginePort, issue: number, instructions = '', level: UnitLevel = {}): Promise<Result<string>> {
  const effects = createSpawnEffects(issue)
  // why: only the host check, the repository reads and the lock's acquisition run outside the classified steps, and none of them changes anything.
  const spawned = await (async (): Promise<Resumed> => {
    const host = await readUnitHost(port)
    if (!host) return fail(noUnitHost)
    return withSpawnLock(port, async (common, root) => spawnLocked(port, host, common, root, issue, instructions, level, effects, true), nothingChanged)
  })().catch((error: unknown) => fail(`${formatErrorLine(error)}${nothingChanged}`))
  return spawned.isOk ? succeed(`${spawned.value.text}${await describeDefaultDeclarers(port, issue)}`) : spawned
}

/**
 * Runs the spawn steps while this process holds the repository's spawn lock, and classifies how they ended from the call's effect state:
 * the unit's first message is written to its mailbox before its session starts with an initial prompt naming it, and spawn fails loudly
 * unless it is acknowledged within assignAckMs of the host start's return.
 * @param port - The engine calls.
 * @param host - The session host.
 * @param common - The git common directory.
 * @param root - The coordinator's checkout, which the host creates worktrees from.
 * @param issue - The issue number.
 * @param instructions - The coordinator's text for the start assignment.
 * @param chosen - The level the coordinator picks, used only by a unit never started.
 * @param effects - The call's effect state, which every step records its changes in.
 * @param isJudged - Whether the issue's own `delivered` label is judged, as every explicit spawn does, a resume included.
 * @returns What the unit is now, or why it is not started, as the effect state classifies it.
 */
export async function spawnLocked(port: EnginePort, host: UnitHost, common: string, root: string, issue: number, instructions: string,
  chosen: UnitLevel, effects: SpawnEffects, isJudged = false): Promise<Resumed> {
  const settled = await settle(spawnSteps(port, host, common, root, issue, instructions, chosen, effects, isJudged))
  // why: the effect state alone tells what changed, so a throw is classified as a returned failure is; only its refusal adds that nothing changed.
  if (!settled.isOk) return effects.classify({ error: settled.error, refusal: `${settled.error}${nothingChanged}` })
  if (!settled.value.isOk) return effects.classify(settled.value.failure)
  const spawned = settled.value.value
  // why: a start withheld for an unread mailbox fails the spawn, for the tool and the escalation alike; its text names the session's state.
  if (spawned.disposition.kind === 'unknown') {
    const classified = effects.classify({ error: spawned.text, covers: ['start'] })
    return !classified.isOk && isStopped(classified) ? { isOk: false, error: classified.error, isStopped: true, spawned } : classified
  }
  return succeed(spawned)
}

/**
 * Runs the spawn steps of {@link spawnLocked}: the reads and pure checks first, then the branch cut, then the writes and the start.
 * @param port - The engine calls.
 * @param host - The session host.
 * @param common - The git common directory.
 * @param root - The coordinator's checkout.
 * @param issue - The issue number.
 * @param instructions - The coordinator's text for the start assignment.
 * @param chosen - The level the coordinator picks, used only by a unit never started.
 * @param effects - The call's effect state.
 * @param isJudged - Whether the issue's own `delivered` label is judged before the slot.
 * @returns What the unit is now, or why it is not started.
 * @throws When a read or the host fails, the change under way left unresolved.
 */
async function spawnSteps(port: EnginePort, host: UnitHost, common: string, root: string, issue: number, instructions: string,
  chosen: UnitLevel, effects: SpawnEffects, isJudged: boolean): Promise<Step<Spawned>> {
  // read site: spawn.spawnSteps.record
  const record = matchRead<Progress, Result<Progress>>(await readSpawnRecord(port, common, issue), { found: succeed, absent: () => succeed(neverStarted),
    unreadable: failure => fail(`${describeReadFailure(failure)}; nothing started`) })
  if (!record.isOk) return failed(record.error)
  // why: a retirement stopped part-way leaves a unit only the user finishes, so the mark refuses before any other check can answer.
  if (record.value.retiring) return failed(`${await describeUnfinished(port, common, issue, record.value)}\nNothing was started.`)
  const settled = await settleStandingClose(port, host, common, issue, record.value, effects)
  if (!settled.isOk) return settled
  // why: the declaring session is read before the host and GitHub reads, as before, but refuses only after the delivered judgement, so plan and spawn agree on a delivered issue another session declares.
  // read site: spawn.spawnSteps.declaring
  const declaring = matchRead(await readDeclaringSession(port, issue), { found: session => describeDeclaring(issue, session), absent: () => null,
    unreadable: failure => `whether another session declares #${issue} is unknown — ${describeReadFailure(failure)}; nothing started` })
  // why: one host read serves the label's judgement, the slot and the branch, so the host is listed once.
  const capacity = await readCapacity(port, host, issue)
  const context = createCapacityContext(port, capacity)
  const fields = isJudged ? await readIssueFields(port, issue) : null
  if (fields && !fields.isOk) return failed(fields.error, { refusal: `${fields.error}${nothingChanged}` })
  const refusal = fields ? describeDeliveredLabel(issue, await judgeIssueDelivered(context, issue, fields.value.isOpen, fields.value.labels)) : null
  if (refusal) return failed(refusal, { refusal: `${refusal}${nothingChanged}` })
  if (declaring) return failed(declaring)
  const slot = judgeSlot(capacity, issue, host.describeClose)
  if (slot.kind === 'unknown') return failed(`running units unknown: ${slot.reason}; nothing started`)
  if (slot.kind === 'full') return failed(describeFull(slot))
  const own = slot.workspace
  // why: the host lists a session it has yet to restore, so a listed one whose process ended is not live, and a start would race its restore.
  if (slot.kind === 'reuse' && await isAwaitingRestore(port, issue)) {
    const text = describeBusy(issue, host.describeClose(slot.workspace.handle))
    return failed(text, { refusal: text })
  }
  // why: a request is carried unchanged; only the sweep clears one, against the target every live covering coordinator published.
  const { isClosing, escalation, ...stored } = settled.value
  // why: a resumed session keeps the model it last ran on, so every start passes the recorded one; a unit given none pins the coordinator's model at its first spawn.
  const pinned = stored.isStarted || chosen.model ? null : await settle(port.readModel())
  if (pinned && !pinned.isOk) return failed(`the coordinator's model, which a unit spawned without one runs on, could not be read (${pinned.error}); nothing started`)
  const level = stored.isStarted ? pickLevel(stored) : pickLevel({ ...chosen, ...pinned ? { model: pinned.value ?? 'default' } : {} })
  // why: checked before the branch and worktree exist, so a wrong name starts nothing; a pinned model is the coordinator's own, which runs.
  if (!stored.isStarted && chosen.model) {
    const probed = await probeModel(port, chosen.model)
    if (!probed.isOk) return failed(probed.error)
  }
  // why: the address carries the lifetime, so its epoch is drawn before any box, envelope or address of the unit exists; it is recorded with the cut, or just before the start.
  const epoch = stored.mailEpoch ?? drawMailEpoch()
  // read site: spawn.spawnSteps.branch
  const found = await resolveSpawnedBranch(port, issue, { isCompared: true })
  if (found.kind === 'unknown') return failed(`${found.reason}; nothing started`)
  // why: a declared branch is its session's unit, so spawn never adopts it: the unit goes on there, is integrated, or is retired.
  if (found.kind === 'found' && found.value.how === 'declared') {
    if (found.value.isIntegrated) return failed(`#${issue}'s declared unit on ${found.value.branch} is integrated, so spawn starts no second unit of it; nothing started`)
    const empty = await isEmptyDeclared(port, issue, found.value.branch)
    if (!empty.isOk) return failed(`${empty.error}; nothing started`)
    return failed(`#${issue} is held by its declared unit on ${found.value.branch}: continue it in its worktree, integrate it (merge_child or by hand), `
      + `or retire it (retire_unit, else the user's /flow retire), which keeps its tip under refs/retired/`
      + `${empty.value ? `; it holds no commit ahead of its base, so you may instead ${deleteRemedy(found.value.branch)}` : ''}; nothing started`)
  }
  const made: Step<CreatedBranch> = found.kind === 'found' ? succeed({ branch: found.value.branch }) : await createUnitBranch(port, issue, effects, context, fields?.value)
  if (!made.isOk) return made
  const { branch, base: cutBase } = made.value
  // why: only the spawn that cut the branch knows its base; a branch found already there keeps the base its record holds, or none.
  const cutFrom = cutBase ?? stored.base
  const progress = { ...stored, mailEpoch: epoch, ...cutFrom ? { base: cutFrom } : {} }
  // why: written right after the cut as part of it, so every later rewrite of the record, a failed start's restore included, starts from it.
  if (cutBase) {
    const unwritten = await writeTracked(port, common, issue, { ...progress, ...escalation ? { escalation } : {}, ...isClosing ? { isClosing } : {} }, effects, null)
    if (unwritten) {
      return failed(`#${issue}'s branch ${branch} was created from ${cutBase}, but its spawn record could not take that base (${unwritten}), so no session `
        + `was started; check the cut with \`git reflog show ${branch} | tail -1\`. A later spawn reuses the branch and reads "base not recorded"`, { covers: ['cut'] })
    }
    const reflog = `\`git reflog show ${branch} | tail -1\``
    effects.supersede('cut', { kind: 'cut', clause: `created #${issue}'s branch ${branch} from ${cutBase}, recorded that base in its spawn record, and keeps it`,
      check: reflog, next: `check it with ${reflog}, then spawn again once the cause is fixed` })
  }
  // why: a malformed pane list throws rather than reading as no session, which would start a second session beside a live one.
  const isLive = await host.state(port, own?.handle) !== 'none'
  const body = appendInstructions(`Work on issue #${issue} on branch ${branch}: `
    + `read it with its comments (\`gh issue view ${issue} --comments\`), declare its flow, and work only in this worktree. Your coordinator is session ${await port.readSessionId()}, mail address ${coordinatorAddress(await port.readSessionId())}.`, instructions)
  // why: checked before any record write and before the session starts, since the assignment is written ahead of the start.
  if (body.length > bodyLimit) return failed(`the start assignment is ${body.length} characters, over the ${bodyLimit} a message carries: put the rest in an issue comment and send its URL`)
  if (!stored.mailEpoch && !cutBase) {
    const unwritten = await writeProgress(port, common, issue, { ...settled.value, mailEpoch: epoch }, requireSpawnHold(progressPath(common, issue)))
      .then(() => null, (error: unknown) => error)
    if (unwritten) {
      return failed(`#${issue}'s mail address could not be recorded in its spawn record ${progressPath(common, issue)} (${formatErrorLine(unwritten)})`
        + `${unwritten instanceof UnwrittenError ? '' : ', or whether it was is unknown'}; nothing was started`)
    }
  }
  // why: a unit's boxes are spawn's alone, made once its record holds the epoch their address carries.
  const boxed = await settle(createUnitMailbox(port, common, unitAddress(issue, epoch)))
  if (!boxed.isOk) return failed(`#${issue}'s mailbox ${mailPath(common, unitAddress(issue, epoch))} could not be created (${boxed.error})`)
  return startUnit(port, host, common, root, issue, instructions, chosen, effects,
    { ...escalation ? { escalation } : {}, progress, level, own, branch, cutFrom, isClosing: !!isClosing, isLive, body,
      ...found.kind === 'found' && found.value.workspace ? { disagreement: `; its workspace checkout ${found.value.workspace.path} is on ${found.value.workspace.branch}, `
        + `while its session record names ${branch}: check which one holds its work` } : {} })
}

/**
 * Settles a workspace close a spawn finds dispatched and unconfirmed, before any effect of its own: a workspace gone clears it, fenced,
 * so the start's snapshot never carries it back; one still listed is retried here only when spawn dispatched it, and otherwise refused,
 * naming the tool that dispatched it.
 * @param port - The engine calls.
 * @param host - The session host.
 * @param common - The git common directory.
 * @param issue - The issue number.
 * @param record - The spawn record as read.
 * @param effects - The call's effect state, which a retried close that stays unconfirmed is recorded in.
 * @returns The record to go on from, without the close once settled; a refusal, or the retried close's own unconfirmed end.
 */
async function settleStandingClose(port: EnginePort, host: UnitHost, common: string, issue: number, record: Progress, effects: SpawnEffects): Promise<Step<Progress>> {
  const standing = record.closeDispatched
  if (!standing) return succeed(record)
  const { closeDispatched: settledClose, ...rest } = record
  const held = requireSpawnHold(progressPath(common, issue))
  // read site: spawn.settleStandingClose
  const listed = await settle(listUnitsAround(port, host, issue))
  if (!listed.isOk) return failed(`${describeReadFailure(host.describeFailure(issue, listed.error, standing.handle))}; nothing started`)
  const own = listed.value.find(workspace => workspace.handle === standing.handle)
  const unconfirmed = `#${issue}'s close is unconfirmed since ${standing.since}`
  if (own && standing.origin !== 'spawn') return failed(`${unconfirmed}; ${describeRecovery(issue, standing.origin)}; nothing changed`)
  const workspace = own ?? { issue, handle: standing.handle, path: '' }
  const closed = await closeWorkspace(port, { host, common, issue, workspace, origin: 'spawn', isRetry: true, held })
  if (closed.kind === 'confirmed') {
    effects.establish(own ? { kind: 'workspace', clause: `closed its workspace with \`${host.describeClose(standing.handle)}\`` }
      : { kind: 'close', clause: `cleared its settled \`${host.describeClose(standing.handle)}\``, isNamed: true })
    return succeed(rest)
  }
  if (closed.kind === 'refused') return failed(`${closed.error}; nothing started`)
  // why: a retried close that stays unconfirmed sent a command, so it is a stop or an unfinished call, never a refusal.
  if (closed.kind === 'stopped') {
    effects.establish({ kind: 'close', clause: `retried \`${host.describeClose(standing.handle)}\``, isNamed: true })
    return failed(`${unconfirmed}: ${closed.error}; ${describeRecovery(issue, 'spawn')}`)
  }
  effects.begin({ kind: 'close', what: `#${issue}'s \`${host.describeClose(standing.handle)}\` was retried`, check: closed.check })
  return failed(`${unconfirmed}: ${closed.error}; ${describeRecovery(issue, 'spawn')}`)
}

/**
 * Runs the spawn steps after the unit's branch exists: writes its start message ahead, starts its session with a prompt naming it or reuses the
 * live one, and waits for the ack.
 * @param port - The engine calls.
 * @param host - The session host.
 * @param common - The git common directory.
 * @param root - The coordinator's checkout, which the host creates worktrees from.
 * @param issue - The issue number.
 * @param instructions - The coordinator's text for the start assignment.
 * @param chosen - The level the coordinator picks, used only by a unit never started.
 * @param effects - The call's effect state.
 * @param start - What the spawn decided before this step.
 * @returns What the unit is now, or why it is not started.
 * @throws When a record or the host fails, the change under way left unresolved.
 */
async function startUnit(port: EnginePort, host: UnitHost, common: string, root: string, issue: number, instructions: string,
  chosen: UnitLevel, effects: SpawnEffects, start: UnitStart): Promise<Step<Spawned>> {
  const { escalation, progress, level, own, branch, cutFrom, isClosing, isLive, body, disagreement } = start
  // why: a first start names its session by derivation; a handoff rebinds the record to the session that continues the unit, so a recorded id is never replaced by the derived one.
  const session = progress.sessionId ?? await deriveSessionId(common, issue)
  const mode = isLive ? progress.mode ?? inheritMode(delegationMemory.permissionMode) : inheritMode(delegationMemory.permissionMode)
  const kept = { ...level, ...escalation ? { escalation: escalation } : {}, mode, sessionId: session,
    startedAt: progress.startedAt ?? new Date(await port.now()).toISOString() }
  const named = { ...progress, ...escalation ? { escalation: escalation } : {}, sessionId: session }
  // why: a spawn wants the unit live; a start's record write drops a pending close, a live session gets its own write.
  if (isLive && isClosing) {
    const unwritten = await writeTracked(port, common, issue, named, effects, { kind: 'close', clause: `dropped #${issue}'s pending close from its spawn record` })
    if (unwritten) return failed(unwritten)
  }
  // why: work under a lock this process lost may race another spawn, so no session is started; a round trip to the holder proves it still holds it.
  const held = delegationMemory.spawnLockHeld
  if (!isLive && (delegationMemory.spawnLockLost?.aborted || held && !await held.ping())) {
    const text = `#${issue}'s session was not started: this process lost the spawn lock before the host start`
    return failed(text, { refusal: `${text}, so nothing was changed; spawn it again` })
  }
  const plan = await planStartMessage(port, common, issue, progress, isLive, body)
  if (plan.kind === 'unknown') return succeed({ disposition: plan, text: `#${issue}'s session ${isLive ? 'runs, but' : 'was not started:'} ${plan.detail}` })
  const waited = plan.kind === 'none' ? null : plan.message
  const assigned = waited?.kind === 'assign' ? { assignId: waited.id } : {}
  // why: a successor takes the instructions of the spawn that wrote the start assignment's body, so only that write sets them, none clearing older ones.
  const isWrittenAssign = plan.kind === 'write' && waited?.kind === 'assign'
  const instructed = isWrittenAssign ? { instructions: instructions || undefined } : {}
  const record = isWrittenAssign ? { ...named, ...assigned, ...instructed } : null
  const written = plan.kind === 'write' ? await writeAhead(port, common, issue, plan, record, isLive, effects, unitAddress(issue, progress.mailEpoch ?? '')) : null
  if (written && !written.isOk) return written
  const nudge = written?.value.kind === 'none' ? '' : describeNudge(written?.value ?? { kind: 'none' })
  const nudged = nudge ? `; ${nudge.charAt(0).toLowerCase()}${nudge.slice(1, -1)}` : ''
  const disposition: StartDisposition = plan.kind === 'write' ? { kind: 'sent', message: plan.message } : plan.kind === 'wait' ? { kind: 'reused', message: plan.message }
    : { kind: isLive ? 'live' : 'closed' }
  // why: a session that never took a prompt saved no conversation, and claude refuses to resume one it cannot find; the initial prompt goes last, since a variadic flag before it would swallow it.
  const started = isLive ? { kind: 'live' as const } : await startSession(port, host, common, issue, { ...progress, ...kept, ...assigned, ...instructed, isStarted: true }, effects, {
    root, issue, branch: branch, handle: own?.handle, argv: [...unitArgs({ mode: inheritMode(mode), continueAtUsageLimit: spawnConfig.continueAtUsageLimit }),
      ...levelFlags(level), await hasConversation(port, session) ?? progress.isStarted ? '--resume' : '--session-id', session, ...waited ? [startPrompt(waited)] : []] })
  if (started.kind === 'not-started') return { isOk: false, failure: started.failure }
  const unfound = started.kind === 'started' && started.unrecorded
    ? `#${issue}'s session started, but ${started.unrecorded}, so no unit host lookup finds the unit and the cap does not count it; close its workspace (listed by \`${host.describeList}\`) before spawning #${issue} again, or a second session opens on its checkout` : ''
  // why: a waited start writes its record again with the checkout, which heals one failed write; only a start with no later write stops here.
  if (started.kind === 'started' && unfound && !waited) {
    started.close({ kind: 'start', clause: `${progress.isStarted ? 'resumed' : 'started'} #${issue}'s session` })
    return failed(unfound)
  }
  const resolveStart = started.kind === 'live' ? undefined : started.close
  const placed = started.kind !== 'live' && started.path ? { path: started.path } : {}
  const startEffect: Effect = { kind: 'start', clause: `${progress.isStarted ? 'resumed' : 'started'} #${issue}'s session` }
  const startError = started.kind === 'failed' ? started : null
  const address = unitAddress(issue, progress.mailEpoch ?? '')
  // why: said on a failed ack too, since the coordinator otherwise takes the instructions for queued with the waiting assignment.
  const dropped = plan.kind === 'wait' && waited?.kind === 'assign' && instructions !== '' && instructions !== (progress.instructions ?? '')
    ? '; its start assignment from an earlier spawn waits, so the instructions given are neither sent nor kept: send them with unit_prompt' : ''
  if (startError?.outcome === 'not-ready' && waited) {
    const state = await readMailState(port, address, waited.id)
    // why: a unit that took its message started, whatever the host says of it; only one that never took it is closed.
    if (state === 'unread') return failed(`${await closeForDialog(port, host, common, issue, effects, resolveStart, waited, 'the unit host reported it not ready')}${dropped}`, { covers: ackTimeout })
    if (state === 'unknown') {
      return failed(`#${issue}'s session did not get ready, as the unit host reported, and its mailbox could not be read, so whether it took its ${describeMessage(waited)} `
        + `is unknown; nothing was closed: check unit_read ${issue} and ${mailPath(common, address)}${dropped}`)
    }
  }
  if (waited) {
    // why: spawn's own start check, counted from the host start's return: the message gets no further attempt, retry or dead letter.
    const ack: { state: Awaited<ReturnType<typeof readMailState>> } = { state: 'none' }
    if (!await pollUntil(port, assignAckMs, 1000, async () => (ack.state = await readMailState(port, address, waited.id)) === 'acknowledged')) {
      if (waited.kind === 'assign') {
        const unwritten = await writeTracked(port, common, issue, { ...progress, ...kept, ...assigned, ...instructed, ...placed, isStarted: true, isPrompted: false }, effects,
          { kind: 'record', clause: 'recorded in its spawn record that the unit has not taken it' })
        if (unwritten) return failed(`#${issue}'s ${describeMessage(waited)} was not acknowledged, and its spawn record could not say so: ${unwritten}${unfound ? `; ${unfound}` : ''}${dropped}`)
      }
      // why: only an assign's record write names the checkout here, so any other message not taken leaves the unit unlisted, which its stop names.
      const lost = waited.kind === 'assign' || !unfound ? '' : `; ${unfound}`
      if (lost) resolveStart?.(startEffect)
      if (!isLive && ack.state === 'unread' && await isUnitBlocked(port, host, issue)) {
        return failed(`${await closeForDialog(port, host, common, issue, effects, resolveStart, waited, 'its screen shows a dialog')}${dropped}`, { covers: ackTimeout })
      }
      // why: a start the host answered with a failure is never established by a session seen afterwards without its ack, only settled by one seen gone.
      const settleStart = startError ? (effect?: Effect): void => { if (!effect) resolveStart?.() } : resolveStart
      const closed = isLive ? '' : await closeIfGone(port, host, common, issue, effects, settleStart, startEffect)
      // why: only an assign is waited for again; a live, prompted unit gets no start message, so a later spawn of it returns at once.
      const later = waited.kind === 'assign' ? '; a later spawn waits for this same message and never sends a second one' : ''
      // why: a mailbox the poll could not read last tells nothing of the ack, so the session is not said to have taken no mail.
      if (ack.state === 'unknown') {
        return failed(`#${issue}'s ${describeMessage(waited)} waits, but its mailbox could not be read when the ${assignAckMs / 1000} s ack wait ended, so whether `
          + `the unit took it is unknown${closed}${nudged}; check ${mailPath(common, address)} and unit_read${later}${lost}${dropped}`, { covers: ackTimeout })
      }
      return failed(`#${issue} did not acknowledge its ${describeMessage(waited)} within ${assignAckMs / 1000} s of its session's start${closed || ': its session '
        + `took no mail, so it does not work on the issue. Read it with unit_read${later}`}`
        + `${startError ? ` (the host's start said: ${startError.error})` : ''}${nudged}${lost}${dropped}`, { covers: ackTimeout })
    }
    resolveStart?.(startEffect)
    const unwritten = await writeTracked(port, common, issue, { ...progress, ...kept, ...assigned, ...instructed, ...placed, isStarted: true, isPrompted: true }, effects,
      { kind: 'ack', clause: 'recorded its acknowledgement in its spawn record' })
    if (unwritten) return failed(unfound ? `${unwritten}; ${unfound}` : unwritten)
  } else if (startError) {
    const closed = await closeIfGone(port, host, common, issue, effects, resolveStart, startEffect)
    if (closed) return failed(`#${issue}'s session did not start${closed} (the host's start said: ${startError.error})`, { covers: ackTimeout })
  }
  // why: a unit already past its start assignment is mid-turn; text sent now would queue behind that turn, so the coordinator decides how to send it.
  const clauses = [progress.isPrompted && instructions ? '; its start assignment went earlier, so the instructions are neither sent nor kept for its successors: send them with unit_prompt' : '',
    dropped,
    isWrittenAssign && instructions ? '; its instructions are kept for its successors' : '',
    progress.isStarted && (chosen.model || chosen.effort) ? '; its recorded model and effort are kept, the ones given are ignored' : '', nudged, disagreement ?? '']
  if (isLive) {
    return succeed({ disposition, text: `#${issue} already runs on ${branch}, ${describeBase(cutFrom ? { kind: 'cut', base: cutFrom } : { kind: 'none' }, branch)}${own ? `, in ${own.path}` : ''}`
      + `${[waited ? `; its ${describeMessage(waited)} was acknowledged now` : `; ${describeUnsent(disposition)}`, ...clauses].join('')}.` })
  }
  const standing = progress.isStarted ? await describeStanding(port, branch) : ''
  return succeed({ disposition, text: `#${issue} ${progress.isStarted ? 'resumed' : 'started'} on ${branch}, ${describeBase(cutFrom ? { kind: 'cut', base: cutFrom } : { kind: 'none' }, branch)}, in ${mode} mode, `
    + `${describeLevel(level)} (session ${session})${waited ? `, its ${describeMessage(waited)} acknowledged` : `; ${describeUnsent(disposition)}`}${[...clauses, standing].join('')}.` })
}

/**
 * Writes a starting unit's message ahead of its session start: an assign's id is recorded first, fenced as every spawn record write, so a
 * spawn after any failure sends it under that id once; then the mail, nudged only for a live session, since a starting one's initial prompt
 * names it.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The unit's issue.
 * @param plan - The message to write.
 * @param record - The spawn record naming the unit's session and the assign's id, null when it already names them.
 * @param isLive - Whether the unit's session already runs.
 * @param effects - The call's effect state.
 * @param to - The unit's address.
 * @returns What became of the nudge, or the failed step, nothing started.
 * @throws When the write's result is not established, its change left unresolved.
 */
async function writeAhead(port: EnginePort, common: string, issue: number, plan: Extract<StartPlan, { kind: 'write' }>, record: Progress | null, isLive: boolean,
  effects: SpawnEffects, to: string): Promise<Step<NudgeOutcome>> {
  const { message } = plan
  if (record) {
    const unwritten = await writeTracked(port, common, issue, record, effects, { kind: 'assign', clause: `recorded the id of #${issue}'s ${describeMessage(message)} in its spawn record`,
      next: `a later spawn waits for this same message and never sends a second one; check unit_read ${issue} before spawning again` })
    if (unwritten) return failed(unwritten)
  }
  const sending = effects.begin({ kind: 'message', what: `#${issue}'s ${describeMessage(message)} was being written to its mailbox`, check: `${mailPath(common, to)} and unit_read ${issue}` })
  const sent = await sendNudged(port, { kind: message.kind === 'assign' ? 'assign' : 'inform', to, issue, body: plan.body, id: message.id, isNudgeSkipped: !isLive,
    ...delegationMemory.spawnLockHeld ? { fence: delegationMemory.spawnLockHeld } : {} })
  // why: a caller-chosen id the mailbox already holds reached the unit, so it was told, never failed.
  if (!sent.isOk && 'reason' in sent && sent.reason === 'present') {
    sending({ kind: 'message', clause: `found #${issue}'s ${describeMessage(message)} already in its mailbox` })
    return succeed({ kind: 'none' })
  }
  sending(sent.isOk ? { kind: 'message', clause: record ? 'wrote that message to its mailbox' : `wrote #${issue}'s ${describeMessage(message)} to its mailbox` } : undefined)
  if (!sent.isOk) return failed(`#${issue}'s ${describeMessage(message)} could not be written (${sent.error}), so ${isLive ? 'its running session was sent nothing' : 'no session was started'}`)
  return succeed(sent.value.nudge)
}

/**
 * Words the initial prompt that starts a unit's session: a fixed text naming the waiting message, never its content, since the prompt
 * enters as the user's own.
 * @param message - The waiting message.
 * @returns The prompt.
 */
function startPrompt(message: StartMessage): string {
  return `mail ${message.id} waiting`
}

/**
 * Tells whether a unit's screen shows a dialog, as a startup dialog holds a session that never takes its mail.
 * @param port - The engine calls.
 * @param host - The session host.
 * @param issue - The unit's issue.
 * @returns Whether a dialog shows; false with no workspace open or no session running.
 * @throws When the host cannot be read.
 */
async function isUnitBlocked(port: EnginePort, host: UnitHost, issue: number): Promise<boolean> {
  const own = await findUnit(port, host, issue)
  if (!own || await host.state(port, own.handle) === 'none') return false
  return identifyDialog((await host.screen(port, own.handle)).text).kind !== 'none'
}

/**
 * Closes the workspace of a unit stuck on a startup dialog before it took its start message, which stays in its mailbox under its id.
 * @param port - The engine calls.
 * @param host - The session host.
 * @param common - The git common directory.
 * @param issue - The unit's issue.
 * @param effects - The call's effect state.
 * @param resolveStart - Settles the call's host start.
 * @param message - The message the unit never took.
 * @param seen - What the host said of the session.
 * @returns The failure's text, naming the dialog and the next step.
 * @throws When the host cannot be read or the close fails, the start left unresolved.
 */
async function closeForDialog(port: EnginePort, host: UnitHost, common: string, issue: number, effects: SpawnEffects, resolveStart: ((effect?: Effect) => void) | undefined,
  message: StartMessage, seen: string): Promise<string> {
  const own = await findUnit(port, host, issue)
  if (own) {
    const unclosed = await closeForCleanup(port, host, common, issue, own, effects)
    if (unclosed) {
      resolveStart?.()
      return `#${issue}'s session is stuck on a startup dialog (${seen}) and never took its ${describeMessage(message)}, and ${unclosed}; that message waits in its mailbox under its id`
    }
  }
  resolveStart?.()
  return `#${issue}'s session is stuck on a startup dialog (${seen}) and never took its ${describeMessage(message)}, so its workspace was closed; that message waits in `
    + `its mailbox under its id. Open \`claude\` once in ${own?.path ?? 'the unit\'s checkout'} to answer the dialog, then spawn ${issue}: it starts again with the same `
    + 'message and sends no second one'
}

/**
 * Words the answer for a unit whose session the host may be restoring, promising nothing, since it may be busy for another reason.
 * @param issue - The unit's issue.
 * @param close - The host's command that closes its workspace.
 * @returns The answer.
 */
function describeBusy(issue: number, close: string): string {
  return `#${issue}'s session is busy or unavailable, as while the unit host restores it; nothing was started or closed; `
    + `if unit_read ${issue} shows no session coming back, close it with \`${close}\` and spawn again`
}

/**
 * Tells whether this process still holds the spawn lock, as a bracketed host effect asks before it runs.
 * @returns False once the hold is lost or its ping goes unanswered; true while it holds, or when no hold is under way.
 */
async function holdsSpawnLock(): Promise<boolean> {
  const held = delegationMemory.spawnLockHeld
  return !held || (!held.lost.aborted && await held.ping())
}

/**
 * Starts a unit's session through its host once its record says it started, so a session the host reports as failed but that runs
 * is already the unit's. The record write and the host start are one change, unresolved until an ack, a strict look or a strict listing settles it.
 * @param port - The engine calls.
 * @param host - The session host.
 * @param common - The git common directory.
 * @param issue - The unit's issue.
 * @param record - The spawn record the started unit has.
 * @param effects - The call's effect state.
 * @param request - The host's start request, but for the checkout, which this start reads itself.
 * @returns How the start ended, with the call that settles it once it began; a start that opened no workspace leaves the record as it was.
 * @throws When a read fails, the start left unresolved once it began.
 */
async function startSession(port: EnginePort, host: UnitHost, common: string, issue: number, record: Progress, effects: SpawnEffects,
  request: Omit<StartRequest, 'checkout' | 'isHeld'>): Promise<StartOutcome> {
  // why: the restore after a start that opened no workspace puts back these exact bytes, or no file where there was none.
  const before = await readText(port.files, progressPath(common, issue))
  // why: the host opens the checkout found here, so one found afterwards was created by this start only when none was found before.
  const existing = request.handle ? undefined : await readCheckout(port, request.branch)
  const checkout = existing && await canonicalPath(port, existing)
  const unwritten = await writeTracked(port, common, issue, checkout ? { ...record, path: checkout } : record, effects, null)
  if (unwritten) return { kind: 'not-started', failure: { error: unwritten, refusal: `${unwritten}${nothingChanged}` } }
  const close = effects.begin({ kind: 'start', what: `#${issue}'s session start was under way`, check: `unit_read ${issue} and plan` })
  const started: { path?: string } = {}
  const bracketed = await bracketEffect(delegationMemory.spawnLockHeld, `#${issue}'s session start`, () => host.start(port, { ...request, checkout, isHeld: holdsSpawnLock }).then(({ path }) => {
    started.path = path
    return null
  },
    (thrown: unknown) => ({ text: formatErrorLine(thrown), outcome: thrown instanceof UnitHostError ? thrown.outcome : undefined, path: thrown instanceof UnitHostError ? thrown.path : undefined })), `unit_read ${issue} and plan`)
  // why: a start the host answered as failed may still have opened its workspace, so only a returned start settles its entry.
  if (bracketed.kind === 'ran' && !bracketed.value) bracketed.entry.done(`started #${issue}'s session`)
  if (bracketed.kind === 'lost') {
    close({ kind: 'record', clause: `recorded #${issue} as started in its spawn record, which it could no longer put back` })
    return { kind: 'not-started', failure: lostLock(issue, `#${issue}'s session was not started`) }
  }
  const error = bracketed.value
  // why: the host lists a unit by its checkout alone, so the record names the one the host's start created, which only its answer gives, or its failure once it had opened one.
  const opened = request.handle || checkout ? undefined : started.path ?? error?.path
  // why: past the start a failed resolve must not leave it unrecorded, so the host's own spelling is kept, which a listing of that host matches.
  const path = opened && await canonicalPath(port, opened).catch(() => opened)
  const unrecorded = path && path !== record.path ? await writeTracked(port, common, issue, { ...record, path }, effects, null) : null
  const placed = path ?? checkout ?? record.path
  // why: a started unit whose record names no checkout is listed by no host lookup, so the cap and liveness would not see it; spawn stops, naming it.
  if (!error) return { kind: 'started', ...placed ? { path: placed } : {}, close, ...unrecorded && path ? { unrecorded: `its spawn record could not name its checkout ${path} (${unrecorded})` } : {} }
  if (unrecorded) port.logDebug(`${pluginName}: #${issue}'s checkout ${path} was not recorded in its spawn record: ${unrecorded}`)
  // why: the host answers so while it restores the unit's session after its own restart, but also for a session busy for any other reason, so nothing is promised.
  if (request.handle && error.outcome === 'resuming') {
    const unrestored = await restoreRecord(port, common, issue, before, effects)
    close(unrestored ? { kind: 'record', clause: `recorded #${issue} as started in its spawn record, which could not be put back (${unrestored})` } : undefined)
    const text = describeBusy(issue, host.describeClose(request.handle))
    return { kind: 'not-started', failure: { error: text, refusal: text } }
  }
  if (await findUnit(port, host, issue)) return { kind: 'failed', error: error.text, ...error.outcome ? { outcome: error.outcome } : {}, ...placed ? { path: placed } : {}, close }
  const found = await readCheckout(port, request.branch).catch((thrown: unknown) => {
    throw new Error(`the host's start said: ${error.text}, and no workspace is listed for it now; ${formatErrorLine(thrown)}`)
  })
  // why: with no workspace no session can run, so the record goes back to what it said before this start.
  const unrestored = await restoreRecord(port, common, issue, before, effects)
  close(unrestored ? { kind: 'record', clause: `recorded #${issue} as started in its spawn record, which could not be put back (${unrestored})` } : undefined)
  const isCreated = !!found && !checkout && !request.handle
  if (found && isCreated) effects.establish({ kind: 'checkout', clause: `created a checkout of ${request.branch} at ${found}` })
  const text = `#${issue}'s session was not started: no workspace is listed for it now (${error.text})`
  if (!found) return { kind: 'not-started', failure: { error: `${text}, and no checkout of ${request.branch} exists` } }
  const seen = `${text}, and a checkout of ${request.branch} exists at ${found}, ${isCreated ? 'created by this attempt' : 'which this call did not create'}`
  return { kind: 'not-started', failure: { error: seen, next: 'a later spawn opens that checkout', refusal: `${seen}; a later spawn opens it`, covers: ['checkout'] } }
}

/**
 * Puts an issue's spawn record back as it was before a start, as a tracked change: its exact text, or no file where there was none; a
 * dispatched close standing on disk is carried into it.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The issue number.
 * @param before - The record's text before the start, undefined when it had none.
 * @param effects - The call's effect state.
 * @returns Null once restored, or why it was not, the start's record left in place.
 * @throws When the restore's result is not established, its change left unresolved.
 */
async function restoreRecord(port: EnginePort, common: string, issue: number, before: string | undefined, effects: SpawnEffects): Promise<string | null> {
  const path = progressPath(common, issue)
  const close = effects.begin({ kind: 'record', what: `#${issue}'s spawn record was being put back`, check: path })
  // read site: spawn.restoreRecord
  const standing = matchRead(await readSpawnRecord(port, common, issue), { found: record => record.closeDispatched, absent: () => undefined,
    unreadable: failure => { throw new Error(`${describeReadFailure(failure)}, so whether a dispatched close stands on it is unknown`) } })
  // why: a dispatched close standing on disk outlives the start it came during, so the restored bytes carry it, and a record with one is never removed.
  const restored = standing ? JSON.stringify({ ...before === undefined ? neverStarted : parseRestored(before), closeDispatched: standing }) : before
  if (restored === undefined) {
    const held = delegationMemory.spawnLockHeld
    if (!held) throw new Error(`no spawn lock is held to remove ${path} under`)
    const removal = await removeFenced(port, held, [path])
    // why: a rename the holder never answered may have set the record aside or not.
    if (removal.error?.kind === 'unknown') throw new Error(removal.error.text)
    const left = removal.leftovers.map(aside => `\`${aside}\``).join(', ')
    close(left ? { kind: 'record', clause: `removed #${issue}'s spawn record, leaving its set-aside copy ${left} to remove by hand` } : undefined)
    return removal.error ? removal.error.text : null
  }
  try {
    await atomicReplace(port, path, restored, undefined, delegationMemory.spawnLockHeld ?? undefined)
  } catch (error) {
    if (!(error instanceof UnwrittenError)) throw error
    close()
    return error.message
  }
  close()
  return null
}

/**
 * Decodes the text a restoration puts back, so a standing dispatched close can be added to it.
 * @param text - The record's text before the start.
 * @returns The decoded record, an object.
 * @throws When the text is not a JSON object, as the start read it strictly before writing over it.
 */
function parseRestored(text: string): Record<string, unknown> {
  const parsed = parseJson(text)
  if (!parsed.isOk || !isRecord(parsed.value)) throw new Error('the spawn record read before the start is not a JSON object')
  return parsed.value
}

/**
 * Reads the spawn lock the spawn steps run under, as withSpawnLock holds it for them, so their writes are fenced and recorded by that hold.
 * @param path - The record a write under it changes.
 * @returns The held lock.
 * @throws When no spawn lock is held, as the steps run only under it.
 */
function requireSpawnHold(path: string): HeldLock {
  const held = delegationMemory.spawnLockHeld
  if (!held) throw new Error(`no spawn lock is held to write ${path} under`)
  return held
}

/**
 * Replaces an issue's spawn record as a tracked change: unresolved until its result is known, then the change given, none when null.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The issue number.
 * @param progress - The whole record.
 * @param effects - The call's effect state.
 * @param effect - The change the write establishes, or null for a write another change stands for.
 * @returns Null once written, or why it was not, the record left as it was.
 * @throws When the write's result is not established, as after a rename whose call was cut, its change left unresolved.
 */
async function writeTracked(port: EnginePort, common: string, issue: number, progress: Progress, effects: SpawnEffects, effect: Effect | null): Promise<string | null> {
  const close = effects.begin({ kind: 'record', what: `#${issue}'s spawn record was being written`, check: progressPath(common, issue) })
  try {
    await writeProgress(port, common, issue, progress, requireSpawnHold(progressPath(common, issue)))
  } catch (error) {
    if (!(error instanceof UnwrittenError)) throw error
    close()
    return error.message
  }
  close(effect ?? undefined)
  return null
}

/**
 * Finds the checkout git lists for a branch, strictly.
 * @param port - The engine calls.
 * @param branch - The branch.
 * @returns The checkout's root, or undefined when git lists none.
 * @throws When git cannot list the worktrees: an unread list is never no checkout.
 */
async function readCheckout(port: EnginePort, branch: string): Promise<string | undefined> {
  const worktrees = await readWorktrees(port.processes)
  if (!worktrees) throw new Error(`\`git worktree list\` could not be read to find a checkout of ${branch}`)
  return worktrees.find(worktree => worktree.branch === `refs/heads/${branch}`)?.root
}

/**
 * Words a spawn step this process could not take since it lost the spawn lock, as a stop after what it did, or a refusal before any change.
 * @param issue - The unit's issue.
 * @param what - What was not done.
 * @returns The failure.
 */
function lostLock(issue: number, what: string): Failure {
  return { error: `this process lost the spawn lock while it worked, so ${what}`, next: `nothing more was written, started or sent; check plan and unit_read ${issue} before trying again`,
    refusal: `this process lost the spawn lock before any change, so ${what}; spawn ${issue} again` }
}

/**
 * Fails a spawn step.
 * @param error - Why it failed.
 * @param hints - How its answer words it beside the effect state.
 * @returns The failed step.
 */
function failed(error: string, hints: Omit<Failure, 'error'> = {}): Step<never> {
  return { isOk: false, failure: { error, ...hints } }
}

/**
 * Closes a unit's workspace when the host shows no session in it: the only proof, beside a missing ack, that its start failed. Its reads
 * are strict, so a host answer that cannot be read closes nothing; what they show settles the start.
 * @param port - The engine calls.
 * @param host - The session host.
 * @param common - The git common directory.
 * @param issue - The unit's issue.
 * @param effects - The call's effect state.
 * @param resolveStart - Settles the call's host start, when one is under way.
 * @param started - The change a session seen running establishes.
 * @returns The clause saying the workspace was closed, empty when a session runs in it or no workspace is open.
 * @throws When the host cannot be read or answers malformed, or the close fails, the start left unresolved.
 */
async function closeIfGone(port: EnginePort, host: UnitHost, common: string, issue: number, effects: SpawnEffects, resolveStart: ((effect?: Effect) => void) | undefined,
  started: Effect): Promise<string> {
  const own = await findUnit(port, host, issue)
  if (!own) {
    resolveStart?.()
    return ''
  }
  if (await host.state(port, own?.handle) !== 'none') {
    resolveStart?.(started)
    return ''
  }
  const unclosed = await closeForCleanup(port, host, common, issue, own, effects)
  resolveStart?.()
  if (unclosed) return `, and no session runs in its workspace, and ${unclosed}`
  return `, and no session runs in its workspace, so its workspace was closed: spawn it again to start it afresh`
}

/**
 * Closes a unit's workspace as spawn's own cleanup, through the close module as an explicit retry, and records what it did in the call's
 * effect state: a confirmed close as the workspace closed, an unconfirmed one as a stop or an unfinished change.
 * @param port - The engine calls.
 * @param host - The session host.
 * @param common - The git common directory.
 * @param issue - The unit's issue.
 * @param own - The unit's workspace.
 * @param effects - The call's effect state.
 * @returns Null once confirmed, else the clause naming the close left unconfirmed and its recovery.
 */
async function closeForCleanup(port: EnginePort, host: UnitHost, common: string, issue: number, own: UnitWorkspace, effects: SpawnEffects): Promise<string | null> {
  const closed = await closeWorkspace(port, { host, common, issue, workspace: own, origin: 'spawn', isRetry: true, held: requireSpawnHold(progressPath(common, issue)) })
  if (closed.kind === 'confirmed') {
    effects.establish({ kind: 'workspace', clause: `closed its workspace with \`${host.describeClose(own.handle)}\`` })
    return null
  }
  if (closed.kind === 'refused') return `${own.handle} was not closed (${closed.error}); check plan and unit_read ${issue} before trying again`
  const recovery = describeRecovery(issue, 'spawn')
  if (closed.kind === 'stopped') {
    effects.establish({ kind: 'close', clause: `sent \`${host.describeClose(own.handle)}\``, isNamed: true })
    return `its cleanup close is unconfirmed since ${closed.since} (${closed.error}); ${recovery}`
  }
  effects.begin({ kind: 'close', what: `#${issue}'s ${own.handle} was being closed`, check: closed.check })
  return `its cleanup close is unconfirmed (${closed.error}); ${recovery}`
}

/**
 * Picks the message a starting unit's session takes first, reading only: its start assignment until one is acknowledged, under the
 * recorded id while its mailbox holds none; on a resume, the deliverable message that already waits, else an inform while that assignment is
 * still open; nothing for a live session past its assignment, or one with nothing waiting or open.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The unit's issue.
 * @param progress - The unit's spawn record.
 * @param isLive - Whether its session already runs.
 * @param body - The start assignment.
 * @returns The message to write ahead or to wait on, none, or unknown when the mailbox could not be read, so nothing is sent or started.
 */
async function planStartMessage(port: EnginePort, common: string, issue: number, progress: Progress, isLive: boolean, body: string): Promise<StartPlan> {
  const to = unitAddress(issue, progress.mailEpoch ?? '')
  const recorded = progress.assignId
  // why: a closed assignment is never sent again, whatever the unit took of it.
  if (!progress.assignClosed && !progress.isPrompted) {
    if (!recorded) return { kind: 'write', message: { kind: 'assign', id: crypto.randomUUID() }, body }
    const state = await readMailState(port, to, recorded)
    // why: a second assign would give the unit the same work twice, so a mailbox that cannot be read sends nothing.
    if (state === 'unknown') return { kind: 'unknown', detail: await describeUnreadMailbox(port, to, `is in it (message ${recorded})`) }
    if (state === 'none') return { kind: 'write', message: { kind: 'assign', id: recorded }, body }
    // why: a live session that took it acks at once, which records it taken; a resumed one gets the resume inform of an open assignment instead.
    if (state === 'unread' || isLive) return { kind: 'wait', message: { kind: 'assign', id: recorded } }
  }
  if (isLive) return { kind: 'none' }
  // read site: spawn.planStartMessage
  const unread = await readUnreadStrictly(port, common, to)
  if (!unread.isOk) {
    return { kind: 'unknown', detail: `its mailbox could not be read (${unread.error}), so whether mail waits for it is unknown, and no message was sent; check ${mailPath(common, to)} and spawn again` }
  }
  // why: a message bound to a step is judged against the unit's own position, which this session cannot read, so the unit's own intake alone decides it.
  const [first] = unread.value.filter(entry => !entry.envelope.expects).sort((one, other) => one.file.localeCompare(other.file))
  if (first) return { kind: 'wait', message: { kind: first.envelope.id === recorded ? 'assign' : 'mail', id: first.envelope.id } }
  if (!recorded || progress.assignClosed) return { kind: 'none' }
  const answered = await isMailAnswered(port, to, recorded)
  // why: an open assignment gets an inform saying so, which is false of an answered one, so an unread mailbox sends nothing.
  if (answered === null) return { kind: 'unknown', detail: await describeUnreadMailbox(port, to, `was answered (message ${recorded})`) }
  if (answered) return { kind: 'none' }
  // why: a later resume reuses this inform while it is unread, so it names nothing that resume may change, such as the level.
  const message: StartMessage = { kind: 'inform', id: crypto.randomUUID() }
  return { kind: 'write', message, body: `This session was resumed. Go on with issue #${issue} where you left it: its start assignment `
    + `(message ${recorded}) is still open.` }
}

/**
 * Words a start message withheld because the unit's mailbox could not be read.
 * @param port - The engine calls.
 * @param to - The unit's address.
 * @param question - What could not be told of its start assignment, such as `is in it (message …)`.
 * @returns The clause, naming the mailbox to check, or the git common directory read that left its path unknown.
 */
async function describeUnreadMailbox(port: EnginePort, to: string, question: string): Promise<string> {
  const read = await readCommonDir(port)
  // read site: spawn.describeUnreadMailbox
  const check = matchRead(read, { found: common => `check ${mailPath(common, to)} and spawn again`,
    absent: () => 'check its mailbox under the git common directory and spawn again',
    unreadable: failure => `${describeReadFailure(failure)}, then spawn again` })
  return `its mailbox could not be read, so whether its start assignment ${question} is unknown, and no message was sent; ${check}`
}

/**
 * Words why a spawn sent no start message.
 * @param disposition - What the spawn did about it, the message reused when it sent none.
 * @returns The clause, such as `its session is live, so no message was sent`.
 */
export function describeUnsent(disposition: StartDisposition): string {
  if (disposition.kind === 'unknown') return disposition.detail
  if (disposition.kind === 'reused') return `its ${describeMessage(disposition.message)} was already in its mailbox, so no new message was sent`
  return disposition.kind === 'closed' ? 'its start assignment is closed, so no message was sent' : 'its session is live, so no message was sent'
}

/**
 * Names a start message in spawn's result.
 * @param message - The message.
 * @returns Such as `start assignment (message …)`, or `waiting message (message …)` for mail spawn did not write.
 */
export function describeMessage(message: StartMessage): string {
  return `${{ assign: 'start assignment', inform: 'resume message', mail: 'waiting message' }[message.kind]} (message ${message.id})`
}

/**
 * Closes the start assignment a unit integrated without replying done to, so a resume never reopens it, and records the closing in its
 * spawn record; the caller holds the spawn lock.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The unit's issue.
 * @param held - The held spawn lock, which fences and records the closing.
 * @returns None when no assignment was open; closed with its id; not closed, with why, when its write was proven not to land; unknown,
 * with why, when it may have landed.
 * @throws When the spawn record or the assignment's answer cannot be read, before any write.
 */
export async function closeOpenAssign(port: EnginePort, common: string, issue: number, held: HeldLock): Promise<AssignClosing> {
  // read site: spawn.closeOpenAssign
  const progress = await readProgressFile(port, common, issue)
  const id = progress.assignId
  // why: an assignment whose answer cannot be read is not recorded as closed without a done.
  if (!id || !progress.mailEpoch || progress.assignClosed || await isMailAnswered(port, unitAddress(issue, progress.mailEpoch), id) !== false) return { kind: 'none' }
  const written = await writeProgress(port, common, issue, { ...progress, assignClosed: 'integrated without done' }, held,
    `the closing of #${issue}'s start assignment (message ${id}) in its spawn record`).then(() => null, (error: unknown) => error)
  if (written === null) return { kind: 'closed', id }
  return { kind: written instanceof UnwrittenError ? 'unclosed' : 'unknown', id, error: formatErrorLine(written) }
}

/**
 * Creates the unit branch of a ready-for-agent issue, `<type>/<n>-<slug>`, typed by the title's Conventional Commit prefix (`<n>-<slug>` without one),
 * create-only, from the default branch or from its open dependency's branch.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param effects - The call's effect state, which the cut joins.
 * @param context - What the blockers' `delivered` labels are judged against.
 * @param known - The issue's fields when the spawn already read them.
 * @returns The branch with the base it was cut from, the base absent when another spawn created it first; or what it waits for.
 * @throws When a write's result is not established, its change left unresolved.
 */
async function createUnitBranch(port: EnginePort, issue: number, effects: SpawnEffects, context: DeliveredContext, known?: IssueFields): Promise<Step<CreatedBranch>> {
  const start = (await readIssueStarts(port, [{ issue, ...known ? { known } : {} }], context)).get(issue)!
  if (!start.isOk) return failed(start.error)
  const { title, base } = start.value
  if (!base.isReady) return failed(base.reason)
  // read site: spawn.createUnitBranch
  const resolved = await readExactRef(port.processes, base.ref)
  if (resolved.kind === 'unreadable') return failed(describeReadFailure({ ...resolved.failure, what: `the base ref ${base.ref}` }))
  if (resolved.kind === 'absent') return failed(`cannot resolve ${base.ref}`)
  const sha = resolved.value.object
  const branch = nameUnitBranch(issue, title)
  const landed = await findLandedRef(port, branch)
  if (!landed.isOk) return failed(landed.error)
  // why: the create's race path would adopt the existing ref, so a landed decision branch with spawn's exact name is refused first.
  if (landed.value) return failed(`${branch} is a landed decision branch whose prose is in ${landed.value}: delete ${branch}, then spawn again`)
  const creating = effects.begin({ kind: 'cut', what: `#${issue}'s branch ${branch} was being created`, check: `\`git rev-parse --verify ${branch}\`` })
  // why: the unit's declaration reads its parent from this first reflog entry; without it a child counts the parent's commits as its own.
  const created = await runGit(port.processes, ['update-ref', '-m', `branch: Created from ${base.parent}`, `refs/heads/${branch}`, sha, ''])
    .catch(async (error: unknown) => {
      // why: a create a signal or a timeout ended may have landed and been deleted since, so the ref read back names only what holds now, and the cut stays pending.
      const seen = await runGit(port.processes, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).then(
        read => read.exitCode === 0 ? `present at ${read.stdout.trim()}` : read.exitCode === 1 ? 'absent' : `unreadable (git exited ${read.exitCode})`,
        (readError: unknown) => `unreadable (${formatErrorLine(readError)})`)
      throw new Error(`git update-ref did not finish (${formatErrorLine(error)}); refs/heads/${branch} now reads ${seen}, which proves nothing about the write`)
    })
  creating()
  if (created.exitCode === 0) {
    const reflog = `\`git reflog show ${branch} | tail -1\``
    effects.establish({ kind: 'cut', clause: `created #${issue}'s branch ${branch} from ${base.parent} and keeps it`, check: reflog,
      next: `check it with ${reflog}, then spawn again once the cause is fixed` })
    return succeed({ branch, base: base.parent })
  }
  // why: another spawn created it first, so the base this one chose is not proven to be the branch's; only the exact ref this spawn named is adopted.
  // read site: spawn.createUnitBranch.race
  const raced = await runGit(port.processes, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])
  if (raced.exitCode === 0) return succeed({ branch })
  const said = created.stderr.trim().split(/\r?\n/)[0] || `git exited ${created.exitCode}`
  return failed(`#${issue}'s branch ${branch} could not be created (${said})`, { next: 'spawn again once the cause is fixed' })
}

/**
 * Tells whether a declared unit branch holding an issue has no commit ahead of its recorded base, so deleting it loses nothing.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @param branch - The branch.
 * @returns Whether it is empty, or the read that failed.
 */
async function isEmptyDeclared(port: EnginePort, issue: number, branch: string): Promise<Result<boolean>> {
  const tip = await runGit(port.processes, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
  if (tip.exitCode !== 0) return fail(`the tip of ${branch} cannot be read (git exited ${tip.exitCode})`)
  const declared = await readBranchDeclarations(port, branch, 'ahead')
  if (!declared.isOk) return declared
  return succeed(declared.value.find(each => each.identity.issues.includes(issue))?.ahead === false)
}

/**
 * Reads the declarations on a branch through the core's op 1, each with the one judgement named: whether it is ahead of its base, or
 * where it landed.
 * @param port - The engine calls.
 * @param branch - The branch.
 * @param field - The judgement.
 * @returns The declarations, none when the branch holds none, or why they cannot be read.
 */
async function readBranchDeclarations(port: EnginePort, branch: string, field: 'ahead' | 'landing'): Promise<Result<WorkingAgreementDeclaration[]>> {
  const read = (await port.readFlow({ form: 'branch', branch, fields: [field] })).branch
  if (!read || read.kind === 'unreadable') return fail(`the declarations on ${branch} cannot be judged (${read?.why ?? 'the core gave no answer'})`)
  return succeed(read.kind === 'found' ? read.value.declarations : [])
}

/**
 * Tells whether an existing local branch is a landed decision branch of a unit declared on it.
 * @param port - The engine calls.
 * @param branch - The branch.
 * @returns Its landing branch, null when the branch does not exist or no unit declared on it has landed, or the read that failed.
 */
async function findLandedRef(port: EnginePort, branch: string): Promise<Result<string | null>> {
  const tip = await runGit(port.processes, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
  if (tip.exitCode === 1) return succeed(null)
  if (tip.exitCode !== 0) return fail(`whether ${branch} exists cannot be read (git exited ${tip.exitCode})`)
  const declared = await readBranchDeclarations(port, branch, 'landing')
  if (!declared.isOk) return declared
  return succeed(declared.value.find(each => each.landing)?.landing ?? null)
}

/**
 * Checks a condition until it holds or the time runs out, pausing in a host `sleep`: a process call in flight stops the hook's budget
 * clock, which a `$.clock` wait runs down, so a wait as long as the assignment's deadline outlasts the engine's ten-second hook budget.
 * @param port - The engine calls.
 * @param timeoutMs - How long it is checked.
 * @param intervalMs - The pause between two checks.
 * @param check - The condition.
 * @returns Whether it held before the time ran out.
 */
async function pollUntil(port: EnginePort, timeoutMs: number, intervalMs: number, check: () => Promise<boolean>): Promise<boolean> {
  const deadline = await port.now() + timeoutMs
  for (;;) {
    if (await check()) return true
    const left = deadline - await port.now()
    if (left <= 0) return false
    // why: a full interval past the deadline would stretch the bound the wait promises.
    await executeProcess(port.processes, ['sleep', String(Math.min(intervalMs, left) / 1000)])
  }
}
