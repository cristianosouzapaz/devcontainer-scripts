import type { Identity, Unit } from '../domain/records'
import { isUnitOnBase } from '../domain/step-states'
import type { SliceFailure, SliceRead, SliceReadName, UnitSlice } from '../domain/step-states'
import { describeReadFailure } from '../domain/read-direction'
import type { Judgement, ReadFailure } from '../lib/read'
import { isObjectMissing, judgeAncestry, listWorktrees, readDefaultRef, readExactRef, readForkPoint, readGitText, readMergeBase } from '../lib/git'
import type { GitState } from '../lib/git'
import type { Result } from '../lib/result'
import { succeed } from '../lib/result'
import { recordObservedEnd } from './child-end'
import { followChange } from './change-follow'
import type { EnginePort } from './engine-port'
import type { TreeSnapshot } from './call-reads'
import { readBranchUnits } from './branch-units'
import { readDeclaration } from './record-declarations'
import { sameIdentity } from '../domain/records'
import { readWorkingTree } from './repository'

/** A slice's bounds as git alone gives them, before any worktree read. */
interface SliceBounds {
  wholeBranch: boolean
  branchRef: string
  recorded: string | undefined
  anchor: string | null | undefined
  isRewritten: boolean
  entries: Awaited<ReturnType<typeof readBranchUnits>>
  end: string
  isFrozen: boolean
  ancestry: (base: string, of: string) => Promise<boolean | SliceFailure>
}

/**
 * Reads a unit's boundaries and content independently of the chat's checkout; every git read it makes either succeeds or fails the
 * whole slice, so no partly read slice is ever returned or cached.
 * @param port - The engine calls.
 * @param identity - The declared branch and issues.
 * @param unit - The merged unit entry.
 * @param git - The checkout's repository and default branch.
 * @param isCloseOut - Whether the slice always spans the live merge-base, with the unit's base branch or else the default branch, through tip.
 * @param pinned - A tip its caller already read for the branch, which the slice ends at instead of reading the branch again; a pinned read
 * caches no observed end, since its caller has not yet decided whether anything may change.
 * @param snapshot - The content tree its caller captured for a worktree, taken for that worktree instead of a capture of its own.
 * @returns The slice, null on the default branch or for a branch that does not exist, or the first read that failed, in read order.
 */
export async function readUnitSlice(port: EnginePort, identity: Identity, unit: Unit, git: GitState, isCloseOut?: boolean, pinned?: string, snapshot?: TreeSnapshot | null): Promise<SliceRead> {
  const bounds = await readSliceBounds(port, identity, unit, git, isCloseOut, pinned)
  if (bounds === null) return { isOk: true, value: null }
  if ('isOk' in bounds) return bounds
  const { wholeBranch, branchRef, recorded, anchor, isRewritten, entries, end, isFrozen, ancestry } = bounds
  // why: a base taken from a branch follows that branch's fork point; once neither copy of the branch is readable, the recorded base stands.
  const fork = !wholeBranch && unit.baseBranch ? await readForkPoint(port.processes, unit.baseBranch, end) : null
  if (fork && !fork.isOk) return failSlice('fork-point', { what: `the fork point of ${end} on ${unit.baseBranch}`, error: fork.error,
    check: `git rev-list --first-parent --parents refs/heads/${unit.baseBranch} --not ${end}` })
  const forkPoint = fork?.value ?? null
  // why: Below the recorded base lie commits the base branch already delivered from another branch, which are never the unit's.
  const isBelow = forkPoint && recorded && forkPoint !== recorded ? await ancestry(forkPoint, recorded) : false
  if (typeof isBelow !== 'boolean') return isBelow
  // why: A base branch fast-forwarded onto the unit puts its end on that branch's first-parent chain, so the fork point is the end itself: the branch already contains the whole slice, which the recorded base still bounds.
  const isContained = !!recorded && forkPoint === end
  const base = forkPoint && !isBelow && !isContained ? forkPoint : anchor ?? null
  const worktrees = await listWorktrees(port.processes)
  if (!worktrees.isOk) return failSlice('worktrees', { what: 'the worktree list', error: worktrees.error, check: 'git worktree list --porcelain' })
  // why: a worktree git lists as prunable has lost its directory, so it holds no checkout to read.
  const root = worktrees.value.find(worktree => worktree.branch === branchRef && !worktree.isPrunable)?.root
  const statusArgs = ['-C', root ?? '', 'status', '--porcelain=v2', '-z', '--untracked-files=all']
  const status = !isFrozen && root ? await readSliceGit('status', `the status of ${root}`, statusArgs, readGitText(port.processes, statusArgs)) : null
  if (status && !status.isOk) return status
  const treeArgs = ['rev-parse', `${end}^{tree}`]
  const tree = isFrozen || !root ? await readSliceGit('tree', `the tree of ${end}`, treeArgs, readGitText(port.processes, treeArgs))
    : await readSliceGit('tree', `the working tree of ${root}`, ['-C', root, 'status'], snapshot?.root === root ? Promise.resolve(succeed(snapshot.tree)) : readWorkingTree(port, root))
  if (!tree.isOk) return tree
  const countArgs = ['rev-list', '--count', base ? `${base}..${end}` : end]
  const count = await readSliceGit('count', `the commit count of ${countArgs[2]}`, countArgs, readGitText(port.processes, countArgs))
  if (!count.isOk) return count
  const baseTreeArgs = ['rev-parse', `${base}^{tree}`]
  const baseTree = base ? await readSliceGit('baseTree', `the tree of ${base}`, baseTreeArgs, readGitText(port.processes, baseTreeArgs)) : null
  if (baseTree && !baseTree.isOk) return baseTree
  const slice: UnitSlice = {
    base, end, tree: tree.value, baseTree: baseTree?.value ?? null, commits: Number(count.value),
    isClean: (status?.value ?? '') === '', isFrozen, isRewritten, isShared: entries.some(entry => !sameIdentity(entry.identity, identity)),
  }
  // why: A child's branch is often deleted right after its merge, so every reader caches the end it sees while it can, after the read and never holding up the judgement.
  if (pinned === undefined) void recordObservedEnd(port, identity, unit, git, slice, wholeBranch)
  return { isOk: true, value: slice }
}

/**
 * Tells whether a unit is frozen, from git alone: no worktree is read.
 * @param port - The engine calls.
 * @param identity - The declared branch and issues.
 * @param unit - The merged unit entry.
 * @param git - The checkout's repository and default branch.
 * @param pinned - The branch tip its caller already read.
 * @returns Whether it is frozen (a unit on the default branch or with no branch never is), or the first read that failed.
 */
export async function readUnitFrozen(port: EnginePort, identity: Identity, unit: Unit, git: GitState, pinned?: string): Promise<boolean | SliceFailure> {
  const bounds = await readSliceBounds(port, identity, unit, git, undefined, pinned)
  return bounds === null ? false : 'isOk' in bounds ? bounds : bounds.isFrozen
}

/**
 * Reads a slice's bounds from git alone, before any worktree read: its end, and whether a later unit froze it.
 * @param port - The engine calls.
 * @param identity - The declared branch and issues.
 * @param unit - The merged unit entry.
 * @param git - The checkout's repository and default branch.
 * @param isCloseOut - Whether the slice always spans the live merge-base.
 * @param pinned - A tip its caller already read for the branch.
 * @returns The bounds, null on the default branch or for a branch that does not exist, or the first read that failed, in read order.
 */
async function readSliceBounds(port: EnginePort, identity: Identity, unit: Unit, git: GitState, isCloseOut?: boolean, pinned?: string): Promise<SliceBounds | SliceFailure | null> {
  if (isUnitOnBase(identity, git)) return null
  const wholeBranch = isCloseOut ?? (await readDeclaration(port, identity))?.flow === 'close-out'
  const branchRef = `refs/heads/${identity.branch}`
  const read = pinned === undefined ? await readExactRef(port.processes, branchRef) : null
  if (read?.kind === 'unreadable') return failSlice('tip', { ...read.failure, what: `the tip of ${identity.branch}` })
  const tip = pinned ?? (read?.kind === 'found' ? read.value.object : null)
  if (!tip) return null
  const ancestry = async (base: string, of: string): Promise<boolean | SliceFailure> => judgeSliceAncestry(await judgeAncestry(port.processes, base, of), base, of)
  // why: the recorded base orders the branch's units and detects rewritten history, so it moves only on re-declaration, or follows a rewrite that kept its change.
  const followed = !wholeBranch && unit.base ? await followBase(port, unit.base, tip, ancestry) : null
  if (followed && typeof followed !== 'string' && 'isOk' in followed) return followed
  // why: a base git no longer holds bounds nothing, so the slice falls back on the merge-base, as a unit with no base does.
  const recorded = typeof followed === 'string' ? followed : followed?.kind === 'missing' ? undefined : unit.base
  const anchor = (wholeBranch ? undefined : recorded) ?? await readAnchor(port, unit.baseBranch ?? git.base, tip)
  if (anchor && typeof anchor !== 'string') return anchor
  const isRewritten = followed !== null && typeof followed !== 'string' && followed.kind !== 'in'
  const entries = await readBranchUnits(port, identity.branch)
  const later = await Promise.all((wholeBranch ? [] : entries).filter(entry => !sameIdentity(entry.identity, identity) && entry.base && (entry.base !== anchor || !unit.base))
    .map(async (entry): Promise<string | null | SliceFailure> => {
      if ((await readDeclaration(port, entry.identity))?.flow === 'close-out' || !anchor || !entry.base) return null
      const isLater = await ancestry(anchor, entry.base)
      return typeof isLater === 'boolean' ? isLater ? entry.base : null : isLater
    }))
  // why: the reads above run together, so the first failure is taken in read order, never the first to settle.
  const laterFailure = later.find(value => value !== null && typeof value !== 'string')
  if (laterFailure) return laterFailure
  const candidates = later.filter((value): value is string => typeof value === 'string')
  const end = await findNearestBase(candidates, tip, ancestry)
  if (typeof end !== 'string') return end
  return { wholeBranch, branchRef, recorded, anchor, isRewritten, entries, end, isFrozen: end !== tip || candidates.length > 0, ancestry }
}

/**
 * Follows a recorded base the tip no longer holds to the one commit above it that carries its change; a base git no longer holds, an
 * empty change and anything but exactly one carrier read as rewritten, so a follow never guesses.
 * @param port - The engine calls.
 * @param base - The recorded base.
 * @param tip - The branch tip.
 * @param ancestry - Judges whether one revision is in another's history.
 * @returns In when the tip holds the base, the carrier, rewritten, missing when git holds no such object, or the first read that failed.
 */
async function followBase(port: EnginePort, base: string, tip: string, ancestry: SliceBounds['ancestry']): Promise<{ kind: 'in' | 'rewritten' | 'missing' } | string | SliceFailure> {
  const isIn = await ancestry(base, tip)
  if (isIn === true) return { kind: 'in' }
  if (isIn !== false) return await isObjectMissing(port.processes, base) ? { kind: 'missing' } : isIn
  const found = await followChange(port, base, tip)
  if (found.kind === 'unreadable') return failSlice('follow', found.failure)
  return found.kind === 'found' ? found.value : { kind: 'rewritten' }
}

/**
 * Reads the merge-base a slice falls back on, against the base branch's remote copy, else its local one; with neither, there is none.
 * @param port - The engine calls.
 * @param baseBranch - The unit's base branch.
 * @param tip - The unit branch's tip.
 * @returns The merge-base, null when no copy exists or they share no history, or the failed read.
 */
async function readAnchor(port: EnginePort, baseBranch: string, tip: string): Promise<string | null | SliceFailure> {
  const ref = await readDefaultRef(port.processes, baseBranch)
  if (ref.kind === 'unreadable') return failSlice('merge-base', ref.failure)
  if (ref.kind === 'absent') return null
  const mergeBase = await readMergeBase(port.processes, ref.value, tip)
  return mergeBase.isOk ? mergeBase.value : failSlice('merge-base', { what: `the merge-base of ${ref.value} and ${tip}`, error: mergeBase.error, check: `git merge-base ${ref.value} ${tip}` })
}

/**
 * Settles one git read of a slice, naming it when it fails.
 * @param name - Which read of the slice it is.
 * @param what - What it reads.
 * @param args - The git arguments, which name the check.
 * @param pending - The read.
 * @returns The read's value, or the slice's failure.
 */
async function readSliceGit<T>(name: SliceReadName, what: string, args: string[], pending: Promise<Result<T>>): Promise<Exclude<Result<T>, { isOk: false }> | SliceFailure> {
  const read = await pending
  return read.isOk ? read : failSlice(name, { what, error: read.error, check: `git ${args.join(' ')}` })
}

/**
 * Finds the base that ends a slice: the nearest of the later units' bases, since timestamps never order units.
 * @param candidates - The bases of the later units on the branch.
 * @param tip - The branch tip, which ends the slice when no later unit does.
 * @param ancestry - Judges whether one revision is in another's history.
 * @returns The end, or the first ancestry that failed.
 */
async function findNearestBase(candidates: string[], tip: string, ancestry: (base: string, of: string) => Promise<boolean | SliceFailure>): Promise<string | SliceFailure> {
  const [first, ...rest] = candidates
  if (first === undefined) return tip
  return rest.reduce<Promise<string | SliceFailure>>(async (pending, candidate) => {
    const closest = await pending
    if (typeof closest !== 'string') return closest
    const isNearer = await ancestry(candidate, closest)
    return typeof isNearer === 'boolean' ? isNearer ? candidate : closest : isNearer
  }, Promise.resolve(first))
}

/**
 * Turns an ancestry judgement into the slice's answer: a no is false, and one git could not make fails the slice with the base and tip it compared.
 * @param judged - The judgement.
 * @param base - The possible ancestor.
 * @param tip - The descendant.
 * @returns Whether base is in tip's history, or the slice's failure.
 */
function judgeSliceAncestry(judged: Judgement, base: string, tip: string): boolean | SliceFailure {
  return judged.kind === 'unreadable' ? { ...failSlice('ancestry', judged.failure), base, tip } : judged.kind === 'yes'
}

/**
 * Builds a slice failure.
 * @param read - Which read failed.
 * @param failure - The failed read.
 * @returns The failure, worded in full.
 */
function failSlice(read: SliceReadName, failure: ReadFailure): SliceFailure {
  return { isOk: false, read, error: describeReadFailure(failure), failure }
}
