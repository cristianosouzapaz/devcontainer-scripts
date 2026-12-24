import type { HandoffState, Identity, SessionRecord, UnitRecord, WorkingAgreementBranch, WorkingAgreementDeclaration, WorkingAgreementDiagnose, WorkingAgreementField, WorkingAgreementForm, WorkingAgreementUnitIdentity, WorkingAgreementFlow, WorkingAgreementFlowArgs, WorkingAgreementFlowCall, WorkingAgreementHandoff, WorkingAgreementPosition, WorkingAgreementMember, WorkingAgreementRead, WorkingAgreementRoute, WorkingAgreementSuccession } from '../../types'
import { facts } from '../domain/facts'
import { checkoutOf, formatStepLabel, isDeliveryPosition, isUnitFinished } from '../domain/step-states'
import type { Position } from '../domain/step-states'
import { findOpenUserStep, readAhead, readLanding } from './decision-branch'
import { listUnsettled, listUnsettledUnder, readSettleContext } from './hierarchy'
import { readExactRef } from '../lib/git'
import { recordObservedEnd } from './child-end'
import { readRecordFile } from '../lib/json'
import { fail, formatErrorLine, settle, succeed } from '../lib/result'
import { createSharingPort } from './sharing-port'
import { readCommonDir, recordsPath } from './record-paths'
import type { Result } from '../lib/result'
import { describeReadFailure } from '../domain/read-direction'
import { isHandoffFreezingMail, readHandoffEnd, readHandoffTurnId } from '../features/handoff'
import { judgeBoundary } from './boundary'
import { findClearedUnit } from './cleared-unit'
import { forgetOldCandidates } from './unit-github'
import { sharePulls } from './delivered-label'
import type { DeliveredContext } from './delivered-label'
import { readGithubStatus } from './github-sync'
import { readLiveCopy } from './live-copy'
import { answerStart } from './start-base'
import { handoffEndWaitMs } from './timing'
import type { EnginePort } from './engine-port'
import { locatePosition } from './position'
import { readMirrors, readSeededState, readSession } from './session-records'
import { sessionMemory } from './session-memory'
import { isActiveEntry, readUnit } from './branch-units'
import { readDeclaration, readDeclarations } from './record-declarations'
import { matchUnitBranch, readDeclarationReleased, readUnitState, readUnitView, resolveUnitBranch } from './unit-state'
import { readDefaultBase } from './unit-state-pure'
import type { UnitBranch } from './unit-state-pure'
import { listOutside, readUnitSuccession } from './succession'
import type { UnitSession } from './succession'
import { formatIdentity, parseSession, pinDiagnosedRed, sameIdentity } from '../domain/records'
import { readDiagnoseWait } from './diagnose-wait'
import type { Session, UnitEntry } from '../domain/records'
import type { SessionMirror } from './session-records'

/**
 * The unit a form resolves to; the session that speaks for it, null when none does, read only when a field needs it, so a field judged
 * from the identity alone never fails on the succession; for the issue form the branch and how it was found; and the resolution its
 * state is judged from.
 */
interface Target { identity: Identity; speaker: () => Promise<Session | null>; how: { branch: string; how: 'declared' | 'named' } | null; resolved: UnitBranch }

/** The integration states whose action the core words alike for every unit, so delegation changes nothing there. */
const sharedIntegrationStates = ['unknown-end', 'deleted-unmerged', 'integrated', 'delivered', 'stranded']

/** The fields op 1 answers for this session whatever the form names. */
const sessionFields: readonly WorkingAgreementField[] = ['boundary', 'route', 'handoff', 'handoffEnd', 'faults', 'declarers', 'session', 'stateOwner', 'clearedUnit', 'liveCopy', 'github', 'modulesAhead']

/** The fields op 1 answers when the caller names none: the cheap ones a `tool.call` guard needs. */
export const defaultFields: readonly WorkingAgreementField[] = ['boundary', 'route', 'handoff']

/** The fields whose answer depends on a unit's PRs; the start form's always does. */
const pullFields: readonly WorkingAgreementField[] = ['unit.identity', 'unit.position', 'unsettled']

/** Why op 1 refuses an issue form that carries no resolution. */
const unresolvedRefusal = 'the issue form takes the unit branch the caller resolved, as `resolved`, and resolves none itself; pass the answer of your own resolver'

/**
 * Answers op 1 for the unit the form names: each named field as a Read, so an unreadable field is never read as empty. A list answers
 * its calls in order. The call reads through one sharing port, but for a form that observes, which writes.
 * @param port - The engine calls of the noun's hook.
 * @param args - The form and the fields, or the list of them.
 * @returns The named fields, or each call's answer at its position.
 */
export async function readFlow(port: EnginePort, args: WorkingAgreementFlowArgs): Promise<WorkingAgreementFlow> {
  // why: the starts of one call are judged against one read of the open PRs, so in an outage no two of them disagree.
  const pulls = sharePulls(port)
  // why: another plugin's tool never passes the core's guard, which drops these lists after each call, so without this its judgements would keep a list of any age.
  if ((args.form === 'list' ? args.calls : [args]).some(isJudgedOnPulls)) forgetOldCandidates(await port.now())
  if (args.form !== 'list') return readForm(args.observe ? port : await sharePort(port), args, pulls)
  const list: WorkingAgreementFlow[] = []
  const held: { port?: EnginePort } = {}
  for (const call of args.calls) {
    // why: recording an observed end is a write, which a judgement the sharing port kept would outlive, so the calls after it share anew.
    if (call.observe) delete held.port
    list.push(await readForm(call.observe ? port : held.port ??= await sharePort(port), call, pulls))
  }
  return { list }
}

/**
 * Tells whether an op-1 call judges a unit on its PRs.
 * @param call - The form and the fields.
 * @returns Whether it does.
 */
const isJudgedOnPulls = (call: WorkingAgreementFlowCall): boolean => call.form === 'start' || !!call.fields?.some(field => pullFields.includes(field))

/**
 * Answers one form of an op-1 call.
 * @param port - The engine calls, a sharing port unless the form observes.
 * @param args - The form and the fields.
 * @param pulls - The open PRs, read once for the whole call.
 * @returns The named fields.
 */
async function readForm(port: EnginePort, args: WorkingAgreementFlowCall, pulls: DeliveredContext['pulls']): Promise<WorkingAgreementFlow> {
  // why: the noun carries plain data, so a caller the types never checked may still leave its resolution out, which the core never supplies.
  if (args.form === 'issue' && !(args as { resolved?: UnitBranch }).resolved) return { issue: { kind: 'refused', why: unresolvedRefusal } }
  if (args.form === 'mirror') return { mirror: await readField(() => readMirror(port, args.session)) }
  if (args.form === 'named') return { named: await readField(async () => ({ kind: 'found', value: await matchUnitBranch(port, args.issue) })) }
  if (args.form === 'start') return { start: await readField(() => answerStart(port, args, pulls)) }
  const fields = args.fields ?? defaultFields
  const answer: WorkingAgreementFlow = {}
  if (fields.includes('boundary')) answer.boundary = await readField(async () => ({ kind: 'found', value: (await judgeBoundary(port)).kind }))
  if (fields.includes('route')) answer.route = await readField(() => readRoute(port))
  if (fields.includes('handoff')) answer.handoff = await readField(() => readHandoff(port))
  if (fields.includes('handoffEnd')) answer.handoffEnd = await readField<'settled' | 'running'>(async () => {
    const ending = readHandoffEnd()
    if (!ending) return { kind: 'absent' }
    const stop = new AbortController()
    const isSettled = await Promise.race([ending.then(() => true), port.clock.sleep(handoffEndWaitMs, stop.signal).then(() => false)])
      .finally(() => { stop.abort() })
    return { kind: 'found', value: isSettled ? 'settled' : 'running' }
  })
  if (fields.includes('session')) answer.session = await readField(async () => {
    const held = await readSeededState(port)
    return held.kind === 'unreadable' ? { kind: 'unreadable', why: describeReadFailure(held.failure) } : { kind: 'found', value: { record: held.value, isUnseeded: held.isUnseeded === true } }
  })
  if (fields.includes('stateOwner')) answer.stateOwner = await readField<string>(async () => {
    const owner = (await port.readSessionState()).value?.sessionId
    return owner === undefined ? { kind: 'absent' } : { kind: 'found', value: owner }
  })
  if (fields.includes('clearedUnit')) answer.clearedUnit = await readField(async () => {
    const unit = await findClearedUnit(port)
    return unit.kind === 'unreadable' ? { kind: 'unreadable', why: describeReadFailure(unit.failure) } : unit
  })
  if (fields.includes('liveCopy')) answer.liveCopy = await readField(async () => ({ kind: 'found', value: await readLiveCopy(port) }))
  if (fields.includes('github')) answer.github = await readField(async () => ({ kind: 'found', value: await readGithubStatus(port, args.isProbeForced) }))
  if (fields.includes('modulesAhead')) {
    const ahead = sessionMemory.modulesAhead
    answer.modulesAhead = ahead === null ? { kind: 'unreadable', why: 'a plugin refresh left the hooks module order unknown until a new session' } : { kind: 'found', value: [...ahead] }
  }
  // why: the unit is resolved once, and only when a field judges it, so a guard that reads the default fields pays for no resolution.
  const isTargeted = fields.some(field => !sessionFields.includes(field)) || args.form === 'issue'
  const memo: { target?: Promise<Target | null> } = {}
  // why: the target starts at its first await, so a resolution no field waits for never rejects unhandled.
  const readTarget = (): Promise<Target | null> => isTargeted ? memo.target ??= resolveTarget(port, args) : Promise.resolve(null)
  const onTarget = <T>(read: (found: Target) => WorkingAgreementRead<T> | Promise<WorkingAgreementRead<T>>): Promise<WorkingAgreementRead<T>> =>
    readField(async () => { const found = await readTarget(); return found ? read(found) : { kind: 'absent' } })
  if (args.form === 'branch') answer.branch = await readField(() => readBranch(port, args, fields))
  if (args.form === 'issue') answer.issue = await onTarget<{ branch: string; how: 'declared' | 'named' }>(found => found.how ? { kind: 'found', value: found.how } : { kind: 'absent' })
  if (args.form === 'session' && fields.includes('declarers')) answer.declarers = await readField(() => readDeclarers(port))
  // why: this chat's carry is decided by its own unit entry alone, so a declaration or unit record that cannot be read never makes it unknown.
  if (fields.includes('carriedFrom')) answer.carriedFrom = args.form === 'session' ? await readField(() => readOwnCarriedFrom(port))
    : await onTarget(async found => readEntry(found.identity, await found.speaker(), entry => entry.carriedFrom))
  // why: a handoff's successor continues the unit with an entry of its own, so the steps are the unit's, merged over every session that holds it.
  if (fields.includes('steps')) answer.steps = await onTarget<string[]>(async found => ({ kind: 'found', value: (await readUnit(port, found.identity)).steps ?? [] }))
  if (fields.includes('flow')) answer.flow = await onTarget<string>(async found => {
    const record = await readDeclaration(port, found.identity)
    return record ? { kind: 'found', value: record.flow } : { kind: 'absent' }
  })
  if (fields.includes('unit.identity')) answer['unit.identity'] = await onTarget(found => readUnitIdentity(port, found))
  if (fields.includes('unit.declaration')) answer['unit.declaration'] = await onTarget<{ identity: Identity; flow: string; generation: string | null }>(async found => {
    const record = await readDeclaration(port, found.identity)
    return record ? { kind: 'found', value: { identity: record.identity, flow: record.flow, generation: record.generation ?? null } } : { kind: 'absent' }
  })
  if (fields.includes('unit.declaredBase')) answer['unit.declaredBase'] = await onTarget(found => readDeclaredBase(port, found.identity))
  if (fields.includes('unit.sessions')) answer['unit.sessions'] = await onTarget(found => readUnitSessions(port, found.identity))
  // why: the mirrors are read before the unit is resolved, so a failed mirror read, which no unit's succession survives, is told apart.
  if (fields.includes('unit.succession')) answer['unit.succession'] = await readField(async () => {
    const mirrors = await readMirrors(port)
    if (mirrors.kind === 'unreadable') return { kind: 'unreadable', why: describeReadFailure(mirrors.failure), isShared: true }
    const found = await readTarget()
    return found ? readSuccession(port, found, mirrors.kind === 'found' ? mirrors.value : []) : { kind: 'absent' }
  })
  if (fields.includes('unit.redVerifies')) answer['unit.redVerifies'] = await onTarget(async found => ({ kind: 'found', value: (await readUnit(port, found.identity)).redVerifies ?? 0 }))
  if (fields.includes('unit.position')) answer['unit.position'] = await onTarget(async found => readUnitPosition(port, found.identity, await found.speaker(), args))
  if (fields.includes('unit.diagnose')) answer['unit.diagnose'] = await onTarget(found => readUnitDiagnose(port, found, args.approve))
  if (fields.includes('faults')) answer.faults = { kind: 'found', value: [...sessionMemory.faults.keys()] }
  return answer
}

/**
 * Builds the port one op-1 call reads through, so its forms and fields read each record once.
 * @param port - The engine calls.
 * @returns The sharing port; the port itself when it already shares, or when no records directory can be read.
 */
async function sharePort(port: EnginePort): Promise<EnginePort> {
  if (port.unshared) return port
  // why: a directory that cannot be read, a rejected session id included, leaves each field to word its own failure.
  const common = await settle(readCommonDir(port))
  // why: the common directory is memoized by the port's readCwd, so keeping it spares every call a second git read.
  return common.isOk && common.value.kind === 'found' ? { ...createSharingPort(port, recordsPath(common.value.value)), readCwd: port.readCwd } : port
}

/**
 * Runs one field's read, turning a throw into `unreadable` with its cause.
 * @param read - The field's read.
 * @returns The field.
 */
async function readField<T>(read: () => Promise<WorkingAgreementRead<T>>): Promise<WorkingAgreementRead<T>> {
  try {
    return await read()
  } catch (error) {
    return { kind: 'unreadable', why: formatErrorLine(error) }
  }
}

/**
 * Reads the delegation-dependent branch the session's flow line takes at its current step.
 * @param port - The engine calls.
 * @returns The route, absent for a session with no declared unit.
 */
async function readRoute(port: EnginePort): Promise<WorkingAgreementRead<WorkingAgreementRoute>> {
  const position = await locatePosition(port, await readSession(port))
  return position ? { kind: 'found', value: judgeRoute(position) } : { kind: 'absent' }
}

/**
 * Judges which delegation-dependent branch the core's neutral flow line took at the current step; any earlier branch answers `none`.
 * @param position - The unit's position.
 * @returns The route with its parameters.
 */
function judgeRoute(position: Position): WorkingAgreementRoute {
  const state = position.current
  if (!state) return { kind: 'none' }
  const { step } = state
  if ((step.observe === 'integrated' || step.observe === 'pr.created') && state.fact === facts.hierarchyHeld) return { kind: 'hold', hold: state.detail ?? state.fact }
  if (step.isInWorktree || step.isUnlocking) return { kind: 'ponytail' }
  if (step.observe === 'verify.passed' && position.verify.factCode !== 'verify-config-missing' && position.verify.isWaitingApproval) {
    return { kind: 'verify-approval', approval: position.verify.approval ?? null }
  }
  if (step.observe === 'commit') return { kind: 'commit', skill: step.skill ?? null, isSkillRun: !!step.skill && position.unit.skills.includes(step.skill) }
  const integration = position.integration
  if (step.observe === 'integrated' && integration && !sharedIntegrationStates.includes(integration.state)) return { kind: 'integrate', parent: integration.parent }
  return { kind: 'none' }
}

/**
 * Reads the session's handoff: its notice, correction and state from the session record, and the mail freeze and turn this load holds.
 * @param port - The engine calls.
 * @returns The handoff.
 */
async function readHandoff(port: EnginePort): Promise<WorkingAgreementRead<WorkingAgreementHandoff>> {
  const session = await readSession(port)
  const state = session.handoff ?? null
  return { kind: 'found', value: { notice: session.handoffNotice ?? null, correction: session.handoffCorrection ?? null, state,
    apiErrorKey: state?.state === 'failed' ? state.apiError?.key ?? null : null, mailFrozen: isHandoffFreezingMail(), handoffTurnId: readHandoffTurnId(), isEnding: readHandoffEnd() !== null } }
}

/**
 * The unit branch a declaration names, as the core's rule resolves a declared unit.
 * @param identity - The declared unit.
 * @returns The branch, declared.
 */
function declaredOn(identity: Identity): UnitBranch {
  return { kind: 'found', value: { branch: identity.branch, session: null, isSpawned: false, how: 'declared' } }
}

/**
 * Resolves the form to the unit it names: this session's unit, the one declaration on a branch, the exact identity given, or the
 * declaration that holds an issue on the unit branch the caller resolved; with the session that speaks for it, the spawned session the
 * caller names, else the head of its succession when the form is not this session.
 * @param port - The engine calls.
 * @param form - The form.
 * @returns The unit, absent when the form names none.
 * @throws When a record the resolution needs cannot be read, or a branch does not single one unit out, naming it.
 */
async function resolveTarget(port: EnginePort, form: WorkingAgreementForm): Promise<Target | null> {
  if (form.form === 'session') {
    const session = await readSession(port)
    return session.unit ? { identity: session.unit, speaker: () => Promise.resolve(session), how: null, resolved: declaredOn(session.unit) } : null
  }
  if (form.form === 'branch') throw new Error('the branch form answers only the `branch` field; name one unit with the unit, branch-declaration or issue form')
  if (form.form === 'branch-declaration') {
    const declared = (await readDeclarations(port, { branch: form.branch })).filter(record => record.identity.branch === form.branch)
    if (declared.length > 1) throw new Error(`${form.branch} holds ${declared.length} declarations (${declared.map(record => formatIdentity(record.identity)).join(', ')}); name one with the unit form`)
    const record = declared[0]
    return record ? { identity: record.identity, speaker: once(() => readSpeaker(port, record)), how: null, resolved: declaredOn(record.identity) } : null
  }
  if (form.form === 'unit') {
    const { identity } = form
    const session = form.session ?? null
    return { identity, how: null, resolved: { kind: 'found', value: { branch: identity.branch, session, isSpawned: !!session } },
      speaker: once(async () => speakFor(port, identity, session, await readDeclaration(port, identity))) }
  }
  if (form.form !== 'issue') throw new Error(`the ${form.form} form names no unit`)
  const { resolved } = form
  if (resolved.kind === 'unknown') throw new Error(resolved.reason)
  if (resolved.kind === 'absent') return null
  const { branch, how, session } = resolved.value
  const declaration = (await readDeclarations(port, { issue: form.issue }))
    .find(record => record.flow !== 'follow-up' && record.identity.branch === branch && record.identity.issues.includes(form.issue))
  // why: a spawned unit whose session has not declared yet still has a branch, so its state is judged under the issue alone.
  const identity = declaration?.identity ?? session?.unit ?? { branch, issues: [form.issue] }
  return { identity, speaker: once(() => speakFor(port, identity, session, declaration ?? null)), how: { branch, how: how ?? 'named' }, resolved }
}

/**
 * Reads the session that speaks for a unit: the spawned session the caller names, with the declaration's flow, else the head of the
 * declaration's succession.
 * @param port - The engine calls.
 * @param identity - The unit.
 * @param session - The spawned session the caller names, null for none.
 * @param declaration - The unit's declaration, null for none.
 * @returns The session, null when none speaks for the unit.
 */
async function speakFor(port: EnginePort, identity: Identity, session: UnitSession | null, declaration: UnitRecord | null): Promise<Session | null> {
  if (session) return { ...session, flow: declaration?.flow ?? null, issues: identity.issues }
  return declaration ? readSpeaker(port, declaration) : null
}

/**
 * Wraps a read so it runs once, at its first call, every later call sharing its answer.
 * @param read - The read.
 * @returns The read, run once.
 */
function once<T>(read: () => Promise<T>): () => Promise<T> {
  const memo: { answer?: Promise<T> } = {}
  return () => (memo.answer ??= read())
}

/**
 * Reads the session that speaks for a declaration: the head of its succession.
 * @param port - The engine calls.
 * @param declaration - The declaration.
 * @returns The head's record with the declaration's flow, null when no session declares the unit.
 * @throws When the mirrors cannot be read or the succession is invalid, naming why.
 */
async function readSpeaker(port: EnginePort, declaration: UnitRecord): Promise<Session | null> {
  const mirrors = await readMirrors(port)
  if (mirrors.kind === 'unreadable') throw new Error(describeReadFailure(mirrors.failure))
  const { identity } = declaration
  const succession = await readUnitSuccession(port, identity.issues[0]!, { branch: identity.branch, session: null, isSpawned: false },
    mirrors.kind === 'found' ? mirrors.value : [])
  if (succession.kind === 'invalid') throw new Error(succession.reason)
  const head = succession.kind === 'valid' ? succession.head.session : null
  return head ? { ...head, flow: declaration.flow, issues: identity.issues } : null
}

/**
 * Reads one value of the unit's entry in the record of the session that speaks for it.
 * @param identity - The unit.
 * @param session - The session that speaks for it, null for none.
 * @param pick - Takes the value from the entry; undefined when the entry holds none.
 * @returns The value, absent when no session speaks for the unit or its entry holds none.
 */
function readEntry<T>(identity: Identity, session: Pick<Session, 'units'> | null, pick: (entry: UnitEntry) => T | undefined): WorkingAgreementRead<T> {
  const entry = session?.units.find(unit => sameIdentity(unit.identity, identity))
  const value = entry ? pick(entry) : undefined
  return value === undefined ? { kind: 'absent' } : { kind: 'found', value }
}

/**
 * Reads the session this chat carries its unit from, in its own engine state, without the declaration or the unit record.
 * @param port - The engine calls.
 * @returns The session; absent when the chat holds no unit or its entry names none; unreadable only when the state itself cannot be read.
 */
async function readOwnCarriedFrom(port: EnginePort): Promise<WorkingAgreementRead<string>> {
  const held = await readSeededState(port)
  if (held.kind === 'unreadable') return { kind: 'unreadable', why: describeReadFailure(held.failure) }
  return held.value.unit ? readEntry(held.value.unit, held.value, entry => entry.carriedFrom) : { kind: 'absent' }
}

/**
 * Reads the sessions that own the unit: those whose current unit is it and whose mirror holds its entry of the active declaration, each
 * with its handoff state; unreadable mirrors make the field unreadable, never an empty list.
 * @param port - The engine calls.
 * @param identity - The unit.
 * @returns The sessions.
 */
async function readUnitSessions(port: EnginePort, identity: Identity): Promise<WorkingAgreementRead<{ id: string; handoff: HandoffState | null }[]>> {
  const mirrors = await readMirrors(port)
  if (mirrors.kind === 'unreadable') return { kind: 'unreadable', why: describeReadFailure(mirrors.failure) }
  const found = mirrors.kind === 'found' ? mirrors.value : []
  const active = await readDeclaration(port, identity)
  return { kind: 'found', value: found.filter(({ session }) => session.unit && sameIdentity(session.unit, identity)
    && session.units.some(entry => sameIdentity(entry.identity, identity) && isActiveEntry(entry, active)))
    .map(mirror => ({ id: mirror.session.sessionId, handoff: mirror.session.handoff ?? null })) }
}

/**
 * Reads another session's mirror by its id.
 * @param port - The engine calls.
 * @param sessionId - The session.
 * @returns The mirror; absent when the session has written none, or outside a repository; unreadable naming the file.
 */
async function readMirror(port: EnginePort, sessionId: string): Promise<WorkingAgreementRead<SessionRecord>> {
  const common = await readCommonDir(port)
  if (common.kind === 'absent') return { kind: 'absent' }
  if (common.kind === 'unreadable') return { kind: 'unreadable', why: describeReadFailure(common.failure) }
  const read = await readRecordFile(port.files, recordsPath(common.value, 's', `${sessionId}.json`), 'session mirror', (value): Result<SessionRecord> => {
    const record = parseSession(value)
    return record ? succeed(record) : fail('it holds no valid session record')
  })
  return read.kind === 'unreadable' ? { kind: 'unreadable', why: describeReadFailure(read.failure) } : read
}

/**
 * Reads every session whose mirror declares a unit, with the branch and the issues it declares; unreadable mirrors make it unreadable.
 * @param port - The engine calls.
 * @returns The sessions.
 */
async function readDeclarers(port: EnginePort): Promise<WorkingAgreementRead<{ id: string; branch: string; issues: number[] }[]>> {
  const mirrors = await readMirrors(port)
  if (mirrors.kind === 'unreadable') return { kind: 'unreadable', why: describeReadFailure(mirrors.failure) }
  const found = mirrors.kind === 'found' ? mirrors.value : []
  return { kind: 'found', value: found.flatMap(({ session }) => session.unit ? [{ id: session.sessionId, branch: session.unit.branch, issues: session.unit.issues }] : []) }
}

/**
 * Reads the unit's base from its records alone: no GitHub read and no position, so a caller can judge an origin cheaply.
 * @param port - The engine calls.
 * @param identity - The unit.
 * @returns The base and the branch that gave it, absent when no base is recorded.
 */
async function readDeclaredBase(port: EnginePort, identity: Identity): Promise<WorkingAgreementRead<{ declaredBase: string; baseBranch: string | null }>> {
  const { base, baseBranch } = await readUnit(port, identity)
  return base ? { kind: 'found', value: { declaredBase: base, baseBranch: baseBranch ?? null } } : { kind: 'absent' }
}

/**
 * Reads the unit's identity, flow and generation from its declaration, and its state by the rule spawn uses, judged from the resolution
 * the caller gave when it gave one.
 * @param port - The engine calls.
 * @param target - The unit.
 * @returns The unit's identity, its flow and generation null with no declaration.
 */
async function readUnitIdentity(port: EnginePort, target: Target): Promise<WorkingAgreementRead<WorkingAgreementUnitIdentity>> {
  const record = await readDeclaration(port, target.identity)
  const issue = target.identity.issues[0]
  if (issue === undefined) return { kind: 'absent' }
  const base = await readDefaultBase(port)
  if (!base.isOk) return { kind: 'unreadable', why: base.error }
  const state = await readUnitState(port, issue, base.value, await readMirrors(port), target.resolved)
  if (!state.isOk) return { kind: 'unreadable', why: state.error }
  return { kind: 'found', value: { identity: record?.identity ?? target.identity, flow: record?.flow ?? null, generation: record?.generation ?? null, state: state.value } }
}

/**
 * Reads the unit's succession as the core judges it from the mirrors: valid with its head, invalid with why, or none; and the sessions
 * whose current unit names the issue outside its known members. Unreadable mirrors make it unreadable, never an empty list.
 * @param port - The engine calls.
 * @param target - The unit.
 * @param mirrors - Every session mirror, read by the caller.
 * @returns The succession.
 */
async function readSuccession(port: EnginePort, target: Target, mirrors: SessionMirror[]): Promise<WorkingAgreementRead<WorkingAgreementSuccession>> {
  const issue = target.identity.issues[0]
  const base = await readDefaultBase(port)
  if (!base.isOk) return { kind: 'unreadable', why: base.error }
  if (issue === undefined) return { kind: 'absent' }
  const view = await readUnitView(port, issue, base.value, { kind: 'found', value: mirrors }, target.resolved)
  if (!view.succession) return { kind: 'found', value: { kind: 'none', members: [], outside: [] } }
  if (!view.succession.isOk) return { kind: 'unreadable', why: view.succession.error }
  const succession = view.succession.value
  const toMember = (mirror: SessionMirror): WorkingAgreementMember => ({ id: mirror.session.sessionId, handoff: mirror.session.handoff ?? null,
    isCarrying: mirror.session.handoffNotice?.kind === 'pending' })
  const { members } = succession
  return { kind: 'found', value: { kind: succession.kind === 'empty' ? 'none' : succession.kind, ...succession.kind === 'invalid' ? { reason: succession.reason } : {},
    ...succession.kind === 'valid' ? { head: toMember(succession.head) } : {}, members: members?.map(toMember) ?? null,
    outside: members ? listOutside(mirrors, issue, members).map(toMember) : [] } }
}

/**
 * Judges the unit's position from the session that speaks for it, at the pinned tip when one is given; with `observe`, records the
 * unit's observed end for that read before it answers, so the end is on disk when the caller reads the answer.
 * @param port - The engine calls.
 * @param identity - The unit.
 * @param session - The session that speaks for it, null for none.
 * @param args - The call, with its `tip` and `observe`.
 * @returns The position, absent when no session speaks for the unit or it declares no flow.
 */
async function readUnitPosition(port: EnginePort, identity: Identity, session: Session | null, args: WorkingAgreementFlowCall):
Promise<WorkingAgreementRead<WorkingAgreementPosition>> {
  const position = session ? await locatePosition(port, session, true, false, args.tip) : null
  if (!session || !position) return { kind: 'absent' }
  const { slice, current } = position
  const checkout = checkoutOf(position)
  if (args.observe && slice && checkout) await recordObservedEnd(port, identity, position.unit, checkout, slice, session.flow === 'close-out')
  const { verify } = position
  return { kind: 'found', value: { finished: isUnitFinished(position) ? 'yes' : position.integration?.state === 'unknown-end' ? 'unknown' : 'no', delivery: isDeliveryPosition(position),
    current: current ? { step: { id: current.step.id, label: current.step.label, isHuman: !!current.step.isHuman, observe: current.step.observe ?? null },
      label: formatStepLabel(current.step, position.pullRequest), fact: current.fact ?? null, factCode: current.factCode ?? null, detail: current.detail ?? null, isWaitingApproval: current.isWaitingApproval, command: current.command ?? null } : null,
    verify: { fact: verify.fact ?? null, isWaitingApproval: verify.isWaitingApproval === true, approval: verify.approval ?? null, approvalBlob: verify.approvalBlob ?? null },
    baseBranch: position.unit.baseBranch ?? null,
    openUserStep: findOpenUserStep(position), slice: slice ? { isRewritten: slice.isRewritten, end: slice.end, commits: slice.commits, tree: slice.tree } : null } }
}

/**
 * Reads every declaration on a branch, each, when named, with whether it has commits ahead of its base, where it landed and whether it
 * is released; and, when named, the issues that land in the branch and are not settled there: those of the forest given, or else the
 * declarations' descendants, each unit branch judged from the resolution the caller gave for its issue, else resolved here.
 * @param port - The engine calls.
 * @param form - The branch form.
 * @param fields - The fields named.
 * @returns The declarations and the unsettled issues, absent when no declaration is on the branch and no forest is given.
 * @throws When a declaration, the branch or a settlement read fails, naming it.
 */
async function readBranch(port: EnginePort, form: Extract<WorkingAgreementForm, { form: 'branch' }>, fields: readonly WorkingAgreementField[]):
Promise<WorkingAgreementRead<WorkingAgreementBranch>> {
  const { branch, unsettledOf: forest, resolved } = form
  const declared = (await readDeclarations(port, { branch })).filter(record => record.identity.branch === branch)
  if (!declared.length && !forest) return { kind: 'absent' }
  // why: the tip is read only for the fields that judge against it, so a deleted branch refuses no caller that names neither.
  const ref = fields.includes('ahead') || fields.includes('landing') ? await readExactRef(port.processes, `refs/heads/${branch}`) : null
  if (ref?.kind === 'unreadable') throw new Error(describeReadFailure(ref.failure))
  const tip = ref?.kind === 'found' ? ref.value.object : null
  const declarations: WorkingAgreementDeclaration[] = []
  for (const { identity } of declared) {
    declarations.push({ identity,
      ...fields.includes('ahead') ? { ahead: tip ? unwrap(await readAhead(port, identity, tip)) : null } : {},
      ...fields.includes('landing') ? { landing: tip ? unwrap(await readLanding(port, identity, tip)) : null } : {},
      ...fields.includes('released') ? { released: unwrap(await readDeclarationReleased(port, identity)) } : {} })
  }
  if (!fields.includes('unsettled')) return { kind: 'found', value: { declarations } }
  // why: the core judges a forest the layer read as given; only the declarations' own descendants are read from GitHub here.
  const known = new Map(resolved)
  const context = unwrap(await readSettleContext(port, issue => {
    const given = known.get(issue)
    return given ? Promise.resolve(given) : resolveUnitBranch(port, issue)
  }))
  const unsettled = unwrap(forest ? await listUnsettled(port, forest, branch, context)
    : await listUnsettledUnder(port, [...new Set(declared.flatMap(record => record.identity.issues))], branch, context))
  return { kind: 'found', value: { declarations, unsettled } }
}

/**
 * Takes a result's value, throwing its error so the field reads unreadable.
 * @param result - The result.
 * @returns Its value.
 * @throws When the result failed, with its error.
 */
function unwrap<T>(result: Result<T>): T {
  if (!result.isOk) throw new Error(result.error)
  return result.value
}

/**
 * Judges the unit's Diagnose on comments read fresh from GitHub; with an approval, also whether its diagnosis is one of those comments and
 * the red it pins before that comment.
 * @param port - The engine calls.
 * @param target - The unit.
 * @param approve - The diagnosis an approval names and the red it cites, if any.
 * @returns The Diagnose, absent when the unit's flow has no Diagnose step or the unit skipped it.
 */
async function readUnitDiagnose(port: EnginePort, target: Target, approve: WorkingAgreementFlowCall['approve']): Promise<WorkingAgreementRead<WorkingAgreementDiagnose>> {
  const flow = (await target.speaker())?.flow ?? (await readDeclaration(port, target.identity))?.flow ?? null
  const wait = await readDiagnoseWait(port, target.identity, flow)
  if (!wait) return { kind: 'absent' }
  const { judgement, unread } = wait
  const judged: WorkingAgreementDiagnose = judgement.done ? { need: 'done', isWaitingApproval: false }
    : { need: judgement.need, isWaitingApproval: !!judgement.isWaitingApproval, ...judgement.command ? { command: judgement.command } : {}, ...judgement.miss ? { miss: judgement.miss } : {} }
  const comment = approve ? wait.comments.find(each => each.url === approve.diagnosis) : undefined
  const pin = approve && comment ? pinDiagnosedRed(wait.unit.runs, Date.parse(comment.createdAt), approve.cited) : null
  return { kind: 'found', value: { ...judged, ...unread ? { unread } : {}, ...comment ? { diagnosisUrl: comment.url } : {},
    ...pin ? { red: pin.kind === 'pinned' ? { kind: 'pinned', argv: pin.red.argv } : pin } : {} } }
}
