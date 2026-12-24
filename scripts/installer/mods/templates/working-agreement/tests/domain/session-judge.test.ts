import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { classifyDoubt } from '../../hooks/domain/doubt'
import { noFlow } from '../support/builders'
import { declareFlow } from '../support/helpers'
import { test } from '../support/kit'
import { listToolsOfClass } from '../support/live-copy'
import { createTestPort, createWorld, listStrayRecords, records } from '../support/world'
import { initializeSession } from '../../hooks/core/session-records'
import type { EnginePort } from '../../hooks/core/engine-port'
import type { SessionRecord } from '../../types'
import type { Checkout, Graph, Options, World } from '../support/world'

// why: the closed list, one row per denied entry, each spelled as an agent would write it.
const deniedEntries = [
  'git commit -m x', 'git commit-tree t', 'git push', 'git push origin feat', 'git pull', 'git merge other', 'git rebase main', 'git cherry-pick a', 'git revert a', 'git am p.mbox',
  'git filter-branch', 'git replace a b', 'git update-ref refs/heads/x a', 'git symbolic-ref HEAD refs/heads/x', 'git reflog expire --all', 'git reflog delete HEAD@{1}',
  'git tag v1', 'git tag -d v1', 'git branch -d other', 'git branch -D other', 'git branch -m a b', 'git branch -M a b', 'git branch -c a b', 'git branch -C a b',
  'git branch -f other a', 'git branch --force other a', 'git branch --delete other', 'git branch --move a b', 'git branch --copy a b', 'git checkout -B x', 'git switch -C x',
  'git notes add -m x', 'git reset --hard', 'git reset --merge', 'git reset --keep', 'git reset HEAD~1', 'git reset main', 'git reset origin/main', 'git reset v1.2',
  'git reset main --', 'git reset --soft v1.2', 'git reset --mixed f.txt', 'git stash drop', 'git stash clear', 'git clean -fd',
  'git checkout -- f', 'git restore f', 'git worktree remove --force /w', 'git config alias.p push', 'git config core.hooksPath /h', 'git -c alias.x=push status',
  'git -c core.hooksPath=/h status',
  'gh pr merge 1', 'gh pr -R o/r close 1', 'gh pr review 1 --approve', 'gh release create v1', 'gh release delete v1', 'gh repo edit --description x', 'gh repo delete o/r',
  'gh repo rename x', 'gh repo archive', 'gh repo sync', 'gh api -X PATCH repos/o/r/git/refs/heads/main -f sha=a', 'gh api -X PUT repos/o/r/pulls/1/merge',
  'gh api -X PUT repos/o/r/pulls/1/update-branch', 'gh api repos/o/r/merges -f base=main -f head=x', 'gh api -X PATCH repos/o/r -f name=x',
  'gh api -X PUT repos/o/r/branches/main/protection --input p.json', 'gh api -X POST repos/o/r/rulesets --input r.json',
] as const

// why: the closed list's allowed entries, gh pr's writes among them, which the core refuses in no session.
const allowedEntries = [
  'git merge-base a b', 'git merge-tree a b', 'git fetch', 'git reset', 'git reset -- f', 'git reset f.txt', 'git reset HEAD f.ts', 'git reset HEAD -- f',
  'git reset main -- f', 'git reset .', 'git reset Makefile', 'git reset src/', 'git reset HEAD', 'git tag', 'git tag -l', 'git tag --list v1', 'git branch',
  'git branch --list', 'git branch new', 'git switch -c x', 'git checkout -b x', 'git stash', 'git stash list', 'git stash show', 'git stash push', 'git stash pop',
  'git stash apply', 'git worktree add /w', 'git worktree list', 'git status', 'git log --grep push', 'git config --get alias.p', 'git -C /d status', 'cd /repo && git status',
  'gh pr create --title t --body-file b', 'gh pr edit 1 --body-file b', 'gh pr comment 1 --body x',
] as const

// why: inner commands the judge reads: a literal one is judged, a wholly non-literal one, or one built from xargs's or find's input, is always refused.
const innerDenied = ['bash -c \'git push\'', 'sh -c \'git commit -m x\'', 'env git push', 'xargs git push', 'find . -exec git commit \\;', 'eval \'git push\'',
  'eval "$CMD"', 'bash -c "$X"', 'xargs sh -c', 'echo $(git push)', 'xargs -I{} sh -c \'{}\' < cmds.txt', 'find . -exec sh -c \'{}\' \\;',
  'herdr pane run w1:p2 \'git push\'', 'x=$(git push)', 'for b in a; do git push; done'] as const
const innerAllowed = ['bash -c \'git status\'', 'xargs git log', 'eval \'git status\'', 'find . -name x', 'bash -c \'ls\''] as const

// why: reads the manager, the coordinator and the units run unattended, which a construct the strict parse does not read must not refuse.
const everydayReads = ['x=$(git rev-parse HEAD)', 'git log $(git merge-base HEAD main)..HEAD', 'for n in 1 2; do gh issue view $n; done',
  'if git diff --quiet; then echo ok; fi', '(cd x && git status)', 'git fetch &', 'grep x <<< "$(gh issue view 1)"', 'cat <<EOF\nrun `git log` first\nEOF',
  'claude -p "$(cat p)" --allowedTools "Bash(git log:*)"', 'herdr pane send-text w1:p2 "run `git log` first"', 'herdr pane send-text w1:p2 "don\'t git push"',
  'herdr pane send-text w1:p2 "$(cat msg)"', 'git diff --name-only | while read -r f; do echo "$f"; done', 'git status && for f in a b; do echo $f; done',
  'git log -1 || { echo none; }', 'if [[ "$b" == main ]]; then git status; fi', '# what\'s next\nx=$(git rev-parse HEAD)\necho "$x"',
  'git diff $(git merge-base HEAD main) $f'] as const

// why: a substitution cut from its command leaves an operand the judge cannot read, so the command around it is still judged and refused by the closed list itself.
const substitutionBypasses = ['git reset --soft $(git merge-base HEAD main)', 'git reset $(git rev-parse HEAD~1)', 'git tag $(date +%F)',
  'git checkout $(git rev-parse HEAD) -- .', 'git $(echo push)', '$(echo git) push'] as const

// why: the closed list's own refusal, so a refusal by another guard cannot satisfy a row.
const closedListRefusal = 'This command is refused before it runs (it runs'

// why: C6's tracker writes that a raw line cannot show, refused in every session.
const trackerWrites = ['gh api graphql -F query=@q.graphql', 'gh api graphql -f query="$Q"', 'gh api graphql --input q.json', 'gh api -X POST "$P" -f title=x'] as const

/**
 * Builds a repository whose branch `feat` starts at the default branch, with the aliases `ci` for commit, `pu` for push, `sh` running push through a shell, and `st` for status.
 * @returns The history.
 */
const graph = (): Graph => ({
  commits: { a: { parents: [], files: { f: 'a' } } }, refs: { main: 'a', 'origin/main': 'a', feat: 'a', other: 'a', 'v1.2': 'a' },
  aliases: { ci: 'commit', pu: 'push', sh: '!git push', st: 'status' },
})

/**
 * Arranges a session with no flow on `feat`.
 * @param on - The hook registrar.
 * @param options - Further world options.
 * @returns The world.
 */
function arrange(on: Parameters<typeof createWorld>[0], options: Options = {}): World {
  // why: the same options object reaches the world, so a test that sets `failRun` later fails the world's runs from then on.
  return createWorld(on, { branch: 'feat', graph: graph() }, Object.assign(options, { session: noFlow }))
}

/**
 * Runs a Bash command and returns its deny.
 * @param $ - The engine.
 * @param command - The command.
 * @returns The deny reason, or undefined when the command ran.
 */
const bash = async ($: Engine, command: string): Promise<string | undefined> => (await $.tool.call({ tool: 'Bash', command })).deny

for (const half of ['even git', 'odd git', 'other'] as const) {
  /**
   * Keeps the rows of this test's share: every other git row, or the rows that are not git's.
   * @param command - A row.
   * @param index - Its place in its list.
   * @returns Whether the row is in this share.
   */
  const isInHalf = (command: string, index: number): boolean => command.startsWith('git ')
    ? half === (index % 2 === 0 ? 'even git' : 'odd git') : half === 'other'

  // contract: every denied entry of the closed list is refused before it runs, in a session with no flow too
  test(`Bash refuses every denied ${half} entry of the closed list`, async ($, on) => {
    arrange(on)
    for (const command of deniedEntries.filter(isInHalf)) expect({ command, deny: await bash($, command) }).toEqual({ command, deny: expect.any(String) })
  })

  // contract: the core refuses nothing the closed list does not list, gh pr's writes included
  test(`Bash runs every allowed ${half} entry of the closed list`, async ($, on) => {
    arrange(on)
    for (const command of allowedEntries.filter(isInHalf)) expect({ command, deny: await bash($, command) }).toEqual({ command, deny: undefined })
  })
}

// contract: git's global options are skipped, and a git alias is judged by its expansion, a `!` alias as a shell's inner command
test('the closed list refuses a denied subcommand behind global options and aliases, and lets a read alias run', async ($, on) => {
  arrange(on)
  for (const command of ['git -C /d commit -m x', 'git -c x=y push', 'git --no-pager push', 'git ci -m x', 'git pu', 'git sh']) expect({ command, deny: await bash($, command) }).toEqual({ command, deny: expect.any(String) })
  expect(await bash($, 'git st')).toBeUndefined()
})

// contract: the literal inner command of a shell's -c, eval, env, xargs and find -exec is judged, and a wholly non-literal one is always refused
test('the closed list judges inner commands', async ($, on) => {
  arrange(on)
  for (const command of innerDenied) expect({ command, deny: await bash($, command) }).toEqual({ command, deny: expect.any(String) })
  for (const command of innerAllowed) expect({ command, deny: await bash($, command) }).toEqual({ command, deny: undefined })
})

// contract: a line the strict parse does not read is split into the commands it runs, so an everyday read that only reads runs
test('the closed list lets everyday reads the strict parse does not read run', async ($, on) => {
  arrange(on)
  for (const command of everydayReads) expect({ command, deny: await bash($, command) }).toEqual({ command, deny: undefined })
})

// contract: a substitution cut from its command leaves a word the judge cannot read, so the command around it is refused by the closed list, never let through as one without that operand
test('the closed list refuses a command built around a substitution', async ($, on) => {
  arrange(on)
  for (const command of substitutionBypasses) expect({ command, deny: await bash($, command) }).toEqual({ command, deny: expect.stringContaining(closedListRefusal) })
})

// contract: the run tool's argv is judged by the closed list as Bash is
test('the run tool refuses git push before it runs', async ($, on) => {
  arrange(on)
  expect((await $.tool.call({ tool: 'mcp__working-agreement__run', argv: ['git', 'push'] } as never)).deny).toContain('(it runs `git push`)')
})

// contract: C6 refuses a tracker write a raw line cannot show, from a file, an expansion or --input, and a gh api write to a path that is not a literal, and lets a query that only reads run
test('the core refuses a gh api write whose query or path it cannot read, and runs a read-only query', async ($, on) => {
  arrange(on)
  for (const command of trackerWrites) expect({ command, deny: await bash($, command) }).toEqual({ command, deny: expect.any(String) })
  expect(await bash($, 'gh api graphql -f query=\'query{viewer{login}}\'')).toBeUndefined()
})

// contract: a refusal names the denied form and that it is the user's
test('a refusal of the closed list names the form it runs', async ($, on) => {
  arrange(on)
  expect(await bash($, 'git -C /d push')).toContain('(it runs `git push`)')
  expect(await bash($, 'git ci -m x')).toContain('`git ci`, an alias that runs `git commit`')
})

// contract: with the git aliases unreadable, a builtin is judged by the list alone, since no alias shadows it, and a word that is no builtin is refused
test('with the aliases unreadable the closed list runs git\'s reads, refuses push and commit, and refuses a word that may be an alias', async ($, on) => {
  const options: Options = {}
  arrange(on, options)
  options.failRun = argv => argv.includes('--get-regexp') ? { exitCode: 3, stderr: 'bad config' } : undefined
  for (const command of ['git status', 'git log', 'git diff', 'git show', 'git rev-parse HEAD', 'git ls-files', 'git fetch', 'ls']) {
    expect({ command, deny: await bash($, command) }).toEqual({ command, deny: undefined })
  }
  for (const command of ['git push', 'git commit -m x', 'git ci -m x']) expect({ command, deny: await bash($, command) }).toEqual({ command, deny: expect.any(String) })
  expect(await bash($, 'git ci -m x')).toContain('(its aliases are unreadable)')
})

// contract: when the core's own check fails, a Bash whose program is git is refused and one running no git runs, and the pass is logged as guard-timeout naming the tool in the unit's flow log
test('a failed check of the core\'s guard refuses a Bash running git and lets a script run, logging the pass', async ($, on) => {
  const fault = { isArmed: false }
  // why: the core's guard reads the caller's herdr socket on every Bash call, so that read failing leaves its check with no answer.
  const world = arrange(on, { envFails: name => fault.isArmed && name === 'HERDR_SOCKET_PATH' })
  // why: only a declared unit has a flow log.
  await declareFlow($, 'fix', [3])
  expect(await bash($, 'ls')).toBeUndefined()
  fault.isArmed = true
  expect(await bash($, 'bash x.sh')).toBeUndefined()
  expect(await bash($, 'bash x.sh && git status')).toContain('check failed')
  await world.clock.settle()
  const log = [...world.files.entries()].filter(([path]) => path.startsWith(`${records}/log/`)).map(([, text]) => text).join('\n')
  expect(log).toMatch(/"guard-timeout".*"tool":"Bash".*"isPassed":true|"tool":"Bash".*"isPassed":true.*"guard-timeout"/)
})

// contract: the core's doubt table: refuse rows are refused and pass rows pass, every tool of the core not classed read (an unknown one included) is refused and one classed read passes, and an unknown role counts every call as dangerous
test('the core\'s doubt classification follows the table', async () => {
  const tool = (name: string): string => `mcp__working-agreement__${name}`
  const reads = await listToolsOfClass('read')
  const isRead = (name: string): boolean => reads.includes(name)
  const writes = await listToolsOfClass('write')
  expect(writes).toEqual(expect.arrayContaining(['declare_flow', 'verify']))
  for (const name of [...writes, 'no_such_tool']) expect({ name, verdict: classifyDoubt(tool(name), {}, 'other', isRead) }).toEqual({ name, verdict: 'refuse' })
  // why: the core classes none of its own tools read, so a stand-in class shows that the class decides.
  expect(classifyDoubt(tool('no_such_tool'), {}, 'other', () => true)).toBe('pass')
  expect(classifyDoubt(tool('run'), { argv: ['test/runners/mods.sh'] }, 'other', isRead)).toBe('refuse')
  for (const command of ['git status', 'gh pr view', 'herdr agent list', 'ls && git log', 'for x in a; do git log; done', 'bash -c \'gh pr view\'',
    'script -c \'git push\'', 'watch git push', 'stdbuf -o0 git push', 'bash -c "$X"', 'eval "$X"']) {
    expect({ command, verdict: classifyDoubt('Bash', { command }, 'other') }).toEqual({ command, verdict: 'refuse' })
  }
  for (const command of ['ls', 'echo hi | wc -l', 'grep -r git src']) expect({ command, verdict: classifyDoubt('Bash', { command }, 'other') }).toEqual({ command, verdict: 'pass' })
  for (const name of ['Write', 'Edit', 'NotebookEdit']) expect(classifyDoubt(name, { file_path: '/repo/a' }, 'other')).toBe('refuse')
  for (const name of ['Skill', 'Read', 'mcp__other__tool']) expect(classifyDoubt(name, {}, 'other')).toBe('pass')
  expect(classifyDoubt('Read', {}, 'unknown')).toBe('refuse')
})

/**
 * Arranges a plain session on `feat` beside the default branch checked out at /main, applying the next Bash call's change there.
 * @param on - The hook registrar.
 * @param change - What the Bash call changes in the main checkout.
 * @param options - Further world options.
 * @returns The world.
 */
function arrangeMain(on: Parameters<typeof createWorld>[0], change: (checkout: Checkout) => void, options: Options = {}): World {
  const checkout: Checkout = { branch: 'feat', graph: graph(), worktrees: { '/repo': { branch: 'feat' }, '/main': { branch: 'main', dirty: { f: 'a' } } } }
  return createWorld(on, checkout, Object.assign(options, { session: noFlow, afterTool: () => change(checkout) }))
}

/**
 * Lists the violations a turn's end recorded.
 * @param world - The world.
 * @returns Each turn-end violation's kind and root.
 */
const turnViolations = (world: World): unknown[] => (world.sessions.get('sid')?.violations ?? [])
  .filter(record => record.toolUseIds.includes('turn t')).map(record => ({ kind: record.kind, root: record.kind === 'default-tree' ? record.fact.root : null }))

/**
 * Runs one turn holding the given tool call.
 * @param $ - The engine.
 * @param call - The tool call.
 */
async function runTurn($: Engine, call: Parameters<Engine['tool']['call']>[0]): Promise<void> {
  await $.turn.start({ text: 'go', turnId: 't' })
  await $.tool.call(call)
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 't' })
}

// contract: a Bash edit of the default-branch worktree during a turn records a violation at the turn's end, shown in the pane
test('a Bash sed -i on the default-branch worktree records a turn violation shown in the pane', async ($, on) => {
  const world = arrangeMain(on, checkout => { checkout.worktrees!['/main']!.dirty = { f: 'b' } })
  await runTurn($, { tool: 'Bash', command: 'sed -i s/a/b/ /main/f' })
  expect(turnViolations(world)).toEqual([{ kind: 'default-tree', root: '/main' }])
  expect(listStrayRecords(world)).toEqual([])
  expect(world.views.at(-1)?.violations?.map(note => note.value)).toContain('The default branch moved during this turn at /main (cause not attributed)')
})

// contract: a Bash call that passes on doubt, the core's own check having failed, still counts for the turn-end check
test('a Bash call that passes on doubt still makes its turn\'s default-branch change a violation', async ($, on) => {
  const world = arrangeMain(on, checkout => { checkout.worktrees!['/main']!.dirty = { f: 'b' } }, { envFails: name => name === 'HERDR_SOCKET_PATH' })
  await runTurn($, { tool: 'Bash', command: 'bash x.sh' })
  expect(turnViolations(world)).toEqual([{ kind: 'default-tree', root: '/main' }])
  expect(listStrayRecords(world)).toEqual([])
})

// contract: the default branch's ref is compared too, so a move of a branch checked out nowhere is recorded
test('a move of a default branch checked out nowhere records a turn violation on its ref', async ($, on) => {
  const checkout: Checkout = { branch: 'feat', graph: graph(), worktrees: { '/repo': { branch: 'feat' } } }
  const world = createWorld(on, checkout, { session: noFlow, afterTool: () => {
    checkout.graph = { ...checkout.graph!, commits: { ...checkout.graph!.commits, b: { parents: ['a'], files: { f: 'b' } } }, refs: { ...checkout.graph!.refs, main: 'b' } }
  } })
  await runTurn($, { tool: 'Bash', command: './release.sh' })
  expect(turnViolations(world)).toEqual([{ kind: 'default-tree', root: 'refs/heads/main' }])
})

// contract: a turn that ran Bash and whose end cannot be read is recorded as unchecked, never passed over
test('a turn whose default branch cannot be read at its end records an unchecked fact', async ($, on) => {
  const options: Options = {}
  const world = arrangeMain(on, () => { options.failing = 'git worktree list' }, options)
  await runTurn($, { tool: 'Bash', command: 'ls' })
  expect(turnViolations(world)).toEqual([{ kind: 'unchecked', root: null }])
})

// contract: a commit a script makes on the default branch during a turn is recorded at the turn's end
test('a script commit on the default branch records a turn violation', async ($, on) => {
  const world = arrangeMain(on, checkout => {
    checkout.graph = { ...checkout.graph!, commits: { ...checkout.graph!.commits, b: { parents: ['a'], files: { f: 'a' } } }, refs: { ...checkout.graph!.refs, main: 'b' } }
  })
  await runTurn($, { tool: 'Bash', command: './release.sh' })
  expect(turnViolations(world)).toEqual([{ kind: 'default-tree', root: '/main' }])
})

// contract: the facts the turn-end check records reach the session mirror in a shape a new process seeds the session from
test('a turn default-tree fact and a turn unchecked fact round-trip through the mirror into a seeded session', async ($, on) => {
  const options: Options = {}
  const turns = { count: 0 }
  const world = arrangeMain(on, checkout => {
    turns.count += 1
    if (turns.count === 1) checkout.worktrees!['/main']!.dirty = { f: 'b' }
    else options.failing = 'git worktree list'
  }, options)
  await runTurn($, { tool: 'Bash', command: 'sed -i s/a/b/ /main/f' })
  await runTurn($, { tool: 'Bash', command: 'ls' })
  expect(turnViolations(world)).toEqual([{ kind: 'default-tree', root: '/main' }, { kind: 'unchecked', root: null }])
  const mirror = JSON.parse(world.files.get(`${records}/s/sid.json`)!) as SessionRecord
  const seeded: { value?: SessionRecord } = {}
  // why: a new process holds no engine state, so the session is seeded from the mirror alone.
  const port: EnginePort = { ...createTestPort(world), readSessionState: async () => ({ value: undefined, version: 0 }),
    writeSessionState: async value => { seeded.value = value; return true } }
  await initializeSession(port)
  expect(seeded.value?.violations).toEqual(mirror.violations)
})

// contract: a turn with no agent Bash call records no turn violation
test('a turn without a Bash call records no turn violation', async ($, on) => {
  const world = arrangeMain(on, checkout => { checkout.worktrees!['/main']!.dirty = { f: 'b' } })
  await runTurn($, { tool: 'mcp__other__write' })
  expect(turnViolations(world)).toEqual([])
})

// contract: a session outside a git repository records nothing at the turn's end
test('a session outside a repository records no turn violation', async ($, on) => {
  const checkout: Checkout = { branch: 'main', graph: graph(), dirty: { f: 'a' } }
  const world = createWorld(on, checkout, { session: noFlow, isOutsideRepo: true, afterTool: () => { checkout.dirty = { f: 'b' } } })
  await runTurn($, { tool: 'Bash', command: 'ls' })
  expect(world.sessions.get('sid')?.violations ?? []).toEqual([])
})
