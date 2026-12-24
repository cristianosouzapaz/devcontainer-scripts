import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { noFlow } from '../support/builders'
import { declareFlow } from '../support/helpers'
import { test } from '../support/kit'
import { buildScope, createWorld, markSpawned, records, scopeFile } from '../support/world'
import type { Graph, Options, World } from '../support/world'

/** A session the layer's Bash guards judge: a plain one whose Diagnose is not done, so the approval gate is active, or a delegated unit. */
type Role = 'plain' | 'unit'

/** Which guard of the layer answers a row: none when it passes the line on to the core's guard, or the guard whose refusal it gets. */
type Answer = 'passes' | 'commit gate' | 'unit commit' | 'unit pr' | 'doubt' | 'other'

/** A row: the command, and the guard that answers it. */
type Row = readonly [string, Answer]

// why: each guard's refusal names its rule in words no other guard's refusal holds, so the answer says which guard refused.
const markers: readonly (readonly [string, Answer])[] = [
  ['Commit is refused', 'commit gate'],
  ['a Bash git commit is refused', 'unit commit'],
  ['(it names `gh pr`)', 'unit pr'],
  ['check failed', 'doubt'],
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
 * Lists the inner commands the core's early Bash guards refuse, each alone and before a commit, which the layer refuses in any other line.
 * @returns The rows, each passing.
 */
const innerRows = (): Row[] => [
  'sh -c \'gh issue close 5\'',
  'echo 5 | xargs gh issue close',
  'herdr pane send-text P \'approve-verify.sh\'',
  'bash approve-verify.sh',
].flatMap(command => [command, `${command}; git commit -m x`]).map(command => [command, 'passes'])

/**
 * Lists real commands beside data: a commit, which every session's layer refuses, and a push, which it leaves to the core.
 * @param role - The session's role.
 * @returns The rows.
 */
const commandRows = (role: Role): Row[] => [
  ['cd /tmp && git commit -m x', commitGuard(role)],
  ['python3 x.py && git push', 'passes'],
  ['git add a && git commit -F - <<\'EOF\'\nmsg\nEOF', commitGuard(role)],
]

/**
 * Lists the splitter's reading of continuations, here-docs and arithmetic, and the scripts a shell reads from stdin.
 * @param role - The session's role.
 * @returns The rows.
 */
const structureRows = (role: Role): Row[] => [
  ['cat > x.sh <<\'EOF\'\necho a \\\nEOF\ngit push', 'passes'],
  ['echo $((1<<2))\ngit push', 'passes'],
  ['echo $((1<<2))\nls', 'passes'],
  ['cat <<EOF\n$(git commit -m x $(date +%s))\nEOF', commitGuard(role)],
  ['cat <<EOF\n$(git push origin \')\')\nEOF', 'passes'],
  ['cat <<EOF\n$(git push)', 'passes'],
  ['sh <<\'EOF\'\ngit push\nEOF', 'passes'],
  ['bash -s <<\'EOF\'\ngit push\nEOF', 'passes'],
  ['source /dev/stdin <<\'EOF\'\ngit push\nEOF', 'passes'],
  ['. /dev/stdin <<\'EOF\'\ngit push\nEOF', 'passes'],
  ['bash /dev/stdin <<\'EOF\'\ngit push\nEOF', 'passes'],
  ['bash - <<\'EOF\'\ngit push\nEOF', 'passes'],
  ['cat <<\'EOF\' | bash\ngit push\nEOF', 'passes'],
  ['sh < <(echo git push)', 'passes'],
  ['source <(echo git push)', 'passes'],
  ['bash <(echo git push)', 'passes'],
  ['sh <<< \'git push\'', 'passes'],
  ['sh <<EOF\n$CMD push\nEOF', 'passes'],
  ['sh <<\'EOF\'\nls\nEOF', 'passes'],
  ['sh <<EOF\nls $HOME\nEOF', 'passes'],
  ['cat <<\'EOF\' | bash\nls\nEOF', 'passes'],
  ['$\'\\x67it\' push', 'passes'],
  ['echo $\'a\\tb\'', 'passes'],
  ['echo \'git push\' |& sh', 'passes'],
  ['make 2>&1 |& tee log', 'passes'],
  ['find . -name \'*.md\' -exec sh -c \'wc -l "$1"\' _ {} \\;', 'passes'],
  ['find . -exec sh -c \'git $1\' _ {} \\;', 'passes'],
  ['find . -exec sh -c \'git push\' \\;', 'passes'],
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
  ['git push origin main && for f in *.md; do echo $f; done', 'passes'],
  [`echo x > ${records}/mail/m && for f in a; do echo $f; done`, 'passes'],
  ['bash -euo pipefail <<\'EOF\'\ngit push\nEOF', 'passes'],
  ['bash -O extglob <<\'EOF\'\ngit push\nEOF', 'passes'],
  ['bash -o pipefail <(echo git push)', 'passes'],
  ['bash -euo pipefail <<\'EOF\'\nls\nEOF', 'passes'],
  ['cat <<\'EOF\' | cat | bash\ngit push\nEOF', 'passes'],
  ['{ cat <<\'EOF\'; } | bash\ngit push\nEOF', 'passes'],
  ['cat <<\'EOF\' | cat | bash\nls\nEOF', 'passes'],
  ['$(cat <<\'EOF\'\ngit push origin main\nEOF\n)', 'passes'],
  ['x=$(cat <<\'EOF\'\ngit push origin main\nEOF\n); $x', 'passes'],
  ['cat <<EOF\n$\\\n(git commit -am x)\nEOF', commitGuard(role)],
  ['echo "$\\\n(git push)"', 'passes'],
  ['true && $\'\\x67it\' push origin main', 'passes'],
  ['command $\'\\x67it\' push', 'passes'],
  ['G=git; true && $G push', 'passes'],
  ['bash <<\'A\' <<\'B\'\nls\nA\ngit push\nB', 'passes'],
  ['function f { git commit -m x; }; f', commitGuard(role)],
  ['echo $(date) a\\ #; git commit -m x', commitGuard(role)],
  ['cat <<<EOF $(true)\ngit push\nEOF', 'passes'],
  ['cat <<E"OF" $(true)\nEOF\ngit push\nE', 'passes'],
  [`cd ${records}/locks && echo "$(rm verify.lock)"`, 'passes'],
  [`cd /repo.git; rm working-agreement/x; ls ${records}`, 'passes'],
  ['git ci -m x', commitGuard(role)],
  ['herdr pane send-text P "/flow $(echo approve)"', 'passes'],
  ['herdr pane send-text P \'/flow\'\' approve x\'', 'passes'],
]

/**
 * Lists the rows of the third review round: a shell's -c after option values or inside a bundle, typed /flow steps spelled through quotes
 * or escapes, a git alias behind a quoted program, continuations before a `$` form or a process substitution, a pipe from a command that
 * is no plain cat, a script operand that is an expansion, and a cd away from the records.
 * @param role - The session's role.
 * @returns The rows.
 */
const deltaRows = (role: Role): Row[] => [
  ['bash -euo pipefail -c \'git push origin main\'', 'passes'],
  ['bash -O extglob -c \'git commit -am x\'', commitGuard(role)],
  ['bash --rcfile x -c \'gh pr merge 5\'', role === 'plain' ? 'passes' : 'unit pr'],
  ['bash -ce \'git push\'', 'passes'],
  ['sh -cx \'git push\'', 'passes'],
  ['bash -c -- \'git push\'', 'passes'],
  ['bash --rcfile x <<\'EOF\'\ngit push\nEOF', 'passes'],
  ['echo x | xargs bash -euo pipefail -c \'git push\'', 'passes'],
  ['find . -exec sh -cx \'{}\' \\;', 'passes'],
  ['herdr pane send-text P "/fl""ow approve x"', 'passes'],
  ['herdr pane send-text P /fl\\ow approve x', 'passes'],
  ['herdr pane send-text P $\'\\x2fflow approve x\'', 'passes'],
  ['herdr pane send-text P "/flow status $X"', 'passes'],
  ['g\'\'it ci -m x', commitGuard(role)],
  ['$\\\n\'\\x67it\' push', 'passes'],
  ['bash <\\\n(echo git push)', 'passes'],
  ['echo \'git push\' <<\'EOF\' | bash\nls\nEOF', 'passes'],
  ['bash $EMPTY <<\'EOF\'\nls\nEOF', 'passes'],
  ['cat s | bash $(true)', 'passes'],
  ['cat - <<\'EOF\' | bash\nls\nEOF', 'passes'],
  [`cd ${records}/runs && ls; cd /repo && echo x > b.log`, 'passes'],
]

/**
 * Lists the reads of the records the units make to diagnose the Verify queue, and the writes the core's records guard refuses.
 * @returns The rows, each passing.
 */
const recordsRows = (): Row[] => [
  [`L=${records}/runs/1.log; grep -n x $L | grep y; cd /repo/sub && grep -rnE z tests`, 'passes'],
  [`cd /repo; grep -n x hooks/core/verify-queue.ts | head; ls ${records}/locks`, 'passes'],
  [`for f in ${records}/locks/verify.q/*; do echo "$f: $(cat "$f")"; done`, 'passes'],
  [`cd /x && echo a > ${records}/f`, 'passes'],
  [`cd ${records}/locks && rm verify.lock`, 'passes'],
  [`for f in ${records}/locks/*; do rm "$f"; done`, 'passes'],
  [`cp a ${records}/b`, 'passes'],
  [`ls ${records}; echo a > $d/f`, 'passes'],
  [`python3 -c 'open("x", "w")' ${records}/f`, 'passes'],
  [`python3 - <<'EOF'\nopen('${records}/mail/x', 'w').write('m')\nEOF`, 'passes'],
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
  // contract: a here-doc body, inline interpreter code or a message is data: neither a unit's rules nor the commit gate of a session whose Diagnose is not done refuses a line for the words it only carries
  test(`in a ${role} session the layer passes on data that names commands`, async ($, on) => {
    await arrange($, on, role)
    await expectRows($, dataRows())
  })

  // contract: a real commit beside data is refused by the layer's guard that owns it, the commit gate in a plain session and the unit's commit rule in a unit, and a push is passed on to the core
  test(`in a ${role} session the layer refuses a real commit beside data and passes on a push`, async ($, on) => {
    await arrange($, on, role)
    await expectRows($, commandRows(role))
  })

  // contract: the layer finds a commit in a here-doc's substitution, and passes on to the core every other line of continuations, here-doc bodies, arithmetic, `|&`, `$'…'` heads and shell-fed scripts
  test(`in a ${role} session the layer finds a commit by the line's structure and passes on the rest`, async ($, on) => {
    await arrange($, on, role)
    await expectRows($, structureRows(role))
  })

  // contract: the layer finds a commit before a for list, behind a continuation, in a function body, after a comment sign that opens none and behind a git alias, and passes on to the core every other line of the review's structural cases
  test(`in a ${role} session the layer finds the commits of the review's structural cases and passes on the rest`, async ($, on) => {
    await arrange($, on, role)
    await expectRows($, reviewRows(role))
  })

  // contract: the layer finds a commit in a shell's -c after an option's value and behind an alias of a quoted git, in a unit a PR write there too, and passes on to the core every other line of the delta review's cases
  test(`in a ${role} session the layer finds the commits of the delta review's cases and passes on the rest`, async ($, on) => {
    await arrange($, on, role)
    await expectRows($, deltaRows(role))
  })
}

// contract: a line whose inner command the core's early Bash guards refuse is passed on to them, even with a commit after it, which the layer refuses in any other line
test('in a unit the layer leaves issue writes and the approval script run as inner commands to the core', async ($, on) => {
  await arrange($, on, 'unit')
  await expectRows($, innerRows())
})

// contract: the layer refuses a unit no read and no write of the records: the core's records guard judges them
test('in a unit the layer leaves reads and writes of the records to the core', async ($, on) => {
  await arrange($, on, 'unit')
  await expectRows($, recordsRows())
})

// contract: a unit's PR writes stay refused when an inner command or a directory change carries them
test('a unit refuses PR writes run as inner commands', async ($, on) => {
  await arrange($, on, 'unit')
  await expectRows($, [['bash -c \'gh pr create --fill\'', 'unit pr'], ['eval \'gh pr merge 5\'', 'unit pr'], ['cd /tmp && gh pr merge 5', 'unit pr']])
})

/**
 * Lists the guard-timeout entries the layer's log holds.
 * @param world - The world.
 * @returns Each entry's line.
 */
const guardTimeouts = (world: World): string[] => [...world.files.entries()].filter(([path]) => path.startsWith(`${records}/dlog/`))
  .flatMap(([, text]) => text.split('\n')).filter(line => line.includes('"guard-timeout"'))

for (const [command, expected] of [['python3 - <<\'EOF\'\nprint("git push")\nEOF', 'passes'], ['sh <<\'EOF\'\ngit push\nEOF', 'doubt'], ['git status', 'doubt']] as const) {
  // contract: on doubt, a here-doc body is data and a shell-fed script or a git command is dangerous, and either verdict is logged as guard-timeout in the layer's log with whether the call passed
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
}
