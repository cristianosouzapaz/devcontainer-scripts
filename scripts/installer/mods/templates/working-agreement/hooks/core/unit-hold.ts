import { readLocalBranchTips } from '../lib/git'
import { succeed } from '../lib/result'
import { describeLanded, readLanding } from './decision-branch'
import type { EnginePort } from './engine-port'
import { readMirrors } from './session-records'
import { readUnitState, resolveUnitBranch } from './unit-state'
import { readDefaultBase } from './unit-state-pure'

/**
 * Ends a failed read's refusal with what clears it: a retry, unless the reason already names deleting a branch no read can ever settle.
 * @param reason - Why the read failed.
 * @returns The reason with its remedy.
 */
const withRetry = (reason: string): string => reason.includes('git branch -D') ? `${reason}.` : `${reason}. Retry once it reads.`

/**
 * Finds the first issue another unit holds by its branch, whatever its sessions do: an issue's unit branch, declared or spawned, holds it
 * until that unit is integrated or its branch is gone. A declaration on the default branch holds nothing and is never held, a declaration
 * on a landed decision branch is refused, a branch named for the issue holds it as a declared one does, and a Follow-up declares on its
 * holder's unit, which its own guard judges.
 * @param port - The engine calls.
 * @param issues - The issues to declare.
 * @param own - The branch they are declared on.
 * @param flow - The flow declared.
 * @returns The refusal naming the holding branch or the landing branch, or naming the read that failed; null when no other branch holds any of them.
 */
export async function findBranchHold(port: EnginePort, issues: number[], own: string, flow: string): Promise<string | null> {
  if (flow === 'follow-up') return null
  const base = await readDefaultBase(port)
  if (!base.isOk) return `Cannot tell whether another branch holds ${issues.map(issue => `#${issue}`).join(', ')}: ${base.error}. Retry once it reads.`
  if (own === base.value.name) return null
  const tip = (await readLocalBranchTips(port.processes))?.get(own)
  const landing = tip ? await readLanding(port, { branch: own, issues }, tip) : succeed(null)
  if (!landing.isOk) return `Cannot tell whether ${own} is a landed decision branch: ${withRetry(landing.error)}`
  if (landing.value) return `${describeLanded(issues, landing.value)}.`
  const mirrors = await readMirrors(port)
  for (const issue of issues) {
    const resolved = await resolveUnitBranch(port, issue)
    if (resolved.kind === 'unknown') return `Cannot tell whether another branch holds #${issue}: ${withRetry(resolved.reason)}`
    if (resolved.kind !== 'found' || resolved.value.branch === own) continue
    const state = await readUnitState(port, issue, base.value, mirrors, resolved)
    if (state.isOk && state.value === 'integrated') continue
    return `#${issue} is held by its unit on ${resolved.value.branch}: continue it in its worktree, or integrate it.`
  }
  return null
}
