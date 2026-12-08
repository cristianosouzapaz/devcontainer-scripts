import { findFlow, resolveUnitFlow } from '../domain/flow-definitions'
import type { FlowDefinition } from '../domain/flow-definitions'
import { createEmptyUnit } from '../domain/records'
import type { Session, Unit } from '../domain/records'
import { describeMissingIssue, listRequiredIssues } from '../domain/requirements'
import { describeFailedRead, describeSliceFailure, isChildUnit, withStates } from '../domain/step-states'
import type { Evidence, Position } from '../domain/step-states'
import type { GitState } from '../lib/git'
import type { PullRequestCandidate } from '../lib/github'
import type { Result } from '../lib/result'
import type { Read } from '../lib/read'
import type { EnginePort } from './engine-port'
import type { ViewReads } from './call-reads'
import { guideMerge, judgeChild, readBranchChildren } from './integration'
import { readClosingFacts, readHierarchyHold } from './hierarchy-hold'
import type { ClosingFacts } from './hierarchy-hold'
import { readUnit } from './branch-units'
import { readGitState } from '../lib/git'
import { sessionMemory } from './session-memory'
import { readUnitSlice } from './unit-slice'
import { readCandidates, readConclusion, readDelivery, unitMemoryKey } from './unit-github'
import { readVerifyState } from './verify'
import { readVerifyLock, readVerifyQueue } from './verify-queue'
import { facts } from '../domain/facts'

/**
 * Holds the flow a unit runs, with the record and checkout read it was chosen from and whether that made it a child unit; a checkout git
 * could not read is unreadable with its failure, which never reads as outside a repository.
 */
interface UnitFlow { flow: FlowDefinition; unit: Unit; git: Read<GitState>; isChild: boolean }

/**
 * Locates the session's unit in its flow: every step's state, read from the unit's record, git, the verify runs and CI.
 *
 * @param port - The engine calls.
 * @param session - The session.
 * @param isLocal - Whether cached GitHub facts are preferred.
 * @param isForced - Whether the unit's GitHub facts must be refreshed.
 * @param pinned - The unit branch's tip its caller already read, which the slice is judged at instead of the branch read again, writing no observed end.
 * @param reads - What the caller's call already read: the tree of its phase and each tree's config.
 * @returns The position, or null with no flow declared.
 */
export async function locatePosition(port: EnginePort, session: Session, isLocal = false, isForced = false, pinned?: string, reads?: ViewReads): Promise<Position | null> {
  const located = await readUnitFlow(port, session)
  if (!located) return null
  const { flow: definition, unit } = located
  const git = located.git.kind === 'found' ? located.git.value : null
  // why: a child's remembered conclusion must be checked against its slice end, which only its slice read gives, so it is not trusted here.
  const held = session.unit && !located.isChild ? sessionMemory.concluded.get(unitMemoryKey(session.unit, unit))?.pullRequest : undefined
  /**
   * Completes the located evidence with the declared unit's step states.
   * @param evidence - The observed unit evidence.
   * @returns The fully resolved position.
   */
  const finish = (evidence: Evidence): Position => withStates({ ...evidence, flow: definition, unit, isClaimInFlight: !!unit.claim && sessionMemory.claimCalls.has(unit.claim.call) }, session)
  const empty: Evidence = { git: located.git, slice: null, verify: { fact: '', isVerified: false, isReached: false }, checks: 'off', isConcluded: true }
  if (held) return finish({ ...empty, pullRequest: held })
  // read site: position.locatePosition
  const read = git && session.unit ? await readUnitSlice(port, session.unit, unit, git, session.flow === 'close-out', pinned, reads?.snapshot) : null
  const slice = read?.isOk ? read.value : null
  const sliceFailure = read && !read.isOk ? read : undefined
  const judged = read && located.isChild && git && session.unit && unit.baseBranch
    ? await judgeChild(port, session.unit, unit, unit.baseBranch, git, read, isLocal, isForced) : null
  const candidates = judged ? judged.candidates : git && session.unit ? await readCandidates(port, session.unit.branch, isLocal, isForced) : null
  const conclusion = judged ? judged.conclusion : candidates && session.unit && git
    ? candidates.isOk ? await readConclusion(port, session.unit, unit, candidates.value, git.base, false, null) : candidates : null
  if (conclusion?.isOk && conclusion.value) return finish({ ...empty, pullRequest: conclusion.value })
  // why: one read of the lock list feeds the Queue row and the Verify step, so the two never disagree.
  const lock = await readVerifyLock(port)
  const queued = await readVerifyQueue(port, lock)
  // why: with the slice unread, its tree and base are unknown, so Verify carries the slice's failure rather than judge a config or run on nothing.
  const verify = { ...sliceFailure ? { ...describeSliceFailure(sliceFailure), isError: true, isVerified: false, isReached: false }
    : await readVerifyState(port, slice, unit, session.unit, lock, reads?.readConfig), ...(queued ? { queued } : {}) }
  // why: Only a Close out's PR closes the children's issues; any other unit needs no more than whether the branch is an integration branch.
  const children = git && session.unit && !located.isChild
    ? await readBranchChildren(port, session.unit.branch, git, { isLocal, isForced, isUntilIntegrated: session.flow !== 'close-out' }) : null
  const childUnits = children?.isOk ? children.value.map(({ entry: _entry, ...child }) => child) : undefined
  // why: only this session's own unit at a reachable Close out reads the hierarchy; merge_child judges a child's hierarchy itself.
  const isOwn = session.sessionId === await port.readSessionId()
  // why: a child whose branch is gone reaches Integrate on its observed end alone, with no slice, so its hold is read all the same.
  const isBranchGone = !slice && !!judged?.integration
  const isClosing = isOwn && !!git && session.flow !== 'trivial'
    && (isBranchGone || (!!slice && slice.commits > 0 && (verify.isVerified || !!unit.skips?.some(skip => skip.step === 'verify'))))
  const closing = isClosing && !located.isChild && git ? await readCachedClosing(port, session, candidates, git.base) : null
  const issues = session.flow === 'trivial' ? [] : listRequiredIssues(session.flow, session.issues, childUnits ?? [], closing?.isOk ? closing.value.extra : [])
  // why: With no unit, or with no checkout or slice read, no PR can be judged against the slice end, so no GitHub fact is shown; the git or slice read's own fact stands instead.
  const delivery = !candidates || !git || sliceFailure ? { checks: 'off' as const, isConcluded: false }
    // why: A Close out whose children cannot be read could require fewer issues than its round delivers, so its PR step waits for the read.
    : session.flow === 'close-out' && children && !children.isOk
      ? { checks: 'off' as const, isConcluded: false, ...describeFailedRead('children unreadable', children.error, facts.childUnitsUnreadable) }
      : await readDelivery(port, slice, issues, issue => describeMissingIssue(session.flow, session.issues, issue, childUnits ?? []), unit,
        conclusion && !conclusion.isOk ? conclusion : candidates, isLocal, isForced)
  const integration = judged?.integration && session.unit ? await guideMerge(port, judged.integration, session.unit.branch) : undefined
  const closingHold = closing && !closing.isOk ? `the issues the PR must close are unknown: ${closing.error}` : closing?.isOk ? closing.value.wait ?? undefined : undefined
  const hierarchyHold = isClosing && git ? await readHierarchyHold(port, session, git, { isChild: located.isChild, isBranchGone }) ?? closingHold : undefined
  return finish({ git: located.git, slice, ...(sliceFailure ? { sliceFailure } : {}), verify, ...delivery, ...(integration ? { integration } : {}), ...(childUnits ? { children: childUnits } : {}),
    ...(hierarchyHold ? { hierarchyHold } : {}) })
}

/**
 * Reads the steps the session's unit runs: its declared flow, with Integrate in place of PR for a child unit.
 *
 * @param port - The engine calls.
 * @param session - The session.
 * @returns The unit's flow, its record and the checkout, or null with no flow declared.
 */
export async function readUnitFlow(port: EnginePort, session: Session): Promise<UnitFlow | null> {
  const definition = findFlow(session.flow)
  if (!definition) return null
  const unit = session.unit ? await readUnit(port, session.unit) : createEmptyUnit()
  // read site: position.readUnitFlow
  const git = await readGitState(port.processes, await port.readPluginRoot())
  const isChild = isChildUnit(unit, git.kind === 'found' ? git.value.base : undefined, session.flow === 'close-out')
  return { flow: resolveUnitFlow(definition, isChild), unit, git, isChild }
}

/**
 * Reads the closing facts of a unit's PR into the default branch; a cache-only observation reuses the last ones read and reads nothing.
 * @param port - The engine calls.
 * @param session - The unit's session.
 * @param candidates - The unit branch's PRs, or why they are unreadable.
 * @param defaultBranch - The default branch.
 * @returns The facts, or the read that failed; null in a cache-only observation with none read yet.
 */
async function readCachedClosing(port: EnginePort, session: Session, candidates: Result<PullRequestCandidate[]> | null, defaultBranch: string): Promise<Result<ClosingFacts> | null> {
  const key = session.unit?.branch ?? ''
  if (port.isGithubCacheOnly) return sessionMemory.closingFacts.get(key) ?? null
  const own = candidates?.isOk ? candidates.value.find(pr => pr.state === 'OPEN' && pr.baseRefName === defaultBranch)?.number : undefined
  const read = await readClosingFacts(port, session.issues, own, defaultBranch)
  sessionMemory.closingFacts.set(key, read)
  return read
}
