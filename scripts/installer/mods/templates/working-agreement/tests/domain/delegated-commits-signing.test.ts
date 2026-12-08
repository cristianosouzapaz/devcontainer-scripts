import { expect } from 'claude-code/testing'

import { readUnitSlice } from '../../hooks/core/unit-slice'
import { composeSignScript, describeSigning, groupChains, nameSignScript } from '../../hooks/domain/delegated-commits'
import { hashObject } from '../../hooks/lib/git'
import type { SigningBranch, SigningChain, SigningPlan } from '../../hooks/domain/delegated-commits'
import { coordinator, guarded, noFlow } from '../support/builders'
import { runFlowCommand } from '../support/helpers'
import { test } from '../support/kit'
import { buildScope, createTestPort, createWorld, delegatedFile, scopeFile } from '../support/world'
import type { Checkout, Graph, Options } from '../support/world'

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
  test(`/flow delegate ${name} a signed-commit ruleset ${isUnguarded ? 'shows' : 'does not show'} its absence`, async ($, on) => {
    const world = createWorld(on, { branch: 'feat' }, { session: coordinator, ...options })
    await runFlowCommand($, 'delegate #3')
    const row = world.views.at(-1)?.meta.find(entry => entry.key === 'Delegating')
    expect(row?.value).toBe(isUnguarded ? '#3 · no signed-commit ruleset' : '#3')
  })
}

test('a base naming a delegated commit follows the signing rebase instead of reading as rewritten', async (_$, on) => {
  const checkout: Checkout = { branch: 'feat', graph: {
    commits: {
      a: { parents: [], files: { f: 'a' } }, b: { parents: ['a'], files: { f: 'b' } },
      signed: { parents: ['a'], files: { f: 'b' }, isSigned: true }, c: { parents: ['signed'], files: { f: 'c' }, isSigned: true },
    },
    refs: { main: 'a', 'origin/main': 'a', feat: 'c' },
  } }
  const world = createWorld(on, checkout, { session: noFlow })
  const port = createTestPort(world)
  const diff = await port.processes.run(['git', 'diff-tree', '-r', '--no-commit-id', '-m', 'b'], { timeoutMs: 5000 })
  const key = (await hashObject(port.processes, diff.stdout.trim())).stdout.trim()
  world.files.set(delegatedFile(key), JSON.stringify({ v: 1, key, sha: 'b', branch: 'parent' }))
  const identity = { branch: 'feat', issues: [3] }
  const git = { root: '/repo', branch: 'feat', head: 'c', base: 'main', isUpToDate: true }
  const unit = { base: 'b', skills: [], verifyRuns: [], runs: [] }
  expect(await readUnitSlice(port, identity, unit, git, false)).toEqual({ isOk: true, value: expect.objectContaining({ base: 'signed', isRewritten: false, commits: 1 }) })
  world.files.delete(delegatedFile(key))
  expect(await readUnitSlice(port, identity, unit, git, false)).toEqual({ isOk: true, value: expect.objectContaining({ isRewritten: true }) })
})
