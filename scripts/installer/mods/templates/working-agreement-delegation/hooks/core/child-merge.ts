import { isStopped, stop, unknown } from '../domain/outcome'
import type { Identity } from '../domain/records'
import { judgeAncestry, readOrigin, readGitOutput, readLocalBranchTips, readMergeConflicts, readReflog, readWorktrees, readWorktreeStatus, runGit } from '../lib/git'
import type { GitState } from '../lib/git'
import type { ProcessOutput } from '../lib/process'
import { fail, formatErrorLine, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { describeReadFailure } from '../domain/read-direction'
import { matchJudgement, matchRead } from '../lib/read'
import type { Judgement, Read, ReadFailure } from '../lib/read'
import { bracketOutcome } from './spawn-effects'
import { recordDelegated, runUnsignedGit } from './delegated-commits'
import { readOwnScope } from './delegation'
import { coversUnit, freshParents, lookUpParents } from './delegation-coverage'
import type { ParentLookup } from './delegation-coverage'
import type { DelegationScope } from '../domain/delegation'
import type { EnginePort } from './engine-port'
import { composeMergeCommand, quoteArgument } from './integration-pure'
import { logFailure } from './best-effort'
import { createGate, readGate, removeGate } from './gate-record'
import { describeClaim, describeStuck, joinOutcome, nameChildren } from './gate-runner'
import { withLayerLock } from './delegation-memory'
import { readCommonDir, readRecordsCommonDir } from './delegation-records'
import { readGit } from './repository-pure'
import { describeNoAddress, readSpawnRecord, resolveUnitSession, withSpawnLock } from './spawn-record'
import type { Progress, UnitSession } from './spawn-record'
import { closeUnitSession } from './unit-close'
import { resolveSpawnedBranch } from './unit-resolver'
import { describeUnprovenRemedy, describeUnsettled, judgeOrigin } from './hierarchy-pure'
import type { Resolver } from './hierarchy-pure'
import { judgeProseUnit } from './decision-branch-pure'
import { flattenTree } from '../domain/hierarchy'
import { readDescendants } from '../lib/hierarchy'
import type { SpawnedBranch } from './unit-resolver'
import { isOwnCoordinator } from './delegation'
import { facts } from '../domain/facts'
import type { MergeGateRecord, WorkingAgreementDeclaration, WorkingAgreementField, WorkingAgreementFlow } from '../../types'

/** A unit's active declaration as op 1 reads it alone. */
interface Declared { identity: Identity; flow: string; generation: string | null }

/** A child the coordinator names, with the full SHA of the commit the reviewers' GO named, which is all a merge of it may integrate. */
export interface ChildTip { branch: string; tip: string }
/** A finished child of a known delegated pair, ready to be stacked onto its parent, bound to the commit its branch held when the call read it. */
interface ReadyChild { kind: 'ready'; branch: string; tip: string; parent: string; unit: Identity; lifetimes: Lifetime[]; owned: OwnedUnit[]; observe: () => Promise<string | null> }
/** A unit lifetime a merge judged, the child's or its unit-branch parent's: its issue and the mail epoch its spawn record held, null for an issue no spawn recorded, and the session that record names. */
interface Lifetime { issue: number; epoch: string | null; owner: string | null }
/** The session that speaks for a child branch, the issues whose spawn record named it, and whether no spawn record names any of its issues. */
interface ChildAuthority { session: { sessionId: string; unit: Identity }; spawned: number[]; isUnspawned: boolean; record: UnitSession | null }
/**
 * A unit a merge binds to: its identity, its active declaration's generation, the sessions whose mirror declares exactly that unit in that
 * generation, and, for a unit no spawn recorded, the head of its succession that speaks for it.
 */
interface OwnedUnit { identity: Identity; generation: string | undefined; issues: number[]; owners: string[]; speaker?: string }
/** Issues a merge reads the lifetimes of, with the sessions that must own one of them, null when none must. */
interface LifetimeClaim { issues: number[]; owners: string[] | null; speaker?: string }
/** A child its parent already holds, reported without a merge: its branch, its parent and the report. */
interface DoneChild { kind: 'done'; branch: string; parent: string; text: string; issues: number[]; observe: () => Promise<string | null> }
/** One child of a batch: ready, or already integrated. */
type CheckedChild = ReadyChild | DoneChild
/** How the verified top reaches moveParent: how its tree passed and the call's signal. */
interface ParentMove { verified: string; signal: AbortSignal }
/** A compare-and-set of the parent that exited nonzero: the parent, the worktree that held it, its tip before the call and the stack. */
interface FailedMove { parent: string; holder: string | undefined; old: string; stack: StackedChild[] }
/** Why a parent's update-ref failed, and how its answer words that. */
interface FailedUpdate { reason: string; exited: string }
/** What settling a parent that holds the verified commit left: the close sentences, and why it is not recorded as delegated, empty when it is. */
interface SettledMerge { closed: string; unrecorded: string }
/** One child stacked onto the commit below it: the merge commit the parent would move to with it. */
interface StackedChild { child: ReadyChild; target: string }
/** A stack to admit: its parent, the tip the call read, the parent's worktree, the stack, the ready children the call names and the branches it found integrated. */
interface Admission { parent: string; parentTip: string; root: string; stack: StackedChild[]; ready: ReadyChild[]; integrated: string[] }
/** What admitting a stack decided: the answer, closed with the consumed outcome, or a move onto the top's recorded pass and the gate it consumed. */
type Admitted = { kind: 'answered'; result: Result<string> } | { kind: 'move'; verified: string; consumed: MergeGateRecord | null }

/**
 * What a merge_child call reads once at its start: its scope, the scope issues' unit branches, and the unit branches of their live
 * descendants, which only make a nested holder's branch a known parent.
 */
interface ScopeReading { scope: DelegationScope; units: Map<number, SpawnedBranch>; nested: Map<number, SpawnedBranch> }

/** The most children one call stacks, so a red batch costs at most two more Verifies to name its culprit. */
export const maxBatchChildren = 3

/**
 * Runs the coordinator's merge of up to three finished child units into their shared parent branch, under delegation, for pairs the mod knows:
 * each parent is the branch the child's reflog was cut from, the child's unit is in this coordinator's scope, the parent is a unit branch
 * of an issue in that scope (declared or not), and the child's unit record names that parent. Every local branch tip is read once, first; a child
 * its parent does not hold yet is merged only when its branch is at the tip given, else the whole call is refused before any Verify, record or ref
 * write, and only the given commits are judged, built, verified and merged. A child whose tip does not descend from its unit's recorded base,
 * or whose descent cannot be read, is refused. The children are stacked in the order given, each onto the commit below it by its own merge
 * commit. The parent moves only inside a call, by a compare-and-set from the tip the call read, to the top of the stack this call built, once a
 * gate-stage Verify pass is recorded on that top's exact tree. Otherwise the call queues the stack's gate and answers at once: the
 * coordinator's tick runs it in the background (the top, then the prefix bisection of a red top), and its outcome comes as a message
 * naming the children to call merge_child with again. One gate is pending per parent: the same children queue nothing, another stack is
 * refused, and a finished gate's outcome is answered by the next call, which goes on as above. A conflict, named by its paths, is handed
 * back with the parent where it was. The scope and each pair's coverage are judged once per call, at its start, from native parents read
 * fresh from GitHub; a parent that cannot be read refuses the call with nothing merged.
 * A merge is recorded as delegated only when the parent's new tip is the verified commit and no child moved; other branches may move.
 * Whenever the parent's tip is the verified commit, recorded or not, the integrated children's spawned sessions are closed once they are idle.
 * @param port - The engine calls.
 * @param children - The child branches with their tips, one to three, stacked in this order.
 * @param signal - The call's cancellation signal, read before the parent moves.
 * @returns What was merged, or the refusal; a merge into the default branch is always refused.
 */
export async function mergeChildren(port: EnginePort, children: ChildTip[], signal: AbortSignal): Promise<Result<string>> {
  if (!await isOwnCoordinator(port)) return fail('only a coordinator merges a child into its parent.')
  if (!children.length || children.length > maxBatchChildren || new Set(children.map(child => child.branch)).size !== children.length) {
    return fail(`merge_child takes 1 to ${maxBatchChildren} distinct children.`)
  }
  // why: one read answers both whether each branch exists and where it points, so the pair check and the tip check judge the same refs.
  const tips = await readLocalBranchTips(port.processes)
  if (!tips) {
    const names = children.map(child => child.branch)
    return fail(`the local branch tips could not be read, so whether ${names.join(', ')} ${names.length > 1 ? 'exist and where they point' : 'exists and where it points'} `
      + 'is unknown and nothing was merged; check with git for-each-ref refs/heads, then call merge_child again.')
  }
  // why: the pairs are judged once, from parents read fresh at the call's start, and never again after the Verify gate.
  const parents = lookUpParents(port, freshParents(true))
  const scope = await readOwnScope(port)
  if (!scope) return fail('this coordinator delegates nothing; merging is the user\'s.')
  // why: a nested holder's branch is a parent only through the scope issue above it, so the scope's live descendants are read once, here.
  const descendants = await Promise.all(scope.issues.map(issue => readDescendants(port.processes, issue)))
  const unread = descendants.find(read => !read.isOk)
  if (unread && !unread.isOk) return fail(`${unread.error}, so which units the scope holds is unknown; nothing was merged and no ref moved.`)
  const below = [...new Set(descendants.flatMap(read => read.isOk ? flattenTree(read.value).map(node => node.issue.number) : []))].filter(issue => !scope.issues.includes(issue))
  // read site: child-merge.mergeChildren.units
  const units = new Map(await Promise.all(scope.issues.map(async issue => [issue, await resolveSpawnedBranch(port, issue, { tips })] as const)))
  const nested = new Map(await Promise.all(below.map(async issue => [issue, await resolveSpawnedBranch(port, issue, { tips })] as const)))
  const checked: CheckedChild[] = []
  for (const child of children) {
    const result = await checkChild(port, child, tips, parents, { scope, units, nested })
    if (!result.isOk) return result
    checked.push(result.value)
  }
  const result = await mergeChecked(port, checked, tips, signal)
  // why: the checks write nothing and a refusal changes nothing, so the slice ends they saw are cached only for an answer that is no refusal.
  if (!result.isOk && !isStopped(result) && !('isUnknown' in result)) return result
  // why: awaited, so the end is on disk when merge_child answers; a failed recording only adds its note and never changes the outcome.
  const notes = (await Promise.all(checked.map(child => child.observe()))).filter(note => note !== null).join('')
  return result.isOk ? { ...result, value: `${result.value}${notes}` } : { ...result, error: `${result.error}${notes}` }
}

/**
 * Merges the children that passed their checks: reports the ones their parent already holds, and stacks the ready ones onto their shared parent.
 * @param port - The engine calls.
 * @param checked - The checked children, in the order given.
 * @param tips - Every local branch tip, read once for the call.
 * @param signal - The call's cancellation signal.
 * @returns What was merged, or the refusal.
 */
async function mergeChecked(port: EnginePort, checked: CheckedChild[], tips: Map<string, string>, signal: AbortSignal): Promise<Result<string>> {
  const integrated = checked.flatMap(child => child.kind === 'done' ? [child] : [])
  const done = integrated.map(child => child.text)
  const ready = checked.flatMap(child => child.kind === 'ready' ? [child] : [])
  const first = ready[0]
  const retried = await retryMergeCloses(port, integrated)
  if (!first) return succeed(`${done.join(' ')}${retried}${await consumeIntegrated(port, integrated)}`)
  const parent = first.parent
  if (ready.some(child => child.parent !== parent)) return fail(`the children of one merge_child call share one parent branch: ${ready.map(child => `${child.branch} → ${child.parent}`).join(', ')}.`)
  const merged = await mergeStack(port, parent, ready, integrated.map(child => child.branch), tips, signal)
  return merged.isOk ? succeed(`${[...done, merged.value].join(' ')}${retried}`) : merged
}

/**
 * Retries the workspace close merge_child dispatched for each integrated child whose spawn record still carries it unconfirmed; a child
 * with no such record closes nothing.
 * @param port - The engine calls.
 * @param integrated - The children the call found integrated.
 * @returns The sentences each retry adds to the answer, each with a leading space, or empty.
 */
async function retryMergeCloses(port: EnginePort, integrated: DoneChild[]): Promise<string> {
  const common = await settle(readCommonDir(port))
  // read site: child-merge.retryMergeCloses.common
  if (!common.isOk || common.value.kind !== 'found') return ''
  const dir = common.value.value
  const texts: string[] = []
  for (const issue of integrated.flatMap(child => child.issues)) {
    // read site: child-merge.retryMergeCloses
    const read = await readSpawnRecord(port, dir, issue)
    if (read.kind === 'unreadable') texts.push(` Whether #${issue}'s workspace close waits to be retried is unknown — ${describeReadFailure(read.failure)}; nothing was closed.`)
    if (read.kind === 'found' && read.value.closeDispatched?.origin === 'merge') texts.push(await closeUnitSession(port, issue, true))
  }
  return texts.join('')
}

/**
 * Checks one child of a batch: its delegated pair, then whether its parent already holds it, then that its branch is at the tip given,
 * then that its unit is finished, so a moved branch is refused before any finished check or hand-over.
 * @param port - The engine calls.
 * @param given - The child branch and the tip given for it.
 * @param tips - Every local branch tip, read once for the call.
 * @param parents - The call's native parents, read fresh once for every child it judges.
 * @param reading - The scope and its issues' unit branches, read once at the call's start.
 * @returns The ready child bound to its tip, a child its parent already holds, or the refusal naming it.
 */
async function checkChild(port: EnginePort, given: ChildTip, tips: Map<string, string>, parents: ParentLookup, reading: ScopeReading): Promise<Result<CheckedChild>> {
  const child = given.branch
  const read = await readGit(port)
  // read site: child-merge.checkChild.root
  const root = matchRead<GitState, Result<GitState>>(read, { found: succeed, absent: () => fail('the repository is unreadable.'),
    unreadable: failure => fail(`${describeReadFailure(failure)}; nothing was merged.`) })
  if (!root.isOk) return root
  const git = root.value
  const { scope, units, nested } = reading
  const known = new Map([...nested, ...units])
  const live = tips.get(child)
  if (live === undefined) {
    const branches = [...units.values()].flatMap(unit => unit.kind === 'found' ? [unit.value.branch] : [])
    const unresolved = [...units].flatMap(([issue, unit]) => unit.kind === 'unknown' ? [`#${issue}'s unit branch is unresolved (${unit.reason})`] : [])
    return fail(`no branch named ${child}; the delegated units' branches are: ${branches.join(', ') || 'none'}${unresolved.length ? `; ${unresolved.join('; ')}` : ''}.`)
  }
  // read site: child-merge.checkChild.parent
  const reflog = await readReflog(port.processes, child)
  const found = reflog.isOk ? await readOrigin(port.processes, reflog.value, child, git.base) : reflog
  if (!found.isOk) return fail(`the branch ${child} was cut from cannot be read (${found.error}), so nothing was merged; call merge_child again once git answers.`)
  const origin = found.value
  if (origin.kind === 'default') return fail(`${child} has no parent branch the mod knows (it was cut from ${git.base}, and a merge into ${git.base} is always the user's).`)
  if (origin.kind === 'unproven') {
    const issues = [...known].flatMap(([issue, unit]) => unit.kind === 'found' && unit.value.branch === child ? [issue] : [])
    const remedy = await describeUnprovenRemedy(port, { issues, branch: child, origin, defaultBranch: git.base, declared: undefined, isPullRequest: false,
      resolve: issue => resolveSpawnedBranch(port, issue, { tips }) })
    return fail(`${child} has no parent branch the mod knows: its origin is unproven, as the oldest entry of its reflog (\`git reflog show ${child} | tail -1\`) names no branch that exists; nothing was merged; ${remedy}.`)
  }
  const parent = origin.branch
  const unread = (why: string): Result<never> => fail(`whether ${child} → ${parent} is a delegated child/parent pair could not be read: ${why}. Nothing was merged and no ref moved.`)
  const childUnits = await readBranchDeclarations(port, child)
  if (!childUnits.isOk) return unread(childUnits.error)
  const resolved = await resolveChildSession(port, { child, parent }, childUnits.value.map(each => each.identity), units)
  if (!resolved.isOk) return resolved
  const authority = resolved.value?.session ?? null
  // why: spawn cuts a child from the unit branch of an issue in scope without a unit on it, so a fresh integration branch counts too.
  const parentRead = await readBranchDeclarations(port, parent)
  if (!parentRead.isOk) return unread(parentRead.error)
  const parentUnits = parentRead.value
  const judged = [...authority ? [authority.unit.issues] : [], ...parentUnits.map(entry => entry.identity.issues)]
  const lacked = judged.flat().filter(issue => !scope.issues.includes(issue))
  if (lacked.length) await parents.parentOf(lacked)
  const covered = authority ? [await coversUnit(scope, authority.unit.issues, parents)] : []
  const record = authority && isYes(covered[0]) ? authority : undefined
  const declarationRead = record?.unit ? await readDeclarationOf(port, record.unit) : succeed(null)
  if (!declarationRead.isOk) return unread(declarationRead.error)
  const declaration = declarationRead.value
  const parentCovered = await Promise.all(parentUnits.map(entry => coversUnit(scope, entry.identity.issues, parents)))
  // read site: child-merge.checkChild.parentUnit
  const isParentUnitBranch = [...known.values()].some(unit => unit.kind === 'found' && unit.value.branch === parent)
  const isParentInScope = parentCovered.some(isYes) || isParentUnitBranch
  // why: a scope issue whose unit branch is unresolved may own the parent whatever its name, so the pair is refused naming the read, never judged no pair.
  const unresolved = isParentInScope ? [] : [...units].flatMap(([issue, unit]) => unit.kind === 'unknown' ? [`#${issue}: ${unit.reason}`] : [])
  if (unresolved.length) {
    return fail(`whether ${child} → ${parent} is a delegated child/parent pair is unknown, as a scope issue's unit branch is unresolved (${unresolved.join('; ')}). Nothing was merged and no ref moved.`)
  }
  const unjudged = [...record ? [] : covered, ...isParentInScope ? [] : parentCovered]
    .flatMap(judgement => matchJudgement<ReadFailure[]>(judgement, { yes: () => [], no: () => [], unreadable: failure => [failure] }))[0]
  if (unjudged) {
    return fail(`whether ${child} → ${parent} is a delegated child/parent pair could not be read: ${describeReadFailure(unjudged)}. `
      + 'Nothing was merged and no ref moved; call merge_child again once GitHub answers.')
  }
  if (!record?.unit || !declaration || !isParentInScope) return fail(`${child} → ${parent} is no delegated child/parent pair the mod knows.`)
  // why: a declared parent's unit is bound like the child's; only an undeclared integration branch may have no spawn record.
  // why: an earlier declaration's session keeps its mirror and spawn record, so only an entry of the active generation owns the unit.
  const ownedBy = async (identity: Identity, active: Declared | null): Promise<Result<OwnedUnit>> => {
    const owners = await readOwners(port, identity)
    return owners.isOk ? succeed({ identity, generation: active?.generation ?? undefined, issues: identity.issues, owners: owners.value }) : owners
  }
  const declared: OwnedUnit[] = []
  for (const entry of parentUnits.filter((_, index) => isYes(parentCovered[index]))) {
    const active = await readDeclarationOf(port, entry.identity)
    const owned = active.isOk ? await ownedBy(entry.identity, active.value) : active
    if (!owned.isOk) return unread(owned.error)
    declared.push(owned.value)
  }
  const parentIssues = [...known].flatMap(([issue, unit]) => unit.kind === 'found' && unit.value.branch === parent ? [issue] : [])
  const ownRead = await ownedBy(record.unit, declaration)
  if (!ownRead.isOk) return unread(ownRead.error)
  const own = ownRead.value
  const owned = [resolved.value?.isUnspawned ? { ...own, speaker: record.sessionId } : own, ...declared]
  // why: a retiring unit's branch, the child's or its unit-branch parent's, is its retirement's to finish, so nothing is merged out of it or into it.
  const lifetimes = await readLifetimes(port, { owned, optional: parentIssues }, units)
  if (!lifetimes.isOk) return fail(`${lifetimes.error}; nothing was merged and no ref moved.`)
  // why: the lifetime is read after the session was chosen, so a rebind between them would bind one session while another's facts judged the step.
  const spawned = resolved.value?.spawned ?? []
  const rebound = lifetimes.value.find(({ issue, owner }) => record.unit!.issues.includes(issue) && owner !== (spawned.includes(issue) ? record.sessionId : null))
  if (rebound) {
    return fail(`${child} was judged from session ${record.sessionId}, but #${rebound.issue}'s spawn record now names ${rebound.owner ?? 'no session'}, `
      + 'so which session speaks for its unit is unknown; nothing was merged and no ref moved.')
  }
  const baseRead = (await readUnitFlow(port, record.unit, ['unit.declaredBase']))['unit.declaredBase']
  if (!baseRead || baseRead.kind === 'unreadable') return fail(`${child}'s unit base could not be read (${baseRead?.why ?? 'the core gave no answer'}); nothing was merged and no ref moved.`)
  const { declaredBase: base, baseBranch } = baseRead.kind === 'found' ? baseRead.value : { declaredBase: undefined, baseBranch: null }
  if (!base) return fail(`${child}'s unit records no base, so whether its tip descends from it is unknown; nothing was merged and no ref moved.`)
  // why: judged before the position, whose own reads would take an unreadable ancestry for an unfinished call instead of a refusal.
  const refusal = matchJudgement<string | null>(await judgeAncestry(port.processes, base, live), { yes: () => null,
    no: () => `${child}'s tip ${live} does not descend from its recorded base ${base}, so nothing was merged and no ref moved.`,
    unreadable: failure => `${describeReadFailure(failure)}. Nothing was merged and no ref moved.` })
  if (refusal) return fail(refusal)
  const parentTip = tips.get(parent)
  // why: a base its landing branch does not hold means the unit was cut from work that never landed there, so its merge would bring that work along.
  const landed = parentTip ? matchJudgement<string | null>(await judgeAncestry(port.processes, base, parentTip), { yes: () => null,
    no: () => `${child}'s recorded base ${base} is not an ancestor of ${parent} (at ${parentTip}), so nothing was merged and no ref moved.`,
    unreadable: failure => `${describeReadFailure(failure)}. Nothing was merged and no ref moved.` }) : null
  if (landed) return fail(landed)
  // why: the call resolved every scope unit once at its start, so the guard and the settlement read each spawn record no second time.
  const resolve: Resolver = issue => Promise.resolve(known.get(issue) ?? resolveSpawnedBranch(port, issue, { tips }))
  // why: a unit re-parented since its cut would land in a branch its issues no longer belong to.
  const guard = await judgeOrigin(port, { issues: record.unit.issues, branch: child, origin, defaultBranch: git.base, declared: baseBranch ?? undefined, isPullRequest: false, resolve })
  if (!guard.isOk || guard.value) return fail(`${guard.isOk ? guard.value : guard.error}; nothing was merged and no ref moved.`)
  // why: the position is judged at the tip this call read, so a branch reset between that read and this one cannot pass as already integrated.
  const speaker = resolved.value?.record ?? null
  const positionRead = (await readUnitFlow(port, record.unit, ['unit.position'], { tip: live }, speaker))['unit.position']
  const position = positionRead?.kind === 'found' ? positionRead.value : null
  // why: the core records the observed end of the same read only once the call did not refuse, as merge_child's own read did.
  // why: a noun call that throws, as one refused after a reload does, is told like an unread answer: as a note, never as the call's outcome.
  const observe = async (): Promise<string | null> => {
    const why = await readUnitFlow(port, record.unit!, ['unit.position'], { tip: live, observe: true }, speaker).then(flow => flow['unit.position'],
      (error: unknown) => ({ kind: 'unreadable' as const, why: formatErrorLine(error) }))
      .then(read => read?.kind === 'found' ? read.value.slice ? null : 'its position has no slice' : read?.kind === 'unreadable' ? read.why : 'no session speaks for its unit')
    if (why === null) return null
    logFailure(port, `recording ${child}'s observed end at ${live}`, fail(why))
    return `\n${child}'s observed end at ${live} was not recorded (${why}); nothing needs doing: the next read of its position judges it again.`
  }
  const integrated: DoneChild = { kind: 'done', branch: child, parent, text: `${child} is already integrated into ${parent}.`, issues: record.unit.issues, observe }
  if (position?.finished === 'yes' && !position.current) return succeed(integrated)
  // why: the tip is compared as a string with the SHA read for refs/heads/<child>, never passed to git, so no ref named like a SHA can stand in for it.
  if (live !== given.tip) {
    return fail(`${child}'s tip is ${live}, not the tip given, ${given.tip}, so nothing was merged and no ref moved. `
      + `Check what changed with git log --oneline ${given.tip}...${live} before calling merge_child with another tip.`)
  }
  // why: a tip its parent already holds would merge as an empty commit, so it is integrated, judged on the GO's tip, whatever step its unit is at.
  const held = parentTip ? await judgeAncestry(port.processes, live, parentTip) : null
  if (held?.kind === 'unreadable') return fail(`${describeReadFailure(held.failure)}. Nothing was merged and no ref moved.`)
  if (held?.kind === 'yes') return succeed(integrated)
  if (position?.current?.step.observe !== 'integrated' || position.slice?.isRewritten) {
    // why: a declared child whose change is only decision prose, its user steps done, has no delivery step to finish before it lands.
    const prose = resolved.value?.isUnspawned && position ? await judgeProseUnit(port, position.openUserStep, { branch: child, base, tip: live, landing: parent }) : null
    if (prose && !prose.isOk) return fail(`whether ${child} is a decision-prose child is unknown: ${prose.error}; nothing was merged and no ref moved.`)
    if (!prose?.isOk || prose.value !== null) {
      return fail(`${child} is not finished: its unit is at ${position?.current?.step.label ?? 'an unreadable step'}, and only a finished child is merged`
        + `${describeCachedFact(record.sessionId, position?.current?.fact ?? undefined, position?.current?.detail ?? undefined)}${prose?.isOk ? `; it is no decision-prose child either: ${prose.value}` : ''}.`)
    }
  }
  // why: a holder is never integrated without the work that lands in it, so its upward merge waits for each descendant settled in its branch.
  const settled = (await port.readFlow({ form: 'branch', branch: child, resolved: [...known], fields: ['unsettled'] })).branch
  if (!settled || settled.kind === 'unreadable') {
    return fail(`whether ${child}'s descendants are settled in it is unknown: ${settled?.why ?? 'the core gave no answer'}. Nothing was merged and no ref moved.`)
  }
  // why: the child's own declaration was read above, so a branch the core finds no declaration on changed since; its descendants are unjudged.
  if (settled.kind === 'absent') {
    return fail(`whether ${child}'s descendants are settled in it is unknown: the core finds no unit declared on ${child} any more; check its declaration, then call merge_child again. Nothing was merged and no ref moved.`)
  }
  const unsettled = settled.value.unsettled ?? []
  if (unsettled.length) {
    return fail(`${child} holds descendants not settled in it: ${describeUnsettled(unsettled)}; merge or close each first. Nothing was merged and no ref moved.`)
  }
  return succeed({ kind: 'ready', branch: child, tip: live, parent, unit: record.unit, lifetimes: lifetimes.value, owned, observe })
}

/**
 * Resolves the one session that speaks for a child branch: the session each declared issue's spawn record names, read from its own record.
 * @param port - The engine calls.
 * @param pair - The child branch and its parent, for the refusals.
 * @param declared - The identities the branch's declarations carry, as the core reads them.
 * @param units - The scope issues' unit branches, whose spawn records the call already read.
 * @returns The authoritative session's record with the issues whose spawn record named it (a declaring session's, naming none, when no spawn
 * record names a session), null when no declaration on the branch names an issue, or the refusal naming the read or the sessions.
 */
async function resolveChildSession(port: EnginePort, pair: { child: string; parent: string }, declared: Identity[], units: Map<number, SpawnedBranch>):
Promise<Result<ChildAuthority | null>> {
  const { child, parent } = pair
  const issues = [...new Set(declared.flatMap(identity => identity.issues))].sort((a, b) => a - b)
  const identity = declared[0]
  if (!issues.length || !identity) return succeed(null)
  const commonRead = await readRecordsCommonDir(port)
  if (commonRead.kind === 'unreadable') return fail(`${describeReadFailure(commonRead.failure)}; nothing was merged and no ref moved.`)
  const sessions: UnitSession[] = []
  const spawned: number[] = []
  const recordedIssues: number[] = []
  for (const issue of issues) {
    // read site: child-merge.resolveChildSession.spawn
    const progress = await readCallSpawn(port, commonRead.value, issue, units)
    if (progress.kind === 'unreadable') return fail(`#${issue}'s spawn record could not be read: ${describeReadFailure(progress.failure)}. Nothing was merged and no ref moved.`)
    if (progress.kind !== 'found') continue
    recordedIssues.push(issue)
    // why: an unreadable or invalid session record throws, naming the file, so it is refused, never taken for an absent session.
    const read = await resolveUnitSession(port, issue, progress.value, child).then(succeed, (error: unknown) => fail(formatErrorLine(error)))
    if (!read.isOk) return fail(`${read.error}; nothing was merged and no ref moved.`)
    const resolved = read.value
    if (resolved.kind === 'not-started') continue
    if (resolved.kind === 'no-record') return fail(`#${issue}'s spawned unit session ${resolved.sessionId} has no unit record yet; nothing was merged and no ref moved.`)
    if (resolved.kind === 'other-unit') return fail(`${child} → ${parent} is no delegated child/parent pair the mod knows: ${resolved.reason}.`)
    sessions.push(resolved.session)
    spawned.push(issue)
  }
  const ids = [...new Set(sessions.map(session => session.sessionId))]
  if (ids.length > 1) return fail(`${child}'s issues name different spawned unit sessions (${ids.join(', ')}), so which one speaks for its unit is unknown; nothing was merged and no ref moved.`)
  const [spawnedSession] = sessions
  if (spawnedSession) return succeed({ session: spawnedSession, spawned, isUnspawned: false, record: spawnedSession })
  const read = (await readUnitFlow(port, identity, ['unit.sessions', 'unit.succession']))
  const owners = read['unit.sessions']
  const succession = read['unit.succession']
  for (const field of [owners, succession]) {
    if (!field || field.kind === 'unreadable') return fail(`${field?.why ?? 'the core gave no answer'}; nothing was merged and no ref moved.`)
  }
  if (recordedIssues.length) {
    // why: with a spawn record but no spawned session, a declaring session still decides the pair checks, and the lifetime read then refuses the unit.
    const declaring = owners?.kind === 'found' ? owners.value[0] : undefined
    if (!declaring) return fail(`${child}'s declaration has no session that declares it, so no session speaks for its unit; nothing was merged and no ref moved.`)
    return succeed({ session: { sessionId: declaring.id, unit: identity }, spawned, isUnspawned: false, record: null })
  }
  // why: a unit spawn never started speaks through the head of its declaration's succession, as its unit state reads it.
  const found = succession?.kind === 'found' ? succession.value : null
  if (found?.kind === 'invalid') return fail(`${child}'s unit succession is invalid: ${found.reason ?? 'unknown'}; nothing was merged and no ref moved.`)
  if (!found?.head) return fail(`${child}'s declaration has no session in its succession, so no session speaks for its unit; nothing was merged and no ref moved.`)
  return succeed({ session: { sessionId: found.head.id, unit: identity }, spawned, isUnspawned: true, record: null })
}

/**
 * Reads an issue's spawn record once for a merge call: a scope issue's from the reading the call already holds, any other from disk.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The issue.
 * @param units - The scope issues' unit branches.
 * @returns The spawn record, absent when none is recorded, or unreadable.
 */
async function readCallSpawn(port: EnginePort, common: string, issue: number, units: Map<number, SpawnedBranch>): Promise<Read<Progress>> {
  const known = units.get(issue)
  const progress = known?.kind === 'found' ? known.value.progress : undefined
  if (progress === undefined) return readSpawnRecord(port, common, issue)
  return progress ? { kind: 'found', value: progress } : { kind: 'absent' }
}

/**
 * Words what the session a child was judged from caches for its current step.
 * @param sessionId - The session.
 * @param fact - The current step's fact.
 * @param detail - The fact's detail.
 * @returns The clause, led by a separator.
 */
function describeCachedFact(sessionId: string, fact: string | undefined, detail: string | undefined): string {
  if (fact === facts.approvalNotCached) return `; the approved comment is not among the issue comments session ${sessionId} caches, and /flow status there refreshes them`
  return `; session ${sessionId} shows ${fact ? `${fact}${detail ? ` (${detail})` : ''}` : 'no fact for it'}`
}

/**
 * Stacks the ready children onto their parent's tip and moves the parent to the top when a gate pass is recorded on its tree; otherwise
 * answers the parent's pending gate or queues one. A finished gate's outcome closes the answer and is consumed.
 * @param port - The engine calls.
 * @param parent - The shared parent branch.
 * @param ready - The children, in stacking order, each bound to its tip.
 * @param integrated - The branches the call found integrated.
 * @param before - Every local branch tip, read once for the call before any check.
 * @param signal - The call's cancellation signal.
 * @returns What was merged, that the gate is queued or pending, or the refusal naming the conflict or the moved tip.
 */
async function mergeStack(port: EnginePort, parent: string, ready: ReadyChild[], integrated: string[], before: Map<string, string>, signal: AbortSignal): Promise<Result<string>> {
  const worktrees = await readWorktrees(port.processes)
  if (!worktrees) {
    return fail(`the worktree list could not be read, so which worktree holds ${parent} is unknown and nothing was merged; `
      + 'check with git worktree list --porcelain, then call merge_child again.')
  }
  const root = worktrees.find(worktree => worktree.branch === `refs/heads/${parent}`)?.root
  // why: every hand-over merges the bound commit, so the user never merges a commit the branch reached after this call read it.
  const handOver = async (children: ReadyChild[]) => `merging it is the user's: ${await composeMergeCommand(port, parent, children.map(child => ({ branch: child.branch, sha: child.tip })))}`
    + (children.length > 1 ? '. Run it as one line: a conflict stops it at that child, and the children after it are not merged.' : '')
  if (!root) return fail(`no worktree holds ${parent}; ${await handOver(ready)}`)
  const status = await readWorktreeStatus(port.processes, root)
  if (status === null) {
    return fail(`the status of ${root} could not be read, so whether it has uncommitted changes is unknown and nothing was merged; `
      + `check with git -C ${quoteArgument(root)} status, then call merge_child again.`)
  }
  if (status !== '') return fail(`${root} has uncommitted changes; ${await handOver(ready)}`)
  const parentTip = before.get(parent)
  if (!parentTip) return fail(`${parent} is not among the local branches read for this call, so nothing was merged; check with git for-each-ref refs/heads, then call merge_child again.`)
  const stack: StackedChild[] = []
  for (const child of ready) {
    const below = stack.at(-1)?.target ?? parentTip
    const conflicts = await readMergeConflicts(port.processes, below, child.tip)
    const onto = below === parentTip ? `${parent}'s tip` : `${parent}'s tip with ${stack.map(entry => entry.child.branch).join(', ')}`
    if (conflicts === null) return fail(`whether ${child.branch} merges cleanly into ${onto} is unreadable (git merge-tree answered neither clean nor conflicted), so nothing was merged; `
      + `check git merge-tree --write-tree ${below} ${child.tip}, then ${await handOver([child])}`)
    if (conflicts.length) return fail(`${child.branch} conflicts with ${onto} (conflicts in ${conflicts.join(', ')}), so nothing was merged: `
      + `the unit can bring the tip in with merge_parent, or ${await handOver([child])}`)
    // why: every child lands as its own merge commit, so one revert undoes one child; it is built with no ref on it, so the parent only moves to a tree Verify passed.
    const target = await buildMergeCommit(port, parent, child.branch, below, child.tip)
    if (!target) return fail(`the merge of ${child.branch} into ${parent} could not be built, so nothing was merged; ${await handOver([child])}`)
    stack.push({ child, target })
  }
  // why: the read, the consume and the create take the record lock together, so no delivery write lands between them and brings a consumed record back.
  const admitted = await withLayerLock(() => admitStack(port, { parent, parentTip, root, stack, ready, integrated }))
  if (admitted.kind === 'answered') return admitted.result
  const moved = await moveParent(port, parent, before, stack, { verified: admitted.verified, signal })
  // why: a stop follows a landed merge, while a refusal or an unknown outcome merged none it can name, so the gate's request stands there.
  const isMerged = moved.isOk || isStopped(moved)
  return withLast(moved, describeLast(parent, admitted.consumed, isMerged ? [...integrated, ...stack.map(entry => entry.child.branch)] : integrated))
}

/**
 * Admits a stack under the record lock: consumes the parent's finished gate, then moves on a recorded pass of the top's tree, answers a
 * pending gate, or queues a new one.
 * @param port - The engine calls.
 * @param admission - The parent, the tip the call read, its worktree, the stack and the children the call names.
 * @returns The answer, or the move with the recorded pass's text.
 */
async function admitStack(port: EnginePort, admission: Admission): Promise<Admitted> {
  const { parent, parentTip, stack, ready } = admission
  const answered = (result: Result<string>, last = ''): Admitted => ({ kind: 'answered', result: withLast(result, last) })
  const existing = await readGate(port, parent)
  if (existing.kind === 'unreadable') return answered(fail(`the merge gate record of ${parent} could not be read (${existing.failure.error}), so nothing was merged and no gate was queued; check ${existing.failure.check}, then call merge_child again.`))
  const record = existing.kind === 'found' ? existing.value : null
  // why: a finished gate never holds its parent; its outcome is answered once and gives way to this call.
  const consumed = record && isFinished(record) ? record : null
  const removed = consumed ? await removeGate(port, consumed) : null
  if (removed && !removed.isOk) return answered(fail(`the last gate for ${parent} ended, but its record could not be removed (${removed.error}), so nothing was merged and no gate was queued; its outcome: ${consumed?.outcome?.text ?? 'not recorded'}`))
  const last = describeLast(parent, consumed, admission.integrated)
  const read = await port.readGateVerdict({ target: stack.at(-1)!.target, base: parentTip })
  // why: the parent moves only inside a call, onto the tree of the commit this call built from the tip it read, once a gate passed on that tree; a pending gate on another tree then goes stale.
  if (read.kind === 'pass') return { kind: 'move', verified: read.text, consumed }
  if (read.kind === 'refused') return answered(fail(`${read.why}\nNothing was merged: this call did not move ${parent}.`), last)
  if (record && !consumed) return answered(await answerPending(port, record, ready), last)
  return answered(await queueGate(port, admission), last)
}

/**
 * Consumes the parent's finished gate when every child it gated is reported integrated, so its outcome never closes a later call's answer.
 * @param port - The engine calls.
 * @param integrated - The children the call found integrated.
 * @returns The consumed outcome's closing line, or empty when nothing was consumed.
 */
async function consumeIntegrated(port: EnginePort, integrated: DoneChild[]): Promise<string> {
  const parent = integrated[0]?.parent
  if (!parent || integrated.some(child => child.parent !== parent)) return ''
  const branches = new Set(integrated.map(child => child.branch))
  return withLayerLock(async () => {
    const read = await readGate(port, parent)
    // why: an unreadable record is left for the next call on the parent, which refuses naming it; only the log keeps it here.
    if (read.kind === 'unreadable') logFailure(port, `merge gate record of ${parent}`, fail(describeReadFailure(read.failure)))
    if (read.kind !== 'found' || !isFinished(read.value) || !read.value.children.every(child => branches.has(child.branch))) return ''
    return (await removeGate(port, read.value)).isOk ? describeLast(parent, read.value, [...branches]) : ''
  })
}

/**
 * Tells a gate whose outcome is settled from a pending one.
 * @param record - The gate.
 * @returns Whether it is finished or delivered.
 */
const isFinished = (record: MergeGateRecord): boolean => record.state === 'finished' || record.state === 'delivered'

/**
 * Words the closing line a consumed gate's outcome adds to the answer, without a request to merge what the answer reports merged.
 * @param parent - The parent branch.
 * @param consumed - The consumed gate, or null when none was.
 * @param merged - The branches the answer reports merged or integrated.
 * @returns The line, or empty.
 */
function describeLast(parent: string, consumed: MergeGateRecord | null, merged: string[]): string {
  if (!consumed) return ''
  return `\n\nThe last gate for ${parent} ended: ${consumed.outcome ? joinOutcome(consumed.outcome.parts, merged) : 'its outcome was not recorded'}`
}

/**
 * Closes an answer with a consumed gate's outcome, keeping whether it is done, refused, stopped or unknown.
 * @param result - The answer.
 * @param last - The closing line, or empty.
 * @returns The answer with the line.
 */
function withLast(result: Result<string>, last: string): Result<string> {
  if (!last) return result
  return result.isOk ? succeed(`${result.value}${last}`) : { ...result, error: `${result.error}${last}` }
}

/**
 * Answers a call on a parent whose gate is queued or running: the same children at the same tips queue nothing and get the gate's state,
 * another stack is refused, and a gate whose owner's liveness is unknown is named with the way out.
 * @param port - The engine calls.
 * @param pending - The parent's pending gate.
 * @param ready - The children this call names.
 * @returns The pending state, or the refusal.
 */
async function answerPending(port: EnginePort, pending: MergeGateRecord, ready: ReadyChild[]): Promise<Result<string>> {
  const gated = nameChildren(pending.children)
  const tree = pending.children.at(-1)!.tree.slice(0, 12)
  const claimed = await describeClaim(port, pending)
  if (claimed) {
    const state = `the gate for ${pending.parent} (${gated}, tree ${tree}) is ${claimed}; nothing was queued`
    return nameChildren(ready) === gated ? succeed(`${state}: its outcome comes as a message.`) : fail(`${state}; recall the gated children once its outcome arrives, then call with ${nameChildren(ready)}.`)
  }
  const run = pending.runId === null ? null : await port.readGateRun(pending.runId)
  if (run?.kind === 'pending' && run.stuck) {
    return fail(`a gate for ${pending.parent} (${gated}, tree ${tree}) waits on a run whose liveness is unknown: ${run.stuck.why}. Nothing was queued; `
      + `${describeStuck(run.stuck.path)}, and merge_child then admits a new gate.`)
  }
  if (nameChildren(ready) === gated) {
    return succeed(`a gate for ${pending.parent} is already ${pending.state} (${gated}, tree ${tree}); nothing more was queued: the outcome comes as a message, then call merge_child again with the same children.`)
  }
  return fail(`a gate for ${pending.parent} is pending (${gated}, tree ${tree}); recall the gated children first once its outcome arrives, then call with ${nameChildren(ready)}. Nothing was queued.`)
}

/**
 * Queues a stack's gate, under the caller's record lock: creates the parent's gate record, owned by this load and process, only while
 * the parent has none, so of two racing calls exactly one queues; the coordinator's tick starts it. A finished gate found there is
 * consumed first.
 * @param port - The engine calls.
 * @param queued - The admission and the top's tree.
 * @returns That the gate was queued, the pending gate that won, why nothing was queued, or unknown when its record cannot be read back.
 */
async function queueGate(port: EnginePort, queued: Admission): Promise<Result<string>> {
  const { parent, parentTip, root, stack } = queued
  const trees = await Promise.all(stack.map(entry => readGitOutput(port.processes, ['rev-parse', `${entry.target}^{tree}`])))
  if (trees.some(entry => !entry)) return fail(`the trees of the merges onto ${parent} could not be read, so nothing was queued; call merge_child again.`)
  const now = await port.now()
  const record: MergeGateRecord = { v: 1, gateId: crypto.randomUUID(), parent, parentTip, root, session: await port.readSessionId(), issue: stack[0]!.child.unit.issues[0]!,
    startedAt: now, mailId: crypto.randomUUID(), state: 'queued', step: 0, runId: null, outcomes: [],
    children: stack.map((entry, index) => ({ branch: entry.child.branch, tip: entry.child.tip, unit: entry.child.unit, target: entry.target, tree: trees[index]! })) }
  const created = await createGate(port, record)
  // why: another writer's finished gate never holds the parent; it is consumed, answered, and this gate created in its place.
  if (created.kind === 'exists' && isFinished(created.record)) {
    const removed = await removeGate(port, created.record)
    if (!removed.isOk) return fail(`the last gate for ${parent} ended, but its record could not be removed (${removed.error}), so nothing was queued; its outcome: ${created.record.outcome?.text ?? 'not recorded'}`)
    return withLast(await queueGate(port, queued), describeLast(parent, created.record, queued.integrated))
  }
  if (created.kind === 'exists') return answerPending(port, created.record, queued.ready)
  if (created.kind === 'absent') return fail(`the gate record of ${parent} could not be created (${created.error}), so nothing was queued; call merge_child again.`)
  if (created.kind === 'unknown') return unknown(`the gate record of ${parent} could not be created (${created.error}), so whether a gate was queued is unknown`, 'plan')
  return succeed(`gate queued for ${parent}: ${nameChildren(record.children)}, tree ${trees.at(-1)!.slice(0, 12)}; the outcome comes as a message, then call merge_child again with the same children.`)
}

/**
 * Moves the parent to the top of a verified stack by a compare-and-set from the tip the call read, brings along the worktree that holds it,
 * closes the integrated children's sessions and records the merge commits as delegated.
 * @param port - The engine calls.
 * @param parent - The parent branch.
 * @param before - Every local branch tip before the call.
 * @param stack - The children to integrate, in order; the last one's target is the verified commit.
 * @param move - How the top's tree passed Verify and the call's signal, read before any ref write.
 * @returns What was merged, or why nothing was.
 */
async function moveParent(port: EnginePort, parent: string, before: Map<string, string>, stack: StackedChild[], move: ParentMove): Promise<Result<string>> {
  const { verified, signal } = move
  const target = stack.at(-1)!.target
  const old = before.get(parent)!
  if (signal.aborted) return fail(`the call was cancelled before the parent move; this call did not move ${parent}.`)
  const ref = `refs/heads/${parent}`
  // why: the worktrees are read again at the move, so the one brought along holds the parent now, never one switched away during the gate.
  const worktrees = await readWorktrees(port.processes)
  if (!worktrees) {
    return fail(`the worktree list could not be read before the move, so whether a worktree holds ${parent} is unknown; nothing was merged and ${parent} stays at ${old}; `
      + 'check with git worktree list --porcelain, then call merge_child again.')
  }
  const holder = worktrees.find(worktree => worktree.branch === ref)?.root
  const status = holder ? await readWorktreeStatus(port.processes, holder) : ''
  if (holder && status !== '') {
    return fail(`${holder} ${status === null ? 'has a status that could not be read' : 'has uncommitted changes'}, so nothing was merged and ${parent} stays at ${old}; `
      + `check with git -C ${quoteArgument(holder)} status, then call merge_child again.`)
  }
  // why: read again under the spawn lock a retirement and a spawn take, so no lifetime changes before the move; it is let go before the closes, which take it.
  const cas = `git update-ref ${ref} ${target} ${old}`
  const moved = await withSpawnLock(port, async (common, _root, held) => {
    const lifetimes = stack.flatMap(entry => entry.child.lifetimes)
    const changed = await findChangedLifetime(port, common, lifetimes) ?? await findChangedOwner(port, stack.flatMap(entry => entry.child.owned), lifetimes)
    if (changed) return fail(changed)
    // why: the compare-and-set moves the parent only from the tip the call read, and never touches whatever branch a worktree holds.
    return succeed(await bracketOutcome(held, `\`${cas}\``, () => runGit(port.processes, ['update-ref', ref, target, old]))
      .catch((error: unknown) => ({ kind: 'rejected' as const, error: formatErrorLine(error) })))
  })
  if (!moved.isOk) return fail(`${moved.error}, so nothing was merged and ${parent} stays at ${old}.`)
  const ran = moved.value
  const failed = { parent, holder, old, stack }
  if (ran.kind === 'lost') return fail(`this process lost the spawn lock before ${cas} ran, so nothing was merged and ${parent} stays at ${old}; call merge_child again.`)
  // why: a call that rejected or whose holder died may have landed, so only the parent's tip read back tells a merge from none.
  if (ran.kind === 'unproven') return answerFailedMove(port, failed, { reason: ran.error, exited: ran.error })
  if (ran.kind === 'rejected') return answerFailedMove(port, failed, { reason: ran.error, exited: `git update-ref failed (${ran.error})` })
  const update = ran.value
  // why: git commits the branch update before the HEAD reflog it appends to the same transaction, so a nonzero exit can follow a landed write.
  if (update.exitCode !== 0) return answerFailedMove(port, failed, { reason: `exit ${update.exitCode}: ${firstLine(update)}`, exited: `git update-ref exited ${update.exitCode} (${firstLine(update)})` })
  const along = holder ? await bringAlong(port, holder, ref, old, target) : ''
  const after = await readLocalBranchTips(port.processes)
  const names = stack.map(entry => entry.child.branch).join(', ')
  const was = stack.length > 1 ? 'were' : 'was'
  if (after?.get(parent) !== target) {
    return stop(`${names} ${was} merged into ${parent} at ${target}, but ${after ? 'its tip is no longer the verified commit' : 'its tip could not be read back'}, `
      + `so it is not recorded as delegated — tell the user.${along}`)
  }
  const { closed, unrecorded } = await settleMerged(port, parent, stack, after)
  if (unrecorded) return stop(`${names} ${was} merged into ${parent} at ${target}, but ${unrecorded}, so it is not recorded as delegated — tell the user.${closed}${along}`)
  const what = stack.length === 1 ? `${names} into ${parent} (merge ${target})` : `${stack.map(entry => `${entry.child.branch} (merge ${entry.target})`).join(', ')} into ${parent}`
  const merged = `Merged ${what}, recorded as delegated. ${verified}.${closed}`
  return along ? stop(`${merged}${along}`) : succeed(merged)
}

/**
 * Brings a worktree's index and files from the parent's old tip to its new one, when that worktree still holds the parent.
 * @param port - The engine calls.
 * @param root - The worktree that held the parent before the move.
 * @param ref - The parent's full ref.
 * @param old - The parent's tip before the move.
 * @param target - The parent's tip after the move.
 * @returns Empty when the worktree followed or no longer holds the parent; otherwise the sentence naming the moved ref, both commits and the command that brings it along.
 */
async function bringAlong(port: EnginePort, root: string, ref: string, old: string, target: string): Promise<string> {
  const shellRoot = quoteArgument(root)
  const recover = `check with git -C ${shellRoot} status, and once nothing there is anyone's own work, bring it along with git -C ${shellRoot} reset --hard ${target}.`
  const head = await runGit(port.processes, ['-C', root, 'symbolic-ref', '-q', 'HEAD']).catch((error: unknown) => formatErrorLine(error))
  if (typeof head === 'string') return `\n${ref} moved from ${old} to ${target}, but whether ${root} still holds it could not be read (${head}), so whether its files followed is unknown; ${recover}`
  // why: exit 1 is a detached HEAD; a worktree that switched away after its status was read keeps the files of what it holds now.
  if (head.exitCode === 1 || (head.exitCode === 0 && head.stdout.trim() !== ref)) return ''
  // why: a read-tree a signal or a timeout ended may have updated all, some or none of the files, so only its exit proves either way.
  const tree = head.exitCode === 0 ? await runGit(port.processes, ['-C', root, 'read-tree', '-u', '-m', old, target]).catch((error: unknown) => formatErrorLine(error)) : null
  if (typeof tree === 'string') return `\n${ref} moved from ${old} to ${target}, but git read-tree did not finish (${tree}), so whether ${root}'s files followed is unknown; ${recover}`
  if (tree?.exitCode === 0) return ''
  const why = tree ? `git read-tree exited ${tree.exitCode}: ${firstLine(tree)}` : `whether it still holds ${ref} could not be read: ${firstLine(head)}`
  return `\n${ref} moved from ${old} to ${target}, but ${root}'s files were not brought along (${why}); ${recover}`
}

/**
 * Names the first line a failed git command printed.
 * @param output - The command's output.
 * @returns Its first line of stderr, else of stdout, else that it printed nothing.
 */
function firstLine(output: ProcessOutput): string {
  return (output.stderr.trim() || output.stdout.trim()).split('\n')[0] || 'no output'
}

/**
 * Judges a failed compare-and-set of the parent by the parent's tip read back. At the verified commit, the merge stands and is recorded
 * like a clean move. Any failed write may have landed, a nonzero exit included, and a tip read back after it proves only what holds now,
 * so an unreadable tip or any tip other than the verified commit leaves whether the children were merged unknown.
 * @param port - The engine calls.
 * @param failed - The parent, the worktree that held it, its tip before the call and the stack.
 * @param update - Why the update-ref failed, and whether its write may have landed.
 * @returns The refusal, the stop naming what stands, or the unknown outcome with how to check.
 */
async function answerFailedMove(port: EnginePort, failed: FailedMove, update: FailedUpdate): Promise<Result<string>> {
  const { parent, holder, old, stack } = failed
  const target = stack.at(-1)!.target
  const { reason } = update
  const failure = `git update-ref refs/heads/${parent} ${target} ${old} failed (${reason})`
  const after = await readLocalBranchTips(port.processes)
  const names = stack.map(entry => entry.child.branch).join(', ')
  const was = stack.length > 1 ? 'were' : 'was'
  const check = `git log -1 ${parent} and plan`
  if (!after) return unknown(`${failure}, and ${parent}'s tip could not be read back, so whether ${names} ${was} merged is unknown`, check)
  const now = after.get(parent)
  if (now !== target) {
    return unknown(`${failure}, and ${parent} ${now ? `now points at ${now}` : 'is no longer among the local branches'}, which proves nothing about the write, `
      + `so whether ${names} ${was} merged is unknown`, check)
  }
  // why: the parent holds the verified commit itself, so the merge is the one Verify passed, unlike a child that moved during the gate.
  const along = holder ? await bringAlong(port, holder, `refs/heads/${parent}`, old, target) : ''
  const { closed, unrecorded } = await settleMerged(port, parent, stack, after)
  const { exited } = update
  return stop(unrecorded
    ? `${names} ${was} merged into ${parent} at ${target} (the verified commit), but ${exited} and the merge is not recorded as delegated (${unrecorded}) — tell the user.${closed}${along}`
    : `${names} ${was} merged into ${parent} at ${target} (the verified commit) and recorded as delegated, but ${exited}; check with git log -1 ${parent}.${closed}${along}`)
}

/**
 * Settles a parent that holds the verified commit: closes the integrated children's sessions and records the merge commits as delegated,
 * unless a child's branch is no longer at the tip the call bound.
 * @param port - The engine calls.
 * @param parent - The parent branch.
 * @param stack - The integrated children, in order.
 * @param after - Every local branch tip, read after the move.
 * @returns The close sentences, and why the merge is not recorded as delegated, empty when it is.
 */
async function settleMerged(port: EnginePort, parent: string, stack: StackedChild[], after: Map<string, string>): Promise<SettledMerge> {
  // why: an integrated unit's idle session holds memory and polls GitHub; closing it keeps everything a later spawn resumes from.
  const closed = (await Promise.all(stack.flatMap(entry => entry.child.unit.issues.map(issue => closeUnitSession(port, issue))))).join('')
  // why: the gating Verify runs for minutes while other units commit and merge their parents' tips; only the pair's own refs decide.
  const isUnmoved = stack.every(entry => entry.child.tip === after.get(entry.child.branch))
  const merges = stack.map(entry => entry.target)
  // why: the parent has moved, so a record write that throws must still be answered as a stop naming the merged tip.
  const unrecorded = !isUnmoved ? 'a child moved' : !merges.length ? ''
    : await recordDelegated(port, merges, parent).then(why => why ?? '', (error: unknown) => `its record was not written (${formatErrorLine(error)})`)
  return { closed, unrecorded }
}

/**
 * Writes the merge commit of a child onto a commit below it, parents in that order, without moving any ref or touching a worktree.
 * @param port - The engine calls.
 * @param parent - The parent branch, named in the message.
 * @param child - The child branch, named in the message.
 * @param below - The parent's tip or the stack's top so far, the first parent.
 * @param childTip - The child's tip, the second parent.
 * @returns The unsigned merge commit, or null when the merge conflicts or git fails.
 */
async function buildMergeCommit(port: EnginePort, parent: string, child: string, below: string, childTip: string): Promise<string | null> {
  const written = await readGitOutput(port.processes, ['merge-tree', '--write-tree', '--name-only', '--no-messages', below, childTip])
  const tree = written?.split('\n')[0]
  if (!tree) return null
  const commit = await runUnsignedGit(port, ['commit-tree'], [tree, '-p', below, '-p', childTip, '-F', '-'], `Merge branch '${child}' into ${parent}\n`)
  return commit.exitCode === 0 ? commit.stdout.trim() || null : null
}

/**
 * Tells whether a judgement holds, an unreadable one never counting.
 * @param judgement - The judgement, undefined for none.
 * @returns Whether it is yes.
 */
function isYes(judgement: Judgement | undefined): boolean {
  return !!judgement && matchJudgement(judgement, { yes: () => true, no: () => false, unreadable: () => false })
}

/**
 * Reads the unit lifetimes a merge judges, refusing a retiring one, a unit no spawn recorded for its own session, and any recorded lifetime
 * with no mail epoch.
 * @param port - The engine calls.
 * @param issues - Each unit the merge binds to, the child's and each declared parent's, with the sessions that declare it: one of its issues'
 * spawn records, whatever its position, must name one of them; and the unit-branch parent's issues, which may have no spawn record.
 * @param units - The scope issues' unit branches the call resolved, whose spawn records are judged as read there.
 * @returns Each issue's lifetime, the owner set on the one that binds a unit, or why the merge is refused: a unit that is being retired, a
 * lifetime that cannot be told, or a spawn record that cannot be read.
 */
async function readLifetimes(port: EnginePort, issues: { owned: OwnedUnit[]; optional: number[] }, units: Map<number, SpawnedBranch>): Promise<Result<Lifetime[]>> {
  const commonRead = await readRecordsCommonDir(port)
  if (commonRead.kind === 'unreadable') return fail(describeReadFailure(commonRead.failure))
  const common = commonRead.value
  const lifetimes: Lifetime[] = []
  const claims: LifetimeClaim[] = [...issues.owned, { issues: issues.optional, owners: null }]
  for (const unit of claims) {
    for (const issue of unit.issues.filter(issue => !lifetimes.some(lifetime => lifetime.issue === issue))) {
      // read site: child-merge.readLifetimes
      const read = await readCallSpawn(port, common, issue, units)
      const lifetime = judgeLifetime(issue, read, false)
      if (!lifetime.isOk) return lifetime
      const session = read.kind === 'found' ? read.value.sessionId ?? null : null
      lifetimes.push({ issue, epoch: lifetime.value, owner: session })
    }
    const { owners } = unit
    // why: another unit's spawn record for a declared issue never binds this one, so its session must be one that declares this exact unit.
    if (owners && !isOwned(lifetimes, unit, owners)) {
      const names = unit.issues.map(issue => `#${issue}`).join(', ')
      return fail(unit.issues.length > 1 ? `${names} have no spawn record naming their unit's session, so which unit lifetime the merge binds to is unknown`
        : `${names} has no spawn record naming its unit's session, so which unit lifetime the merge binds to is unknown`)
    }
  }
  return succeed(lifetimes)
}

/**
 * Judges one spawn-record read as the lifetime a merge binds to.
 * @param issue - The issue.
 * @param read - Its spawn record, read strictly.
 * @param isRequired - Whether the issue must have a recorded lifetime, as one the merge judged recorded must keep it; any other may have no spawn record at all.
 * @returns The mail epoch, null for an issue no spawn recorded, or why the merge is refused.
 */
function judgeLifetime(issue: number, read: Read<Progress>, isRequired: boolean): Result<string | null> {
  if (read.kind === 'unreadable') return fail(describeReadFailure(read.failure))
  if (read.kind === 'absent') return isRequired ? fail(`#${issue} has no spawn record, so which unit lifetime the merge binds to is unknown`) : succeed(null)
  if (read.value.retiring) return fail(describeNoAddress(issue, { kind: 'retiring', stamp: read.value.retiring }))
  return read.value.mailEpoch ? succeed(read.value.mailEpoch) : fail(`#${issue}'s spawn record holds no mail epoch, so which unit lifetime the merge binds to is unknown`)
}

/**
 * Tells which unit lifetime a merge judged has changed since: marked for a retirement, retired and spawned again under another epoch, its
 * spawn record or its epoch gone, or a unit spawned for an issue that had none.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param lifetimes - The lifetimes the merge judged.
 * @returns Why the merge stops, or null when every lifetime is as judged.
 */
async function findChangedLifetime(port: EnginePort, common: string, lifetimes: Lifetime[]): Promise<string | null> {
  for (const { issue, epoch, owner } of lifetimes) {
    // read site: child-merge.findChangedLifetime
    const read = await readSpawnRecord(port, common, issue)
    if (epoch === null && read.kind === 'absent') continue
    const now = judgeLifetime(issue, read, epoch !== null)
    if (!now.isOk) return now.error
    if (now.value !== epoch) return `#${issue}'s unit was ${epoch === null ? 'spawned' : 'retired'} since this call checked it`
    const session = read.kind === 'found' && epoch !== null ? read.value.sessionId ?? null : null
    if (session !== owner) return `#${issue}'s spawn record names another session since this call checked it`
  }
  return null
}

/**
 * Reads, through the core's op 1, the sessions whose mirror declares exactly a unit and holds its entry of the active declaration.
 * @param port - The engine calls.
 * @param identity - The unit.
 * @returns The owning sessions, or why they cannot be read.
 */
async function readOwners(port: EnginePort, identity: Identity): Promise<Result<string[]>> {
  const read = (await readUnitFlow(port, identity, ['unit.sessions']))['unit.sessions']
  if (!read || read.kind === 'unreadable') return fail(read?.why ?? 'the core gave no answer for unit.sessions')
  return succeed(read.kind === 'found' ? read.value.map(each => each.id) : [])
}

/**
 * Reads a unit's active declaration alone, its flow and generation, through the core's op 1.
 * @param port - The engine calls.
 * @param identity - The unit.
 * @returns The declaration, null when none is on disk, or why it cannot be read.
 */
async function readDeclarationOf(port: EnginePort, identity: Identity): Promise<Result<Declared | null>> {
  const read = (await readUnitFlow(port, identity, ['unit.declaration']))['unit.declaration']
  if (!read || read.kind === 'unreadable') return fail(`${identity.branch}'s unit declaration could not be read (${read?.why ?? 'the core gave no answer'})`)
  return succeed(read.kind === 'found' ? read.value : null)
}

/**
 * Reads the declarations on a branch through the core's op 1.
 * @param port - The engine calls.
 * @param branch - The branch.
 * @returns The declarations, none when the branch holds none, or why they cannot be read.
 */
async function readBranchDeclarations(port: EnginePort, branch: string): Promise<Result<WorkingAgreementDeclaration[]>> {
  const read = (await port.readFlow({ form: 'branch', branch, fields: [] })).branch
  if (!read || read.kind === 'unreadable') return fail(read?.why ?? 'the core gave no answer for the branch form')
  return succeed(read.kind === 'found' ? read.value.declarations : [])
}

/**
 * Reads op-1 fields of one unit, named by its exact identity through the unit form, with the session that speaks for it.
 * @param port - The engine calls.
 * @param identity - The unit.
 * @param fields - The fields.
 * @param extra - A pinned tip and whether its observed end is recorded.
 * @param session - The spawned session that speaks for the unit, null to let the core take its succession's head.
 * @returns The fields.
 */
function readUnitFlow(port: EnginePort, identity: Identity, fields: WorkingAgreementField[], extra: { tip?: string; observe?: true } = {},
  session: UnitSession | null = null): Promise<WorkingAgreementFlow> {
  return port.readFlow({ form: 'unit', identity, session, fields, ...extra })
}

/**
 * Tells whether a unit is bound to a lifetime: one of its issues has a recorded lifetime whose spawn record names one of its owners, or,
 * for a unit no spawn recorded, none of its issues has one and the head of its succession is one of its owners.
 * @param lifetimes - The lifetimes read.
 * @param unit - The unit's issues and, when no spawn recorded it, the session that speaks for it.
 * @param unit.issues - The unit's issues.
 * @param unit.speaker - The head of its succession, for a unit no spawn recorded.
 * @param owners - The sessions that own the unit.
 * @returns Whether the unit is bound to a lifetime.
 */
function isOwned(lifetimes: Lifetime[], unit: { issues: number[]; speaker?: string }, owners: string[]): boolean {
  const { issues, speaker } = unit
  if (lifetimes.some(lifetime => issues.includes(lifetime.issue) && lifetime.epoch !== null && !!lifetime.owner && owners.includes(lifetime.owner))) return true
  return !!speaker && owners.includes(speaker) && issues.every(issue => lifetimes.some(lifetime => lifetime.issue === issue && lifetime.epoch === null))
}

/**
 * Tells which unit a merge bound to is no longer owned as judged: declared again under another generation, or no session that its
 * lifetimes' spawn records name holds that generation's entry any more.
 * @param port - The engine calls.
 * @param owned - The units the merge bound to, with the generation judged.
 * @param lifetimes - The lifetimes the merge judged, already checked unchanged.
 * @returns Why the merge stops, or null when every unit is owned as judged.
 */
async function findChangedOwner(port: EnginePort, owned: OwnedUnit[], lifetimes: Lifetime[]): Promise<string | null> {
  if (!owned.length) return null
  for (const unit of owned) {
    const names = unit.issues.map(issue => `#${issue}`).join(', ')
    const active = await readDeclarationOf(port, unit.identity)
    if (!active.isOk) return `${names}'s unit declaration could not be read again (${active.error})`
    if ((active.value?.generation ?? undefined) !== unit.generation) return `${names}'s unit was declared again since this call checked it`
    const owners = await readOwners(port, unit.identity)
    if (!owners.isOk) return `which session owns the merged units could not be read again (${owners.error})`
    if (!isOwned(lifetimes, unit, owners.value)) {
      return `${names}'s unit is no longer held by the session its spawn record names since this call checked it`
    }
  }
  return null
}
