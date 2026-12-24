import { isIntegrationIssue } from '../domain/hierarchy'
import type { Origin } from '../lib/git'
import { isLiveIssue, readAncestors, readBlockers, readChildren } from '../lib/hierarchy'
import type { HierarchyIssue } from '../lib/hierarchy'
import { fail, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'
import { readCollector } from './unit-state-pure'
import type { UnitBranch } from './unit-state-pure'

/** Resolves an issue's unit branch; a call that already resolved the scope's units answers from them. */
export type Resolver = (issue: number) => Promise<UnitBranch>

/** Where an issue lands: its holder's unit branch; held, at a branchless integration issue; or nowhere above it. */
export type Holder = { kind: 'holder'; issue: number; branch: string } | { kind: 'held'; issue: number } | { kind: 'none' }

/** The bases the current hierarchy allows a unit: a holder's branch alone, or with no holder the default branch and its blockers' branches. */
export type AllowedBases = { kind: 'held'; issue: number } | { kind: 'bases'; bases: string[]; holder: { issue: number; branch: string } | null }

/** A unit whose origin is judged: its issues and branch, where its reflog proves it was cut from, and the base branch its declaration names. */
export interface OriginCase {
  issues: number[]
  branch: string
  origin: Origin
  defaultBranch: string
  /** The branch the unit's declaration took its base from, undefined when it names none. */
  declared: string | undefined
  /** Whether the unit's PR into the default branch is judged, rather than a merge into a parent branch. */
  isPullRequest: boolean
  /** Resolves the unit branches the walk meets. */
  resolve: Resolver
}

/** What the hierarchy walk reads of a unit: its issues and branch, the default branch and the resolver. */
export type HierarchyCase = Pick<OriginCase, 'issues' | 'branch' | 'defaultBranch' | 'resolve'>

/**
 * Walks an issue's ancestor chain, nearest first, to its holder: the nearest ancestor with a unit branch. A branchless ancestor is skipped,
 * and so is one whose unit branch is the unit's own, as a group's declared parent is; the integration issue is never skipped.
 * @param port - The engine calls.
 * @param chain - The issue's complete ancestor chain, nearest first.
 * @param own - The unit's own branch, when it has one.
 * @param resolve - The caller's own resolver of each ancestor's unit branch.
 * @returns The holder, held at a branchless integration issue, none, or why an ancestor's unit branch is unknown.
 */
export async function walkToHolder(port: EnginePort, chain: HierarchyIssue[], own: string | undefined, resolve: Resolver): Promise<Result<Holder>> {
  const [ancestor, ...above] = chain
  if (!ancestor) return succeed({ kind: 'none' })
  // read site: hierarchy.walkToHolder
  const resolved = await resolve(ancestor.number)
  if (resolved.kind === 'unknown') return fail(resolved.reason)
  if (resolved.kind === 'found' && resolved.value.branch !== own) return succeed({ kind: 'holder', issue: ancestor.number, branch: resolved.value.branch })
  if (resolved.kind === 'absent' && isIntegrationIssue(ancestor)) return succeed({ kind: 'held', issue: ancestor.number })
  return walkToHolder(port, above, own, resolve)
}

/**
 * Words the hold a branchless integration issue puts on the issues under it.
 * @param integration - The integration issue.
 * @returns The hold.
 */
export const describeHeld = (integration: number): string => `held: integration issue #${integration} has no unit branch`

/**
 * Words the remedy that puts a re-parented unit's issues back under the issue whose unit branch it was cut from, as spawn names it.
 * @param subject - The unit's issues, as `#a, #b`.
 * @param where - The branch it was cut from, null when unproven.
 * @param defaultBranch - The default branch, which no issue owns.
 * @returns `move #a back under #h`, or null when the branch's name tells no issue.
 */
const describeMoveBack = (subject: string, where: string | null, defaultBranch: string): string | null => {
  // why: spawn names a unit branch `<type>/<n>-<slug>` or `<n>-<slug>`, so only such a name tells which issue it was cut under.
  const owner = where && where !== defaultBranch ? where.match(/^(?:[a-z]+\/)?(\d+)-/)?.[1] : undefined
  return owner ? `move ${subject} back under #${owner}` : null
}

/**
 * Words the unsettled descendants of a holder.
 * @param unsettled - The descendants.
 * @returns `#a (working), #b (no unit)`.
 */
export const describeUnsettled = (unsettled: readonly { issue: number; state: string }[]): string => unsettled.map(each => `#${each.issue} (${each.state})`).join(', ')

/**
 * Judges whether a unit's origin is one the current hierarchy still allows, so a unit re-parented since its cut is never merged into the
 * wrong branch: with a holder, exactly the holder's branch; with none, the default branch or a blocker's unit branch or collector. A PR
 * into the default branch is refused only when the hierarchy now gives the unit a holder. Every refusal names a remedy.
 * @param port - The engine calls.
 * @param unit - The unit, its origin and its declared base branch.
 * @returns The refusal, null when the origin is allowed, or the read that failed.
 */
export async function judgeOrigin(port: EnginePort, unit: OriginCase): Promise<Result<string | null>> {
  const subject = `#${unit.issues.join(', #')}`
  const where = unit.origin.kind === 'branch' ? unit.origin.branch : unit.origin.kind === 'default' ? unit.defaultBranch : null
  const reflog = `\`git reflog show ${unit.branch} | tail -1\``
  const allowed = await readAllowedBases(port, unit)
  if (!allowed.isOk) return allowed
  if (allowed.value.kind === 'held') {
    return succeed(`${subject} is ${describeHeld(allowed.value.issue)}; create #${allowed.value.issue}'s integration branch, then bring the work onto it`)
  }
  const { bases, holder } = allowed.value
  const target = bases.join(' or ')
  if (unit.isPullRequest) {
    // why: a unit already cut from its holder's branch needs only its base retaken from that branch, which re-declaring does once no PR targets elsewhere.
    if (holder && where === holder.branch) {
      return succeed(`${subject}'s unit was cut from ${where}, the branch the hierarchy gives, but its base was taken from ${unit.defaultBranch}; `
        + `point its open PR, if any, at ${where} and call declare_flow again with the same flow and issues, so the unit's base is taken from ${where}`)
    }
    return succeed(holder ? `${subject}'s unit was cut from ${where ?? 'a base its reflog does not prove'}, but the hierarchy now gives ${holder.branch}; `
      + `${describeMoveBack(subject, where, unit.defaultBranch) ?? `take ${subject} out from under #${holder.issue}`}, or bring the work onto ${holder.branch}` : null)
  }
  if (!where) {
    return succeed(`${subject}'s unit has an unproven origin: the oldest entry of ${unit.branch}'s reflog (${reflog}) names no branch that exists, so where it may be merged is unknown; `
      + describeRecreate(bases))
  }
  if (!bases.includes(where)) {
    const back = describeMoveBack(subject, where, unit.defaultBranch)
    return succeed(`${subject}'s unit was cut from ${where}, but the hierarchy now gives ${target}; ${back ? `${back}, or ` : ''}bring the work onto ${target}`)
  }
  if (unit.declared && unit.declared !== where) {
    // why: work brought onto a declared base the hierarchy no longer allows is refused in turn, so only a fresh declaration ends the refusal.
    return succeed(`${subject}'s declaration says its unit was cut from ${unit.declared}, but its reflog (${reflog}) says ${where}; ${describeRecreate(bases)}`)
  }
  return succeed(null)
}

/**
 * Words the remedy for a unit whose origin is unproven, naming the bases the current hierarchy allows it.
 * @param port - The engine calls.
 * @param unit - The unit.
 * @returns The remedy; when the bases cannot be read, one that names the branch the hierarchy gives without naming it.
 */
export async function describeUnprovenRemedy(port: EnginePort, unit: OriginCase): Promise<string> {
  const allowed = await readAllowedBases(port, unit)
  return allowed.isOk && allowed.value.kind === 'bases' ? describeRecreate(allowed.value.bases)
    : 'recreate the branch from the branch the hierarchy gives it, with an explicit start point, bring the work onto it and declare the flow there'
}

/**
 * Words how to recreate a branch from an allowed base, with the explicit start point a plain `git switch -c` leaves out.
 * @param bases - The allowed bases.
 * @returns The remedy.
 */
const describeRecreate = (bases: string[]): string =>
  `recreate the branch from ${bases.join(' or ')} with an explicit start point (\`git switch -c <new branch> ${bases[0] ?? ''}\`), bring the work onto it and declare the flow there`

/**
 * Reads the bases the current hierarchy allows a unit, one set that each of its issues must agree on.
 * @param port - The engine calls.
 * @param unit - The unit: its issues, its branch, skipped as a group's declared parent's, the default branch and the resolver.
 * @returns The allowed bases, held, or the read that failed or the issues' disagreement.
 */
export async function readAllowedBases(port: EnginePort, unit: HierarchyCase): Promise<Result<AllowedBases>> {
  const { issues, branch: own, defaultBranch, resolve } = unit
  const chains = await readAncestors(port.processes, issues)
  if (!chains.isOk) return chains
  const sets: { issue: number; allowed: AllowedBases }[] = []
  for (const issue of issues) {
    const chain = chains.value.get(issue) ?? []
    const holder = await walkToHolder(port, chain, own, resolve)
    if (!holder.isOk) return holder
    if (holder.value.kind === 'held') return succeed({ kind: 'held', issue: holder.value.issue })
    if (holder.value.kind === 'holder') {
      sets.push({ issue, allowed: { kind: 'bases', bases: [holder.value.branch], holder: { issue: holder.value.issue, branch: holder.value.branch } } })
      continue
    }
    const blockers = await readBlockers(port.processes, issue)
    if (!blockers.isOk) return blockers
    const ancestors = new Set(chain.map(ancestor => ancestor.number))
    const bases = new Set([defaultBranch])
    for (const blocker of blockers.value.filter(each => !ancestors.has(each.number))) {
      const found = await readBlockerBases(port, blocker.number, unit)
      if (!found.isOk) return found
      for (const base of found.value) bases.add(base)
    }
    sets.push({ issue, allowed: { kind: 'bases', bases: [...bases].sort(), holder: null } })
  }
  const named = sets.map(({ issue, allowed }) => ({ issue, text: allowed.kind === 'bases' ? allowed.bases.join(' or ') : '' }))
  const distinct = [...new Set(named.map(each => each.text))]
  if (distinct.length > 1) return fail(`the issues of the unit disagree on where it may land: ${named.map(each => `#${each.issue} gives ${each.text}`).join('; ')}`)
  return succeed(sets[0]?.allowed ?? { kind: 'bases', bases: [defaultBranch], holder: null })
}

/**
 * Reads the bases a blocker in any state gives a unit with no holder: its unit branch and the branch that collected it; for a branchless
 * container, its holder's branch.
 * @param port - The engine calls.
 * @param blocker - The blocker.
 * @param unit - The unit: its branch, the default branch and the resolver.
 * @returns The bases, or the read that failed.
 */
async function readBlockerBases(port: EnginePort, blocker: number, unit: HierarchyCase): Promise<Result<string[]>> {
  const { branch: own, defaultBranch, resolve } = unit
  // read site: hierarchy.readBlockerBases
  const resolved = await resolve(blocker)
  if (resolved.kind === 'unknown') return fail(resolved.reason)
  if (resolved.kind === 'found') {
    const collector = await readCollector(port, resolved.value.branch, defaultBranch, `refs/heads/${defaultBranch}`)
    if (collector && !collector.isReady) return fail(collector.reason)
    return succeed([resolved.value.branch, ...collector?.isReady ? [collector.parent] : []])
  }
  const children = await readChildren(port.processes, [blocker])
  if (!children.isOk) return children
  if (!(children.value.get(blocker) ?? []).some(isLiveIssue)) return succeed([])
  const chains = await readAncestors(port.processes, [blocker])
  if (!chains.isOk) return chains
  const holder = await walkToHolder(port, chains.value.get(blocker) ?? [], own, resolve)
  if (!holder.isOk) return holder
  return succeed(holder.value.kind === 'holder' ? [holder.value.branch] : [])
}
