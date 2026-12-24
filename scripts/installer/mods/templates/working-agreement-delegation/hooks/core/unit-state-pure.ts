import { findParentBranch, isMovedSinceCut, judgeAncestry, readDefaultRef, readReflog } from '../lib/git'
import { matchJudgement } from '../lib/read'
import type { ReadFailure } from '../lib/read'
import { fail, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'
import { readGit } from './repository-pure'
import { describeReadFailure } from '../domain/read-direction'
import type { UnitBranch } from '../../types'
export type { UnitBranch } from '../../types'

/** Where an issue's unit is: no branch yet, a branch being worked, finished and awaiting its Integrate or PR, or merged into its parent. */
export type UnitState = 'none' | 'working' | 'finished' | 'integrated'

/** Facts a caller already read, so the resolver does not read them again: the local branch tips. */
export interface ResolveOptions {
  tips?: Map<string, string>
}

/** Where a new unit branch starts, with the branch it is cut from, or what it waits for. */
export type Base = { isReady: true; ref: string; parent: string } | { isReady: false; reason: string }

/** The repository's default branch, by name and by the ref it resolves through. */
export interface DefaultBase { name: string; ref: string }

/** A Conventional Commit title prefix, its type captured. */
const conventionalPrefix = /^([a-z]+)(\([^)]*\))?!?:\s*/i

/**
 * Words a name ambiguity: the matching branches and the remedy, after what the resolver found naming none of them.
 * @param issue - The issue number.
 * @param matches - The branches named for it.
 * @param unnamedBy - What names none of them, such as `no declaration`.
 * @returns The reason.
 */
export function describeNameAmbiguity(issue: number, matches: string[], unnamedBy: string): string {
  return `#${issue}'s unit branch is ambiguous: ${unnamedBy} names it, and ${matches.join(', ')} all match */${issue}-*; rename or delete all but one`
}

/**
 * Turns a resolved unit branch into the result its callers judge a base from.
 * @param resolved - The resolved branch.
 * @returns The branch, undefined when the issue has none, or why it is unknown.
 */
export function toBranchResult(resolved: UnitBranch): Result<string> | undefined {
  if (resolved.kind === 'absent') return undefined
  return resolved.kind === 'found' ? succeed(resolved.value.branch) : fail(resolved.reason)
}

/**
 * Tells whether a branch is named for an issue: the part after its last `/` (its whole name when it has none) starts with `<n>-`.
 * @param issue - The issue number.
 * @param branch - The branch name.
 * @returns Whether it is.
 */
export function isNamedFor(issue: number, branch: string): boolean {
  return branch.slice(branch.lastIndexOf('/') + 1).startsWith(`${issue}-`)
}

/**
 * Words an unresolved unit branch from the read that failed.
 * @param failure - The failed read.
 * @returns The unknown outcome.
 */
export function unresolved(failure: ReadFailure): { kind: 'unknown'; reason: string } {
  return { kind: 'unknown', reason: describeReadFailure(failure) }
}

/**
 * Reads the repository's default branch by name and by the ref it resolves through.
 * @param port - The engine calls.
 * @returns The default branch, or why the repository state or its ref is unreadable.
 */
export async function readDefaultBase(port: EnginePort): Promise<Result<DefaultBase>> {
  const read = await readGit(port)
  // read site: unit-state.readDefaultBase
  if (read.kind === 'unreadable') return fail(describeReadFailure(read.failure))
  if (read.kind === 'absent') return fail('the repository state is unreadable')
  const git = read.value
  const ref = await readDefaultRef(port.processes, git.base)
  if (ref.kind === 'unreadable') return fail(describeReadFailure(ref.failure))
  return succeed({ name: git.base, ref: ref.kind === 'found' ? ref.value : `refs/heads/${git.base}` })
}

/**
 * Finds the branch that already holds an integrated dependency's work, where its dependents start instead of from the dependency's own branch.
 * @param port - The engine calls.
 * @param branch - The dependency's unit branch.
 * @param defaultBranch - The default branch's name.
 * @param defaultRef - The default branch's ref.
 * @returns The branch the dependency was cut from, when it contains the dependency's tip, else null; not ready, with the reason, when its reflog
 * or that branch cannot be read.
 */
export async function readCollector(port: EnginePort, branch: string, defaultBranch: string, defaultRef: string): Promise<Base | null> {
  const unreadable = (reason: string): Base => ({ isReady: false, reason })
  // why: one reflog read answers both whether the branch moved and where it was cut from.
  const reflog = await readReflog(port.processes, branch)
  if (!reflog.isOk) return unreadable(reflog.error)
  if (!isMovedSinceCut(reflog.value)) return null
  const found = await findParentBranch(port.processes, reflog.value, branch, defaultBranch)
  if (!found.isOk) return unreadable(found.error)
  const parent = found.value
  const ref = parent ? `refs/heads/${parent}` : defaultRef
  // read site: unit-state.readCollector
  return matchJudgement<Base | null>(await judgeAncestry(port.processes, `refs/heads/${branch}`, ref), {
    yes: () => ({ isReady: true, ref, parent: parent ?? defaultBranch }), no: () => null,
    unreadable: failure => ({ isReady: false, reason: describeReadFailure(failure) }) })
}

/**
 * Names the unit branch spawn cuts for an issue: `<type>/<n>-<slug>`, typed by the title's Conventional Commit prefix, `<n>-<slug>` without one.
 * @param issue - The issue number.
 * @param title - The issue title.
 * @returns The branch name.
 */
export function nameUnitBranch(issue: number, title: string): string {
  const type = title.match(conventionalPrefix)?.[1]?.toLowerCase()
  return `${type ? `${type}/` : ''}${issue}-${slugify(title)}`
}

/**
 * Turns an issue title into a branch slug, without its Conventional Commit prefix.
 * @param title - The issue title.
 * @returns Lowercase words joined by hyphens, at most 40 characters.
 */
function slugify(title: string): string {
  const words = title.replace(conventionalPrefix, '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
  const slug = words.reduce((kept, word) => !kept ? word : `${kept}-${word}`.length <= 40 ? `${kept}-${word}` : kept, '')
  return slug.slice(0, 40) || 'unit'
}
