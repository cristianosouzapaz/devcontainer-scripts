import { expect } from 'claude-code/testing'

import { pruneLayerRecords } from '../../hooks/core/delegation-pruning'
import { composeSignScript, describeSigning, groupChains, nameSignScript } from '../../hooks/domain/delegated-commits'
import type { SigningBranch, SigningChain, SigningPlan } from '../../hooks/domain/delegated-commits'
import { coordinator, guarded } from '../support/builders'
import { readFlowReport, readStatusRow, runFlowCommand, startSession } from '../support/helpers'
import { test } from '../support/kit'
import { buildScope, coordinatorHost, createTestPort, createWorld, delegatedFile, scopeFile } from '../support/world'
import type { Graph, Options } from '../support/world'

test('the chains group every merged child under its head and leave an unmerged child a chain of its own', () => {
  const branch = (name: string, parent: string | null, isMerged = false, root: string | null = null): SigningBranch => ({ branch: name, root, parent, isMerged })
  const chains = groupChains([branch('child', 'feat'), branch('done', 'feat', true, '/done'), branch('feat', null, false, '/feat')])
  expect(chains.map(({ head, children }) => [head.branch, children.map(child => child.branch)])).toEqual([['child', []], ['feat', ['done']]])
})

test('the sign script is named by the issue of a single chain, by the branch without an issue number, and all for several chains', () => {
  expect(nameSignScript(['chore/518-integrate-the-round'])).toBe('518.sh')
  expect(nameSignScript(['hotfix/login'])).toBe('hotfix-login.sh')
  expect(nameSignScript(['chore/518-a', 'feat/527-b'])).toBe('all.sh')
})

test('the sign script quotes every name and holds the phases the user reviews', () => {
  const script = composeSignScript([{ branch: 'feat/1-it\'s', root: '/my repo', children: ['kid'] }], 'main')
  expect(script).toContain('"$@" \'/my repo\' \'origin/main\' \'feat/1-it\'\\\'\'s\' \'kid\'')
  for (const phase of ['Phase 1, pre-check', 'Phase 2, verify capability', 'Phase 3, re-create', 'Phase 4, checks', 'Phase 5, move refs', '--dry-run']) expect(script).toContain(phase)
})

/**
 * Builds a chain for the summary.
 * @param branch - The head.
 * @param patch - The fields to change.
 * @returns The chain.
 */
const chain = (branch: string, patch: Partial<SigningChain> = {}): SigningChain => ({ branch, root: `/${branch.split('/')[1]}`, commits: 5, unsigned: 4, children: [], strays: [], ...patch })

test('the summary of one chain labels the commits, child refs, checks and pre-check, then the steps', () => {
  const plan: SigningPlan = { base: 'main', verify: 'off (no allowedSignersFile)', path: '/r/.git/working-agreement/sign/518.sh', chains: [chain('chore/518-round', { children: ['feat/402-a', 'feat/501-b'] })] }
  expect(describeSigning({ kind: 'found', value: { plan, unreadable: [] } })).toBe([
    '', '',
    'To sign  chore/518-round',
    '  Commits      5 above origin/main (4 unsigned, 1 signed)',
    '  Child refs   2 move with it (#402 #501)',
    '  Checks       tree unchanged · every commit signed · verify: off (no allowedSignersFile)',
    '  Pre-check    ✔ every child is inside the head',
    '', 'Run',
    '  1. bash /r/.git/working-agreement/sign/518.sh --dry-run    # lists, moves nothing',
    '  2. bash /r/.git/working-agreement/sign/518.sh',
    '  3. git -C /518-round push -u origin chore/518-round',
  ].join('\n'))
})

test('the summary of several chains is a table with a row per chain, one script and the pushes in order', () => {
  const plan: SigningPlan = { base: 'main', verify: 'on', path: '/r/.git/working-agreement/sign/all.sh', chains: [chain('chore/518-a', { children: ['kid'] }), chain('feat/527-b', { strays: [{ branch: 'feat/9-x', commits: ['abc1234'] }] })] }
  const text = describeSigning({ kind: 'found', value: { plan, unreadable: [] } })
  expect(text).toContain('To sign  2 chains above origin/main')
  expect(text).toMatch(/\n {2}chore\/518-a +5 +4 +1 +✔ every child is inside the head\n/)
  expect(text).toMatch(/\n {2}feat\/527-b +5 +4 +0 +✘ #9 has abc1234 outside the head/)
  expect(text.split('\n').filter(line => /^ {2}\d\. /.test(line))).toEqual([
    '  1. bash /r/.git/working-agreement/sign/all.sh --dry-run    # lists, moves nothing', '  2. bash /r/.git/working-agreement/sign/all.sh',
    '  3. git -C /518-a push -u origin chore/518-a', '  4. git -C /527-b push -u origin feat/527-b',
  ])
})

test('nothing is said when no chain is left to sign', () => {
  expect(describeSigning({ kind: 'absent' })).toBe('')
})

// contract: a signing return that could not be read is said, naming the read, and never reads as nothing to sign
test('an unreadable signing return is said with its read, never empty', () => {
  expect(describeSigning({ kind: 'unreadable', failure: { what: 'the worktree list', error: 'fatal: lock', check: 'git worktree list --porcelain' } }))
    .toBe('\n\nSigning     unreadable — the worktree list is unreadable: fatal: lock; check git worktree list --porcelain; '
      + 'whether unsigned delegated commits remain is unknown, so a push may carry them onto the branch')
})

test('/flow delegate stop gives the re-sign and push commands per branch chain', async ($, on) => {
  const git: Graph = {
    commits: { a: { parents: [], files: { f: 'a' } }, b: { parents: ['a'], files: { f: 'b' } }, c: { parents: ['b'], files: { f: 'c' } } },
    refs: { main: 'a', 'origin/main': 'a', feat: 'b', child: 'c' }, created: { child: 'feat' },
  }
  const world = createWorld(on, { branch: 'main', graph: git, worktrees: { '/repo': { branch: 'main' }, '/feat': { branch: 'feat' } } }, { session: coordinator })
  world.files.set(scopeFile('sid'), buildScope('sid', [3]))
  world.files.set(delegatedFile('k1'), JSON.stringify({ v: 1, key: 'k1', sha: 'b', branch: 'feat' }))
  world.files.set(delegatedFile('k2'), JSON.stringify({ v: 1, key: 'k2', sha: 'c', branch: 'child' }))
  const text = (await runFlowCommand($, 'delegate stop')).text ?? ''
  expect(text).toContain('Delegation stopped\n  Scope        #3 → yours again\n  Ruleset      signed commits required')
  expect(text).toContain('To sign  2 chains above origin/main')
  expect(text.split('\n').filter(line => /^ {2}\d\. /.test(line)).map(line => line.trim())).toEqual([
    '1. bash /repo.git/working-agreement/sign/all.sh --dry-run    # lists, moves nothing', '2. bash /repo.git/working-agreement/sign/all.sh',
    '3. git push -u origin child', '4. git -C /feat push -u origin feat',
  ])
  expect(world.files.get('/repo.git/working-agreement/sign/all.sh')).toContain('\'/feat\' \'origin/main\' \'feat\'')
})

for (const [name, options, isUnguarded] of [
  ['without', {}, true],
  ['with', guarded(), false],
] as [string, Options, boolean][]) {
  // contract: /flow delegate's answer and the Delegating row of /flow report name the missing signed-commit ruleset after the issue, and the issue alone when a ruleset requires signed commits
  test(`/flow delegate ${name} a signed-commit ruleset ${isUnguarded ? 'shows' : 'does not show'} its absence`, async ($, on) => {
    createWorld(on, { branch: 'feat' }, { session: coordinator, ...options })
    await startSession($)
    expect((await runFlowCommand($, 'delegate #3')).text).toContain(isUnguarded ? 'Delegating #3 · no signed-commit ruleset until' : 'Delegating #3 until')
    expect(readStatusRow(await readFlowReport($), 'Delegating')).toBe(isUnguarded ? 'Delegating  #3 · no signed-commit ruleset' : 'Delegating  #3')
  })
}

/**
 * Builds a world with a live branch feat at b, a commit x no branch holds, and the given extra refs and delegated-commit records.
 * @param on - The world's hook registrar.
 * @param records - The records, as sha and branch.
 * @param refs - Extra refs.
 * @param options - Extra world options.
 * @returns The world.
 */
function createStaleWorld(on: Parameters<typeof createWorld>[0], records: [string, string][], refs: Record<string, string> = {}, options: Options = {}): ReturnType<typeof createWorld> {
  const git: Graph = {
    commits: { a: { parents: [], files: { f: 'a' } }, b: { parents: ['a'], files: { f: 'b' } }, x: { parents: ['a'], files: { f: 'x' } } },
    refs: { main: 'a', 'origin/main': 'a', feat: 'b', ...refs },
  }
  const world = createWorld(on, { branch: 'main', graph: git, worktrees: { '/repo': { branch: 'main' }, '/feat': { branch: 'feat' } } }, { session: coordinator, ...options })
  world.files.set(scopeFile('sid'), buildScope('sid', [3]))
  for (const [index, [sha, branch]] of records.entries()) world.files.set(delegatedFile(`k${index}`), JSON.stringify({ v: 1, key: `k${index}`, sha, branch }))
  return world
}

test('/flow delegate stop plans the live branches and names a record whose branch is deleted as stale', async ($, on) => {
  createStaleWorld(on, [['b', 'feat'], ['x', 'gone']])
  const text = (await runFlowCommand($, 'delegate stop')).text ?? ''
  expect(text).toContain('git -C /feat push -u origin feat')
  expect(text).toMatch(/stale[^\n]*\bgone\b/)
  expect(text).not.toContain('unreadable')
})

test('/flow delegate stop with only stale records names them stale and plans nothing', async ($, on) => {
  createStaleWorld(on, [['x', 'gone']])
  const text = (await runFlowCommand($, 'delegate stop')).text ?? ''
  expect(text).toMatch(/stale[^\n]*\bgone\b/)
  expect(text).not.toContain('To sign')
})

test('/flow delegate stop keeps the unreadable signing answer when whether a record\'s branch exists cannot be read', async ($, on) => {
  createStaleWorld(on, [['b', 'feat'], ['x', 'gone']], {}, { failing: 'git show-ref --verify --quiet refs/heads/gone' })
  expect((await runFlowCommand($, 'delegate stop')).text).toContain('Signing     unreadable')
})

test('a stale record whose commit no branch or retired ref holds is pruned', async (_$, on) => {
  const world = createStaleWorld(on, [['x', 'gone']])
  await pruneLayerRecords(createTestPort(world))
  expect(world.files.has(delegatedFile('k0'))).toBe(false)
})

test('a stale record whose commit a live branch carries is kept and counted under that branch', async ($, on) => {
  const world = createStaleWorld(on, [['b', 'gone']])
  await pruneLayerRecords(createTestPort(world))
  expect(world.files.has(delegatedFile('k0'))).toBe(true)
  expect((await runFlowCommand($, 'delegate stop')).text).toContain('git -C /feat push -u origin feat')
})

test('a stale record whose commit only a retired ref holds is kept', async (_$, on) => {
  const world = createStaleWorld(on, [['x', 'gone']], { 'refs/retired/7/20261201T000000Z': 'x' })
  await pruneLayerRecords(createTestPort(world))
  expect(world.files.has(delegatedFile('k0'))).toBe(true)
})

test('a stale record whose commit git no longer has is planned nowhere and pruned', async ($, on) => {
  const world = createStaleWorld(on, [['b', 'feat'], ['z', 'gone']])
  const text = (await runFlowCommand($, 'delegate stop')).text ?? ''
  expect(text).toContain('git -C /feat push -u origin feat')
  expect(text).not.toContain('unreadable')
  await pruneLayerRecords(createTestPort(world))
  expect(world.files.has(delegatedFile('k1'))).toBe(false)
})

test('/flow delegate stop over several scopes refused with HTTP 403 prints one unknown Ruleset row naming the 403', async ($, on) => {
  const message = 'Upgrade to GitHub Pro or make this repository public'
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, rulesError: 403, rulesMessage: message })
  await runFlowCommand($, 'delegate #3')
  const own = JSON.parse(world.files.get(scopeFile('sid')) ?? '{}') as Record<string, unknown>
  expect(own).not.toHaveProperty('isPushUnguarded')
  for (const id of ['gone1', 'gone2']) {
    world.files.set(scopeFile(id), JSON.stringify({ ...JSON.parse(buildScope(id, [4], { ...coordinatorHost, pid: 404 })), pushRulesetFailure: own['pushRulesetFailure'] }))
  }
  const text = (await runFlowCommand($, 'delegate stop')).text ?? ''
  const rows = text.split('\n').filter(line => line.trim().startsWith('Ruleset'))
  expect(rows).toHaveLength(1)
  expect(rows[0]).toContain('signed-commit ruleset unknown')
  expect(rows[0]).toContain('HTTP 403')
  expect(rows[0]).toContain(message)
  expect(text).not.toContain('no signed-commit ruleset')
})
