import { describeReadFailure } from '../domain/read-direction'
import type { Identity } from '../domain/records'
import type { Position } from '../domain/step-states'
import { judgeAncestry, readExactRef, readGitOutput } from '../lib/git'
import { fail, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { readUnit } from './branch-units'
import type { EnginePort } from './engine-port'
import { deleteRemedy, judgeProseChange } from './decision-branch-pure'

/** The delivery steps a landed decision branch has run none of. */
const deliverySteps = ['verify', 'commit', 'pr', 'integrate']

/**
 * Names the first user step (Triage, Spec, Tickets, Map) at or before a unit's current step that is neither done nor skipped.
 * @param position - Where the unit stands.
 * @returns The step's label, or null when every such step is done or skipped.
 */
export function findOpenUserStep(position: Position): string | null {
  const index = position.states.findIndex(state => state.state === 'current')
  const current = index < 0 ? position.states.length - 1 : index
  return position.states.slice(0, current + 1).find(state => state.step.isHuman && state.state !== 'done' && state.state !== 'skipped')?.step.label ?? null
}

/**
 * Tells whether a declared unit's branch is a landed decision branch, derived from git with no record: at least one commit ahead of its
 * recorded base, only decision prose since it, its tip held by its recorded base branch, and none of its delivery steps run.
 * @param port - The engine calls.
 * @param identity - The unit's branch and issues.
 * @param tip - The branch's tip.
 * @returns The landing branch when it is landed, null when not (a unit with no recorded base branch never is), or the read that failed.
 */
export async function readLanding(port: EnginePort, identity: Identity, tip: string): Promise<Result<string | null>> {
  const unit = await settle(readUnit(port, identity))
  if (!unit.isOk) return fail(`${identity.branch}'s unit cannot be read (${unit.error})`)
  const { base, baseBranch, verifyRuns, skips } = unit.value
  if (!base || !baseBranch) return succeed(null)
  // why: ponytail: a delivery step counts as run once Verify ran or any delivery step was skipped; a step-state read replaces it if a flow ever delivers without Verify.
  if (verifyRuns.length || skips?.some(skip => deliverySteps.includes(skip.step))) return succeed(null)
  const ahead = await readGitOutput(port.processes, ['rev-list', '--count', `${base}..${tip}`])
  if (ahead === null) return fail(`the commits of ${identity.branch} since ${base} cannot be read (check git rev-list --count ${base}..${tip})`)
  if (ahead === '0') return succeed(null)
  const prose = await judgeProseChange(port, { branch: identity.branch, base, tip, landing: baseBranch })
  if (!prose.isOk || prose.value !== null) return prose.isOk ? succeed(null) : prose
  const held = await judgeHeld(port, identity.branch, tip, baseBranch)
  return held.isOk ? succeed(held.value ? baseBranch : null) : held
}

/**
 * Tells whether a declared unit's work is integrated, derived from git with no record: at least one commit ahead of its recorded base and
 * its tip held by its recorded base branch, whatever the change.
 * @param port - The engine calls.
 * @param identity - The unit's branch and issues.
 * @param tip - The branch's tip.
 * @returns Whether it is integrated (a unit with no recorded base branch, or whose base branch is gone, never is), or the read that failed.
 */
export async function readIntegrated(port: EnginePort, identity: Identity, tip: string): Promise<Result<boolean>> {
  const unit = await settle(readUnit(port, identity))
  if (!unit.isOk) return fail(`${identity.branch}'s unit cannot be read (${unit.error})`)
  const { baseBranch } = unit.value
  if (!baseBranch) return succeed(false)
  const ahead = await readAhead(port, identity, tip)
  if (!ahead.isOk || !ahead.value) return ahead.isOk ? succeed(false) : ahead
  // why: a code unit whose base branch is gone can still be the issue's live unit, so it stays held, never refused with a remedy that deletes its own branch.
  const landing = await readExactRef(port.processes, `refs/heads/${baseBranch}`)
  if (landing.kind === 'unreadable') return fail(describeReadFailure(landing.failure))
  return landing.kind === 'absent' ? succeed(false) : judgeHeld(port, identity.branch, tip, baseBranch)
}

/**
 * Tells whether a declared unit's branch has any commit ahead of its recorded base.
 * @param port - The engine calls.
 * @param identity - The unit's branch and issues.
 * @param tip - The branch's tip.
 * @returns Whether it has, null for a unit with no recorded base, or the read that failed.
 */
export async function readAhead(port: EnginePort, identity: Identity, tip: string): Promise<Result<boolean | null>> {
  const unit = await settle(readUnit(port, identity))
  if (!unit.isOk) return fail(`${identity.branch}'s unit cannot be read (${unit.error})`)
  const { base } = unit.value
  if (!base) return succeed(null)
  const ahead = await readGitOutput(port.processes, ['rev-list', '--count', `${base}..${tip}`])
  if (ahead === null) return fail(`the commits of ${identity.branch} since ${base} cannot be read (check git rev-list --count ${base}..${tip})`)
  return succeed(ahead !== '0')
}

/**
 * Judges whether a branch's tip is held by the branch its work lands in; a landing branch that no longer exists can never answer, so its
 * failure names deleting the branch.
 * @param port - The engine calls.
 * @param branch - The branch.
 * @param tip - Its tip.
 * @param landing - The branch its work lands in.
 * @returns Whether the landing branch holds the tip, or the read that failed.
 */
async function judgeHeld(port: EnginePort, branch: string, tip: string, landing: string): Promise<Result<boolean>> {
  const judged = await judgeAncestry(port.processes, tip, landing)
  if (judged.kind !== 'unreadable') return succeed(judged.kind === 'yes')
  if ((await readExactRef(port.processes, `refs/heads/${landing}`)).kind !== 'absent') return fail(describeReadFailure(judged.failure))
  return fail(`${landing}, the branch ${branch} lands in, no longer exists, so whether ${branch} landed can never be read; ${deleteRemedy(branch)}`)
}

/**
 * Words the refusal of a declaration or a write on a landed decision branch.
 * @param issues - The unit's issues.
 * @param landing - The branch its prose landed in.
 * @returns The refusal.
 */
export const describeLanded = (issues: number[], landing: string): string => {
  const names = issues.map(issue => `#${issue}`).join(', ')
  return `${names}'s decision prose is integrated into ${landing}; continue ${names} on a new branch from ${landing}`
}

/**
 * Words the refusal for a unit whose own branch is a landed decision branch, for the step line of a session that never declares there.
 * @param port - The engine calls.
 * @param identity - The unit's branch and issues.
 * @returns The refusal, or null when the branch is gone, not landed, or a read fails.
 */
export async function describeLandedUnit(port: EnginePort, identity: Identity): Promise<string | null> {
  const tip = await readGitOutput(port.processes, ['rev-parse', '--verify', '--quiet', `refs/heads/${identity.branch}`])
  const landing = tip ? await readLanding(port, identity, tip) : null
  return landing?.isOk && landing.value ? describeLanded(identity.issues, landing.value) : null
}
