import type { HookStream, ProcessSpawnChunk, ProcessSpawnResult } from 'claude-code'
import { expect } from 'claude-code/testing'

import { test } from '../support/kit'
import { readGit, readRepositoryRoot } from '../../hooks/core/repository-pure'
import { readRoot } from '../../hooks/lib/git'
import { runSpawned } from '../../hooks/lib/process'
import type { ProcessPort } from '../../hooks/lib/process'
import { createTestPort, createWorld } from '../support/world'

/** What the discovery script answers in a test: its exit code and output. */
interface ScriptAnswer { exitCode: number; stdout?: string; stderr?: string }

/** git's answer for no repository, a corrupt HEAD and a missing objects directory alike (git 2.39.5). */
const notRepository = 'fatal: not a git repository (or any of the parent directories): .git'

/**
 * Tells whether an argv runs the discovery script.
 * @param argv - The argv.
 * @returns True for `perl <plugin root>/scripts/git-discovery.pl`.
 */
const isDiscovery = (argv: readonly string[]): boolean => argv[0] === 'perl' && !!argv[1]?.endsWith('/scripts/git-discovery.pl')

/**
 * Builds a world where git's rev-parse answers "not a git repository" and the discovery script answers as given.
 * @param on - The test's hook registration.
 * @param script - The script's answer, or undefined to leave it to the world.
 * @returns The world's port.
 */
const portWith = (on: Parameters<typeof createWorld>[0], script?: ScriptAnswer): ReturnType<typeof createTestPort> =>
  createTestPort(createWorld(on, { branch: 'feat' }, {
    failRun: argv => argv.includes('--show-toplevel') ? { exitCode: 128, stderr: notRepository } : isDiscovery(argv) ? script : undefined,
  }))

/**
 * Reads the root through the port, the plugin root taken from it as the callers do.
 * @param port - The port.
 * @returns readRoot's answer.
 */
const readThrough = async (port: ReturnType<typeof createTestPort>): ReturnType<typeof readRoot> => readRoot(port.processes, await port.readPluginRoot())

for (const name of ['a corrupt HEAD', 'a missing objects directory']) {
  test(`readRoot fails, never answers outside a repository, for ${name} git reports as not a repository`, async (_$, on) => {
    const root = await readThrough(portWith(on, { exitCode: 0, stdout: 'unreadable /repo/.git\n' }))
    expect(root.isOk).toBe(false)
    expect(root.isOk ? '' : root.error).toContain(notRepository)
    expect(root.isOk ? '' : root.error).toContain('unreadable /repo/.git')
  })
}

for (const stop of ['root', 'ceiling', 'mount']) {
  test(`preservation: readRoot answers outside a repository when the walk proves absent ${stop}`, async (_$, on) => {
    expect(await readThrough(portWith(on, { exitCode: 0, stdout: `absent ${stop}\n` }))).toEqual({ isOk: true, value: null })
  })
}

test('preservation: readRoot answers outside a repository in a world with no checkout', async (_$, on) => {
  const port = createTestPort(createWorld(on, { branch: 'feat' }, { isOutsideRepo: true }))
  expect(await readThrough(port)).toEqual({ isOk: true, value: null })
})

for (const [name, script, reason] of [
  ['exits non-zero', { exitCode: 2, stderr: 'Died at line 3.' }, 'git-discovery.pl exited 2: Died at line 3.'],
  ['exits non-zero with absent', { exitCode: 1, stdout: 'absent root\n' }, 'git-discovery.pl exited 1'],
  ['prints nothing', { exitCode: 0 }, 'git-discovery.pl printed nothing'],
  ['prints a second line', { exitCode: 0, stdout: 'absent root\nabsent mount\n' }, 'absent root\nabsent mount'],
  ['prints a warning beside absent', { exitCode: 0, stdout: 'absent root\n', stderr: 'Use of uninitialized value' }, 'absent root / Use of uninitialized value'],
  ['prints an unknown stop', { exitCode: 0, stdout: 'absent somewhere\n' }, 'absent somewhere'],
] as const) {
  test(`readRoot fails when the walk ${name}`, async (_$, on) => {
    const root = await readThrough(portWith(on, script))
    expect(root.isOk).toBe(false)
    expect(root.isOk ? '' : root.error).toContain(notRepository)
    expect(root.isOk ? '' : root.error).toContain(reason)
  })
}

test('readRoot fails when the walk cannot run', async (_$, on) => {
  const port = portWith(on)
  const run: ProcessPort['run'] = async (argv, options) => {
    if (isDiscovery(argv)) throw new Error('perl: not found')
    return port.processes.run(argv, options)
  }
  const root = await readRoot({ ...port.processes, run }, await port.readPluginRoot())
  expect(root.isOk ? '' : root.error).toContain('perl could not run: perl: not found')
})

test('readRoot fails when the walk outlives its timeout', async (_$, on) => {
  const port = portWith(on)
  // why: the walk never ends, and the clock it waits on reaches each deadline at once, so the run's own deadline stops it.
  const clock = { at: 0 }
  const hanging = (async function* (): AsyncGenerator<never, ProcessSpawnResult> { return await new Promise<ProcessSpawnResult>(() => {}) })()
  const spawn = () => hanging as unknown as HookStream<ProcessSpawnChunk, ProcessSpawnResult>
  const after = (delayMs: number, fire: () => void) => { clock.at += delayMs; fire(); return { cancel: () => {} } }
  const run: ProcessPort['run'] = (argv, options) => isDiscovery(argv) ? runSpawned({ spawn, after }, argv, options) : port.processes.run(argv, options)
  const root = await readRoot({ ...port.processes, run }, await port.readPluginRoot())
  expect(root.isOk ? '' : root.error).toContain('perl timed out after 15 s')
})

// contract: new contract: a failed root read is unreadable through both wrappers, naming the read and its check, never absent
test('readRepositoryRoot and readGit read unreadable for a corrupt HEAD, naming the root read', async (_$, on) => {
  const port = portWith(on, { exitCode: 0, stdout: 'unreadable /repo/.git\n' })
  for (const read of [await readRepositoryRoot(port), await readGit(port)]) {
    expect(read).toMatchObject({ kind: 'unreadable', failure: { what: 'the repository root', check: 'git rev-parse --show-toplevel' } })
    expect(read.kind === 'unreadable' ? read.failure.error : '').toContain(notRepository)
  }
})

// contract: new contract: outside a repository both wrappers read absent
test('readRepositoryRoot and readGit read absent outside a repository', async (_$, on) => {
  const port = createTestPort(createWorld(on, { branch: 'feat' }, { isOutsideRepo: true }))
  expect(await readRepositoryRoot(port)).toEqual({ kind: 'absent' })
  expect(await readGit(port)).toEqual({ kind: 'absent' })
})

// contract: new contract: inside a repository both wrappers read found
test('readRepositoryRoot and readGit read found inside a repository', async (_$, on) => {
  const port = createTestPort(createWorld(on, { branch: 'feat' }, {}))
  expect(await readRepositoryRoot(port)).toEqual({ kind: 'found', value: '/repo' })
  expect(await readGit(port)).toMatchObject({ kind: 'found', value: { root: '/repo', branch: 'feat' } })
})
