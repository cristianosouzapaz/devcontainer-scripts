import { expect } from 'claude-code/testing'

import { locatePosition } from '../../hooks/core/position'
import { readUnitSlice } from '../../hooks/core/unit-slice'
import { readSession } from '../../hooks/core/session-records'
import type { Identity } from '../../hooks/domain/records'
import type { StepState } from '../../hooks/domain/step-states'
import { hasMovedSinceCut, hashObject, readDefaultRef, readForkPoint, readParentBranch } from '../../hooks/lib/git'
import { readDefaultBase } from '../../hooks/core/unit-state'
import { buildView } from '../../hooks/ui/view-model'
import { buildParentGraph, buildParentPullRequest, buildPullRequest, noFlow, pushedCloseOut } from '../support/builders'
import { declareFlow, readFlowStatus } from '../support/helpers'
import { test } from '../support/kit'
import { parChild, readObservedEndFile, withCommit } from '../support/parallel-worktrees'
import { createTestPort, createWorld, declarationFile, delegatedFile, linearGraph } from '../support/world'
import type { Checkout, Graph, Options, World } from '../support/world'

/** A git fault: the commands that exit 128, and whether it is armed yet. */
interface Fault { commands: string[]; isArmed: boolean }

/** The checkout every slice read here is judged in: child `a` of `par`, cut at `p1`, held by `/repo`. */
const childIdentity = { branch: 'a', issues: [2] }

/** The child's recorded evidence. */
const childUnit = { base: 'p1', baseBranch: 'par', skills: [], verifyRuns: [], runs: [], generation: 'sid:a:1' }

/** The checkout's repository and default branch, as readGit gives them. */
const childGit = { root: '/repo', branch: 'a', head: 'a2', base: 'main', isUpToDate: true }

/**
 * Answers the git commands a fault names, exactly as written after `git --no-optional-locks`, with exit 128 once it is armed.
 * @param fault - The fault.
 * @returns The world's run override.
 */
const failGit = (fault: Fault): Options['failRun'] => argv =>
  fault.isArmed && argv[0] === 'git' && fault.commands.includes(argv.slice(2).join(' ')) ? { exitCode: 128, stderr: 'fatal: lock held' } : undefined

/**
 * Checks out child `a` of `par` in `/repo`.
 * @param change - Changes the graph, such as a branch's creation.
 * @param worktrees - The worktrees git lists.
 * @returns The checkout.
 */
const childCheckout = (change: (graph: Graph) => Graph = graph => graph, worktrees: Checkout['worktrees'] = { '/repo': { branch: 'a' } }): Checkout =>
  ({ branch: 'a', graph: change(buildParentGraph()), worktrees })


// contract: the default ref is origin's full ref, else the local branch's, absent with neither, and unreadable naming the read when git cannot tell
test('the default ref read tells a missing branch from one git cannot read', async (_$, on) => {
  const command = 'for-each-ref --format=%(refname) %(objectname) %(symref) refs/remotes/origin/main'
  const fault = { commands: [command], isArmed: false }
  const checkout = childCheckout()
  const world = createWorld(on, checkout, { session: noFlow, failRun: failGit(fault) })
  const { processes } = createTestPort(world)
  expect(await readDefaultRef(processes, 'main')).toEqual({ kind: 'found', value: 'refs/remotes/origin/main' })
  expect(await readDefaultRef(processes, 'par')).toEqual({ kind: 'found', value: 'refs/heads/par' })
  expect(await readDefaultRef(processes, 'gone')).toEqual({ kind: 'absent' })
  fault.isArmed = true
  expect(await readDefaultRef(processes, 'main')).toEqual({ kind: 'unreadable',
    failure: { what: 'the default ref refs/remotes/origin/main', error: 'fatal: lock held', check: `git ${command}` } })
})

// contract: an absent or expired reflog reads as never moved and no parent, a parent no branch names as none, and exit 128 as a failure
test('the reflog reads tell an absent reflog and a missing parent from a reflog or ref git cannot read', async (_$, on) => {
  const fault = { commands: ['log --walk-reflogs --format=%gs refs/heads/a --', 'show-ref --verify --quiet refs/heads/par'], isArmed: false }
  const checkout = childCheckout(graph => ({ ...graph, created: { a: 'par', b: 'gone' }, moved: ['a'] }))
  const world = createWorld(on, checkout, { session: noFlow, failRun: failGit(fault) })
  const { processes } = createTestPort(world)
  expect(await hasMovedSinceCut(processes, 'a')).toEqual({ isOk: true, value: true })
  expect(await readParentBranch(processes, 'a', 'main')).toEqual({ isOk: true, value: 'par' })
  expect(await hasMovedSinceCut(processes, 'par')).toEqual({ isOk: true, value: false })
  expect(await readParentBranch(processes, 'par', 'main')).toEqual({ isOk: true, value: null })
  expect(await readParentBranch(processes, 'b', 'main')).toEqual({ isOk: true, value: null })
  fault.isArmed = true
  const reflog = 'the reflog of a is unreadable: fatal: lock held; check git reflog refs/heads/a'
  expect(await hasMovedSinceCut(processes, 'a')).toEqual({ isOk: false, error: reflog })
  expect(await readParentBranch(processes, 'a', 'main')).toEqual({ isOk: false, error: reflog })
  fault.commands = ['show-ref --verify --quiet refs/heads/par']
  expect(await readParentBranch(processes, 'a', 'main'))
    .toEqual({ isOk: false, error: 'whether branch par exists is unreadable: fatal: lock held; check git show-ref --verify refs/heads/par' })
})


for (const [read, command, worktrees, unit] of [
  ['tip', 'for-each-ref --format=%(refname) %(objectname) %(symref) refs/heads/a', undefined, childUnit],
  ['ancestry', 'merge-base --is-ancestor p1 a2', undefined, childUnit],
  ['merge-base', 'merge-base refs/heads/par a2', undefined, { ...childUnit, base: undefined }],
  ['fork-point', 'rev-list --first-parent --parents p1 --not a2', undefined, childUnit],
  ['worktrees', 'worktree list --porcelain', undefined, childUnit],
  ['status', '-C /repo status --porcelain=v2 -z --untracked-files=all', undefined, childUnit],
  ['tree', 'rev-parse a2^{tree}', { '/other': { branch: 'main' } }, childUnit],
  ['count', 'rev-list --count p1..a2', undefined, childUnit],
  ['baseTree', 'rev-parse p1^{tree}', undefined, childUnit],
] as const) {
  // contract: a slice read whose inner git read fails returns a failure naming that read, never a slice, and caches no observed end
  test(`a failed ${read} read fails the slice, naming it, and caches no observed end`, async (_$, on) => {
    const world = createWorld(on, childCheckout(undefined, worktrees), { session: noFlow, failRun: failGit({ commands: [command], isArmed: true }) })
    const port = createTestPort(world)
    expect(await readUnitSlice(port, childIdentity, unit, childGit, false)).toEqual(expect.objectContaining({ isOk: false, read }))
    await world.clock.settle()
    expect(await readObservedEndFile(world, childIdentity, 'sid')).toBeUndefined()
  })
}

for (const [name, answer] of [['a broken loose ref', { exitCode: 0, stderr: 'warning: ignoring broken ref refs/heads/a' }], ['a silent exit 1', { exitCode: 1 }]] as const) {
  // contract: regression: a slice tip read that meets a broken loose ref or a silent exit 1 fails the slice as its tip read, never reading the branch as absent
  test(`a slice tip read on ${name} fails the slice, never reading no slice`, async (_$, on) => {
    const command = 'for-each-ref --format=%(refname) %(objectname) %(symref) refs/heads/a'
    const world = createWorld(on, childCheckout(), { session: noFlow, failRun: argv => argv[0] === 'git' && argv.slice(2).join(' ') === command ? answer : undefined })
    expect(await readUnitSlice(createTestPort(world), childIdentity, childUnit, childGit, false))
      .toEqual(expect.objectContaining({ isOk: false, read: 'tip', error: expect.stringContaining(`the tip of a is unreadable: ${'stderr' in answer ? answer.stderr : 'git exited 1'}`) }))
  })
}

// contract: a slice read with no failed read caches the child's end once its write settles, which the cases above are checked against
test('a slice read with no failed read caches the observed end once its write settles', async (_$, on) => {
  const world = createWorld(on, childCheckout(), { session: noFlow })
  expect(await readUnitSlice(createTestPort(world), childIdentity, childUnit, childGit, false)).toEqual(expect.objectContaining({ isOk: true }))
  await world.clock.settle()
  expect(await readObservedEndFile(world, childIdentity, 'sid')).toBe('a2')
})

// contract: with several reads failing, the slice names the first in read order
test('with several reads failing, the slice names the first in read order', async (_$, on) => {
  const commands = ['rev-list --count p1..a2', 'worktree list --porcelain', 'rev-parse p1^{tree}']
  const world = createWorld(on, childCheckout(), { session: noFlow, failRun: failGit({ commands, isArmed: true }) })
  expect(await readUnitSlice(createTestPort(world), childIdentity, childUnit, childGit, false)).toEqual(expect.objectContaining({ isOk: false, read: 'worktrees' }))
})

// contract: a unit on the default branch, or on a branch that does not exist, has no slice, which is never a failure
test('a unit on the default branch or on a missing branch has no slice', async (_$, on) => {
  const world = createWorld(on, childCheckout(), { session: noFlow })
  const port = createTestPort(world)
  expect(await readUnitSlice(port, { branch: 'main', issues: [2] }, childUnit, childGit, false)).toEqual({ isOk: true, value: null })
  expect(await readUnitSlice(port, { branch: 'gone', issues: [2] }, childUnit, childGit, false)).toEqual({ isOk: true, value: null })
})

// contract: a worktree git lists as prunable holds no checkout: the slice reads the end's tree and no status
test('a prunable worktree holds no checkout, so the slice reads the tree of its end', async (_$, on) => {
  const status = '-C /repo status --porcelain=v2 -z --untracked-files=all'
  const world = createWorld(on, childCheckout(), { session: noFlow, failRun: argv => argv.slice(2).join(' ') === 'worktree list --porcelain'
    ? { exitCode: 0, stdout: 'worktree /repo\nHEAD a2\nbranch refs/heads/a\nprunable gitdir file points to non-existent location\n' }
    : failGit({ commands: [status], isArmed: true })?.(argv) })
  const read = await readUnitSlice(createTestPort(world), childIdentity, childUnit, childGit, false)
  expect(read).toEqual({ isOk: true, value: expect.objectContaining({ end: 'a2', commits: 2, isClean: true }) })
})

// contract: a remap whose commit listing fails fails the slice, never reading the base as rewritten
test("a remap whose commit listing exits 128 fails the slice, never reading it as rewritten", async (_$, on) => {
  const checkout: Checkout = { branch: 'feat', graph: {
    commits: {
      a: { parents: [], files: { f: 'a' } }, b: { parents: ['a'], files: { f: 'b' } },
      signed: { parents: ['a'], files: { f: 'b' }, isSigned: true }, c: { parents: ['signed'], files: { f: 'c' }, isSigned: true },
    },
    refs: { main: 'a', 'origin/main': 'a', feat: 'c' },
  } }
  const world = createWorld(on, checkout, { session: noFlow, failRun: failGit({ commands: ['rev-list c --not b'], isArmed: true }) })
  const port = createTestPort(world)
  const diff = await port.processes.run(['git', 'diff-tree', '-r', '--no-commit-id', '-m', 'b'], { timeoutMs: 5000 })
  const key = (await hashObject(port.processes, diff.stdout.trim())).stdout.trim()
  world.files.set(delegatedFile(key), JSON.stringify({ v: 1, key, sha: 'b', branch: 'parent' }))
  const git = { root: '/repo', branch: 'feat', head: 'c', base: 'main', isUpToDate: true }
  expect(await readUnitSlice(port, { branch: 'feat', issues: [3] }, { base: 'b', skills: [], verifyRuns: [], runs: [] }, git, false))
    .toEqual(expect.objectContaining({ isOk: false, read: 'remap' }))
})


// contract: a conclusion held for a child whose end can no longer be read is never returned when the read failed
test("a held child conclusion is never returned while the child's tip read fails", async ($, on) => {
  const fault = { commands: ['for-each-ref --format=%(refname) %(objectname) %(symref) refs/heads/a'], isArmed: false }
  const checkout = childCheckout(graph => ({ ...graph, refs: { ...graph.refs, par: 'ma' } }), { '/repo': { branch: 'a' }, '/par': { branch: 'par' } })
  createWorld(on, checkout, { ...parChild(), prs: [buildParentPullRequest({ number: 9, headRefOid: 'ma' })], failRun: failGit(fault) })
  expect(await readFlowStatus($)).toContain('✓ Integrate · merged #9')
  checkout.graph = withCommit(checkout.graph!, 'a3', ['a2'], 'a')
  fault.isArmed = true
  expect(await readFlowStatus($)).not.toContain('merged #9')
})

for (const [name, change] of [
  ['holds no commit', (graph: Graph): Graph => ({ ...graph, refs: { ...graph.refs, a: 'p1' } })],
  ['is rewritten', (graph: Graph): Graph => withCommit(graph, 'x1', ['c0'], 'a')],
] as const) {
  // contract: a held child conclusion stands for a real slice that holds no deliverable end, by design
  test(`a held child conclusion stands once the child's real slice ${name}`, async ($, on) => {
    const checkout = childCheckout(graph => ({ ...graph, refs: { ...graph.refs, par: 'ma' } }), { '/repo': { branch: 'a' }, '/par': { branch: 'par' } })
    createWorld(on, checkout, { ...parChild(), prs: [buildParentPullRequest({ number: 9, headRefOid: 'ma' })] })
    expect(await readFlowStatus($)).toContain('✓ Integrate · merged #9')
    checkout.graph = change(checkout.graph!)
    expect(await readFlowStatus($)).toContain('✓ Integrate · merged #9')
  })
}


/**
 * Reads the facts the Code, Verify, Commit and PR steps show for the world's session.
 * @param world - The world.
 * @returns Each step's fact and detail, by step id.
 */
async function readSliceFacts(world: World): Promise<Record<string, Pick<StepState, 'fact' | 'detail'>>> {
  const port = createTestPort(world)
  const position = await locatePosition(port, await readSession(port))
  return Object.fromEntries((position?.states ?? []).filter(state => ['code', 'verify', 'commit', 'pr'].includes(state.step.id))
    .map(state => [state.step.id, { fact: state.fact, detail: state.detail }]))
}

// contract: a slice read that fails shows the slice unreadable with its read on Code, Verify, Commit and PR, never push required or re-declare
test('a failed slice read shows the slice unreadable on Code, Verify, Commit and PR, naming the read', async ($, on) => {
  const world = createWorld(on, { branch: 'feat', ahead: 1 }, { failRun: failGit({ commands: ['rev-list --count c0..c1'], isArmed: true }) })
  await world.ready
  const detail = 'the commit count of c0..c1 is unreadable: fatal: lock held; check git rev-list --count c0..c1'
  expect(await readSliceFacts(world)).toEqual(Object.fromEntries(['code', 'verify', 'commit', 'pr'].map(id => [id, { fact: 'slice unreadable', detail }])))
  expect(await readFlowStatus($)).toContain(`Slice       unreadable — ${detail}`)
})

// contract: an ancestry git cannot answer shows the history unreadable on Code, Verify, Commit and PR, never rewritten or re-declare
test('an ancestry git cannot answer shows the history unreadable, never rewritten', async ($, on) => {
  const world = createWorld(on, { branch: 'feat', ahead: 1 }, { unit: { base: 'c0' }, failRun: failGit({ commands: ['merge-base --is-ancestor c0 c1'], isArmed: true }) })
  await world.ready
  const facts = await readSliceFacts(world)
  for (const id of ['code', 'verify', 'commit', 'pr']) expect(facts[id]?.fact).toBe('history unreadable')
  const status = await readFlowStatus($) ?? ''
  expect(status).toContain("Branch      history unreadable: whether c0 is still in feat's history is unknown — fatal: lock held; check git merge-base --is-ancestor c0 c1")
  expect(status).not.toMatch(/rewritten|re-declare/)
})


/**
 * Reads what a declaration writes for an identity: its declaration file and the session's entries, as text.
 * @param world - The world.
 * @param identity - The identity.
 * @returns The declaration file, or undefined, and the session record.
 */
async function readWritten(world: World, identity: Identity): Promise<[string | undefined, string]> {
  return [world.files.get(await declarationFile(identity)), JSON.stringify(world.sessions.get('sid'))]
}

// contract: a re-declaration of a concluded child whose branch ref read fails refuses naming that read, HEAD's, never GitHub, and keeps the unit's evidence
test("a child re-declared while its tip read fails is refused naming the read, and keeps its evidence", async ($, on) => {
  const fault = { commands: ['for-each-ref --format=%(refname) %(objectname) %(symref) refs/heads/a'], isArmed: false }
  const checkout = childCheckout(graph => ({ ...graph, refs: { ...graph.refs, par: 'ma' } }), { '/repo': { branch: 'a' }, '/par': { branch: 'par' } })
  const world = createWorld(on, checkout, { ...parChild(), unit: { ...parChild().unit, approval: 'old' }, issueLabels: { 1: ['ready-for-agent'] },
    prs: [buildParentPullRequest({ number: 9, headRefOid: 'ma' })], failRun: failGit(fault) })
  expect(await readFlowStatus($)).toContain('✓ Integrate · merged #9')
  checkout.graph = withCommit(checkout.graph!, 'a3', ['a2'], 'a')
  const identity = world.sessions.get('sid')!.units[0]!.identity
  const before = await readWritten(world, identity)
  fault.isArmed = true
  const deny = (await declareFlow($, 'small-feature', [1])).deny
  expect(deny).toContain('Cannot read HEAD: fatal: lock held; check git for-each-ref --format=%(refname) %(objectname) %(symref) refs/heads/a')
  expect(deny).not.toContain('GitHub unreachable')
  expect(await readWritten(world, identity)).toEqual(before)
  expect(world.sessions.get('sid')!.units[0]).toEqual(expect.objectContaining({ approval: 'old', skips: parChild().unit!.skips }))
})

// contract: a re-declaration whose own slice read fails is refused before the frozen guard, writing nothing
test('a re-declaration whose worktree list fails is refused, and writes nothing', async ($, on) => {
  const fault = { commands: ['worktree list --porcelain'], isArmed: false }
  const world = createWorld(on, { branch: 'feat', ahead: 1 }, { failRun: failGit(fault) })
  await world.ready
  const identity = world.sessions.get('sid')!.units[0]!.identity
  const before = await readWritten(world, identity)
  fault.isArmed = true
  expect((await declareFlow($, 'small-feature', [1])).deny).toContain("Cannot read the unit's slice: the worktree list is unreadable: fatal: lock held")
  expect(await readWritten(world, identity)).toEqual(before)
})

// contract: a new unit on a branch whose previous unit's slice cannot be read is refused before the empty-previous guard, writing nothing
test("a new unit is refused while the previous unit's slice cannot be read, and writes nothing", async ($, on) => {
  const fault = { commands: ['merge-base --is-ancestor c0 c1'], isArmed: false }
  const world = createWorld(on, { branch: 'feat', ahead: 1 }, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] }, failRun: failGit(fault) })
  expect((await declareFlow($, 'small-feature')).deny).toBeUndefined()
  const identity = { branch: 'feat', issues: [1] }
  const before = await readWritten(world, identity)
  fault.isArmed = true
  expect((await declareFlow($, 'large-feature', [1])).deny).toContain("Cannot read the previous unit's slice: whether c0 is in c1's history is unreadable")
  expect(await readWritten(world, identity)).toEqual(before)
})

// contract: attaching a produced issue to an issue-less unit whose slice cannot be read is refused, writing nothing
test('an issue attached to an issue-less unit whose worktree list fails is refused, and writes nothing', async ($, on) => {
  const fault = { commands: ['worktree list --porcelain'], isArmed: false }
  const world = createWorld(on, { branch: 'feat', ahead: 1 }, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] }, failRun: failGit(fault) })
  expect((await declareFlow($, 'small-feature')).deny).toBeUndefined()
  const identity = { branch: 'feat', issues: [1] }
  const before = await readWritten(world, identity)
  fault.isArmed = true
  expect((await declareFlow($, 'small-feature', [1])).deny).toContain("Cannot read the previous unit's conclusion: the worktree list is unreadable: fatal: lock held")
  expect(await readWritten(world, identity)).toEqual(before)
})

// contract: a first declaration on a branch with no PR whose reflog read fails is refused, writing no declaration
test('a first declaration whose reflog read exits 128 is refused, writing nothing', async ($, on) => {
  const world = createWorld(on, { branch: 'feat', ahead: 1 }, { session: noFlow,
    failRun: failGit({ commands: ['log --walk-reflogs --format=%gs refs/heads/feat --'], isArmed: true }) })
  const identity = { branch: 'feat', issues: [1] }
  await world.ready
  const before = await readWritten(world, identity)
  expect((await declareFlow($, 'small-feature', [1])).deny).toContain('Cannot read the parent branch of feat: the reflog of feat is unreadable: fatal: lock held; check git reflog refs/heads/feat — retry.')
  expect(await readWritten(world, identity)).toEqual(before)
})

// contract: a declaration whose base merge-base read exits 128 is refused as an unreadable unit base, writing nothing
test('a declaration whose base merge-base read exits 128 is refused, writing nothing', async ($, on) => {
  // why: a rewritten base is recomputed from the base branch, and the slice, bounded by the recorded base, read no merge-base of its own.
  const graph = withCommit(linearGraph({ feat: 1 }), 'z', ['c0'], 'other')
  const world = createWorld(on, { branch: 'feat', graph }, { unit: { base: 'z' }, failRun: failGit({ commands: ['merge-base refs/remotes/origin/main c1'], isArmed: true }) })
  await world.ready
  const identity = world.sessions.get('sid')!.units[0]!.identity
  const before = await readWritten(world, identity)
  expect((await declareFlow($, 'small-feature', [1])).deny).toContain('Cannot read unit base — the merge-base of refs/remotes/origin/main and c1 is unreadable: fatal: lock held')
  expect(await readWritten(world, identity)).toEqual(before)
})

// contract: a working tree whose capture fails fails the slice as its tree read, never a slice
test('a failed working-tree capture fails the slice as its tree read', async (_$, on) => {
  const command = '-C /repo rev-parse --path-format=absolute --git-path index --show-object-format'
  const world = createWorld(on, childCheckout(), { session: noFlow, failRun: failGit({ commands: [command], isArmed: true }) })
  expect(await readUnitSlice(createTestPort(world), childIdentity, childUnit, childGit, false)).toEqual(expect.objectContaining({ isOk: false, read: 'tree' }))
})

// contract: a fork-point read whose local and origin copies both fail reports the local copy's failure, the first in read order
test("a fork point whose two copies both fail reports the local copy's failure", async (_$, on) => {
  const answers: Record<string, string> = { 'for-each-ref --format=%(refname) %(objectname) %(symref) refs/heads/par': 'fatal: local', 'for-each-ref --format=%(refname) %(objectname) %(symref) refs/remotes/origin/par': 'fatal: remote' }
  const fault = { isArmed: true }
  const world = createWorld(on, childCheckout(graph => ({ ...graph, refs: { ...graph.refs, 'origin/par': 'p1' } })), { session: noFlow,
    failRun: argv => fault.isArmed && answers[argv.slice(2).join(' ')] ? { exitCode: 128, stderr: answers[argv.slice(2).join(' ')] } : undefined })
  const { processes } = createTestPort(world)
  expect(await readForkPoint(processes, 'par', 'a2')).toEqual({ isOk: false, error: 'the ref refs/heads/par is unreadable: fatal: local; check git for-each-ref --format=%(refname) %(objectname) %(symref) refs/heads/par' })
  delete answers['for-each-ref --format=%(refname) %(objectname) %(symref) refs/heads/par']
  expect(await readForkPoint(processes, 'par', 'a2')).toEqual({ isOk: false, error: 'the ref refs/remotes/origin/par is unreadable: fatal: remote; check git for-each-ref --format=%(refname) %(objectname) %(symref) refs/remotes/origin/par' })
})

// contract: a remap whose change hash cannot even run fails the slice as its remap read, never throwing
test('a remap whose hash-object run is rejected fails the slice as its remap read', async (_$, on) => {
  const fault = { isArmed: false }
  const checkout: Checkout = { branch: 'feat', graph: {
    commits: {
      a: { parents: [], files: { f: 'a' } }, b: { parents: ['a'], files: { f: 'b' } },
      signed: { parents: ['a'], files: { f: 'b' }, isSigned: true }, c: { parents: ['signed'], files: { f: 'c' }, isSigned: true },
    },
    refs: { main: 'a', 'origin/main': 'a', feat: 'c' },
  } }
  const world = createWorld(on, checkout, { session: noFlow,
    beforeRun: argv => fault.isArmed && argv.includes('hash-object') ? Promise.reject(new Error('spawn failed')) : undefined })
  const port = createTestPort(world)
  const diff = await port.processes.run(['git', 'diff-tree', '-r', '--no-commit-id', '-m', 'b'], { timeoutMs: 5000 })
  const key = (await hashObject(port.processes, diff.stdout.trim())).stdout.trim()
  world.files.set(delegatedFile(key), JSON.stringify({ v: 1, key, sha: 'b', branch: 'parent' }))
  fault.isArmed = true
  const git = { root: '/repo', branch: 'feat', head: 'c', base: 'main', isUpToDate: true }
  expect(await readUnitSlice(port, { branch: 'feat', issues: [3] }, { base: 'b', skills: [], verifyRuns: [], runs: [] }, git, false))
    .toEqual(expect.objectContaining({ isOk: false, read: 'remap' }))
})

// contract: the default base read keeps why its ref could not be read, never only that the repository is unreadable
test('the default base read keeps the failed ref read as its cause', async (_$, on) => {
  const command = 'for-each-ref --format=%(refname) %(objectname) %(symref) refs/remotes/origin/main'
  // why: the git state reads the same ref first, as origin/HEAD's target; the second read is the default ref's own.
  const seen = { count: 0 }
  const world = createWorld(on, childCheckout(), { session: noFlow,
    failRun: argv => argv.slice(2).join(' ') === command && ++seen.count === 2 ? { exitCode: 128, stderr: 'fatal: lock held' } : undefined })
  await world.ready
  expect(await readDefaultBase(createTestPort(world)))
    .toEqual({ isOk: false, error: `the default ref refs/remotes/origin/main is unreadable: fatal: lock held; check git ${command}` })
})

// contract: the pane's Branch row says the history is unreadable when the slice's ancestry read failed
test('the Branch row shows the history unreadable when an ancestry read fails', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat', ahead: 1 }, { unit: { base: 'c0' }, failRun: failGit({ commands: ['merge-base --is-ancestor c0 c1'], isArmed: true }) })
  await world.ready
  const port = createTestPort(world)
  const session = await readSession(port)
  const position = await locatePosition(port, session)
  if (!position) throw new Error('no position')
  expect(buildView(session, position, null, false).meta).toContainEqual(expect.objectContaining({ key: 'Branch', suffix: 'history unreadable' }))
})

// contract: a slice that cannot be read leaves the PR facts unjudged, so no "push required" is carried in the evidence
test('a failed slice read carries no push-required PR fact, even with an open PR', async (_$, on) => {
  const fault = { commands: ['rev-list --count c0..c1'], isArmed: false }
  const world = createWorld(on, { branch: 'feat', ahead: 1 }, { ...pushedCloseOut, prs: [buildPullRequest({ headRefOid: 'c0' })],
    failRun: failGit(fault) })
  await world.ready
  const port = createTestPort(world)
  expect((await locatePosition(port, await readSession(port), false, true))?.prFactCode).toBe('push-required')
  fault.isArmed = true
  const position = await locatePosition(createTestPort(world), await readSession(port), false, true)
  expect(position?.prFact).toBeUndefined()
  expect(position?.prFactCode).toBeUndefined()
})

// contract: a parent branch whose existence check fails refuses the declaration naming that check, never the reflog
test("a declaration whose parent branch's existence check exits 128 is refused naming that check", async ($, on) => {
  createWorld(on, { branch: 'b', graph: buildParentGraph(), worktrees: { '/repo': { branch: 'b' } } }, { session: noFlow,
    failRun: failGit({ commands: ['show-ref --verify --quiet refs/heads/par'], isArmed: true }) })
  expect((await declareFlow($, 'small-feature', [1])).deny)
    .toContain('Cannot read the parent branch of b: whether branch par exists is unreadable: fatal: lock held; check git show-ref --verify refs/heads/par — retry.')
})

// contract: a GitHub read that fails a declaration keeps its own advice, never the retry a failed git read gets
test("a declaration refused over a failed GitHub comparison carries no git retry advice", async ($, on) => {
  const checkout = childCheckout(graph => ({ ...graph, refs: { ...graph.refs, par: 'ma' } }), { '/repo': { branch: 'a' }, '/par': { branch: 'par' } })
  createWorld(on, checkout, { ...parChild(), issueLabels: { 1: ['ready-for-agent'] }, prs: [buildParentPullRequest({ number: 9, headRefOid: 'p2' })],
    failing: 'gh api repos/{owner}/{repo}/compare/a2...p2' })
  const deny = (await declareFlow($, 'small-feature', [1])).deny ?? ''
  expect(deny).toContain("Cannot read the unit's conclusion")
  expect(deny).not.toContain('— retry.')
})
