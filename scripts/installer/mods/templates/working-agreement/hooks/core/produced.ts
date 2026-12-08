import { findFlow } from '../domain/flow-definitions'
import { describePending, releaseHint } from '../domain/pending'
import { mergeCreated } from '../domain/records'
import type { CreatedIssue, ProducingClaim, Unit } from '../domain/records'
import type { ProducingKind } from '../domain/step-guards'
import { readCreatedIssues, readIssueWriteId } from '../lib/github'
import { fail, formatError, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { declareFlow } from './declaration'
import type { EnginePort } from './engine-port'
import { logEvent } from './flow-log'
import { readUnit, replaceUnitEntry, updateUnits } from './branch-units'
import { readSession, updateSession } from './session-records'
import { sessionMemory, withRecordLock } from './session-memory'

/** What binding a produced issue answered: the declaration's reply, or why the issue stays created and unbound. */
export type BindOutcome = { kind: 'bound'; reply: string } | { kind: 'unbound'; reason: string } | { kind: 'done' }



/**
 * Tells whether a claim's create still runs in this load, which only its own call may then settle.
 * @param claim - The claim.
 * @returns Whether its call is in flight.
 */
const isClaimInFlight = (claim: ProducingClaim): boolean => sessionMemory.claimCalls.has(claim.call)

/**
 * Refuses a producing create while the unit holds a claim or has produced its issue.
 * @param unit - The unit's record.
 * @param kind - The create's kind.
 * @returns The refusal, or undefined when the create may claim.
 */
function refuseSecondCreate(unit: Unit, kind: string): string | undefined {
  const produced = (unit.created ?? []).find(entry => entry.isProduced && entry.number !== undefined)
  const second = `a second ${kind} is a new unit in a fresh session`
  if (produced) return `this session produced #${produced.number ?? 0}; ${second}`
  const claim = unit.claim
  if (!claim) return undefined
  if (claim.number !== undefined) return `this session produced #${claim.number}; ${second}`
  if (isClaimInFlight(claim)) return `this session is creating its ${claim.kind} (write id ${claim.writeId}); ${second}`
  return `${describePending(claim.flow, claim, false)}; until then ${second}`
}

/**
 * Takes the claim a producing create writes under, persisted before the create is sent; a unit that holds one or produced its issue refuses.
 * @param port - The engine calls.
 * @param producing - What the create produces.
 * @param call - The call that owns the claim.
 * @returns The claim, or the refusal.
 */
export function takeClaim(port: EnginePort, producing: ProducingKind, call: string): Promise<Result<ProducingClaim>> {
  return withRecordLock(async () => {
    const claim: ProducingClaim = { flow: producing.flow, step: producing.step, kind: producing.kind, writeId: crypto.randomUUID(), call, at: await port.now() }
    const outcome: { refusal?: string } = {}
    // why: a call reads the session as its dispatch began, so the refusal is judged inside the compare-and-set, which a concurrent claim makes re-read.
    await updateSession(port, async current => {
      if (!current.unit) {
        outcome.refusal = 'no unit is declared, so no issue can be produced for it'
        return null
      }
      const unit = await readUnit(port, current.unit)
      outcome.refusal = refuseSecondCreate(unit, producing.kind)
      return outcome.refusal ? null : replaceUnitEntry(current, current.unit, { ...unit, claim, identity: current.unit })
    })
    if (outcome.refusal) return fail(outcome.refusal)
    sessionMemory.claimCalls.add(call)
    return succeed(claim)
  })
}

/**
 * Changes the unit's claim when it is still the one given, by its write id.
 * @param port - The engine calls.
 * @param writeId - The claim's write id.
 * @param change - The new claim, or undefined to drop it, and the created issues to add.
 * @returns Once written.
 */
function changeClaim(port: EnginePort, writeId: string, change: (claim: ProducingClaim) => { claim?: ProducingClaim; created?: CreatedIssue[] }): Promise<void> {
  return withRecordLock(async () => {
    const session = await readSession(port)
    await updateUnits(port, session, unit => {
      if (unit.claim?.writeId !== writeId) return unit
      const changed = change(unit.claim)
      const { claim, ...rest } = unit
      return { ...rest, ...changed.claim ? { claim: changed.claim } : {}, ...changed.created ? { created: mergeCreated(unit.created ?? [], changed.created) } : {} }
    })
  })
}

/**
 * Records the issue a claim's create made, by its number.
 * @param port - The engine calls.
 * @param writeId - The claim's write id.
 * @param number - The created issue.
 * @returns Once written.
 */
export const recordClaimNumber = (port: EnginePort, writeId: string, number: number): Promise<void> =>
  changeClaim(port, writeId, claim => ({ claim: { ...claim, number }, created: [{ writeId, number, isProduced: true }] }))

/**
 * Releases a claim whose create was refused before gh ran: nothing was sent, so the unit may create again at once.
 * @param port - The engine calls.
 * @param writeId - The claim's write id.
 * @returns Once written.
 */
export const releaseUnsent = (port: EnginePort, writeId: string): Promise<void> => changeClaim(port, writeId, () => ({}))

/**
 * Keeps a claim whose create may have landed, with the issues page a reader checks it on.
 * @param port - The engine calls.
 * @param writeId - The claim's write id.
 * @param page - The issues page.
 * @returns Once written.
 */
export const markUncertain = (port: EnginePort, writeId: string, page: string): Promise<void> => changeClaim(port, writeId, claim => ({ claim: { ...claim, page } }))

/**
 * Changes the issues this session created: its unit's, or the session's own staging while no unit is declared, which the declaration
 * carries into the unit it declares.
 * @param port - The engine calls.
 * @param change - Builds the new list from the current one.
 * @returns Once written.
 */
function changeCreated(port: EnginePort, change: (created: CreatedIssue[]) => CreatedIssue[]): Promise<void> {
  return withRecordLock(async () => {
    const session = await readSession(port)
    if (session.unit) return updateUnits(port, session, unit => ({ ...unit, created: change(unit.created ?? []) }))
    await updateSession(port, current => current.unit ? null : { ...current, created: change(current.created ?? []) })
  })
}

/**
 * Stages a non-producing create's write id before the create is sent, so an issue that lands after a stop or a timeout is still known
 * as this session's when it turns up.
 * @param port - The engine calls.
 * @param writeId - The write id its body carries.
 * @returns Once written.
 */
export const stageCreated = (port: EnginePort, writeId: string): Promise<void> => changeCreated(port, created => mergeCreated(created, [{ writeId }]))

/**
 * Drops a staged write id whose create was refused before gh ran, so nothing carries it.
 * @param port - The engine calls.
 * @param writeId - The write id.
 * @returns Once written.
 */
export const unstageCreated = (port: EnginePort, writeId: string): Promise<void> =>
  changeCreated(port, created => created.filter(entry => entry.writeId !== writeId || entry.number !== undefined))

/**
 * Records an issue this session created through issue_create, by its write id, so a label set on it later never stands for a step's skill.
 * @param port - The engine calls.
 * @param writeId - The write id its body carries.
 * @param number - The issue.
 * @returns Once written.
 */
export const recordCreated = (port: EnginePort, writeId: string, number: number): Promise<void> => changeCreated(port, created => mergeCreated(created, [{ writeId, number }]))

/**
 * Recovers, before an edit is judged, whether the edited issue is one this unit created whose create never returned its number: its body
 * carries one of the unit's write ids still without a number.
 * @param port - The engine calls.
 * @param number - The edited issue.
 * @returns Once recorded, or at once when the unit waits on no such write id or already knows the issue.
 * @throws When the issue's body cannot be read, so the edit is never judged as another's issue.
 */
export async function recoverEdited(port: EnginePort, number: number): Promise<void> {
  const session = await readSession(port)
  if (!session.unit) return
  const created = (await readUnit(port, session.unit)).created ?? []
  const unknown = created.filter(entry => entry.number === undefined).map(entry => entry.writeId)
  if (!unknown.length || created.some(entry => entry.number === number)) return
  const read = await readIssueWriteId(port.processes, number)
  if (!read.isOk) throw new Error(read.error)
  if (read.value && unknown.includes(read.value)) await recordCreated(port, read.value, number)
}

/**
 * Binds a claimed issue to the unit by declaring it, as declare_flow does, once its claim still names it and no issue is bound yet.
 * @param port - The engine calls.
 * @param writeId - The claim's write id.
 * @param number - The issue its create made.
 * @returns The declaration's reply, why the issue stays unbound, or done when the session already declares it.
 */
export function bindClaim(port: EnginePort, writeId: string, number: number): Promise<BindOutcome> {
  return withRecordLock(async (): Promise<BindOutcome> => {
    const session = await readSession(port)
    if (session.issues.includes(number)) return { kind: 'done' }
    const claim = session.unit ? (await readUnit(port, session.unit)).claim : undefined
    if (session.issues.length || claim?.writeId !== writeId || claim.number !== number) return { kind: 'unbound', reason: 'the session no longer waits on it' }
    const declared = await declareFlow(port, claim.flow, [number], 'agent').catch((error: unknown) => fail(formatError(error)))
    return declared.isOk ? { kind: 'bound', reply: declared.value.reply } : { kind: 'unbound', reason: declared.error }
  })
}

/**
 * Settles an uncertain claim at a prompt: a readback that finds exactly one issue carrying the claim's write id records it and binds it;
 * anything else leaves the claim as it is. A claim whose create still runs in this load is its own call's, so it is never touched.
 * @param port - The engine calls.
 * @returns Whether the declaration changed.
 */
export async function recoverClaim(port: EnginePort): Promise<boolean> {
  const session = await readSession(port)
  if (!session.unit || session.issues.length || findFlow(session.flow)?.issue !== 'produced') return false
  const claim = (await readUnit(port, session.unit)).claim
  if (!claim || claim.number !== undefined || isClaimInFlight(claim)) return false
  const rows = await readCreatedIssues(port.processes)
  // why: the readback only proves a create; none found never disproves one, since a newer page or a late landing may hold it.
  const found = rows.isOk ? rows.value.filter(row => row.writeId === claim.writeId) : []
  const number = found.length === 1 ? Number(/\/issues\/(\d+)$/.exec(found[0]?.url ?? '')?.[1]) : 0
  if (!number) return false
  await recordClaimNumber(port, claim.writeId, number)
  return (await bindClaim(port, claim.writeId, number)).kind === 'bound'
}

/**
 * Releases the unit's uncertain claim on the user's word that nothing was created, keeping its write id as this session's, and logs why.
 * @param port - The engine calls.
 * @param reason - Why the user released it.
 * @returns The reply, or the refusal.
 */
export function releaseClaim(port: EnginePort, reason: string): Promise<Result<string>> {
  return withRecordLock(async () => {
    if (!reason.trim()) return fail(`A release needs a reason: ${releaseHint}.`)
    const session = await readSession(port)
    const claim = session.unit ? (await readUnit(port, session.unit)).claim : undefined
    if (!claim) return fail('This session holds no claim to release.')
    if (claim.number !== undefined) return fail(`The claim's create made #${claim.number}: declare it with declare_flow ${claim.flow} issues [${claim.number}] instead.`)
    if (isClaimInFlight(claim)) return fail(`The claim's ${claim.kind} create is still running: wait for it to end.`)
    await updateUnits(port, session, unit => {
      const { claim: released, ...rest } = unit
      return released ? { ...rest, created: mergeCreated(unit.created ?? [], [{ writeId: released.writeId }]) } : unit
    })
    logEvent(port, session, 'claim-released', { writeId: claim.writeId, reason })
    return succeed(`Released the ${claim.kind} claim (write id ${claim.writeId}): ${reason}. A producing create may run again; an issue that turns up carrying that id still counts as this session's.`)
  })
}

/**
 * Words the binding a producing create's call appends to its result.
 * @param flow - The declared flow's id.
 * @param number - The created issue.
 * @param outcome - What binding answered.
 * @returns The text, after a separator.
 */
export function describeBinding(flow: string, number: number, outcome: BindOutcome): string {
  if (outcome.kind === 'bound') return `\n${outcome.reply}`
  if (outcome.kind === 'done') return ''
  return `\n#${number} created, not bound (${outcome.reason}): call declare_flow ${flow} issues [${number}]`
}

/**
 * Releases the call's hold on its claim once the call ends, whatever it answered.
 * @param claim - The claim the call took.
 */
export function endClaimCall(claim: ProducingClaim): void {
  sessionMemory.claimCalls.delete(claim.call)
}

