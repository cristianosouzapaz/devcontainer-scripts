import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { classifyDoubt } from '../../hooks/domain/doubt'
import { coordinator, noFlow } from '../support/builders'
import { declareFlow } from '../support/helpers'
import { test } from '../support/kit'
import { buildScope, createTestPort, createWorld, listStrayRecords, markSpawned, records, scopeFile } from '../support/world'
import { initializeSession } from '../../hooks/core/session-records'
import type { EnginePort } from '../../hooks/core/engine-port'
import type { SessionRecord } from '../../types'
import type { Checkout, Graph, Options, World } from '../support/world'

/** A session the closed list applies to. */
type Role = 'plain' | 'unit' | 'coordinator'

// why: the closed list, one row per denied entry, each spelled as an agent would write it.
const deniedEntries = [
  'git commit -m x', 'git commit-tree t', 'git push', 'git pull', 'git merge other', 'git rebase main', 'git cherry-pick a', 'git revert a', 'git am p.mbox',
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

// why: the closed list's allowed entries, which no session refuses; gh pr's writes are the unit-only rule's, so they pass outside a unit only.
const allowedEntries = [
  'git merge-base a b', 'git merge-tree a b', 'git fetch', 'git reset', 'git reset -- f', 'git reset f.txt', 'git reset HEAD f.ts', 'git reset HEAD -- f',
  'git reset main -- f', 'git reset .', 'git reset Makefile', 'git reset src/', 'git reset HEAD', 'git tag', 'git tag -l', 'git tag --list v1', 'git branch',
  'git branch --list', 'git branch new', 'git switch -c x', 'git checkout -b x', 'git stash', 'git stash list', 'git stash show', 'git stash push', 'git stash pop',
  'git stash apply', 'git worktree add /w', 'git worktree list', 'git status', 'git log --grep push', 'git config --get alias.p', 'git -C /d status', 'cd /repo && git status',
] as const
const prWrites = ['gh pr create --title t --body-file b', 'gh pr edit 1 --body-file b', 'gh pr comment 1 --body x'] as const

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
 * Builds a repository whose branch `feat` starts at the default branch, with the aliases `ci` for commit, `sh` running push through a shell, and `st` for status.
 * @returns The history.
 */
const graph = (): Graph => ({
  commits: { a: { parents: [], files: { f: 'a' } } }, refs: { main: 'a', 'origin/main': 'a', feat: 'a', other: 'a', 'v1.2': 'a' },
  aliases: { ci: 'commit', sh: '!git push', st: 'status' },
})

/**
 * Arranges a session of a role on `feat`: a plain one with no flow, a delegated unit for issue 3 with the Fix flow declared, or a coordinator.
 * @param $ - The engine.
 * @param on - The hook registrar.
 * @param role - The session's role.
 * @param options - Further world options.
 * @returns The world.
 */
async function arrange($: Engine, on: Parameters<typeof createWorld>[0], role: Role, options: Options = {}): Promise<World> {
  // why: the same options object reaches the world, so a test that sets `failing` later fails the world's runs from then on.
  const world = createWorld(on, { branch: 'feat', graph: graph() }, Object.assign(options, { session: role === 'coordinator' ? coordinator : noFlow }))
  if (role !== 'unit') return world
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

for (const [role, half] of (['plain', 'unit', 'coordinator'] as const).flatMap(each => [[each, 'even git'], [each, 'odd git'], [each, 'other']] as const)) {
  /**
   * Keeps the rows of this test's share: every other git row, or the rows that are not git's.
   * @param command - A row.
   * @param index - Its place in its list.
   * @returns Whether the row is in this share.
   */
  const isInHalf = (command: string, index: number): boolean => command.startsWith('git ')
    ? half === (index % 2 === 0 ? 'even git' : 'odd git') : half === 'other'

  // contract: every denied entry of the closed list is refused before it runs, in every session
  test(`a ${role} session's Bash refuses every denied ${half} entry of the closed list`, async ($, on) => {
    await arrange($, on, role)
    for (const command of deniedEntries.filter(isInHalf)) expect({ command, deny: await bash($, command) }).toEqual({ command, deny: expect.any(String) })
  })

  // contract: the closed list refuses nothing it does not list, in every session
  test(`a ${role} session's Bash lets every allowed ${half} entry of the closed list run`, async ($, on) => {
    await arrange($, on, role)
    for (const command of [...allowedEntries, ...role === 'unit' ? [] : prWrites].filter(isInHalf)) expect({ command, deny: await bash($, command) }).toEqual({ command, deny: undefined })
  })
}

for (const role of ['plain', 'unit', 'coordinator'] as const) {

  // contract: git's global options are skipped, and a git alias is judged by its expansion, a `!` alias as a shell's inner command
  test(`a ${role} session refuses a denied subcommand behind global options and aliases, and lets a read alias run`, async ($, on) => {
    await arrange($, on, role)
    for (const command of ['git -C /d commit -m x', 'git -c x=y push', 'git --no-pager push', 'git ci -m x', 'git sh']) expect({ command, deny: await bash($, command) }).toEqual({ command, deny: expect.any(String) })
    expect(await bash($, 'git st')).toBeUndefined()
  })

  // contract: the literal inner command of a shell's -c, eval, env, xargs and find -exec is judged, and a wholly non-literal one is always refused
  test(`a ${role} session judges inner commands`, async ($, on) => {
    await arrange($, on, role)
    for (const command of innerDenied) expect({ command, deny: await bash($, command) }).toEqual({ command, deny: expect.any(String) })
    for (const command of innerAllowed) expect({ command, deny: await bash($, command) }).toEqual({ command, deny: undefined })
  })

  // contract: a line the strict parse does not read is split into the commands it runs, so an everyday read that only reads runs
  test(`a ${role} session runs everyday reads the strict parse does not read`, async ($, on) => {
    await arrange($, on, role)
    for (const command of everydayReads) expect({ command, deny: await bash($, command) }).toEqual({ command, deny: undefined })
  })

  // contract: a substitution cut from its command leaves a word the judge cannot read, so the command around it is refused by the closed list, never let through as one without that operand
  test(`a ${role} session refuses a closed-list command built around a substitution`, async ($, on) => {
    await arrange($, on, role)
    for (const command of substitutionBypasses) expect({ command, deny: await bash($, command) }).toEqual({ command, deny: expect.stringContaining(closedListRefusal) })
  })
}

// contract: the run tool's argv is judged by the closed list as Bash is
test('the run tool refuses git push before it runs', async ($, on) => {
  await arrange($, on, 'plain')
  expect((await $.tool.call({ tool: 'mcp__working-agreement__run', argv: ['git', 'push'] } as never)).deny).toContain('(it runs `git push`)')
})

for (const role of ['plain', 'unit'] as const) {
  // contract: C6 refuses a tracker write a raw line cannot show, from a file, an expansion or --input, and a gh api write to a path that is not a literal, in every session
  test(`a ${role} session refuses a gh api write whose query or path it cannot read`, async ($, on) => {
    await arrange($, on, role)
    for (const command of trackerWrites) expect({ command, deny: await bash($, command) }).toEqual({ command, deny: expect.any(String) })
    expect(await bash($, 'gh api graphql -f query=\'query{viewer{login}}\'')).toBeUndefined()
  })
}

// contract: a refusal names the denied form and that it is the user's
test('a refusal of the closed list names the form it runs', async ($, on) => {
  await arrange($, on, 'plain')
  expect(await bash($, 'git -C /d push')).toContain('(it runs `git push`)')
  expect(await bash($, 'git ci -m x')).toContain('`git ci`, an alias that runs `git commit`')
})

for (const role of ['plain', 'unit'] as const) {
  // contract: with the git aliases unreadable, a builtin is judged by the list alone, since no alias shadows it, and a word that is no builtin is refused
  test(`a ${role} session with the aliases unreadable runs git's reads, refuses push and commit, and refuses a word that may be an alias`, async ($, on) => {
    const options: Options = {}
    await arrange($, on, role, options)
    options.failRun = argv => argv.includes('--get-regexp') ? { exitCode: 3, stderr: 'bad config' } : undefined
    for (const command of ['git status', 'git log', 'git diff', 'git show', 'git rev-parse HEAD', 'git ls-files', 'git fetch', 'ls']) {
      expect({ command, deny: await bash($, command) }).toEqual({ command, deny: undefined })
    }
    for (const command of ['git push', 'git commit -m x', 'git ci -m x']) expect({ command, deny: await bash($, command) }).toEqual({ command, deny: expect.any(String) })
    expect(await bash($, 'git ci -m x')).toContain('(its aliases are unreadable)')
  })
}

// contract: in a unit, git reset -- <path> runs, and a Bash commit is still sent to the commit tool
test('a unit runs git reset -- <path> and is pointed to the commit tool for a Bash commit', async ($, on) => {
  await arrange($, on, 'unit')
  expect(await bash($, 'git reset -- f')).toBeUndefined()
  expect(await bash($, 'git commit -m x')).toContain('commit it with the commit tool')
})

// contract: on doubt, a Bash whose program is git is refused and one running no git runs, and the pass is logged as guard-timeout naming the tool
test('a failed check refuses a Bash running git and lets a script run, logging the pass', async ($, on) => {
  const options: Options = {}
  const world = await arrange($, on, 'unit', options)
  expect(await bash($, 'ls')).toBeUndefined()
  world.files.set('/repo/x.sh', 'ls\n')
  options.failing = 'git -C /repo ls-files'
  expect(await bash($, 'bash x.sh')).toBeUndefined()
  expect(await bash($, 'bash x.sh && git status')).toContain('check failed')
  await world.clock.settle()
  const log = [...world.files.entries()].filter(([path]) => path.startsWith(`${records}/log/`)).map(([, text]) => text).join('\n')
  expect(log).toMatch(/"guard-timeout".*"tool":"Bash".*"isPassed":true|"tool":"Bash".*"isPassed":true.*"guard-timeout"/)
})

// contract: the doubt table: refuse rows are refused and pass rows pass, and an unknown role counts every call as dangerous
test('the doubt classification follows the table', () => {
  const tool = (name: string): string => `mcp__working-agreement__${name}`
  for (const name of ['commit', 'merge_parent', 'merge_child', 'retire_unit', 'spawn', 'issue_create', 'issue_edit', 'issue_close', 'issue_comment', 'milestone',
    'approve_unit', 'skip_unit', 'follow_up_unit', 'dismiss_dialog', 'escalate_unit']) expect({ name, verdict: classifyDoubt(tool(name), {}, 'other') }).toEqual({ name, verdict: 'refuse' })
  for (const name of ['verify', 'declare_flow', 'send', 'unit_prompt', 'plan', 'unit_read', 'suggest_coordinate', 'suggest_delegate']) {
    expect({ name, verdict: classifyDoubt(tool(name), {}, 'other') }).toEqual({ name, verdict: 'pass' })
  }
  expect(classifyDoubt(tool('run'), { argv: ['git', 'status'] }, 'other')).toBe('refuse')
  expect(classifyDoubt(tool('run'), { argv: ['test/runners/mods.sh'] }, 'other')).toBe('pass')
  for (const command of ['git status', 'gh pr view', 'herdr agent list', 'ls && git log', 'for x in a; do git log; done', 'bash -c \'gh pr view\'',
    'script -c \'git push\'', 'watch git push', 'stdbuf -o0 git push', 'bash -c "$X"', 'eval "$X"']) {
    expect({ command, verdict: classifyDoubt('Bash', { command }, 'other') }).toEqual({ command, verdict: 'refuse' })
  }
  for (const command of ['ls', 'echo hi | wc -l', 'grep -r git src']) expect({ command, verdict: classifyDoubt('Bash', { command }, 'other') }).toEqual({ command, verdict: 'pass' })
  for (const name of ['Write', 'Edit', 'NotebookEdit']) expect(classifyDoubt(name, { file_path: '/repo/a' }, 'other')).toBe('refuse')
  for (const name of ['Skill', 'Read', 'mcp__other__tool']) expect(classifyDoubt(name, {}, 'other')).toBe('pass')
  expect(classifyDoubt('WebFetch', {}, 'coordinator')).toBe('refuse')
  expect(classifyDoubt('Agent', { prompt: 'p', team_name: 't' }, 'coordinator')).toBe('refuse')
  expect(classifyDoubt('Skill', {}, 'coordinator')).toBe('pass')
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

// contract: a Bash call that passes on doubt still counts for the turn-end check
test('a Bash call that passes on doubt still makes its turn\'s default-branch change a violation', async ($, on) => {
  const options: Options = {}
  const checkout: Checkout = { branch: 'feat', graph: graph(), worktrees: { '/repo': { branch: 'feat' }, '/main': { branch: 'main', dirty: { f: 'a' } } } }
  const world = createWorld(on, checkout, Object.assign(options, { session: noFlow, afterTool: () => { checkout.worktrees!['/main']!.dirty = { f: 'b' } } }))
  markSpawned(world, [3])
  world.files.set(scopeFile('coord'), buildScope('coord', [3]))
  await declareFlow($, 'fix', [3])
  world.files.set('/repo/x.sh', 'ls\n')
  options.failing = 'git -C /repo ls-files'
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
