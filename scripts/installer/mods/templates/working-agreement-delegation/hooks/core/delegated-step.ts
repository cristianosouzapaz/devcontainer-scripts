import type { Read } from '../lib/read'
import { readDecisionReasoning } from '../domain/delegated-decision'
import type { DelegationScope } from '../domain/delegation'
import { describeDiagnoseNeed } from '../domain/instruction'
import { clipText, coordinatorAddress } from '../domain/mail'
import type { Envelope, StepTerms } from '../domain/mail'
import { deriveReplyId } from '../domain/mail-reply'
import { markForAgent } from '../domain/messages'
import { describeUnpinned } from '../domain/records'
import { citeForApproveUnit, composeStepCommand, nameStep, parseStepCommand } from '../domain/user-step'
import type { UserStep } from '../domain/user-step'
import { readAuthoredComment, readGhLogin } from '../lib/github'
import type { AuthoredComment } from '../lib/github'
import { fail, formatErrorLine, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { describeReadFailure } from '../domain/read-direction'
import { applyDecisionUpdate, decisionPath, hashBody, readDecisionRecord, updateDecisionRecord } from './decision-record'
import type { DecisionRead, DecisionRecord, DecisionState } from './decision-record'
import { freshParents, readLiveDelegation } from './delegation-coverage'
import type { EnginePort } from './engine-port'
import { replyStepDone } from './owed-done'
import { readOwnRecord } from './core-read'
import { readCommonDir } from './delegation-records'
import { readArchives, readArchiveTime } from './retire-archives'
import { progressPath, readProgressFile } from './spawn-record'
import { withLayerLock } from './delegation-memory'
import { readTermsAgain, markPending } from './pending-marks'
import type { MarkWrite } from './pending-marks'

/** What a decision is checked against: its URL, its issue, the coordinator it must come from, the step, and the step command the message carries. */
interface DecisionCheck { url: string; issue: number; coordinator: string; step: UserStep; action: string }

/** What a refused or capped step may settle on a decision no step claimed: only the live coordinator's own decision on the message's issue. */
interface UnclaimedSettle { issue: number; coordinator: string; state: DecisionState }

/** What settling a refused step's decision did: recorded not applied, failed with its error, or nothing to settle. */
type Settled = { kind: 'recorded' } | { kind: 'failed'; error: string } | { kind: 'none' }

/** A claimed step's outcome line and the state it means for its decision. */
interface StepOutcome { text: string; state: DecisionState }

/** A decision a check accepted: its record and its comment as read now. */
interface CheckedDecision { record: DecisionRecord; comment: AuthoredComment }

/** What a close shows of its decision's terms: the Choice or a note on why it cannot be shown, or nothing, with why for the done. */
type CloseTerms = StepTerms | { kind: 'none'; why: string }

/**
 * Which path reached a close, which sets the words before its outcome: only a close whose check ran says the decision was checked.
 * `earlier` is a claim this session took after a check in an earlier try.
 */
type ClosePath = 'checked' | 'earlier' | 'unchecked' | 'unreadable' | 'other' | 'capped'

/** A claim's outcome: taken; not taken, with nothing changed; or written but not read back, so the step did not run. */
type Claim = { kind: 'claimed' } | { kind: 'refused'; text: string } | { kind: 'unknown'; text: string }

/** What a close returns: the entry the model is shown, the terms that follow it, and the decision whose pending mark it wrote. */
export interface StepClose { body: string; terms: StepTerms | null; marked: string | null }

/** A step message's check: passed, with the step and its Choice, or refused, with the path its refusal reached and the live coordinator that sent it, if it did. */
type StepCheck = { kind: 'passed'; step: UserStep; choice: string } | { kind: 'refused'; path: ClosePath; error: string; coordinator: string | null }

/** A step outcome whose own write on the decision failed, with the error. */
interface LostOutcome { outcome: string; error: string }

/** What a close shows and says: the path that reached it, the outcome, the terms, and an outcome whose own write on the decision failed. */
interface CloseRequest { path: ClosePath; outcome: string; terms: CloseTerms; unrecorded?: LostOutcome }

// why: a step that throws stays claimed in cur/ and is tried again at each injection point, so a fault that persists needs an end.
const attemptCap = 3
// why: a step's command and outcome carry the user's free reason, so the done keeps only their start and stays within one message.
const stepCommandChars = 200
const stepTextChars = 2000
// why: the done carries the shown-or-not line after the outcome, so the outcome is cut first and the line always fits in one message.
const doneOutcomeChars = 6000
const shownLine = 'its decision\'s Choice is shown to the agent with this outcome'
const pathWords: Record<ClosePath, string> = {
  checked: 'checked its delegated decision', earlier: 'checked its delegated decision, when this session claimed it,', unchecked: 'did not check its delegated decision',
  unreadable: 'could not read the decision record of', other: 'found', capped: 'stopped trying the step on its delegated decision',
}

/**
 * Words who claimed a decision and what the record holds of the outcome: consumedBy is written before the step runs, so it names a claim, never an application.
 * @param record - The decision's record.
 * @returns The phrase, such as `claimed by <session> for step <id> at <time> (no outcome recorded)`.
 */
const describeClaim = (record: DecisionRecord): string => `claimed by ${record.consumedBy ?? 'an unrecorded session'} for step ${record.step ?? '(unrecorded)'} `
  + `at ${record.consumedAt ?? 'an unrecorded time'} (${record.outcome ? `outcome: ${clipText(record.outcome, stepCommandChars)}` : 'no outcome recorded'})`

/**
 * Words a decision record that could not be read, naming the file to check.
 * @param common - The git common directory.
 * @param url - The decision comment's URL.
 * @param error - Why the read failed.
 * @returns The phrase.
 */
const describeUnreadable = (common: string, url: string, error: string): string => `its decision record ${decisionPath(common, url) ?? url} could not be read (${error})`

/**
 * Checks a decision against the step it authorises: recorded by this coordinator for this issue for exactly this step command, its live
 * body unchanged since, and not used yet.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param check - The decision's URL, its issue, the coordinator it must come from, the step, and the step command the message carries.
 * @returns The record and the comment read now, or the first unmet check.
 */
async function checkDecision(port: EnginePort, common: string, check: DecisionCheck): Promise<Result<CheckedDecision>> {
  const { url, issue, coordinator, step, action } = check
  if (!new RegExp(`/issues/${issue}#issuecomment-\\d+$`).test(url)) return fail(`${url} is not a comment of #${issue}`)
  const read = await readDecisionRecord(port, common, url)
  if (read.kind === 'unreadable') return fail(`${describeUnreadable(common, url, read.error)}, so whether it authorises ${nameStep(step)} is unknown; check that file`)
  const record = read.kind === 'found' ? read.record : null
  if (!record || record.issue !== issue) return fail(`${url} is not a delegated decision this coordinator's mod recorded on #${issue}`)
  if (record.coordinatorSessionId !== coordinator) return fail(`${url} was recorded by another coordinator session than ${coordinator}`)
  if (record.consumedBy) return fail(`${url} was already ${describeClaim(record)}: a decision authorises one step, once`)
  if (record.state) return fail(`${url} is already recorded ${record.state}: a decision authorises one step, once`)
  if (record.action !== action) return fail(`${url} does not authorise ${nameStep(step)}: its record ${record.action ? `authorises \`${record.action}\`` : 'names no step'}, not \`${action}\``)
  const comment = await readAuthoredComment(port.processes, issue, url)
  if (!comment.isOk) return comment
  if (await hashBody(comment.value.body) !== record.bodySha256) return fail(`${url} was edited after the coordinator posted it`)
  return succeed({ record, comment: comment.value })
}

/**
 * Reads when this issue's unit was started: a decision posted earlier belongs to an earlier unit, such as one since retired.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The unit's issue.
 * @param url - The decision comment's URL, which the failure names.
 * @returns The time in epoch ms, the latest retirement's for a unit spawn started before it kept one, else 0; or why the spawn record could not be read.
 */
async function readUnitStart(port: EnginePort, common: string, issue: number, url: string): Promise<Result<number>> {
  const progress = await settle(readProgressFile(port, common, issue))
  if (!progress.isOk) {
    return fail(`the spawn record ${progressPath(common, issue)} could not be read (${progress.error.split('\n')[0]}), so whether ${url} was posted after this unit started is unknown; check that file`)
  }
  const started = Date.parse(progress.value.startedAt ?? '')
  return succeed(Number.isFinite(started) ? started : readArchiveTime((await readArchives(port, issue)).at(-1)))
}

/**
 * Checks a step message a unit received, everything the coordinator checked and more: from the live coordinator of its delegation, about a
 * decision on the unit's issue that this coordinator recorded, unchanged, unused, newer than the unit, written by the gh user, and for an
 * approval while the Diagnose waits, the red pinned before the diagnosis.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param envelope - The step message.
 * @returns The step and its decision's Choice as checked, or the first unmet check with the path it reached: unchecked before the decision is read.
 */
async function checkStepMail(port: EnginePort, common: string, envelope: Envelope): Promise<StepCheck> {
  const step = parseStepCommand(envelope.body)
  if (!step) return { kind: 'refused', path: 'unchecked', error: 'the message carries no step command', coordinator: null }
  const judged = await judgeLiveCoordinator(port, envelope.issue)
  if (judged.kind === 'unreadable') {
    return { kind: 'refused', path: 'unchecked', error: `whether a live coordinator delegates #${envelope.issue} could not be read: ${describeReadFailure(judged.failure)}`, coordinator: null }
  }
  const scope = judged.kind === 'found' ? judged.value : null
  if (!scope || envelope.from !== coordinatorAddress(scope.sessionId)) {
    return { kind: 'refused', path: 'unchecked', error: `${envelope.from} is not the live coordinator that delegates #${envelope.issue}`, coordinator: null }
  }
  const refuse = (path: ClosePath, error: string): StepCheck => ({ kind: 'refused', path, error, coordinator: scope.sessionId })
  const decision = envelope.refs[0] ?? ''
  // why: a coordinator's approve_unit always cites the red it pinned, so a relayed approval that cites none is not one it sent.
  if (step.kind === 'approve' && !step.red) return refuse('unchecked', 'the approval cites no red')
  // why: a refusal after the claim would keep the claim, so Diagnose is judged here too, before the claim, though op 4 judges it again.
  const red = step.kind === 'approve' && step.red ? await readApprovalRed(port, step.diagnosis, step.red) : null
  if (red) return refuse('unchecked', red)
  const checked = await checkDecision(port, common, { url: decision, issue: envelope.issue, coordinator: scope.sessionId, step, action: envelope.body })
  if (!checked.isOk) return refuse('checked', checked.error)
  const start = await readUnitStart(port, common, envelope.issue, decision)
  if (!start.isOk) return refuse('checked', start.error)
  if (Date.parse(checked.value.comment.createdAt) <= start.value) return refuse('checked', `${decision} was posted before this unit started`)
  const login = await readGhLogin(port.processes)
  if (!login.isOk) return refuse('checked', login.error)
  if (checked.value.comment.author !== login.value) return refuse('checked', `${decision} was written by ${checked.value.comment.author || 'someone else'}, not by ${login.value}`)
  return { kind: 'passed', step, choice: readDecisionReasoning(checked.value.comment.body)?.choice ?? '' }
}

/**
 * Names the live coordinator that delegates a step message's issue when it sent the message: the only sender whose refused step may settle a decision.
 * @param port - The engine calls.
 * @param envelope - The step message.
 * @returns The coordinator's session, or null when another sender sent it or the delegation could not be read.
 */
async function readSendingCoordinator(port: EnginePort, envelope: Envelope): Promise<string | null> {
  const judged = await settle(judgeLiveCoordinator(port, envelope.issue))
  // why: only a sender known to be the live coordinator may settle a decision, so an unreadable delegation, or a read that throws, settles nothing.
  return judged.isOk && judged.value.kind === 'found' && envelope.from === coordinatorAddress(judged.value.value.sessionId) ? judged.value.value.sessionId : null
}

/**
 * Judges which live coordinator delegates a unit's issue, from native parents read fresh, since a step message grants a step.
 * @param port - The engine calls.
 * @param issue - The unit's issue.
 * @returns The live scope, none, or the read that failed: a scope, a spawn record, a parent or the coordinator's liveness.
 * @throws When the session cannot be read, so the step does not finish and runs again.
 */
function judgeLiveCoordinator(port: EnginePort, issue: number): Promise<Read<DelegationScope>> {
  // read site: delegated-step.judgeLiveCoordinator
  return readLiveDelegation(port, [issue], freshParents(false))
}

/**
 * Judges, through the core's op 1, whether this unit's Diagnose waits for an approval of a diagnosis whose cited red it pins.
 * @param port - The engine calls.
 * @param diagnosis - The diagnosis comment's URL.
 * @param cited - The red the step cites, as its exact argv.
 * @returns Why there is nothing to approve, or null when the approval may go ahead.
 */
async function readApprovalRed(port: EnginePort, diagnosis: string, cited: string[]): Promise<string | null> {
  const read = (await port.readFlow({ form: 'session', fields: ['unit.diagnose'], approve: { diagnosis, cited } }))['unit.diagnose']
  if (read?.kind === 'unreadable') return `this unit's Diagnose cannot be judged: ${read.why}`
  const wait = read?.kind === 'found' ? read.value : null
  if (!wait) return 'this unit has no Diagnose to approve'
  if (wait.need === 'done') return 'this unit\'s Diagnose is already approved'
  if (!wait.isWaitingApproval) return wait.unread ?? `this unit's Diagnose is not waiting for approval: ${describeDiagnoseNeed(wait.need, (await readOwnRecord(port)).issues, wait.miss)}`
  if (!wait.diagnosisUrl || !wait.red) return `${diagnosis} is not a comment of this unit's issues`
  return wait.red.kind === 'pinned' ? null : describeUnpinned(wait.red, diagnosis, citeForApproveUnit, cited)
}

/**
 * Counts a try of a step message on its decision's record, before anything else runs, so a step that throws on every try is closed at
 * the cap whatever threw. A decision another step claimed, or one on another issue, is left as it is, since that step is refused.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param envelope - The step message.
 * @returns The record as written, or as read when there is none to count on or it could not be read.
 */
async function countAttempt(port: EnginePort, common: string, envelope: Envelope): Promise<DecisionRead> {
  // why: a decision on another issue is that issue's unit's to write, so a misaddressed message never counts on it.
  const update = await updateDecisionRecord(port, common, envelope.refs[0] ?? '', record => record.issue !== envelope.issue || (record.consumedBy && record.step !== envelope.id) ? null
    : { ...record, attempts: { ...record.attempts, [envelope.id]: (record.attempts?.[envelope.id] ?? 0) + 1 } })
  return update.kind === 'written' || update.kind === 'kept' ? { kind: 'found', record: update.record } : update
}

/**
 * Claims a checked decision for a step message before the step runs: consumedBy, the step and a token, read back so a claim that lost
 * a race is never taken for this one.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param envelope - The step message.
 * @param token - This claim's token.
 * @returns Claimed; refused, with its outcome line, when nothing changed; or unknown when the claim was written but not read back; a failed write rejects.
 */
async function claimDecision(port: EnginePort, common: string, envelope: Envelope, token: string): Promise<Claim> {
  const url = envelope.refs[0] ?? ''
  const claim = { consumedBy: await port.readSessionId(), consumedAt: new Date(await port.now()).toISOString(), step: envelope.id, claim: token }
  const update = await applyDecisionUpdate(port, common, url, record => record.consumedBy ? null : { ...record, ...claim })
  if (update.kind === 'unreadable') return { kind: 'refused', text: `refused: ${describeUnreadable(common, url, update.error)} to claim it; nothing changed` }
  if (update.kind === 'none') return { kind: 'refused', text: `refused: ${url} has no decision record left to claim; nothing changed` }
  if (update.kind === 'kept') return { kind: 'refused', text: `refused: ${url} was already ${describeClaim(update.record)}: a decision authorises one step, once; nothing changed` }
  const back = await readDecisionRecord(port, common, url)
  if (back.kind === 'found' && back.record.claim === token) return { kind: 'claimed' }
  // why: the claim was written, so a read-back that fails or finds another claim leaves the step not run, and the record's state is unknown or someone else's.
  if (back.kind === 'unreadable') {
    return { kind: 'unknown', text: `did not finish: the claim was written but ${describeUnreadable(common, url, back.error)} back, so the step did not run and whether its decision stays claimed is unknown; check that file before relaying it again` }
  }
  return { kind: 'refused', text: `refused: ${url} was ${back.kind === 'found' && back.record.consumedBy ? describeClaim(back.record) : 'left unclaimed'} meanwhile, so this try did not run the step` }
}

/**
 * Records a claimed step's outcome and the state of its decision's action on the decision's record.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param envelope - The step message.
 * @param token - The claim's token.
 * @param outcome - The outcome line and the state it means.
 * @returns Once written; a failed write, or a claim that is no longer this one, rejects.
 */
async function recordOutcome(port: EnginePort, common: string, envelope: Envelope, token: string, outcome: StepOutcome): Promise<void> {
  const url = envelope.refs[0] ?? ''
  const update = await updateDecisionRecord(port, common, url, record => record.claim === token ? { ...record, outcome: outcome.text, state: outcome.state } : null)
  if (update.kind === 'unreadable') throw new Error(describeUnreadable(common, url, update.error))
  if (update.kind !== 'written') throw new Error('the decision record no longer holds this claim')
}

/**
 * Records the state of a decision no step claimed, as a step refused before any effect leaves it: only a decision the live coordinator
 * recorded on the message's issue, and a claimed or settled decision keeps its own.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param url - The decision's URL.
 * @param settled - The message's issue, the live coordinator that sent it, and the state: not applied for a refusal before any effect, unknown for a step that kept throwing.
 * @returns Whether the state was written; a record that cannot be read, or a failed write, rejects.
 */
async function recordUnclaimedState(port: EnginePort, common: string, url: string, settled: UnclaimedSettle): Promise<boolean> {
  // read site: delegated-step.recordUnclaimedState
  const update = await updateDecisionRecord(port, common, url, record => record.issue !== settled.issue || record.coordinatorSessionId !== settled.coordinator
    || record.consumedBy || record.state ? null : { ...record, state: settled.state })
  if (update.kind === 'unreadable') throw new Error(describeReadFailure({ what: `the decision record of ${url}`, error: update.error, check: decisionPath(common, url) ?? url }))
  return update.kind === 'written'
}

/**
 * Records a step of the live coordinator refused before any effect as not applied, so a new decision on its subject supersedes it.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param envelope - The step message.
 * @param coordinator - The live coordinator's session, which sent it, or null when another sender did, which settles nothing.
 * @returns Recorded, failed with its error, or none when the decision is not one to settle.
 */
const settleRefused = (port: EnginePort, common: string, envelope: Envelope, coordinator: string | null): Promise<Settled> => !coordinator
  ? Promise.resolve({ kind: 'none' })
  : recordUnclaimedState(port, common, envelope.refs[0] ?? '', { issue: envelope.issue, coordinator, state: 'not applied' })
    .then((isWritten): Settled => isWritten ? { kind: 'recorded' } : { kind: 'none' }, (error: unknown): Settled => ({ kind: 'failed', error: formatErrorLine(error) }))

/**
 * Words what settling a refused step's decision did, each claim once: only a decision recorded not applied is superseded by a new one.
 * @param settled - What the settle did.
 * @returns A phrase starting with `; `, or empty when nothing was settled.
 */
const describeSettled = (settled: Settled): string => settled.kind === 'recorded'
  ? '; its decision is recorded not applied, so call the tool again: its new decision supersedes this one'
  : settled.kind === 'failed' ? `; recording its decision not applied failed (${settled.error})` : ''

/**
 * Closes a step message with the mod's done and words what the model is shown in place of its body. A close that shows the Choice marks
 * its decision's record pending first, so a process that ends before the block is injected leaves it for the next one to show again;
 * the done then says whether the Choice is shown, never the Choice itself.
 * @param port - The engine calls.
 * @param envelope - The step message.
 * @param common - The git common directory.
 * @param close - The path that reached the close, the outcome, such as `applied: …` or `refused: …; nothing changed`, the terms, and an
 * outcome whose own write on the decision failed, with its error, which the pending mark records instead when it can.
 * @returns The entry the model sees, its terms, and the decision whose pending mark was written.
 */
async function closeStep(port: EnginePort, envelope: Envelope, common: string, close: CloseRequest): Promise<StepClose> {
  const mark = close.terms.kind === 'shown'
    ? await markPending(port, common, envelope, `${closeHead(envelope, close)}${clipText(close.outcome, doneOutcomeChars)}`, close.unrecorded?.outcome) : null
  return replyClose(port, envelope, close, mark)
}

/**
 * Words the head of a close: what this session's mod did with the step's decision.
 * @param envelope - The step message.
 * @param close - The close.
 * @returns The head, ending with `and `.
 */
const closeHead = (envelope: Envelope, close: CloseRequest): string =>
  `this session's mod ${pathWords[close.path]} ${envelope.refs[0] ?? ''}${close.path === 'other' ? ' claimed by another session' : ''} and `

/**
 * Replies a step's done and words what the model is shown, after its pending mark was written or not; a close with no common directory
 * to mark under, which shows no Choice, passes none.
 * @param port - The engine calls.
 * @param envelope - The step message.
 * @param close - The close.
 * @param mark - The pending mark's write, or null when none was tried.
 * @returns The entry the model sees, its terms, and the decision whose pending mark was written.
 */
async function replyClose(port: EnginePort, envelope: Envelope, close: CloseRequest, mark: MarkWrite | null): Promise<StepClose> {
  const url = envelope.refs[0] ?? ''
  const isShown = mark !== null
  const head = closeHead(envelope, close)
  const unmarked = mark?.error ?? null
  const lost = close.unrecorded
  // why: the mark records an outcome its own write lost, so a recovery shows it rather than reporting it unknown.
  const kept = !lost ? '' : mark?.isOutcomeKept ? `; its outcome's own write failed (${lost.error}), but it was recorded with its pending mark, so a recovery of this step shows it`
    : `; its outcome was not recorded (${lost.error}), so a recovery of this step reports it as unknown`
  const outcome = clipText(`${close.outcome}${kept}`, doneOutcomeChars)
  const text = `${head}${outcome}`
  const command = envelope.body.split('\n')[0] ?? ''
  // why: an approval's command holds only the diagnosis URL and the cited red, both of which the coordinator needs whole.
  const shown = clipText(command, command.startsWith('/flow approve ') ? stepTextChars : stepCommandChars)
  const done = await replyStepDone(port, envelope, `Step ${envelope.id} (${shown}) ${outcome}; ${describeTermsLine(close.terms, unmarked)}.`)
  return { body: markForAgent(`The coordinator relayed a step; ${text}. ${done}`), terms: close.terms.kind === 'none' ? null : close.terms,
    marked: isShown && unmarked === null ? url : null }
}

/**
 * Words the done's last line: whether the decision's Choice is shown to the agent with this outcome, and why not.
 * @param terms - The close's terms.
 * @param unmarked - Why the pending mark of a shown Choice could not be written, null when it was.
 * @returns The line.
 */
function describeTermsLine(terms: CloseTerms, unmarked: string | null): string {
  if (terms.kind === 'shown') {
    return unmarked === null ? shownLine : `${shownLine}, but ${unmarked}, so if this session's process ends before the agent receives it, `
      + 'it is not shown again; check the unit\'s pane with unit_read'
  }
  const why = terms.kind === 'unread' ? `the decision comment could not be read again: ${terms.error}`
    : terms.kind === 'changed' ? 'the decision body differs from its recorded hash' : terms.why
  return `its decision's Choice is not shown (${why})`
}

/**
 * Words a step whose claim this session recorded earlier: its recorded outcome with the done it was sent as, or, with none recorded,
 * an effect the mod cannot establish. The step never runs again.
 * @param envelope - The step message.
 * @param record - Its decision's record.
 * @returns The outcome.
 */
function describeReplay(envelope: Envelope, record: DecisionRecord): string {
  if (!record.outcome) return `did not finish (it was claimed at ${record.consumedAt ?? 'an unrecorded time'} and no outcome was recorded): `
    + 'it may have done part of the step; check /flow status before relaying it again'
  // why: a run that threw records "did not finish", which was tried, not applied.
  const verb = record.outcome.startsWith('applied') ? 'applied' : 'tried'
  return `${verb} earlier (done ${deriveReplyId(envelope.id, envelope.to)}): ${record.outcome}; check the coordinator's mailbox or /flow status`
}

/**
 * Applies a step message a unit received, after checking it: through the same code the user's typed command runs. The decision is
 * claimed before the step runs and its outcome recorded after, so a step tried again after a throw or a kill is replayed, never run
 * twice. The mod closes the conversation itself with a done naming the outcome, and the model is shown that outcome, then the decision's
 * Choice once the step ran or was found claimed.
 * @param port - The engine calls.
 * @param envelope - The step message, claimed in cur/.
 * @returns What the model sees in place of the message's body, with its terms; a throw leaves the step claimed and owed, to try again.
 */
export async function applyStepMail(port: EnginePort, envelope: Envelope): Promise<StepClose> {
  const refused: CloseTerms = { kind: 'none', why: 'the step was refused' }
  const commonDir = await readCommonDir(port)
  // read site: delegated-step.applyStepMail
  if (commonDir.kind === 'absent') return replyClose(port, envelope, { path: 'unchecked', outcome: 'refused: this session is not inside a git repository, which holds the records; nothing changed', terms: refused }, null)
  if (commonDir.kind === 'unreadable') return replyClose(port, envelope, { path: 'unchecked', outcome: `refused: ${describeReadFailure(commonDir.failure)}; nothing changed`, terms: refused }, null)
  const common = commonDir.value
  const url = envelope.refs[0] ?? ''
  // why: a cross-process race on the claim's token is accepted, since one session owns a unit's mailbox.
  const counted = await countAttempt(port, common, envelope)
  if (counted.kind === 'unreadable') {
    return closeStep(port, envelope, common, { path: 'unreadable', terms: { kind: 'none', why: 'its decision record could not be read' },
      outcome: `did not finish: ${describeUnreadable(common, url, counted.error)}, so whether the step ran is unknown; check that file and /flow status before relaying it again` })
  }
  const record = counted.kind === 'found' ? counted.record : null
  // why: a decision on another issue is never counted here, so its message is refused at its first try, before any read that may throw again.
  if (record && record.issue !== envelope.issue) {
    return closeStep(port, envelope, common, { path: 'unchecked', terms: refused, outcome: `refused: ${url} is a decision of #${record.issue}, not of #${envelope.issue}; nothing changed` })
  }
  if (record?.step === envelope.id && record.consumedBy === await port.readSessionId()) {
    return closeStep(port, envelope, common, { path: 'earlier', outcome: describeReplay(envelope, record), terms: await readTermsAgain(port, record) })
  }
  // why: a claim another session holds, such as a retired unit's, says nothing this session can establish about the effect.
  if (record?.step === envelope.id && record.consumedBy) {
    return closeStep(port, envelope, common, { path: 'other', terms: await readTermsAgain(port, record),
      outcome: `did not finish here: its decision was ${describeClaim(record)} in another session, so whether the step ran is unknown; check /flow status before relaying it again` })
  }
  if ((record?.attempts?.[envelope.id] ?? 0) > attemptCap) {
    // why: a try that threw may have run part of the step, so the decision's action is unknown, not refused; only the live coordinator's own decision is settled.
    const coordinator = await readSendingCoordinator(port, envelope)
    const noted = !coordinator ? '' : await recordUnclaimedState(port, common, url, { issue: envelope.issue, coordinator, state: 'unknown' })
      .then(() => '', (error: unknown) => `; its state was not recorded (${formatErrorLine(error)})`)
    return closeStep(port, envelope, common, { path: 'capped', terms: { kind: 'none', why: 'the step did not finish' },
      outcome: `did not finish after ${attemptCap} tries: it may have done part of the step; check /flow status before relaying it again${noted}` })
  }
  const checked = await checkStepMail(port, common, envelope)
  if (checked.kind === 'refused') {
    // why: only a refusal of the live coordinator's own message may settle its decision; a message from anyone else leaves the decision as it was.
    const noted = describeSettled(await settleRefused(port, common, envelope, checked.coordinator))
    return closeStep(port, envelope, common, { path: checked.path, outcome: `refused: ${clipText(checked.error, stepTextChars)}; nothing changed${noted}`, terms: refused })
  }
  const token = crypto.randomUUID()
  // why: one session owns a unit's mailbox, so this process's record lock serialises every write of the record, and no host-wide lock is taken.
  const claimed = await withLayerLock(() => claimDecision(port, common, envelope, token))
  if (claimed.kind !== 'claimed') {
    return closeStep(port, envelope, common, { path: 'checked', outcome: clipText(claimed.text, stepTextChars),
      terms: claimed.kind === 'unknown' ? { kind: 'none', why: 'the step did not run' } : refused })
  }
  const step = checked.step
  const command = composeStepCommand(step)
  const tail = command.slice(command.indexOf(' ', '/flow '.length) + 1)
  // why: a step that throws may have done part of its work, and its done is still owed to the coordinator; the core's op 4 judges Diagnose for an approval.
  const settled = await settle(port.applyUserStep(step.kind === 'approve' ? { form: 'apply', step: 'approve', diagnosis: step.diagnosis, cited: step.red ?? [] }
    : { form: 'apply', step: step.kind, args: tail }))
  const answer = settled.isOk ? settled.value : null
  if (answer?.kind === 'refused') {
    // why: no tool relays a decision again, so a refused step keeps its claim and settles its decision as not applied.
    // why: the user's free reason may fill a message, so it is cut and the mod's own words after it always survive.
    const why = step.kind === 'approve' && answer.red && answer.red.kind !== 'pinned' ? describeUnpinned(answer.red, step.diagnosis, citeForApproveUnit, step.red) : answer.why
    const text = `refused: ${clipText(why, stepTextChars)}`
    const kept = await recordOutcome(port, common, envelope, token, { text, state: 'not applied' }).then(() => '', (error: unknown) => formatErrorLine(error))
    return closeStep(port, envelope, common, { path: 'checked', terms: refused, outcome: `${text}; nothing changed${kept
      ? `, but recording its decision not applied failed (${kept}); check ${decisionPath(common, url) ?? url}` : ''}` })
  }
  const why = !settled.isOk ? settled.error.split('\n')[0] : answer?.kind === 'unfinished' ? clipText(answer.why, stepTextChars) : `unexpected answer ${answer?.kind ?? 'none'}`
  const outcome = answer?.kind === 'applied' ? `applied: ${clipText(answer.text, stepTextChars)}`
    : `did not finish (${why}): it may have done part of the step; check /flow status before relaying it again`
  // why: the step already ran, so a failed record must still reach the done rather than drop it.
  const unrecorded = await recordOutcome(port, common, envelope, token, { text: outcome, state: answer?.kind === 'applied' ? 'applied' : 'unknown' })
    .then(() => '', (error: unknown) => formatErrorLine(error))
  return closeStep(port, envelope, common, { path: 'checked', terms: { kind: 'shown', url, choice: checked.choice }, outcome,
    ...unrecorded ? { unrecorded: { outcome, error: unrecorded } } : {} })
}
