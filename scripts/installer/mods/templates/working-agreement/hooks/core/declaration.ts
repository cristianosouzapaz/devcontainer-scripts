import { createReadPort } from './read-port'
import { flowDefinitions, findFlow } from '../domain/flow-definitions'
import type { FlowDefinition } from '../domain/flow-definitions'
import { composeInstruction, composeStart } from '../domain/instruction'
import { formatIssueReferences } from '../domain/messages'
import type { DeclaredFlow } from '../domain/instruction'
import { createEmptyUnit, mergeCreated, mergeUnique, sameIdentity } from '../domain/records'
import type { Identity, IssueInfo, Session, Unit, UnitRecord } from '../domain/records'
import { describeRequirement } from '../domain/requirements'
import { formatStepLabel, isUnitOnBase, markStep, projectDisplayStates } from '../domain/step-states'
import { countExcludedCommits, isAncestor, judgeDelivered, readForkPoint, readMergeBase, readParentBranch, readDefaultRef } from '../lib/git'
import type { GitState } from '../lib/git'
import { notFound, unreachable } from '../lib/gh-call'
import { readClosingPullRequests } from '../lib/github'
import type { ClosingPullRequest, PullRequestCandidate } from '../lib/github'
import { fail, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { symbol } from '../ui/symbols'
import type { EnginePort } from './engine-port'
import { describeProbeFailure, markIssuesDeclared, mergeIssue, readGithubStatus, readIssueAnswers } from './github-sync'
import { findHeldIssue } from './delegation-liveness'
import { judgeLiveDelegated, recordedParents } from './delegation-coverage'
import { logFailure } from './best-effort'
import { carryLog } from './flow-log'
import { refreshView } from './pane-view'
import { locatePosition } from './position'
import { nextGeneration } from './record-store'
import { readBranchUnits, readUnit, replaceUnitEntry } from './branch-units'
import { deleteDeclaration, readDeclaration, writeDeclaration } from './record-declarations'
import { readMirrors, readSession, updateSession } from './session-records'
import { judgeSuccession } from './succession'
import type { Lifetime } from './succession'
import { describeReadFailure } from '../domain/read-direction'
import { readIsTreeChanged, sessionMemory } from './session-memory'
import { readGit } from './repository'
import { readUnitSlice } from './unit-slice'
import { readCandidates, readDeclaredConclusion, selectBasePullRequest } from './unit-github'
import { judgeFollowUp } from './follow-up-entry'
import { readHolderBranch } from './hierarchy'
import { resolveUnitBranch } from './unit-state'
import { pruneRecords } from './pruning'
import { describeOpenClaim, matchProvenance } from './provenance'

/** The unit a new identity continues: an attach re-keys it, a hop copies its evidence without its base. */
interface Predecessor { declaration: UnitRecord; unit: Unit; isAttach: boolean }

/**
 * Refuses a declaration over a read that failed, offering another declaration only when the failure is transient.
 * @param what - What could not be read.
 * @param error - Why, as its reader words it.
 * @param isGit - Whether a git read failed, which a retry may get through too; a slice's failure says so by naming its read.
 * @returns The refusal.
 */
function refuseRead(what: string, error: string, isGit = false): Result<never> {
  return fail(`Cannot read ${what}: ${error}${error.startsWith(unreachable) ? ' — declare again.' : isGit ? ' — retry.' : ''}`)
}

/**
 * Declares the session's flow and the issues its unit resolves; runs inside `withRecordLock`.
 *
 * @param engine - The engine calls.
 * @param flow - The flow's id.
 * @param issues - The declared issue numbers.
 * @param declaredBy - Who declares it: a flow the user owns refuses the agent.
 * @returns The declaration with the flow's steps and next action and the prompt that starts its current step, or why it was refused.
 */
export async function declareFlow(engine: EnginePort, flow: string, issues: number[], declaredBy: FlowDefinition['declaredBy']): Promise<Result<DeclaredFlow>> {
  const port = createReadPort(engine)
  const definition = findFlow(flow)
  if (!definition) return fail(`Unknown flow "${flow}" — use one of ${Object.keys(flowDefinitions.flows).join(', ')}.`)
  if (definition.declaredBy === 'human' && declaredBy === 'agent') {
    return fail(`${definition.label} is declared only by the user — tell the user why and ask them to run /flow.`)
  }
  const gitRead = await readGit(port)
  // read site: declaration.declareFlow.root
  if (gitRead.kind === 'unreadable') return refuseRead(gitRead.failure.what, `${gitRead.failure.error}; check ${gitRead.failure.check}`, true)
  const git = gitRead.kind === 'found' ? gitRead.value : null
  if (!git || git.branch === 'HEAD') return fail('check out a branch first')
  if (!git.head) return fail('check out a branch with a commit first')
  if (!issues.every(issue => Number.isSafeInteger(issue) && issue > 0)) return fail('Issue numbers must be positive integers.')
  const declared = [...new Set(issues)].sort((a, b) => a - b)
  const holder = await findHeldIssue(port, declared)
  if (holder) return fail(holder)

  const identity = { branch: git.branch, issues: declared }
  const isOnDefault = isUnitOnBase(identity, git)
  const github = await readGithubStatus(port, true)
  const candidates = await readCandidates(port, identity.branch, false, true)
  if ((!isOnDefault || declared.length) && github !== 'connected') return refuseRead('GitHub', describeProbeFailure(github))
  if ((!isOnDefault || declared.length) && !candidates.isOk) return refuseRead("the branch's pull requests", candidates.error)
  const chosen = candidates.isOk && !isOnDefault ? selectBasePullRequest(candidates.value) : succeed(null)
  if (!chosen.isOk) return fail(`The branch's ${chosen.error}, then declare again.`)
  const pullRequest = chosen.value
  const info: Record<string, IssueInfo> = {}
  const closing: Record<number, ClosingPullRequest[]> = {}
  const readAt = await port.now()
  const stored = (await readSession(port)).info
  const answers = await readIssueAnswers(port.processes, flow, declared)
  const errors: string[] = []
  for (const [index, issue] of declared.entries()) {
    const answer = answers[index]!
    if (!answer.issue.isOk) return answer.issue.error.startsWith(notFound) ? fail(`Issue #${issue}: not found — check the number.`) : refuseRead(`issue #${issue}`, answer.issue.error)
    if (flow === 'follow-up') {
      const found = await readClosingPullRequests(port.processes, issue)
      if (!found.isOk) return refuseRead(`the pull requests that close #${issue}`, found.error)
      closing[issue] = found.value
    } else if (answer.issue.value.state !== 'OPEN') return fail(`Issue #${issue} is ${answer.issue.value.state.toLowerCase()} — declare an open issue.`)
    // why: a re-declaration keeps the stored comments and sub-issues that a failed read of them would otherwise erase.
    const merge = mergeIssue(stored[issue], answer)
    info[issue] = merge.info
    if (merge.error !== null) errors.push(merge.error)
  }
  const declaration = await readDeclaration(port, identity)
  const predecessor = declaration && definition.issue !== 'produced' ? succeed(null) : await readPredecessor(port, flow, identity, git, candidates.isOk ? candidates.value : [])
  if (!predecessor.isOk) return refuseRead("the previous unit's conclusion", predecessor.error, 'read' in predecessor)
  // why: an attach keeps the issue-less unit's generation, so a declaration of that generation is an attach that stopped and is attached again.
  const carried = predecessor.value && (!declaration || (predecessor.value.isAttach && predecessor.value.declaration.generation === declaration.generation))
    ? predecessor.value : null
  const before = await readSession(port)
  const open = before.unit && !before.issues.length ? (await readUnit(port, before.unit)).claim : undefined
  // why: only the claim's own flow, waiting on the same unit or attaching its issue, keeps it in view; any other declaration would hide it.
  const isWaiting = !!before.unit && sameIdentity(before.unit, identity) && flow === open?.flow
  const isAttaching = !!carried?.isAttach && !!before.unit && sameIdentity(carried.declaration.identity, before.unit)
  if (open && !isWaiting && !isAttaching) return fail(describeOpenClaim(open))
  // why: an attach whose session write landed before it stopped already holds the issue-less unit's evidence under the new identity.
  const isResumed = !!declaration && before.units.some(entry => sameIdentity(entry.identity, identity))
  const found = carried && !isResumed ? carried.unit : await readUnit(port, identity)
  // why: what this session created before it declared a unit is carried into the unit it declares, as its started skills are.
  const previous = before.created?.length ? { ...found, created: mergeCreated(found.created ?? [], before.created) } : found
  // read site: declaration.declareFlow.provenance
  const provenance = definition.issue === 'produced' && declared.length ? await matchProvenance(port, previous, declared) : succeed(null)
  if (!provenance.isOk) return provenance.error.startsWith('cannot read') ? refuseRead('the declared issue', provenance.error) : fail(provenance.error)
  const conclusion = candidates.isOk ? await readDeclaredConclusion(port, identity, previous, candidates.value, git, flow === 'close-out') : null
  if (conclusion && !conclusion.isOk) return refuseRead("the unit's conclusion", conclusion.error, 'read' in conclusion)
  const isConcluded = !!(conclusion?.isOk && conclusion.value)
  const continued = declaration ?? (carried?.isAttach ? carried.declaration : null)
  // why: the generation is allocated before pruning so even mixed mirrors from a dead chat cannot name the new lifetime.
  const generation = continued && !isConcluded ? continued.generation : await nextGeneration(port)
  await pruneRecords(port)
  const inherited = isConcluded ? createEmptyUnit() : previous
  const entries = isOnDefault ? [] : (await readBranchUnits(port, identity.branch))
    .filter(entry => !carried?.isAttach || !sameIdentity(entry.identity, carried.declaration.identity))
  const existing = !isConcluded && (!!carried?.isAttach || entries.some(entry => sameIdentity(entry.identity, identity)))
  // why: with no open PR to retarget, re-declaring is how a default base, from a closed PR or an origin proven later, moves to its holder's branch.
  const isDefaultHeld = !isOnDefault && (pullRequest?.baseRefName ?? inherited.baseBranch) === git.base && pullRequest?.state !== 'OPEN'
    && candidates.isOk && !candidates.value.some(pr => pr.state === 'MERGED')
  // read site: declaration.declareFlow.rederived
  const rederived = isDefaultHeld ? await readParentBranch(port.processes, identity.branch, git.base) : null
  if (rederived && !rederived.isOk) return refuseRead(`the parent branch of ${identity.branch}`, rederived.error, true)
  // why: a hierarchy read that fails keeps the base, and the hold that judges the origin again names that read.
  // read site: declaration.declareFlow.holder
  const holderRead = rederived?.value
    ? await readHolderBranch(port, { issues: declared, branch: identity.branch, defaultBranch: git.base, resolve: issue => resolveUnitBranch(port, issue) }) : null
  const isMoved = !!holderRead?.isOk && !!holderRead.value && holderRead.value === rederived?.value
  // why: re-declaring is how a mismatch is resolved, so a base taken from another branch than the PR's is recomputed.
  const isMismatched = isMoved || (!!inherited.baseBranch && !!pullRequest && pullRequest.baseRefName !== inherited.baseBranch)
  const kept = isMismatched ? undefined : inherited.baseBranch
  // read site: declaration.declareFlow.keepsBase
  // why: isAncestor throws when git cannot answer, before any declaration is written.
  const keepsBase = existing && !isMismatched && (!inherited.base || await isAncestor(port.processes, inherited.base, git.head))
  const isKeptBase = keepsBase && !!inherited.base
  // why: the reflog is read once, when the base is computed, and its answer cached, because a clone or the reflog's expiry loses it.
  // read site: declaration.declareFlow.parent
  const parentRead = isMoved ? rederived : pullRequest || kept || isKeptBase || isOnDefault ? null : await readParentBranch(port.processes, identity.branch, git.base)
  if (parentRead && !parentRead.isOk) return refuseRead(`the parent branch of ${identity.branch}`, parentRead.error, true)
  const parent = parentRead?.value ?? null
  const baseBranch = (isMoved ? null : pullRequest?.baseRefName) ?? kept ?? parent ?? git.base
  // read site: declaration.declareFlow.slice
  const read = await readUnitSlice(port, identity, isKeptBase ? inherited : { ...inherited, baseBranch }, git, flow === 'close-out')
  if (!read.isOk) return refuseRead("the unit's slice", read.error, true)
  const slice = read.value
  const followUp = flow === 'follow-up'
    ? await judgeFollowUp(port, { identity, parent: baseBranch, git, closing, slice, isExisting: existing, isCloseOut: declaration?.flow === 'close-out' }) : null
  if (followUp && !followUp.isOk) return followUp
  // why: a Follow-up that enters through its base branch is a child unit: it spans from the fork point and is integrated, never tipped.
  const isFollowUpChild = !!followUp?.value
  if (existing && slice?.isFrozen && flow !== 'close-out') return fail('This unit is frozen — declare on a new branch.')
  if (!existing && entries.length && flow !== 'close-out') {
    // read site: declaration.declareFlow.previous
    const slices = await Promise.all(entries.map(entry => readUnitSlice(port, entry.identity, entry, git)))
    const failed = slices.find(previous => !previous.isOk)
    if (failed && !failed.isOk) return refuseRead("the previous unit's slice", failed.error, true)
    if (slices.some(previous => previous.isOk && previous.value && !previous.value.isFrozen && previous.value.base === git.head)) {
      return fail('The previous unit has an empty slice — commit work before declaring a new unit.')
    }
  }
  const merged = candidates.isOk ? candidates.value.filter(pr => pr.state === 'MERGED') : []
  // read site: declaration.declareFlow.delivered
  const delivered = await judgeDelivered(port.processes, merged.map(pr => pr.headRefOid), git.head)
  if (!delivered.isOk) return refuseRead('which merged pull requests this branch holds', delivered.error, true)
  const defaultRead = await readDefaultRef(port.processes, baseBranch)
  if (defaultRead.kind === 'unreadable') return refuseRead(defaultRead.failure.what, `${defaultRead.failure.error}; check ${defaultRead.failure.check}`, true)
  const defaultRef = { value: defaultRead.kind === 'found' ? defaultRead.value : null }
  const baseRef = defaultRef.value ?? `refs/heads/${baseBranch}`
  const isTip = !keepsBase && !isMismatched && ((flow === 'follow-up' && !isFollowUpChild) || delivered.value || entries.some(entry => !sameIdentity(entry.identity, identity)))
  const branchBase = isOnDefault || keepsBase || isTip ? null : await readBranchBase(port, baseBranch, defaultRef.value, git.head)
  if (branchBase && !branchBase.isOk) return fail(`Cannot read unit base — ${branchBase.error}; retry.`)
  const base = isOnDefault ? undefined
    : keepsBase ? inherited.base ?? slice?.base ?? undefined
    : isTip ? git.head
    : branchBase?.value
  if (!isOnDefault && !base && !keepsBase && !isTip && !defaultRef.value) {
    return fail(`Cannot read unit base: ${baseBranch} is not fetched — run git fetch origin ${baseBranch}, then declare again.`)
  }
  if (!isOnDefault && !base) return fail('Cannot read unit base — retry.')
  // why: close out spans the live merge-base with its branch, and a declaration tip comes from no branch.
  const recordedBranch = isOnDefault ? undefined : flow === 'close-out' ? baseBranch
    : keepsBase && inherited.base ? inherited.baseBranch : isTip ? undefined : baseBranch
  // read site: declaration.declareFlow.excluded
  const excluded = base === git.head ? await countExcludedCommits(port.processes, merged.map(pr => pr.headRefOid), git.head, baseRef) : succeed(0)
  if (!excluded.isOk) return refuseRead('the commits already on this branch that this unit does not own', excluded.error, true)
  await writeDeclaration(port, { v: 1, identity, flow, generation })
  const attached = carried?.isAttach ? carried.declaration.identity : null
  // why: the issue-less declaration goes only once the session holds its evidence, so a stop in between leaves it to attach again.
  const written = await updateSession(port, async current => {
    const remaining = attached ? { ...current, units: current.units.filter(unit => !sameIdentity(unit.identity, attached)) } : current
    const { created, claim, ...evidence } = inherited
    // why: a produced issue's provenance outlives the attach and the hop, and the claim a declared issue resolves closes with it.
    const carriedProvenance = provenance.value && !isConcluded ? provenance.value : { created, claim }
    // why: read inside each write attempt, so a member that joined meanwhile is the head a retried write links to.
    const carriedFrom = await readJoinedHead(port, current, { identity, generation })
    const entry = { ...evidence, base, baseBranch: recordedBranch, generation, identity, skills: mergeUnique(inherited.skills, current.skills ?? []), carriedFrom,
      ...carriedProvenance.created?.length ? { created: carriedProvenance.created } : {}, ...carriedProvenance.claim ? { claim: carriedProvenance.claim } : {} }
    return { ...replaceUnitEntry(remaining, identity, entry), unit: identity, flow, issues: declared, info, gh: github, skills: undefined, created: undefined }
  })
  if (attached) {
    // why: the bind already landed in the session, so a cleanup that fails is logged, never reported as the bind failing; the leftover is attached again.
    logFailure(port, 'removing the issue-less declaration', await settle(deleteDeclaration(port, attached)))
    carryLog(port, attached, identity)
  }
  const next = written.session
  markIssuesDeclared(readAt, errors[0] ?? null)
  sessionMemory.checks.clear()
  sessionMemory.rules.clear()
  const position = await locatePosition(port, next)
  await refreshView(port, { isQuiet: true, isSynced: true })
  void port.openPane()
  // why: locatePosition finds no position only for a flow findFlow rejects, and this flow passed it above, so none here is a defect.
  if (!position) throw new Error(`the declared flow ${flow} has no position`)
  const notice = excluded.value > 0 ? ` ${excluded.value} commits already on this branch are not counted for this unit.` : ''
  const which = declared.length ? ` for ${formatIssueReferences(declared, ', ')}` : ''
  // why: naming where the base came from makes a lost parent branch visible at once.
  const source = pullRequest && pullRequest.baseRefName === recordedBranch ? ` (PR #${pullRequest.number})` : parent && parent === recordedBranch ? ' (branch reflog)' : ''
  const origin = isOnDefault ? '' : recordedBranch ? `, base from ${recordedBranch}${source}` : isKeptBase ? ', base kept from the record' : ', base at the declaration tip'
  const shown = projectDisplayStates(position.states)
  const isTreeChanged = await readIsTreeChanged(port, next.unit, position.unit.generation)
  // read site: declaration.declareFlow
  const isDelegated = await judgeLiveDelegated(port, next.issues, recordedParents('read', next.info))
  const steps = position.states.map((state, index) => `${symbol[markStep(shown[index]!, position, isTreeChanged).mark]} ${formatStepLabel(state.step, position.pullRequest)} (${describeRequirement(state, next, position, isDelegated)})`).join('; ')
  const composed = composeStart(position, next, `Flow declared: ${definition.label}${which}.`, isDelegated)
  return succeed({ reply: `Flow declared: ${definition.label}${which}${origin}.${notice} Steps: ${steps}. ${composeInstruction(position, next, isDelegated)}`, start: composed.kind === 'prompt' ? composed.text : null })
}

/**
 * Reads the session a declaration's entry links to: the session's own link, absent included, when it already holds the lifetime's entry,
 * so a resumed member never relinks; else the validated head of the lifetime's other members.
 * @param port - The engine calls.
 * @param current - This session's record, as the write attempt read it.
 * @param lifetime - The unit's identity and the generation the declaration writes.
 * @returns The session to link to; undefined for a resumed member without a link, an empty succession, or an invalid one, which then stays a named unknown.
 * @throws When the session mirrors cannot be read, since an unreadable succession is never an empty one.
 */
async function readJoinedHead(port: EnginePort, current: Session, lifetime: Lifetime): Promise<string | undefined> {
  const own = current.units.find(entry => sameIdentity(entry.identity, lifetime.identity) && entry.generation === lifetime.generation)
  if (own) return own.carriedFrom
  // read site: declaration.readJoinedHead
  const read = await readMirrors(port)
  if (read.kind === 'unreadable') throw new Error(describeReadFailure(read.failure))
  const others = read.kind === 'found' ? read.value.filter(mirror => mirror.session.sessionId !== current.sessionId) : []
  const succession = judgeSuccession(lifetime, others)
  return succession.kind === 'valid' ? succession.head.session.sessionId : undefined
}

/**
 * Computes the base a unit records from its base branch: the fork point, unless it lies below the merge-base, where
 * the commits between them are another branch's work the base branch has already delivered, never the unit's own.
 * @param port - The engine calls.
 * @param baseBranch - The unit's base branch.
 * @param baseRef - The ref of the base branch a merge-base is read against, null when neither copy of it exists.
 * @param head - The unit branch's tip.
 * @returns The base, undefined when the branch shares no history with the tip, or the read that failed.
 */
async function readBranchBase(port: EnginePort, baseBranch: string, baseRef: string | null, head: string): Promise<Result<string | undefined>> {
  const fork = await readForkPoint(port.processes, baseBranch, head)
  if (!fork.isOk) return fail(`the fork point of ${head} on ${baseBranch} is unreadable: ${fork.error}`)
  const read = baseRef ? await readMergeBase(port.processes, baseRef, head) : succeed(null)
  if (!read.isOk) return fail(`the merge-base of ${baseRef} and ${head} is unreadable: ${read.error}; check git merge-base ${baseRef} ${head}`)
  const [forkPoint, mergeBase] = [fork.value, read.value]
  // read site: declaration.readBranchBase
  return succeed(forkPoint && mergeBase && forkPoint !== mergeBase && await isAncestor(port.processes, forkPoint, mergeBase) ? mergeBase : forkPoint ?? undefined)
}

/**
 * Finds the unit a new identity continues: the same branch's issue-less unit when a produced issue is attached,
 * or the default branch's unit for the same issues when the unit hops to its own branch.
 *
 * @param port - The engine calls.
 * @param flow - The declared flow's id; the predecessor must carry the same one.
 * @param identity - The new identity, which has no declaration yet.
 * @param git - The checkout's repository and default branch.
 * @param candidates - The branch's pull requests, for an attached unit's conclusion.
 * @returns The predecessor's declaration and the evidence the new unit starts from, null when there is none, or a comparison failure.
 */
async function readPredecessor(port: EnginePort, flow: string, identity: Identity, git: GitState, candidates: PullRequestCandidate[]): Promise<Result<Predecessor | null>> {
  if (!identity.issues.length) return succeed(null)
  if (findFlow(flow)?.issue === 'produced') {
    const issueless = { branch: identity.branch, issues: [] }
    const declaration = await readDeclaration(port, issueless)
    if (declaration?.flow === flow) {
      const unit = await readUnit(port, issueless)
      const conclusion = await readDeclaredConclusion(port, issueless, unit, candidates, git)
      if (!conclusion.isOk) return conclusion
      const slice = await readUnitSlice(port, issueless, unit, git)
      if (!slice.isOk) return slice
      if (!conclusion.value && !slice.value?.isFrozen) return succeed({ declaration, unit, isAttach: true })
    }
  }
  if (isUnitOnBase(identity, git)) return succeed(null)
  const declaration = await readDeclaration(port, { branch: git.base, issues: identity.issues })
  if (declaration?.flow !== flow) return succeed(null)
  // why: the default branch has no slice, so its base is computed here from the unit rather than read from one.
  const { base, baseBranch, ...unit } = await readUnit(port, declaration.identity)
  return succeed({ declaration, unit, isAttach: false })
}
