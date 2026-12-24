import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { readSigning } from '../../hooks/core/delegated-commits'
import { coordinator } from '../support/builders'
import { runFlowCommand } from '../support/helpers'
import { test } from '../support/kit'
import { buildScope, createTestPort, createWorld, delegatedFile, records, scopeFile } from '../support/world'
import type { Graph, Options, World } from '../support/world'

/** A head `feat` and its merged child `child`, each holding one unsigned delegated commit above the default branch. */
const chain: Graph = {
  commits: { a: { parents: [], files: { f: 'a' } }, b: { parents: ['a'], files: { f: 'b' } }, c: { parents: ['b'], files: { f: 'c' } } },
  refs: { main: 'a', 'origin/main': 'a', feat: 'c', child: 'c', other: 'b' }, created: { child: 'feat', other: 'main' },
}

/** The text a failed rev-list exit gives. */
const lockError = { exitCode: 128, stderr: 'fatal: cannot lock ref' }

/**
 * Fails the nth run of one git command, as written after `git --no-optional-locks`, with exit 128.
 * @param command - The command.
 * @param nth - Which run fails, from 1.
 * @returns The world's run override.
 */
function failNth(command: string, nth: number): Options['failRun'] {
  const seen = { count: 0 }
  return argv => argv.slice(2).join(' ') === command && ++seen.count === nth ? lockError : undefined
}

/**
 * Runs a coordinator's flow command over two delegated-commit records, `b` on `feat` and `c` on `child`, under the given faults.
 * @param $ - The test's engine.
 * @param on - The test's hook registration.
 * @param options - The faults.
 * @param command - The flow command, `/flow status` unless named.
 * @returns The world and the command's text.
 */
async function runOver($: Engine, on: On, options: Options, command = 'status'): Promise<{ world: World; text: string }> {
  const world = createWorld(on, { branch: 'main', graph: chain, worktrees: { '/repo': { branch: 'main' }, '/feat': { branch: 'feat' } } }, { session: coordinator, ...options })
  world.files.set(scopeFile('sid'), buildScope('sid', [3]))
  world.files.set(delegatedFile('k1'), JSON.stringify({ v: 1, key: 'k1', sha: 'b', branch: 'feat' }))
  world.files.set(delegatedFile('k2'), JSON.stringify({ v: 1, key: 'k2', sha: 'c', branch: 'child' }))
  return { world, text: (await runFlowCommand($, command)).text ?? '' }
}

/**
 * Runs a coordinator's flow command over the two records, as runOver does.
 * @param $ - The test's engine.
 * @param on - The test's hook registration.
 * @param options - The faults.
 * @param command - The flow command, `/flow status` unless named.
 * @returns The command's text.
 */
const readStatus = async ($: Engine, on: On, options: Options, command = 'status'): Promise<string> => (await runOver($, on, options, command)).text

/**
 * Lists the sign scripts the world holds.
 * @param world - The world.
 * @returns Their paths.
 */
const listScripts = (world: World): string[] => [...world.files.keys()].filter(path => path.startsWith(`${records}/sign/`))

for (const command of ['status', 'delegate stop', 'report']) {
  test(`/flow ${command} with one unreadable delegated-commit record signs nothing, names the record and what a push does, and writes no script`, async ($, on) => {
    const { world, text } = await runOver($, on, { failRead: path => path === delegatedFile('k2') }, command)
    expect(text).toContain(`Signing     unreadable — 1 delegated-commit record(s) unreadable (\`${delegatedFile('k2')}\`); `
      + 'their commits stay unsigned, and a push now carries unsigned commits onto the branch; check those files')
    expect(text).not.toContain('To sign')
    expect(listScripts(world)).toEqual([])
  })
}

for (const [name, options] of [
  ['the records cannot be listed', { listFails: (directory: string) => directory === `${records}/delegated` }],
  ['the chain\'s commits above the default branch cannot be read', { failRun: failNth('rev-list refs/heads/feat --not refs/remotes/origin/main', 2) }],
  ['a child\'s commits outside the head cannot be read', { failRun: failNth('rev-list refs/heads/child --not refs/heads/feat', 1) }],
  ['a branch\'s history cannot be read', { failRun: failNth('rev-list refs/heads/child --not refs/remotes/origin/main', 1) }],
  ['the signatures cannot be read', { failRun: (argv: string[]) => argv.includes('--format=%H:%G?') ? lockError : undefined }],
  ['the default branch\'s remote ref cannot be read', { failRun: failNth('for-each-ref --format=%(refname) %(objectname) %(symref) refs/remotes/origin/main', 2) }],
  ['a branch\'s parent cannot be read from its reflog', { failRun: failNth('log --walk-reflogs --format=%gs refs/heads/child --', 1) }],
  ['whether a child is merged into its parent cannot be read', { failRun: failNth('merge-base --is-ancestor child feat', 1) }],
  ['the worktree list cannot be read', { failRun: failNth('worktree list --porcelain', 1) }],
] as [string, Options][]) {
  test(`the signing plan reads as unreadable when ${name}, never as nothing to sign or an all-clear`, async ($, on) => {
    const text = await readStatus($, on, options)
    expect(text).toMatch(/^Signing {5}unreadable — /m)
    expect(text).not.toContain('every child is inside the head')
    expect(text).not.toMatch(/\b0 above origin/)
  })
}

// contract: with the git common directory unreadable, the layer's line after /flow status says that the role is unknown and names the read, and no signing plan is composed from the records it could not read
test('/flow status with an unreadable git common directory says that the role is unknown, and never an all-clear signing plan', async ($, on) => {
  const text = await readStatus($, on, { failRun: (argv: string[]) => argv.slice(2).join(' ') === 'rev-parse --path-format=absolute --git-common-dir' ? lockError : undefined })
  expect(text).toMatch(/^Flow {8}role unknown: the git common directory is unreadable: fatal: cannot lock ref; /m)
  expect(text).not.toContain('every child is inside the head')
  expect(text).not.toMatch(/\b0 above origin/)
})

for (const command of ['delegate stop', 'report']) {
  test(`/flow ${command} says the signing plan is unreadable when a chain's commits cannot be read, never 0 above`, async ($, on) => {
    const text = await readStatus($, on, { failRun: failNth('rev-list refs/heads/feat --not refs/remotes/origin/main', 2) }, command)
    expect(text).toMatch(/^Signing {5}unreadable — the commits of feat above refs\/remotes\/origin\/main are unreadable: fatal: cannot lock ref; check git rev-list refs\/heads\/feat --not refs\/remotes\/origin\/main; /m)
    expect(text).not.toMatch(/\b0 above origin/)
  })
}

// contract: regression: outside a repository nothing was committed under delegation, so the signing plan is absent, never unreadable
test('the signing plan outside a repository is nothing to sign, never unreadable', async (_$, on) => {
  expect(await readSigning(createTestPort(createWorld(on, { branch: 'main' }, { isOutsideRepo: true })))).toEqual({ kind: 'absent' })
})

// contract: regression: the signing return read a failed common-directory read as "git did not name it", dropping git's error and the check
test('the signing plan reads as unreadable naming git\'s error and the check when the git common directory is unreadable', async (_$, on) => {
  const failRun: Options['failRun'] = argv => argv.filter(arg => arg !== '--no-optional-locks').join(' ') === 'git rev-parse --path-format=absolute --git-common-dir'
    ? { exitCode: 128, stderr: 'fatal: not a git repository (or any of the parent directories): .git' } : undefined
  const world = createWorld(on, { branch: 'main', graph: chain }, { session: coordinator, failRun })
  const read = await readSigning(createTestPort(world))
  expect(read.kind).toBe('unreadable')
  expect(read.kind === 'unreadable' ? read.failure : null).toEqual(expect.objectContaining({ what: 'the git common directory', check: '`git rev-parse --git-common-dir`' }))
  expect(read.kind === 'unreadable' ? read.failure.error : '').toContain('fatal: not a git repository (or any of the parent directories): .git; the discovery walk answered: ')
})
