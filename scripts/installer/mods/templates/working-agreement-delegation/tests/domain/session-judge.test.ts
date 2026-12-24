import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { isAllowedForCoordinator } from '../../hooks/domain/coordinator'
import { classifyDoubt } from '../../hooks/domain/doubt'
import { coordinator, noFlow } from '../support/builders'
import { declareFlow } from '../support/helpers'
import { test } from '../support/kit'
import { listToolsOfClass } from '../support/live-copy'
import { buildScope, createWorld, markSpawned, records, scopeFile } from '../support/world'
import type { Graph, Options, World } from '../support/world'

/** A session the layer's Bash guards judge beside a plain one. */
type Role = 'unit' | 'coordinator'

// why: the closed list's allowed entries, which no session refuses; gh pr's writes are the unit-only rule's, so they pass outside a unit only.
const allowedEntries = [
  'git merge-base a b', 'git merge-tree a b', 'git fetch', 'git reset', 'git reset -- f', 'git reset f.txt', 'git reset HEAD f.ts', 'git reset HEAD -- f',
  'git reset main -- f', 'git reset .', 'git reset Makefile', 'git reset src/', 'git reset HEAD', 'git tag', 'git tag -l', 'git tag --list v1', 'git branch',
  'git branch --list', 'git branch new', 'git switch -c x', 'git checkout -b x', 'git stash', 'git stash list', 'git stash show', 'git stash push', 'git stash pop',
  'git stash apply', 'git worktree add /w', 'git worktree list', 'git status', 'git log --grep push', 'git config --get alias.p', 'git -C /d status', 'cd /repo && git status',
] as const
const prWrites = ['gh pr create --title t --body-file b', 'gh pr edit 1 --body-file b', 'gh pr comment 1 --body x'] as const

// why: inner commands a unit's guard reads: one that commits is the commit tool's, one that only reads is the core's to judge.
const innerCommits = ['sh -c \'git commit -m x\'', 'find . -exec git commit \\;'] as const
const innerAllowed = ['bash -c \'git status\'', 'xargs git log', 'eval \'git status\'', 'find . -name x', 'bash -c \'ls\''] as const

// why: reads the manager, the coordinator and the units run unattended, which a construct the strict parse does not read must not refuse.
const everydayReads = ['x=$(git rev-parse HEAD)', 'git log $(git merge-base HEAD main)..HEAD', 'for n in 1 2; do gh issue view $n; done',
  'if git diff --quiet; then echo ok; fi', '(cd x && git status)', 'git fetch &', 'grep x <<< "$(gh issue view 1)"', 'cat <<EOF\nrun `git log` first\nEOF',
  'claude -p "$(cat p)" --allowedTools "Bash(git log:*)"', 'herdr pane send-text w1:p2 "run `git log` first"', 'herdr pane send-text w1:p2 "don\'t git push"',
  'herdr pane send-text w1:p2 "$(cat msg)"', 'git diff --name-only | while read -r f; do echo "$f"; done', 'git status && for f in a b; do echo $f; done',
  'git log -1 || { echo none; }', 'if [[ "$b" == main ]]; then git status; fi', '# what\'s next\nx=$(git rev-parse HEAD)\necho "$x"',
  'git diff $(git merge-base HEAD main) $f'] as const

// why: the unit's commit rule names the commit tool, so a refusal by another guard cannot satisfy a row.
const commitRefusal = 'commit it with the commit tool'

/**
 * Builds a repository whose branch `feat` starts at the default branch, with the aliases `ci` for commit and `st` for status.
 * @returns The history.
 */
const graph = (): Graph => ({
  commits: { a: { parents: [], files: { f: 'a' } } }, refs: { main: 'a', 'origin/main': 'a', feat: 'a', other: 'a', 'v1.2': 'a' },
  aliases: { ci: 'commit', st: 'status' },
})

/**
 * Arranges a session of a role on `feat`: a delegated unit for issue 3 with the Fix flow declared, or a coordinator.
 * @param $ - The engine.
 * @param on - The hook registrar.
 * @param role - The session's role.
 * @param options - Further world options.
 * @returns The world.
 */
async function arrange($: Engine, on: Parameters<typeof createWorld>[0], role: Role, options: Options = {}): Promise<World> {
  // why: the same options object reaches the world, so a test that sets `failing` later fails the world's runs from then on.
  const world = createWorld(on, { branch: 'feat', graph: graph() }, Object.assign(options, { session: role === 'coordinator' ? coordinator : noFlow }))
  if (role === 'coordinator') return world
  markSpawned(world, [3])
  world.files.set(scopeFile('coord'), buildScope('coord', [3]))
  await declareFlow($, 'fix', [3])
  return world
}

/**
 * Runs a Bash command and returns its deny.
 * @param $ - The engine.
 * @param command - The command.
 * @returns The deny reason, or undefined when the command ran.
 */
const bash = async ($: Engine, command: string): Promise<string | undefined> => (await $.tool.call({ tool: 'Bash', command })).deny

for (const [role, half] of (['unit', 'coordinator'] as const).flatMap(each => [[each, 'even git'], [each, 'odd git'], [each, 'other']] as const)) {
  /**
   * Keeps the rows of this test's share: every other git row, or the rows that are not git's.
   * @param command - A row.
   * @param index - Its place in its list.
   * @returns Whether the row is in this share.
   */
  const isInHalf = (command: string, index: number): boolean => command.startsWith('git ')
    ? half === (index % 2 === 0 ? 'even git' : 'odd git') : half === 'other'

  // contract: the layer's guard passes on to the core every command the closed list allows, and gh pr's writes outside a unit
  test(`in a ${role} session the layer passes on every allowed ${half} entry of the closed list`, async ($, on) => {
    await arrange($, on, role)
    for (const command of [...allowedEntries, ...role === 'unit' ? [] : prWrites].filter(isInHalf)) expect({ command, deny: await bash($, command) }).toEqual({ command, deny: undefined })
  })
}

for (const role of ['unit', 'coordinator'] as const) {
  // contract: the layer's guard passes on to the core a git alias that expands to a read
  test(`in a ${role} session the layer passes on a read alias`, async ($, on) => {
    await arrange($, on, role)
    expect(await bash($, 'git st')).toBeUndefined()
  })

  // contract: the layer's guard passes on to the core the literal inner command of a shell's -c, eval, xargs and find that only reads
  test(`in a ${role} session the layer passes on inner commands that only read`, async ($, on) => {
    await arrange($, on, role)
    for (const command of innerAllowed) expect({ command, deny: await bash($, command) }).toEqual({ command, deny: undefined })
  })

  // contract: a line the strict parse does not read is split into the commands it runs, so the layer's guard passes on to the core an everyday read that only reads
  test(`in a ${role} session the layer passes on everyday reads the strict parse does not read`, async ($, on) => {
    await arrange($, on, role)
    for (const command of everydayReads) expect({ command, deny: await bash($, command) }).toEqual({ command, deny: undefined })
  })
}

// contract: a unit's commit rule skips git's global options and judges a git alias by its expansion, and its refusal names the commit tool
test('a unit is pointed to the commit tool for a commit behind global options or an alias', async ($, on) => {
  await arrange($, on, 'unit')
  for (const command of ['git -C /d commit -m x', 'git ci -m x']) expect({ command, deny: await bash($, command) }).toEqual({ command, deny: expect.stringContaining(commitRefusal) })
})

// contract: a unit's commit rule judges the literal inner command of a shell's -c and of find -exec, and its refusal names the commit tool
test('a unit is pointed to the commit tool for a commit run as an inner command', async ($, on) => {
  await arrange($, on, 'unit')
  for (const command of innerCommits) expect({ command, deny: await bash($, command) }).toEqual({ command, deny: expect.stringContaining(commitRefusal) })
})

// contract: the layer's guard passes on to the core a unit's graphql query that only reads
test('in a unit the layer passes on a read-only graphql query', async ($, on) => {
  await arrange($, on, 'unit')
  expect(await bash($, 'gh api graphql -f query=\'query{viewer{login}}\'')).toBeUndefined()
})

// contract: with the git aliases unreadable, a unit's commit rule still finds a builtin commit, and passes on to the core git's reads and a word that may be an alias
test('in a unit with the aliases unreadable the layer refuses a commit and passes on git\'s reads and a word that may be an alias', async ($, on) => {
  const options: Options = {}
  await arrange($, on, 'unit', options)
  options.failRun = argv => argv.includes('--get-regexp') ? { exitCode: 3, stderr: 'bad config' } : undefined
  for (const command of ['git status', 'git log', 'git diff', 'git show', 'git rev-parse HEAD', 'git ls-files', 'git fetch', 'ls', 'git ci -m x']) {
    expect({ command, deny: await bash($, command) }).toEqual({ command, deny: undefined })
  }
  expect(await bash($, 'git commit -m x')).toContain(commitRefusal)
})

// contract: in a unit, git reset -- <path> runs, and a Bash commit is still sent to the commit tool
test('a unit runs git reset -- <path> and is pointed to the commit tool for a Bash commit', async ($, on) => {
  await arrange($, on, 'unit')
  expect(await bash($, 'git reset -- f')).toBeUndefined()
  expect(await bash($, 'git commit -m x')).toContain('commit it with the commit tool')
})

// contract: when the layer's own check fails, a Bash whose program is git is refused and one running no git runs, and the pass is logged as guard-timeout naming the tool in the layer's log
test('a failed check of the layer\'s guard refuses a Bash running git and lets a script run, logging the pass', async ($, on) => {
  const options: Options = {}
  const world = await arrange($, on, 'unit', options)
  expect(await bash($, 'ls')).toBeUndefined()
  world.files.set('/repo/x.sh', 'ls\n')
  // why: only the layer asks git whether a script is tracked, so that read failing leaves its check with no answer.
  options.failing = 'git -C /repo ls-files'
  expect(await bash($, 'bash x.sh')).toBeUndefined()
  expect(await bash($, 'bash x.sh && git status')).toContain('check failed')
  await world.clock.settle()
  const log = [...world.files.entries()].filter(([path]) => path.startsWith(`${records}/dlog/`)).map(([, text]) => text).join('\n')
  expect(log).toMatch(/"guard-timeout".*"tool":"Bash".*"isPassed":true|"tool":"Bash".*"isPassed":true.*"guard-timeout"/)
})

// contract: the layer's doubt table: every tool of the layer not classed read (an unknown one included) and every tool of the core is refused, one classed read passes by that class alone, a coordinator's call off its allow list is refused, and an unknown role counts every call as dangerous
test('the layer\'s doubt classification follows the table for its own tools, the core\'s and a coordinator\'s calls', async () => {
  const tool = (name: string): string => `mcp__working-agreement-delegation__${name}`
  const reads = await listToolsOfClass('read')
  const isRead = (name: string): boolean => reads.includes(name)
  const writes = await listToolsOfClass('write')
  expect(writes).toEqual(expect.arrayContaining(['merge_child', 'commit']))
  for (const name of [...writes, 'no_such_tool']) expect({ name, verdict: classifyDoubt(tool(name), {}, 'other', isRead) }).toEqual({ name, verdict: 'refuse' })
  expect(reads).toEqual(expect.arrayContaining(['plan', 'unit_read']))
  for (const name of reads) expect({ name, verdict: classifyDoubt(tool(name), {}, 'other', isRead) }).toEqual({ name, verdict: 'pass' })
  expect(classifyDoubt(tool('plan'), {}, 'other')).toBe('refuse')
  expect(classifyDoubt('mcp__working-agreement__verify', {}, 'other', isRead)).toBe('refuse')
  expect(classifyDoubt('WebFetch', {}, 'coordinator', undefined, isAllowedForCoordinator)).toBe('refuse')
  expect(classifyDoubt('Agent', { prompt: 'p', team_name: 't' }, 'coordinator', undefined, isAllowedForCoordinator)).toBe('refuse')
  expect(classifyDoubt('Skill', {}, 'coordinator', undefined, isAllowedForCoordinator)).toBe('pass')
  expect(classifyDoubt('Read', {}, 'unknown', isRead)).toBe('refuse')
})
