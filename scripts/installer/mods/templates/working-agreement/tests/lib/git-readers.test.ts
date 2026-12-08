import { expect } from 'claude-code/testing'

import { findParentBranch, judgeAncestry, judgeRefPresence, readHeadRef, readMergeBase, readMergeConflicts, readOrigin, readReflog } from '../../hooks/lib/git'
import type { ProcessPort } from '../../hooks/lib/process'
import { conformanceCheckout } from '../support/graph-fixture'
import { test } from '../support/kit'
import { createTestPort, createWorld } from '../support/world'
import type { Options } from '../support/world'

/** A reader, the command it runs, and what it answers for that command's own exit 1 and for a signal. */
interface Row { name: string; command: string; read: (processes: ProcessPort) => Promise<unknown>; exitOne: unknown; signal: (answer: unknown) => boolean }

const rows: Row[] = [
  { name: 'readHeadRef', command: 'symbolic-ref -q HEAD', read: processes => readHeadRef(processes), exitOne: { isOk: true, value: null }, signal: failed },
  { name: 'judgeAncestry', command: 'merge-base --is-ancestor', read: processes => judgeAncestry(processes, 'a', 'b'), exitOne: { kind: 'no' }, signal: unreadable },
  { name: 'judgeRefPresence', command: 'rev-parse --verify --quiet', read: processes => judgeRefPresence(processes, 'refs/heads/x'), exitOne: { kind: 'no' }, signal: unreadable },
  { name: 'findParentBranch', command: 'show-ref --verify --quiet', read: processes => findParentBranch(processes, ['branch: Created from par'], 'a', 'main'),
    exitOne: { isOk: true, value: null }, signal: failed },
  { name: 'readMergeBase', command: 'merge-base a b', read: processes => readMergeBase(processes, 'a', 'b'), exitOne: { isOk: true, value: null }, signal: failed },
]

/**
 * Tells a failed Result.
 * @param answer - A reader's answer.
 * @returns Whether it is a failure.
 */
function failed(answer: unknown): boolean {
  return typeof answer === 'object' && answer !== null && 'isOk' in answer && answer.isOk === false
}

/**
 * Tells an unreadable judgement.
 * @param answer - A reader's answer.
 * @returns Whether it is unreadable.
 */
function unreadable(answer: unknown): boolean {
  return typeof answer === 'object' && answer !== null && 'kind' in answer && answer.kind === 'unreadable'
}

/**
 * Builds a direct port whose run of the command answers as given, through the production collector.
 * @param on - The hook registrar.
 * @param command - The command, as its argv joined by spaces contains it.
 * @param answer - The world's answer to it.
 * @returns The port's process runner.
 */
const portAnswering = (on: Parameters<typeof createWorld>[0], command: string, answer: ReturnType<NonNullable<Options['failRun']>>): ProcessPort =>
  createTestPort(createWorld(on, { branch: 'feat' }, { failRun: argv => argv.join(' ').includes(command) ? answer : undefined })).processes

for (const row of rows) {
  // contract: each reader keeps its command's documented exit 1 as its answer
  test(`${row.name} keeps its command's exit 1 as its answer`, async (_$, on) => {
    expect(await row.read(portAnswering(on, row.command, { exitCode: 1 }))).toMatchObject(row.exitOne as object)
  })

  // contract: each reader fails, never answers, when a signal ended its command
  test(`${row.name} fails when a signal ended its command`, async (_$, on) => {
    const answer = await row.read(portAnswering(on, row.command, { signal: 'SIGKILL' }))
    expect(row.signal(answer)).toBe(true)
    expect(JSON.stringify(answer)).toContain('SIGKILL')
  })
}

// contract: readMergeConflicts lists the conflicts of merge-tree's own exit 1 and rejects on a signal, so no caller reads it as clean or conflicted
test('readMergeConflicts lists exit 1 conflicts and rejects on a signal', async (_$, on) => {
  expect(await readMergeConflicts(portAnswering(on, 'merge-tree', { exitCode: 1, stdout: 'tree\nsrc/a.ts\n' }), 'a', 'b')).toEqual(['src/a.ts'])
})

// contract: readMergeConflicts rejects when a signal ended merge-tree
test('readMergeConflicts rejects when a signal ended merge-tree', async (_$, on) => {
  await expect(readMergeConflicts(portAnswering(on, 'merge-tree', { signal: 'SIGKILL' }), 'a', 'b')).rejects.toThrow('SIGKILL')
})

test('a branch made from HEAD is proven cut from the branch its creation checkout left, and unproven without that checkout or with two', async (_$, on) => {
  const port = createTestPort(createWorld(on, conformanceCheckout))
  const origin = async (branch: string) => {
    const reflog = await readReflog(port.processes, branch)
    return reflog.isOk ? readOrigin(port.processes, reflog.value, branch, 'main') : reflog
  }
  expect(await origin('hc')).toEqual({ isOk: true, value: { kind: 'branch', branch: 'feat' } })
  // why: exp's creation checkout left with its worktree, late was made by git branch, and dis was checked out in two worktrees at once.
  for (const branch of ['exp', 'late', 'dis']) expect(await origin(branch)).toEqual({ isOk: true, value: { kind: 'unproven' } })
})
