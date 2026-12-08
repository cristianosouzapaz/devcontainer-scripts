import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { test } from '../support/kit'
import { buildParentGraph, buildPullRequest, noFlow } from '../support/builders'
import { declareFlow } from '../support/helpers'
import { commitOid, createWorld, declarationFile } from '../support/world'
import type { Options } from '../support/world'

/** A 40-hex commit id no fixture graph holds. */
const absent = `${'0'.repeat(39)}1`

/**
 * Answers one git command, exactly as written after `git --no-optional-locks`, with a fixed answer.
 * @param command - The command.
 * @param answer - Its exit, output and error output.
 * @returns The world's run override.
 */
const answerGit = (command: string, answer: { exitCode: number; stdout?: string; stderr?: string }): Options['failRun'] => argv =>
  argv[0] === 'git' && argv.slice(2).join(' ') === command ? answer : undefined

/**
 * Builds branch `b` with one merged PR whose head is given.
 * @param head - The merged head's id.
 * @param failRun - The world's run override.
 * @returns The world's options.
 */
const mergedWith = (head: string, failRun?: Options['failRun']): Options =>
  ({ session: noFlow, prs: [buildPullRequest({ state: 'MERGED', headRefName: 'b', headRefOid: head })], failRun })

/**
 * Declares and expects a refusal that writes nothing.
 * @param $ - The engine.
 * @param world - The world's files and sessions.
 * @returns The refusal.
 */
async function expectRefused($: Engine, world: ReturnType<typeof createWorld>): Promise<string> {
  const declared = await declareFlow($, 'small-feature', [1])
  expect(world.files.has(await declarationFile({ branch: 'b', issues: [1] }))).toBe(false)
  expect(world.sessions.get('sid')?.units ?? []).toEqual([])
  return declared.deny ?? ''
}

// contract: a merged PR whose head the repository lacks, in a complete repository, is not delivered: declare_flow succeeds and takes its base as with no delivered PR
test('declare_flow reads a merged head absent from a complete repository as not delivered', async ($, on) => {
  const { sessions } = createWorld(on, { branch: 'b', graph: buildParentGraph() }, mergedWith(absent))
  const declared = await declareFlow($, 'small-feature', [1])
  expect(declared.deny).toBeUndefined()
  expect(declared.result).toContain('Flow declared: Small feature for #1')
  expect(sessions.get('sid')?.units[0]?.base).toBe('c0')
})

// contract: a merged head absent from a shallow repository refuses the declaration, naming the head, the shallow repository and the fetch that checks it
test('declare_flow refuses a merged head absent from a shallow repository', async ($, on) => {
  const world = createWorld(on, { branch: 'b', graph: buildParentGraph() },
    mergedWith(absent, answerGit('rev-parse --is-shallow-repository', { exitCode: 0, stdout: 'true\n' })))
  const refusal = await expectRefused($, world)
  expect(refusal).toContain(`head ${absent} is not in this repository, which is shallow`)
  expect(refusal).toContain(`git fetch origin ${absent}`)
})

for (const [label, answer] of [['fails', { exitCode: 128, stderr: 'fatal: not a git repository' }], ['prints something else', { exitCode: 0, stdout: 'maybe\n' }]] as const) {
  // contract: a merged head absent from a repository whose shallow read fails or answers neither true nor false refuses, naming that read and its check
  test(`declare_flow refuses a missing merged head when the shallow read ${label}`, async ($, on) => {
    const world = createWorld(on, { branch: 'b', graph: buildParentGraph() }, mergedWith(absent, answerGit('rev-parse --is-shallow-repository', answer)))
    const refusal = await expectRefused($, world)
    expect(refusal).toContain('whether this repository is shallow is unreadable')
    expect(refusal).toContain('check git rev-parse --is-shallow-repository')
  })
}

// contract: a merged head git holds whose ancestry read fails refuses with the ancestry read's cause and check, never read as not delivered
test('declare_flow refuses a present merged head whose ancestry git cannot read', async ($, on) => {
  const head = commitOid('a1')
  const world = createWorld(on, { branch: 'b', graph: buildParentGraph() },
    mergedWith(head, answerGit(`merge-base --is-ancestor ${head} b1`, { exitCode: 128, stderr: 'fatal: unable to read tree' })))
  const refusal = await expectRefused($, world)
  expect(refusal).toContain(`whether ${head} is in b1's history is unreadable: fatal: unable to read tree; check git merge-base --is-ancestor ${head} b1`)
})

// contract: a merged head whose ancestry read fails while the object probe fails too refuses with the ancestry read's cause and check
test('declare_flow refuses a merged head when both its ancestry read and its object probe fail', async ($, on) => {
  const world = createWorld(on, { branch: 'b', graph: buildParentGraph() },
    mergedWith(absent, answerGit('cat-file --batch-check', { exitCode: 128, stderr: 'fatal: bad object store' })))
  const refusal = await expectRefused($, world)
  expect(refusal).toContain(`whether ${absent} is in b1's history is unreadable`)
  expect(refusal).toContain(`check git merge-base --is-ancestor ${absent} b1`)
})

// contract: a merged head that is no 40-hex id refuses the declaration, naming it, before any ancestry read
test('declare_flow refuses a merged head that is no commit id before reading its ancestry', async ($, on) => {
  const world = createWorld(on, { branch: 'b', graph: buildParentGraph() }, mergedWith('a1'))
  const refusal = await expectRefused($, world)
  expect(refusal).toContain('a merged pull request\'s head "a1" is not a commit id')
  expect(world.runs.some(command => command.includes('merge-base --is-ancestor a1'))).toBe(false)
})
