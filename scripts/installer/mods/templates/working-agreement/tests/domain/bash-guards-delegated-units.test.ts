import { expect } from 'claude-code/testing'

import { listScriptCandidates } from '../../hooks/domain/bash-guards-commits'
import { arrangeUnit } from '../support/bash-guards'
import { noFlow } from '../support/builders'
import { test } from '../support/kit'
import { createWorld } from '../support/world'

// why: each names a denied word only as an argument, or runs a read-only subcommand; a raw -f field is a literal even when it starts with @.
const delegatedReads = [
  'git log --grep commit',
  'git cat-file commit HEAD',
  'grep -rn merge src/',
  'git stash push',
  'gh pr status',
  'gh pr -R o/r view 3',
  'gh api graphql -f query=\'query{viewer{login}}\'',
  'gh api graphql -f query=@q.graphql',
  'gh api graphql -f query=\'query($n:Int){viewer{login}}\' -F n=3',
  'git diff',
  'git log --grep push',
  'git status',
  'git log --oneline',
]

for (const command of delegatedReads) {
  // contract: a delegated unit may run a command whose denied words are only arguments
  test(`a delegated unit's ${command} runs`, async ($, on) => {
    await arrangeUnit($, on)
    expect((await $.tool.call({ tool: 'Bash', command })).deny).toBeUndefined()
  })
}

// contract: regression pin: refused at base 038a3f7e and allowed at 3b36ab23, a git commit or an issue write that a program outside the closed table runs is refused through the raw-line rule
test('a delegated unit\'s git commit run by flock -c and an issue write run by script -qc are refused', async ($, on) => {
  await arrangeUnit($, on)
  expect((await $.tool.call({ tool: 'Bash', command: 'flock /tmp/l -c \'git commit -m x\'' })).deny).toContain('a Bash git commit is refused')
  expect((await $.tool.call({ tool: 'Bash', command: 'script -qc \'gh issue close 1\' /dev/null' })).deny).toMatch(/raw GitHub issue/i)
})

// contract: new refusal, allowed at base 038a3f7e and at 3b36ab23: the raw-line issue rule skips gh's repository option after the subcommand, as the parsed rule does
test('an issue write behind a program outside the table with -R after issue is refused', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  expect((await $.tool.call({ tool: 'Bash', command: 'ionice gh issue -R o/r close 1' })).deny).toContain('Raw GitHub issue')
})

// contract: herdr's pane run runs its command, so a command on the closed list in it is refused, while the text pane send-text types is data
test('a delegated unit\'s denied git subcommand run through herdr pane run is refused, and send-text text is data', async ($, on) => {
  await arrangeUnit($, on)
  expect((await $.tool.call({ tool: 'Bash', command: 'herdr pane run w1:p2 \'git push\'' })).deny).toContain('(it runs `git push`)')
  expect((await $.tool.call({ tool: 'Bash', command: 'herdr pane send-text w1:p2 \'git push\'' })).deny).toBeUndefined()
})

// contract: a delegated unit's gh pr write beyond the reads is refused by the unit-only rule, while a read runs
test('a delegated unit\'s gh pr create is refused while gh pr view runs', async ($, on) => {
  await arrangeUnit($, on)
  expect((await $.tool.call({ tool: 'Bash', command: 'gh pr create --title t --body-file b' })).deny).toContain('(it names `gh pr`)')
  expect((await $.tool.call({ tool: 'Bash', command: 'gh pr view 3' })).deny).toBeUndefined()
})

// contract: pin: a delegated unit's git commit is refused where commit is git's subcommand, behind its global options too, and on a line the parser does not read, as the base refuses it
test('a delegated unit\'s git commit behind global options or a substitution is refused for the commit tool', async ($, on) => {
  await arrangeUnit($, on)
  for (const command of ['git -C x commit -m y', 'git --no-pager commit', 'echo $(git commit -m x)']) {
    expect((await $.tool.call({ tool: 'Bash', command })).deny).toContain('a Bash git commit is refused')
  }
})

// contract: regression pin from the review of 34a8b202: the base refuses a git commit behind an unknown runner, an assignment with += or builtin, and 34a8b202 let it through
test('a delegated unit\'s git commit behind setsid, an assignment or builtin is refused for the commit tool', async ($, on) => {
  await arrangeUnit($, on)
  for (const command of ['setsid git commit -m x', 'X+=1 git commit -m x', 'builtin command git commit -m x']) {
    expect((await $.tool.call({ tool: 'Bash', command })).deny).toContain('a Bash git commit is refused')
  }
})

// contract: before the diagnosis is approved, only a git commit is refused, never a command that names commit as an argument
test('a declared unit waiting for its approval may run git log --grep commit, while git commit is refused', async ($, on) => {
  await arrangeUnit($, on, {}, false)
  expect((await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })).deny).toContain('Commit is refused')
  expect((await $.tool.call({ tool: 'Bash', command: 'git log --grep commit' })).deny).toBeUndefined()
})

// contract: a heavy test run is the configured runner with its configured subcommand where a subcommand stands, not the runner alone
test('a delegated unit\'s npm install and npm view test run while the Verify config runs npm test, and npm test is refused naming it', async ($, on) => {
  const config = '{"always":[["npm","test"]]}'
  await arrangeUnit($, on, { verifyFile: config, approvedConfig: config })
  for (const command of ['npm install', 'npm view test']) expect((await $.tool.call({ tool: 'Bash', command })).deny).toBeUndefined()
  expect((await $.tool.call({ tool: 'Bash', command: 'npm test' })).deny).toContain('(`npm test`)')
})

// contract: regression pin from the review of 34a8b202: a runner configured with an option as its next word is heavy in any run, as the base refuses it, which 34a8b202 let through
test('a delegated unit\'s run of a runner configured with an option, as this repository configures its runners, is refused', async ($, on) => {
  const config = JSON.stringify({ always: [['x.sh', '--tier', 'fast']], rules: [
    { paths: ['**'], run: ['test/runners/mods.sh', '--checks'] },
    { paths: ['**'], run: ['test/runners/bash.sh', '--tier', 'fast', 'test/bats/mods'] },
  ] })
  await arrangeUnit($, on, { verifyFile: config, approvedConfig: config })
  for (const command of ['x.sh --tier slow t', 'x.sh', 'test/runners/bash.sh --tier fast test/bats/core', 'test/runners/mods.sh public/x.test.ts']) {
    expect((await $.tool.call({ tool: 'Bash', command })).deny).toContain('the run tool')
  }
})

// contract: regression pin: refused at base 038a3f7e and allowed at 3b36ab23, an option before the subcommand may take the next word as its value, so the word after it may be the subcommand
test('a delegated unit\'s npm --prefix x test is refused while the Verify config runs npm test', async ($, on) => {
  const config = '{"always":[["npm","test"]]}'
  await arrangeUnit($, on, { verifyFile: config, approvedConfig: config })
  expect((await $.tool.call({ tool: 'Bash', command: 'npm --prefix x test' })).deny).toContain('(`npm test`)')
})

// contract: new refusal, allowed at base 038a3f7e and at 3b36ab23: a configured interpreter is matched as the program before its script
test('a delegated unit\'s node --test is refused while the Verify config runs node --test', async ($, on) => {
  const config = '{"always":[["node","--test"]]}'
  await arrangeUnit($, on, { verifyFile: config, approvedConfig: config })
  expect((await $.tool.call({ tool: 'Bash', command: 'node --test test/a.test.js' })).deny).toContain('(`node`)')
})

// contract: regression pin: refused at base 038a3f7e and allowed at 67db77f8, pnpm and yarn run an unknown word as a script or binary, as npx does
test('a delegated unit\'s pnpm bats test is refused as a Bats run', async ($, on) => {
  await arrangeUnit($, on)
  expect((await $.tool.call({ tool: 'Bash', command: 'pnpm bats test' })).deny).toContain('(`bats`)')
})

// contract: on a line of commands in the table, an interpreter named inside a quoted argument is no script run
test('a script candidate is an interpreter\'s operand in command position, never words inside a quoted argument', () => {
  expect(listScriptCandidates('echo \'bash x.sh\'')).toEqual([])
  expect(listScriptCandidates('git log --grep "run node a.js"')).toEqual([])
  expect(listScriptCandidates('env bash -x a.sh b')).toEqual([['a.sh', 'b']])
})

// contract: the closed list applies to a session with no flow too
test('a session with no flow is refused a denied git subcommand', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  expect((await $.tool.call({ tool: 'Bash', command: 'git -C x push' })).deny).toContain('(it runs `git push`)')
})
