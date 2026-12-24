import type { Engine } from 'claude-code/testing'
import { expect } from 'claude-code/testing'

import { test } from '../support/kit'
import { buildWriteCall, noFlow, pushedCloseOut } from '../support/builders'
import { declareFlow } from '../support/helpers'
import { createTestPort, createWorld, linearGraph } from '../support/world'
import type { Checkout, Graph, Options, World } from '../support/world'
import { readGit } from '../../hooks/core/repository-pure'
import { locatePosition, readUnitFlow } from '../../hooks/core/position'
import { readSession } from '../../hooks/core/session-records'
import { readDefaultBase } from '../../hooks/core/unit-state-pure'
import { describeRequirement } from '../../hooks/domain/requirements'
import { readForkPoint } from '../../hooks/lib/git'

/** A git answer a test gives in place of the world. */
interface Answer { exitCode: number; stdout?: string; stderr?: string }

/** One sub-read of the git state, the command that fails it alone, and what the state's failure then names. */
interface SubRead { name: string; command: string | RegExp; what: string; check: string; checkout?: Checkout }

/** git's answer to every ref read when `packed-refs` holds a garbage line, while `rev-parse --show-toplevel` still exits 0 (git 2.39.5). */
const corruptPackedRefs = 'fatal: unexpected line in .git/packed-refs: garbage'

/** The killed or failed git answer the seam tests inject. */
const lockHeld: Answer = { exitCode: 128, stderr: 'fatal: lock held' }

/** A silent exit 1, which is also how the engine reads a git ended by a signal. */
const silent: Answer = { exitCode: 1 }

/** A detached checkout at the first commit. */
const detached: Checkout = { branch: 'HEAD', head: 'c0', worktrees: { '/repo': { branch: 'HEAD', head: 'c0' } } }

/** Each sub-read after the root, in the fixed order, with the failure it gives the state. */
const subReads: SubRead[] = [
  { name: 'the branch read', command: 'symbolic-ref -q HEAD', what: 'the checkout branch', check: 'git symbolic-ref -q HEAD' },
  { name: 'the head read on a branch', command: exactRef('refs/heads/feat'), what: 'HEAD', check: `git ${exactRef('refs/heads/feat')}` },
  { name: 'the head read when detached', command: 'rev-parse --verify -q HEAD', what: 'HEAD', check: 'git rev-parse --verify -q HEAD', checkout: detached },
  { name: "origin/HEAD's symbolic-ref", command: 'symbolic-ref -q refs/remotes/origin/HEAD', what: 'the default-branch candidate refs/remotes/origin/HEAD',
    check: 'git symbolic-ref -q refs/remotes/origin/HEAD' },
  { name: "origin/HEAD's target", command: exactRef('refs/remotes/origin/main'), what: 'the default-branch candidate refs/remotes/origin/HEAD',
    check: `git ${exactRef('refs/remotes/origin/main')}` },
  { name: "origin/HEAD's listing", command: exactRef('refs/remotes/origin/HEAD'), what: 'the default-branch candidate refs/remotes/origin/HEAD',
    check: `git ${exactRef('refs/remotes/origin/HEAD')}`, checkout: { branch: 'feat', graph: graphWithout(['origin/main']) } },
  ...['refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/heads/main', 'refs/heads/master'].map(ref => ({
    name: `the candidate ${ref}`, command: exactRef(ref), what: `the default-branch candidate ${ref}`, check: `git ${exactRef(ref)}`,
    checkout: { branch: 'feat', graph: graphWithout(ref === 'refs/heads/master' ? [] : ['master']) } })),
  { name: 'the upstream listing', command: upstreamOf('feat'), what: 'the upstream of feat', check: `git ${upstreamOf('feat')}` },
  { name: 'the upstream ref', command: exactRef('refs/remotes/origin/feat'), what: 'the upstream of feat', check: `git ${exactRef('refs/remotes/origin/feat')}` },
  { name: 'the upstream count', command: /^rev-list --count \S+\.\.HEAD$/, what: 'the upstream of feat', check: 'git rev-list --count c0..HEAD' },
]

/**
 * Words git's warning beside a broken loose ref, printed with exit 0 by for-each-ref (git 2.39.5).
 * @param ref - The broken ref.
 * @returns The warning.
 */
function brokenRef(ref: string): string {
  return `warning: ignoring broken ref ${ref}`
}

/**
 * Words the exact-ref listing of a ref, as the mod runs it after `git --no-optional-locks`.
 * @param ref - The full ref.
 * @returns The command.
 */
function exactRef(ref: string): string {
  return `for-each-ref --format=%(refname) %(objectname) %(symref) ${ref}`
}

/**
 * Words the upstream listing of a branch, as the mod runs it.
 * @param branch - The branch.
 * @returns The command.
 */
function upstreamOf(branch: string): string {
  return `for-each-ref --format=%(refname) %(upstream) refs/heads/${branch}`
}

/**
 * Builds a graph with no origin/HEAD and none of the default-branch candidates but `kept`, on branch `feat`.
 * @param kept - The candidate graph keys to keep, such as `master`.
 * @returns The graph.
 */
function graphWithout(kept: string[]): Graph {
  const graph = linearGraph({ feat: 1 })
  const candidates = ['main', 'master', 'origin/main', 'origin/master']
  const refs = Object.fromEntries(Object.entries({ ...graph.refs, master: 'c0', 'origin/master': 'c0' })
    .filter(([key]) => !candidates.includes(key) || kept.includes(key)))
  return { ...graph, refs, symrefs: {} }
}

/**
 * Tells whether an argv runs the git command, as written after `git --no-optional-locks`.
 * @param argv - The argv.
 * @param command - The command, or a pattern it matches.
 * @returns Whether it does.
 */
function runs(argv: readonly string[], command: string | RegExp): boolean {
  return argv[0] === 'git' && (typeof command === 'string' ? argv.slice(2).join(' ') === command : command.test(argv.slice(2).join(' ')))
}

/**
 * Builds a world whose git answers the given commands in place of the model.
 * @param on - The test's hook registration.
 * @param faults - Each command, or pattern, and git's answer to it.
 * @param checkout - The checkout; `feat` on the default linear graph when omitted.
 * @param options - Further world options.
 * @returns The world.
 */
function faultyWorld(on: Parameters<typeof createWorld>[0], faults: [string | RegExp, Answer][], checkout: Checkout = { branch: 'feat' },
  options: Options = {}): World {
  return createWorld(on, checkout, { ...options, failRun: argv => faults.find(([command]) => runs(argv, command))?.[1] })
}

// contract: regression: with every ref read failing, readGit is unreadable naming the failed sub-read and its check, never found with fallback values or the root's check
test('readGit is unreadable naming the failed sub-read when every ref read fails beside a readable root', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat' }, {
    failRun: argv => argv[0] === 'git' && !argv.includes('--show-toplevel') ? { exitCode: 128, stderr: corruptPackedRefs } : undefined,
  })
  const read = await readGit(createTestPort(world))
  expect(read.kind).toBe('unreadable')
  const failure = read.kind === 'unreadable' ? read.failure : undefined
  expect(failure?.what).not.toBe('the repository root')
  expect(failure?.check).not.toBe('git rev-parse --show-toplevel')
  expect(failure?.error).toContain(corruptPackedRefs)
})

// contract: new contract: with every read succeeding, the state is found with each field
test('readGit reads every field of a healthy checkout', async (_$, on) => {
  expect(await readGit(createTestPort(createWorld(on, { branch: 'feat' })))).toEqual({ kind: 'found',
    value: { root: '/repo', branch: 'feat', head: 'c0', base: 'main', isUpToDate: true } })
})

for (const { name, command, what, check, checkout } of subReads) {
  // contract: new contract: a sub-read that fails alone, every earlier read succeeding, makes the state unreadable with that read's what and check, never the root's
  test(`readGit is unreadable naming ${name} when it fails alone`, async (_$, on) => {
    const world = faultyWorld(on, [[command, lockHeld]], checkout)
    expect(await readGit(createTestPort(world))).toEqual({ kind: 'unreadable', failure: { what, error: 'fatal: lock held', check } })
    expect(world.runs.some(run => typeof command === 'string' ? run === `git ${command}` : command.test(run.slice(4)))).toBe(true)
  })
}

// contract: new contract: with two reads failing, the state names the first in the fixed order
test('readGit names the first failed read when two fail', async (_$, on) => {
  const world = faultyWorld(on, [[upstreamOf('feat'), lockHeld], ['symbolic-ref -q HEAD', { exitCode: 128, stderr: 'fatal: first' }]])
  expect(await readGit(createTestPort(world))).toMatchObject({ kind: 'unreadable', failure: { what: 'the checkout branch', error: 'fatal: first' } })
})

// contract: regression: a silent exit 1 of symbolic-ref on a branch is no detached HEAD: the fallback, which names the branch, proves nothing, so the state is unreadable
test('a silent exit 1 of symbolic-ref -q HEAD on a branch is unreadable, never detached', async (_$, on) => {
  const world = faultyWorld(on, [['symbolic-ref -q HEAD', silent]])
  expect(await readGit(createTestPort(world))).toEqual({ kind: 'unreadable',
    failure: { what: 'the checkout branch', error: 'git exited 1', check: 'git symbolic-ref -q HEAD' } })
  expect(world.runs).toContain('git rev-parse --symbolic-full-name HEAD')
})

// contract: preservation: a detached HEAD is proven by rev-parse --symbolic-full-name printing HEAD after symbolic-ref's exit 1, which ran
test('a detached HEAD is proven by the fallback read and reads as HEAD', async (_$, on) => {
  const world = faultyWorld(on, [['symbolic-ref -q HEAD', silent]], detached)
  expect(await readGit(createTestPort(world))).toMatchObject({ kind: 'found', value: { branch: 'HEAD', head: 'c0', isUpToDate: false } })
  expect(world.runs).toContain('git rev-parse --symbolic-full-name HEAD')
})

// contract: regression: on a detached checkout, a failed rev-parse --symbolic-full-name HEAD after symbolic-ref's silent exit 1 is unreadable naming that fallback read, never detached or the symbolic-ref
test('a failed fallback read after symbolic-ref exits 1 on a detached checkout is unreadable naming the fallback', async (_$, on) => {
  const world = faultyWorld(on, [['symbolic-ref -q HEAD', silent], ['rev-parse --symbolic-full-name HEAD', lockHeld]], detached)
  expect(await readGit(createTestPort(world))).toEqual({ kind: 'unreadable',
    failure: { what: 'the checkout branch', error: 'fatal: lock held', check: 'git rev-parse --symbolic-full-name HEAD' } })
})

for (const [name, command] of [['the head read', exactRef('refs/heads/feat')], ['a candidate read', exactRef('refs/remotes/origin/main')]] as const) {
  // contract: regression: a silent exit 1 of a ref read is never taken as absent, so neither an unborn branch nor the next candidate stands in for it
  test(`a silent exit 1 of ${name} is unreadable, never absent`, async (_$, on) => {
    expect(await readGit(createTestPort(faultyWorld(on, [[command, silent]])))).toMatchObject({ kind: 'unreadable', failure: { error: 'git exited 1', check: `git ${command}` } })
  })
}

// contract: regression: origin/HEAD's symbolic-ref exiting 1 beside a listed symbolic origin/HEAD proves nothing, so the state is unreadable
test("a silent exit 1 of origin/HEAD's symbolic-ref beside a symbolic origin/HEAD is unreadable", async (_$, on) => {
  const world = faultyWorld(on, [['symbolic-ref -q refs/remotes/origin/HEAD', silent]])
  expect(await readGit(createTestPort(world))).toEqual({ kind: 'unreadable', failure: { what: 'the default-branch candidate refs/remotes/origin/HEAD',
    error: 'git exited 1', check: 'git symbolic-ref -q refs/remotes/origin/HEAD' } })
  expect(world.runs).toContain(`git ${exactRef('refs/remotes/origin/HEAD')}`)
})

// contract: preservation: with no origin/HEAD listed, symbolic-ref's exit 1 is proven absent by the listing, which ran, and the next candidate is the base
test("an absent origin/HEAD, proven by the listing, leaves the base to the next candidate", async (_$, on) => {
  const world = faultyWorld(on, [], { branch: 'feat', graph: graphWithout(['origin/master']) })
  expect(await readGit(createTestPort(world))).toMatchObject({ kind: 'found', value: { base: 'master' } })
  expect(world.runs).toContain(`git ${exactRef('refs/remotes/origin/HEAD')}`)
})

// contract: regression: a write on the default branch master whose candidate read fails is refused naming that read, never allowed under a fallback base
test('a Write on master whose default-branch candidate read fails is refused naming the read', async ($, on) => {
  const graph: Graph = { ...graphWithout(['master', 'origin/master']), symrefs: { 'refs/remotes/origin/HEAD': 'refs/remotes/origin/master' } }
  const fault = { isArmed: true }
  createWorld(on, { branch: 'master', graph }, { session: noFlow,
    failRun: argv => fault.isArmed && runs(argv, 'symbolic-ref -q refs/remotes/origin/HEAD') ? lockHeld : undefined })
  const refused = (await $.tool.call(buildWriteCall('src/a.ts'))).deny
  expect(refused).toContain('the default-branch candidate refs/remotes/origin/HEAD is unreadable: fatal: lock held; check git symbolic-ref -q refs/remotes/origin/HEAD')
  expect(refused).not.toContain('rev-parse --show-toplevel')
  fault.isArmed = false
  expect((await $.tool.call(buildWriteCall('src/a.ts'))).deny).toContain('writing on the default branch (master)')
})

// contract: regression: declare_flow with the head read failing refuses naming HEAD and its check, never asking for a commit
test('declare_flow with the head read failing refuses naming HEAD and its check', async ($, on) => {
  faultyWorld(on, [[exactRef('refs/heads/feat'), lockHeld]], { branch: 'feat' }, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] } })
  const deny = (await declareFlow($, 'small-feature', [1])).deny ?? ''
  expect(deny).toContain(`Cannot read HEAD: fatal: lock held; check git ${exactRef('refs/heads/feat')}`)
  expect(deny).not.toContain('check out a branch with a commit first')
})

// contract: regression: declare_flow takes the checkout from the git state: a failed symbolic-ref probe of its own never asks to check out a branch, and a failed branch read refuses naming that read and its check
test('declare_flow on a branch whose symbolic-ref fails refuses naming the read, never asking to check out a branch', async ($, on) => {
  const fault = { command: /^symbolic-ref --short -q HEAD$/ }
  createWorld(on, { branch: 'feat' }, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] },
    failRun: argv => runs(argv, fault.command) ? { exitCode: 128, stderr: 'fatal: bad ref' } : undefined })
  expect((await declareFlow($, 'small-feature', [1])).deny ?? '').not.toContain('check out a branch first')
  fault.command = /^symbolic-ref (?:--short )?-q HEAD$/
  const deny = (await declareFlow($, 'small-feature', [1])).deny ?? ''
  expect(deny).toContain('Cannot read the checkout branch: fatal: bad ref; check git symbolic-ref -q HEAD')
  expect(deny).not.toContain('check out a branch first')
})

// contract: regression: with the upstream read failing, the PR step's git-unreadable row names that read and its check, and its recommendation names the check, never push the branch or git status
test("the PR step names the failed upstream read and its check, never push the branch", async (_$, on) => {
  const world = faultyWorld(on, [[upstreamOf('feat'), lockHeld]], { branch: 'feat', ahead: 1 }, pushedCloseOut)
  const port = createTestPort(world)
  const session = await readSession(port)
  const position = await locatePosition(port, session, true)
  const pr = position?.states.find(state => state.step.id === 'pr')
  expect(pr).toMatchObject({ fact: 'git state unreadable', factCode: 'git-unreadable',
    detail: `the upstream of feat is unreadable: fatal: lock held; check git ${upstreamOf('feat')}` })
  const requirement = position && pr ? describeRequirement(pr, session, position) : ''
  expect(requirement).toContain(`check \`git ${upstreamOf('feat')}\``)
  expect(requirement).not.toContain('push the branch')
  expect(requirement).not.toContain('git status')
})

for (const [name, answer, error] of [['a failed', lockHeld, 'fatal: lock held'], ['a silent exit 1 of', silent, 'git exited 1']] as const) {
  // contract: regression: a silent exit 1, which a signal also reads as, reaches each readGitState caller as unreadable, never a detached HEAD, an absent candidate or an unborn branch
  test(`${name} read reaches the write guard, declare_flow and the position as unreadable`, async ($, on) => {
    const graph: Graph = { ...graphWithout(['master', 'origin/master']), symrefs: { 'refs/remotes/origin/HEAD': 'refs/remotes/origin/master' } }
    const fault = { command: 'symbolic-ref -q refs/remotes/origin/HEAD' }
    const checkout: Checkout = { branch: 'master', graph }
    const world = createWorld(on, checkout, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] },
      failRun: argv => runs(argv, fault.command) ? answer : undefined })
    expect((await $.tool.call(buildWriteCall('src/a.ts'))).deny).toContain(`the default-branch candidate refs/remotes/origin/HEAD is unreadable: ${error}`)
    checkout.branch = 'feat'
    fault.command = exactRef('refs/heads/feat')
    expect((await declareFlow($, 'small-feature', [1])).deny).toContain(`Cannot read HEAD: ${error}; check git ${exactRef('refs/heads/feat')}`)
    fault.command = 'symbolic-ref -q HEAD'
    const port = createTestPort(world)
    const flow = await readUnitFlow(port, { ...await readSession(port), flow: 'small-feature' })
    expect(flow?.git).toEqual({ kind: 'unreadable', failure: { what: 'the checkout branch', error, check: 'git symbolic-ref -q HEAD' } })
  })
}

/**
 * Runs one turn holding an agent Bash call, which lets the turn-end watch record.
 * @param $ - The engine.
 */
async function runBashTurn($: Engine): Promise<void> {
  await $.turn.start({ text: 'go', turnId: 't' })
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 't' })
}

/**
 * Lists the reasons of the turn's unchecked facts.
 * @param world - The world.
 * @returns Each reason recorded.
 */
const uncheckedReasons = (world: World): string[] => (world.sessions.get('sid')?.violations ?? [])
  .flatMap(record => record.kind === 'unchecked' && record.toolUseIds.includes('turn t') ? record.fact.reasons : [])

for (const [end, command, what, answer, error] of [
  ['start', 'symbolic-ref -q refs/remotes/origin/HEAD', 'the default-branch candidate refs/remotes/origin/HEAD', lockHeld, 'fatal: lock held'],
  ['end', upstreamOf('feat'), 'the upstream of feat', lockHeld, 'fatal: lock held'],
  ['end', exactRef('refs/heads/main'), 'the ref refs/heads/main', lockHeld, 'fatal: lock held'],
  ['end', exactRef('refs/heads/main'), 'the ref refs/heads/main', { exitCode: 0, stderr: brokenRef('refs/heads/main') }, brokenRef('refs/heads/main')],
  ['end', exactRef('refs/heads/main'), 'the ref refs/heads/main', silent, 'git exited 1'],
  ['end', exactRef('refs/heads/main'), 'the ref refs/heads/main', { signal: 'SIGKILL' }, 'git was ended by SIGKILL'],
] as const) {
  // contract: regression: a turn whose watch read fails at one end, its default-branch tip read on a broken ref or a silent exit 1 included, is recorded unchecked with a reason naming that read and its check, never only that the trees read failed
  test(`a turn whose ${what} read fails at its ${end} with ${error} is unchecked, naming that read`, async ($, on) => {
    const fault = { isArmed: end === 'start' }
    const world = createWorld(on, { branch: 'feat' }, { session: noFlow, afterTool: () => { fault.isArmed = end === 'end' },
      failRun: argv => fault.isArmed && runs(argv, command) ? answer : undefined })
    await runBashTurn($)
    expect(uncheckedReasons(world)).toEqual([`trees read failed ${end === 'start' ? 'before' : 'after'}: ${what} is unreadable: ${error}; check git ${command}`])
  })
}

for (const [name, command, check] of [
  ['status', '-C /main status --porcelain=v2 -z --untracked-files=all', 'git -C /main status --porcelain=v2 -z --untracked-files=all'],
  ['HEAD', '-C /main rev-parse HEAD', 'git -C /main rev-parse HEAD'],
  ['content tree', '-C /main rev-parse --path-format=absolute --git-path index --show-object-format', 'git -C /main add -A --dry-run'],
] as const) {
  // contract: regression: a turn whose default-branch worktree fingerprint read fails is recorded unchecked with that read's error and command as the check, never a generic status hint
  test(`a turn whose default-branch worktree ${name} read fails is unchecked, naming its error and command`, async ($, on) => {
    const fault = { isArmed: true }
    const world = createWorld(on, { branch: 'feat', worktrees: { '/repo': { branch: 'feat' }, '/main': { branch: 'main' } } }, { session: noFlow,
      afterTool: () => { fault.isArmed = false }, failRun: argv => fault.isArmed && runs(argv, command) ? lockHeld : undefined })
    await runBashTurn($)
    expect(uncheckedReasons(world)).toEqual([`trees read failed before: the fingerprint of /main is unreadable: fatal: lock held; check ${check}`])
  })
}

for (const [name, answer] of [['a broken loose ref', { exitCode: 0, stderr: brokenRef('refs/remotes/origin/main') }], ['a silent exit 1', silent]] as const) {
  // contract: regression: the default base's ref read, of refs/remotes/origin/<base> and never origin/<base>, fails on a broken ref or a silent exit 1, never reading as absent
  test(`the default base read fails on ${name} of its remote ref`, async (_$, on) => {
    // why: the git state reads the same ref first, as origin/HEAD's target; the second read is the default ref's own.
    const seen = { count: 0 }
    const world = createWorld(on, { branch: 'feat' }, { session: noFlow,
      failRun: argv => runs(argv, exactRef('refs/remotes/origin/main')) && ++seen.count === 2 ? answer : undefined })
    const base = await readDefaultBase(createTestPort(world))
    expect(base.isOk ? '' : base.error).toContain(`the default ref refs/remotes/origin/main is unreadable: ${answer.stderr ?? 'git exited 1'}`)
    expect(world.runs.filter(run => / origin\/main$/.test(run))).toEqual([])
  })
}

for (const [name, answer] of [['a broken loose ref', { exitCode: 0, stderr: brokenRef('refs/heads/topic') }], ['a silent exit 1', silent]] as const) {
  // contract: regression: a fork point whose branch ref read meets a broken ref or a silent exit 1 fails, never reading the branch as absent
  test(`a fork point read fails on ${name} of the local branch`, async (_$, on) => {
    const graph = { ...linearGraph({ feat: 2 }), refs: { ...linearGraph({ feat: 2 }).refs, topic: 'c1' } }
    const world = faultyWorld(on, [[exactRef('refs/heads/topic'), answer]], { branch: 'feat', graph })
    const fork = await readForkPoint(createTestPort(world).processes, 'topic', 'c2')
    expect(fork.isOk ? '' : fork.error).toContain(`the ref refs/heads/topic is unreadable: ${answer.stderr ?? 'git exited 1'}`)
  })
}

// contract: preservation: a local branch topic beside a remote origin/topic/sub leaves the remote copy's fork point found, the prefix line never taken for topic/sub
test('the fork point of topic/sub beside a local topic is the remote copy\'s', async (_$, on) => {
  const base = linearGraph({ feat: 2 })
  const graph = { ...base, refs: { ...base.refs, topic: 'c2', 'origin/topic/sub': 'c1' } }
  const world = createWorld(on, { branch: 'feat', graph })
  expect(await readForkPoint(createTestPort(world).processes, 'topic/sub', 'c2')).toEqual({ isOk: true, value: 'c1' })
})

// contract: declare_flow whose HEAD read a signal ended refuses naming the read and the signal, never asking to check out a branch
test('declare_flow whose HEAD read a signal ended refuses naming the read, never asking to check out a branch', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] },
    failRun: argv => runs(argv, /^symbolic-ref (?:--short )?-q HEAD$/) ? { signal: 'SIGKILL' } : undefined })
  const deny = (await declareFlow($, 'small-feature', [1])).deny ?? ''
  expect(deny).toContain('Cannot read the checkout branch: ')
  expect(deny).toContain('SIGKILL')
  expect(deny).not.toContain('check out a branch first')
})
