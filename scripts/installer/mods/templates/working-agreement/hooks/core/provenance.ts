import { releaseHint } from '../domain/pending'
import { mergeCreated } from '../domain/records'
import type { CreatedIssue, ProducingClaim, Unit } from '../domain/records'
import { readIssueWriteId } from '../lib/github'
import { fail, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'

/** What a declaration of a produced flow carries over from the unit it attaches: the issues it created and the claim still open. */
export interface ProvenanceMatch { created: CreatedIssue[]; claim: ProducingClaim | undefined }

/**
 * Matches the issues a produced flow declares against the unit's provenance: an issue whose body carries the write id of an open claim or
 * a released one is recorded as this session's, and the claim it resolves is closed; an open claim with no number that no declared issue
 * resolves refuses the declaration, naming the marker it looks for.
 * @param port - The engine calls.
 * @param unit - The unit the declaration continues.
 * @param declared - The declared issues.
 * @returns The created issues and the claim left open, or the refusal.
 */
export async function matchProvenance(port: EnginePort, unit: Unit, declared: number[]): Promise<Result<ProvenanceMatch>> {
  const claim = unit.claim
  const numbered = new Set((unit.created ?? []).flatMap(entry => entry.number === undefined ? [] : [entry.number]))
  const unknown = [...(unit.created ?? []).filter(entry => entry.number === undefined).map(entry => entry.writeId), ...claim && claim.number === undefined ? [claim.writeId] : []]
  const matched: CreatedIssue[] = []
  for (const number of unknown.length ? declared.filter(issue => !numbered.has(issue)) : []) {
    const read = await readIssueWriteId(port.processes, number)
    if (!read.isOk) return fail(read.error)
    if (read.value && unknown.includes(read.value)) matched.push({ writeId: read.value, number, isProduced: true })
  }
  const resolves = !!claim && ((claim.number !== undefined && declared.includes(claim.number)) || matched.some(entry => entry.writeId === claim.writeId))
  if (claim && claim.number !== undefined && !resolves) return fail(describeOpenClaim(claim))
  if (claim && claim.number === undefined && !resolves) {
    return fail(`#${declared[0] ?? 0} does not carry this session's write id ${claim.writeId}: find the marked issue, or the user runs ${releaseHint}`)
  }
  const resolved: CreatedIssue[] = resolves && claim?.number !== undefined ? [{ writeId: claim.writeId, number: claim.number, isProduced: true }] : []
  return succeed({ created: mergeCreated(unit.created ?? [], [...matched, ...resolved]), claim: resolves ? undefined : claim })
}

/**
 * Words the refusal of a declaration that would leave the unit's open claim behind: its produced issue is declared first, or, for a create
 * that may have landed, found or released.
 * @param claim - The open claim.
 * @returns The refusal.
 */
export function describeOpenClaim(claim: ProducingClaim): string {
  if (claim.number !== undefined) return `This session produced #${claim.number}, not yet bound: call declare_flow ${claim.flow} issues [${claim.number}] first.`
  return `This session's ${claim.kind} create may have landed (write id ${claim.writeId}): declare the issue carrying that id with declare_flow ${claim.flow} issues [n], or the user runs ${releaseHint}, before another declaration.`
}
