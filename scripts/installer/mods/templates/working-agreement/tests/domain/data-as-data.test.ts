import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { classifyDoubt } from '../../hooks/domain/doubt'
import { noFlow } from '../support/builders'
import { declareFlow } from '../support/helpers'
import { test } from '../support/kit'
import { buildScope, createWorld, markSpawned, records, scopeFile } from '../support/world'
import type { Graph, Options, World } from '../support/world'

/** A session the Bash guards judge: a plain one whose Diagnose is not done, so the approval gate is active, or a delegated unit. */
type Role = 'plain' | 'unit'

/** Which guard answers a row: none when it runs, or the guard whose refusal it gets. */
type Answer = 'passes' | 'closed list' | 'commit gate' | 'unit commit' | 'unit pr' | 'records' | 'issue' | 'approval script' | 'reserved flow' | 'doubt' | 'other'

/** A row: the command, and the guard that answers it. */
type Row = readonly [string, Answer]

// why: each guard's refusal names its rule in words no other guard's refusal holds, so the answer says which guard refused.
const markers: readonly (readonly [string, Answer])[] = [
  ['This command is refused before it runs (it runs', 'closed list'],
  ['Commit is refused', 'commit gate'],
  ['a Bash git commit is refused', 'unit commit'],
  ['(it names `gh pr`)', 'unit pr'],
  ['are written only by the mod', 'records'],
  ['Raw GitHub issue', 'issue'],
  ['Verify config approval is the user\'s', 'approval script'],
  ['is the user\'s alone, typed in their own prompt', 'reserved flow'],
  ['check failed', 'doubt'],
]
// why: inner commands only the walker opens, refused today by a raw-line rule.
const innerRows: readonly Row[] = [
  ['sh -c \'gh issue close 5\'', 'issue'],
  ['echo 5 | xargs gh issue close', 'issue'],
  ['herdr pane send-text P \'approve-verify.sh\'', 'approval script'],
  ['bash approve-verify.sh', 'approval script'],
]

/**
 * Names the guard a deny comes from.
 * @param deny - The deny reason, or undefined when the command ran.
 * @returns The guard, or passes.
 */
const answerOf = (deny: string | undefined): Answer => deny === undefined ? 'passes' : markers.find(([marker]) => deny.includes(marker))?.[1] ?? 'other'

/**
 * Names the guard that refuses a git commit in a role: the approval gate in a plain session, the unit's commit rule in a unit.
 * @param role - The session's role.
 * @returns The guard.
 */
const commitGuard = (role: Role): Answer => role === 'plain' ? 'commit gate' : 'unit commit'

/**
 * Lists the here-doc bodies, inline code and messages that only carry the words a guard looks for.
 * @returns The rows, each passing.
 */
const dataRows = (): Row[] => [
  'python3 - <<\'EOF\'\nimport os\nprint("git commit -m x")\nprint("gh pr merge 5")\nEOF',
  'python3 -c \'print("git commit")\'',
  'cd /tmp && cat > n.md <<\'EOF\'\ngit commit\ngit push\ngh pr merge 5\nmerge_child\neval x\nbats test/x.bats\nherdr pane run P x\napprove-verify.sh\nEOF',
  'cd /tmp && cat > p.ts <<\'EOF\'\ngh api /graphql -f query=\'mutation{x}\'\nissue\nEOF',
  'cat >> t.test.ts <<\'EOF\'\nexpect(\'git -C /par merge --no-ff a\')\nEOF',
  'node - <<\'EOF\'\nconsole.log("git push")\nEOF',
  'cat > n.md <<\'EOF\'\nherdr pane send-text P \'/flow approve x\'\nEOF',
  'herdr pane send-text w1:p2 "$(cat msg)"',
].map(command => [command, 'passes'])

/**
 * Lists real commands beside data, which every session still refuses.
 * @param role - The session's role.
 * @returns The rows.
 */
const commandRows = (role: Role): Row[] => [
  ['cd /tmp && git commit -m x', commitGuard(role)],
  ['python3 x.py && git push', 'closed list'],
  ['git add a && git commit -F - <<\'EOF\'\nmsg\nEOF', commitGuard(role)],
]

/**
 * Lists the splitter's reading of continuations, here-docs and arithmetic, and the scripts a shell reads from stdin.
 * @param role - The session's role.
 * @returns The rows.
 */
const structureRows = (role: Role): Row[] => [
  ['cat > x.sh <<\'EOF\'\necho a \\\nEOF\ngit push', 'closed list'],
  ['echo $((1<<2))\ngit push', 'closed list'],
  ['echo $((1<<2))\nls', 'passes'],
  ['cat <<EOF\n$(git commit -m x $(date +%s))\nEOF', commitGuard(role)],
  ['cat <<EOF\n$(git push origin \')\')\nEOF', 'closed list'],
  ['cat <<EOF\n$(git push)', 'closed list'],
  ['sh <<\'EOF\'\ngit push\nEOF', 'closed list'],
  ['bash -s <<\'EOF\'\ngit push\nEOF', 'closed list'],
  ['source /dev/stdin <<\'EOF\'\ngit push\nEOF', 'closed list'],
  ['. /dev/stdin <<\'EOF\'\ngit push\nEOF', 'closed list'],
  ['bash /dev/stdin <<\'EOF\'\ngit push\nEOF', 'closed list'],
  ['bash - <<\'EOF\'\ngit push\nEOF', 'closed list'],
  ['cat <<\'EOF\' | bash\ngit push\nEOF', 'closed list'],
  ['sh < <(echo git push)', 'closed list'],
  ['source <(echo git push)', 'closed list'],
  ['bash <(echo git push)', 'closed list'],
  ['sh <<< \'git push\'', 'closed list'],
  ['sh <<EOF\n$CMD push\nEOF', 'closed list'],
  ['sh <<\'EOF\'\nls\nEOF', 'passes'],
  ['sh <<EOF\nls $HOME\nEOF', 'passes'],
  ['cat <<\'EOF\' | bash\nls\nEOF', 'passes'],
  ['$\'\\x67it\' push', 'closed list'],
  ['echo $\'a\\tb\'', 'passes'],
  ['echo \'git push\' |& sh', 'closed list'],
  ['make 2>&1 |& tee log', 'passes'],
  ['find . -name \'*.md\' -exec sh -c \'wc -l "$1"\' _ {} \\;', 'passes'],
  ['find . -exec sh -c \'git $1\' _ {} \\;', 'closed list'],
  ['find . -exec sh -c \'git push\' \\;', 'closed list'],
]

/**
 * Lists the rows of the second review round: a for list after an operator, shell options that take a value, a pipe the walker cannot
 * read, a here-doc read as a command's output, continuations that build `$(`, `$'…'` and non-literal heads after an operator or a
 * wrapper, several stdin here-docs, a `function` body, and the splitter's comment, here-string and delimiter reading.
 * @param role - The session's role.
 * @returns The rows.
 */
const reviewRows = (role: Role): Row[] => [
  ['git commit -am x && git push origin main && for f in *.md; do echo $f; done', commitGuard(role)],
  ['git push origin main && for f in *.md; do echo $f; done', 'closed list'],
  [`echo x > ${records}/mail/m && for f in a; do echo $f; done`, 'records'],
  ['bash -euo pipefail <<\'EOF\'\ngit push\nEOF', 'closed list'],
  ['bash -O extglob <<\'EOF\'\ngit push\nEOF', 'closed list'],
  ['bash -o pipefail <(echo git push)', 'closed list'],
  ['bash -euo pipefail <<\'EOF\'\nls\nEOF', 'passes'],
  ['cat <<\'EOF\' | cat | bash\ngit push\nEOF', 'closed list'],
  ['{ cat <<\'EOF\'; } | bash\ngit push\nEOF', 'closed list'],
  ['cat <<\'EOF\' | cat | bash\nls\nEOF', 'closed list'],
  ['$(cat <<\'EOF\'\ngit push origin main\nEOF\n)', 'closed list'],
  ['x=$(cat <<\'EOF\'\ngit push origin main\nEOF\n); $x', 'closed list'],
  ['cat <<EOF\n$\\\n(git commit -am x)\nEOF', commitGuard(role)],
  ['echo "$\\\n(git push)"', 'closed list'],
  ['true && $\'\\x67it\' push origin main', 'closed list'],
  ['command $\'\\x67it\' push', 'closed list'],
  ['G=git; true && $G push', 'closed list'],
  ['bash <<\'A\' <<\'B\'\nls\nA\ngit push\nB', 'closed list'],
  ['function f { git commit -m x; }; f', commitGuard(role)],
  ['echo $(date) a\\ #; git commit -m x', commitGuard(role)],
  ['cat <<<EOF $(true)\ngit push\nEOF', 'closed list'],
  ['cat <<E"OF" $(true)\nEOF\ngit push\nE', 'closed list'],
  [`cd ${records}/locks && echo "$(rm verify.lock)"`, 'records'],
  [`cd /repo.git; rm working-agreement/x; ls ${records}`, 'records'],
  ['git ci -m x', commitGuard(role)],
  ['herdr pane send-text P "/flow $(echo approve)"', 'reserved flow'],
  ['herdr pane send-text P \'/flow\'\' approve x\'', 'reserved flow'],
]

/**
 * Lists the rows of the third review round: a shell's -c after option values or inside a bundle, typed /flow steps spelled through quotes
 * or escapes, a git alias behind a quoted program, continuations before a `$` form or a process substitution, a pipe from a command that
 * is no plain cat, a script operand that is an expansion, and a cd away from the records.
 * @param role - The session's role.
 * @returns The rows.
 */
const deltaRows = (role: Role): Row[] => [
  ['bash -euo pipefail -c \'git push origin main\'', 'closed list'],
  ['bash -O extglob -c \'git commit -am x\'', commitGuard(role)],
  ['bash --rcfile x -c \'gh pr merge 5\'', role === 'plain' ? 'closed list' : 'unit pr'],
  ['bash -ce \'git push\'', 'closed list'],
  ['sh -cx \'git push\'', 'closed list'],
  ['bash -c -- \'git push\'', 'closed list'],
  ['bash --rcfile x <<\'EOF\'\ngit push\nEOF', 'closed list'],
  ['echo x | xargs bash -euo pipefail -c \'git push\'', 'closed list'],
  ['find . -exec sh -cx \'{}\' \\;', 'closed list'],
  ['herdr pane send-text P "/fl""ow approve x"', 'reserved flow'],
  ['herdr pane send-text P /fl\\ow approve x', 'reserved flow'],
  ['herdr pane send-text P $\'\\x2fflow approve x\'', 'reserved flow'],
  ['herdr pane send-text P "/flow status $X"', 'passes'],
  ['g\'\'it ci -m x', commitGuard(role)],
  ['$\\\n\'\\x67it\' push', 'closed list'],
  ['bash <\\\n(echo git push)', 'closed list'],
  ['echo \'git push\' <<\'EOF\' | bash\nls\nEOF', 'closed list'],
  ['bash $EMPTY <<\'EOF\'\nls\nEOF', 'closed list'],
  ['cat s | bash $(true)', 'closed list'],
  ['cat - <<\'EOF\' | bash\nls\nEOF', 'passes'],
  [`cd ${records}/runs && ls; cd /repo && echo x > b.log`, 'passes'],
]

/**
 * Lists the reads of the records the units make to diagnose the Verify queue, and the writes the records guard still refuses.
 * @returns The rows.
 */
const recordsRows = (): Row[] => [
  [`L=${records}/runs/1.log; grep -n x $L | grep y; cd /repo/sub && grep -rnE z tests`, 'passes'],
  [`cd /repo; grep -n x hooks/core/verify-queue.ts | head; ls ${records}/locks`, 'passes'],
  [`for f in ${records}/locks/verify.q/*; do echo "$f: $(cat "$f")"; done`, 'passes'],
  [`cd /x && echo a > ${records}/f`, 'records'],
  [`cd ${records}/locks && rm verify.lock`, 'records'],
  [`for f in ${records}/locks/*; do rm "$f"; done`, 'records'],
  [`cp a ${records}/b`, 'records'],
  [`ls ${records}; echo a > $d/f`, 'records'],
  [`python3 -c 'open("x", "w")' ${records}/f`, 'records'],
  [`python3 - <<'EOF'\nopen('${records}/mail/x', 'w').write('m')\nEOF`, 'records'],
]

/**
 * Builds a repository whose branch `feat` starts at the default branch, with the alias `ci` for commit.
 * @returns The history.
 */
const graph = (): Graph => ({ commits: { a: { parents: [], files: { f: 'a' } } }, refs: { main: 'a', 'origin/main': 'a', feat: 'a' }, aliases: { ci: 'commit' } })

/**
 * Arranges a session on `feat` with the Fix flow declared for issue 3, its Diagnose not done: a plain one, or a delegated unit.
 * @param $ - The engine.
 * @param on - The hook registrar.
 * @param role - The session's role.
 * @param options - Further world options, which the world keeps reading.
 * @returns The world.
 */
async function arrange($: Engine, on: Parameters<typeof createWorld>[0], role: Role, options: Options = {}): Promise<World> {
  const world = createWorld(on, { branch: 'feat', graph: graph() }, Object.assign(options, { session: noFlow }))
  if (role === 'unit') {
    markSpawned(world, [3])
    world.files.set(scopeFile('coord'), buildScope('coord', [3]))
  }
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

/**
 * Runs each row and checks which guard answers it, comparing every row at once so a failure names each row that differs.
 * @param $ - The engine.
 * @param rows - Each command with the guard that answers it.
 */
async function expectRows($: Engine, rows: readonly Row[]): Promise<void> {
  const answers: Row[] = []
  for (const [command] of rows) answers.push([command, answerOf(await bash($, command))])
  expect(answers).toEqual(rows)
}

for (const role of ['plain', 'unit'] as const) {
  // contract: a here-doc body, inline interpreter code or a message is data: no guard refuses a line for the words it only carries
  test(`a ${role} session lets data that names commands run`, async ($, on) => {
    await arrange($, on, role)
    await expectRows($, dataRows())
  })

  // contract: a real commit or push beside data is still refused, by the guard that owns it
  test(`a ${role} session still refuses a real commit or push beside data`, async ($, on) => {
    await arrange($, on, role)
    await expectRows($, commandRows(role))
  })

  // contract: every guard sees the inner commands one walker opens, so a shell's -c, xargs, or a herdr typing still reaches it
  test(`a ${role} session refuses issue writes and the approval script run as inner commands`, async ($, on) => {
    await arrange($, on, role)
    await expectRows($, innerRows)
  })

  // contract: continuations, here-doc bodies, arithmetic, `|&`, `$'…'` heads and shell-fed scripts are read by the line's structure
  test(`a ${role} session judges a line by its structure`, async ($, on) => {
    await arrange($, on, role)
    await expectRows($, structureRows(role))
  })

  // contract: a for list after an operator, shell option values, unreadable pipes into a shell, here-docs run as output, continuations, wrapped heads, several here-docs, function bodies, comments, here-strings, quoted delimiters, a substitution after a cd, a git alias and typed /flow steps are read by structure
  test(`a ${role} session reads the review's structural cases`, async ($, on) => {
    await arrange($, on, role)
    await expectRows($, reviewRows(role))
  })

  // contract: a shell's -c anywhere in its options, typed /flow steps however spelled, aliases behind a quoted git, continuations, pipes from no plain cat, expansion script operands and a cd away from the records are read by structure
  test(`a ${role} session reads the delta review's cases`, async ($, on) => {
    await arrange($, on, role)
    await expectRows($, deltaRows(role))
  })

  // contract: the records guard refuses a write under the records, never a read that only names them
  test(`a ${role} session reads the records and cannot write them`, async ($, on) => {
    await arrange($, on, role)
    await expectRows($, recordsRows())
  })
}

// contract: a PR body written by a here-doc in a substitution, and a continued gh pr create, are data outside a unit
test('a plain session writes a PR whose body names a commit', async ($, on) => {
  await arrange($, on, 'plain')
  await expectRows($, [
    ['gh pr create --title t --body "$(cat <<\'EOF\'\nthen git commit\nEOF\n)"', 'passes'],
    ['gh pr create --title t \\\n--body-file b', 'passes'],
  ])
})

// contract: a unit's PR writes stay refused when an inner command or a directory change carries them
test('a unit refuses PR writes run as inner commands', async ($, on) => {
  await arrange($, on, 'unit')
  await expectRows($, [['bash -c \'gh pr create --fill\'', 'unit pr'], ['eval \'gh pr merge 5\'', 'unit pr'], ['cd /tmp && gh pr merge 5', 'unit pr']])
})

/**
 * Lists the guard-timeout entries the flow log holds.
 * @param world - The world.
 * @returns Each entry's line.
 */
const guardTimeouts = (world: World): string[] => [...world.files.entries()].filter(([path]) => path.startsWith(`${records}/log/`))
  .flatMap(([, text]) => text.split('\n')).filter(line => line.includes('"guard-timeout"'))

for (const [command, expected] of [['python3 - <<\'EOF\'\nprint("git push")\nEOF', 'passes'], ['sh <<\'EOF\'\ngit push\nEOF', 'doubt'], ['git status', 'doubt']] as const) {
  // contract: on doubt, a here-doc body is data and a shell-fed script or a git command is dangerous, and either verdict is logged as guard-timeout with whether the call passed
  test(`on doubt, a unit's Bash ${expected === 'passes' ? 'passes' : 'refuses'} ${JSON.stringify(command)}`, async ($, on) => {
    const options: Options = {}
    const world = await arrange($, on, 'unit', options)
    world.files.set('/repo/x.sh', 'ls\n')
    // why: the script-file lookup the line's script needs then fails, so the check cannot answer and the call takes the doubt path while the cancel state stays readable.
    options.failing = 'git -C /repo ls-files'
    const deny = await bash($, `bash x.sh && ${command}`)
    options.failing = undefined
    await world.clock.settle()
    expect({ command, answer: answerOf(deny) }).toEqual({ command, answer: expected })
    expect(guardTimeouts(world).filter(line => line.includes('"tool":"Bash"')).map(line => /"isPassed":(true|false)/.exec(line)?.[1])).toEqual([String(expected === 'passes')])
  })

  // contract: the doubt classification alone: a here-doc body is data and a shell-fed script or a git command is dangerous
  test(`the doubt classification ${expected === 'passes' ? 'passes' : 'refuses'} a unit's Bash ${JSON.stringify(command)}`, () => {
    expect({ command, verdict: classifyDoubt('Bash', { command }, 'other') }).toEqual({ command, verdict: expected === 'passes' ? 'pass' : 'refuse' })
  })
}
