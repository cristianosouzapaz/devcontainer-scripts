import { expect } from 'claude-code/testing'

import { arrangeUnit } from '../support/bash-guards'
import { noFlow } from '../support/builders'
import { test } from '../support/kit'
import { createWorld } from '../support/world'

// why: each names a denied word only as an argument, or runs a read-only subcommand; a raw -f field is a literal even when it starts with @.
const unitReads = [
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

for (const command of unitReads) {
  // contract: no guard of the core refuses a declared unit a command whose denied words are only arguments
  test(`the core runs a declared unit's ${command}`, async ($, on) => {
    await arrangeUnit($, on)
    expect((await $.tool.call({ tool: 'Bash', command })).deny).toBeUndefined()
  })
}

// contract: a git commit or an issue write that a program outside the closed table runs is refused by the core's guard that owns it: the closed list a commit, the issue guard an issue write
test('the core refuses a git commit run by flock -c and an issue write run by script -qc', async ($, on) => {
  await arrangeUnit($, on)
  expect((await $.tool.call({ tool: 'Bash', command: 'flock /tmp/l -c \'git commit -m x\'' })).deny).toContain('(it runs `git commit`)')
  expect((await $.tool.call({ tool: 'Bash', command: 'script -qc \'gh issue close 1\' /dev/null' })).deny).toMatch(/raw GitHub issue/i)
})

// contract: new refusal, allowed at base 038a3f7e and at 3b36ab23: the raw-line issue rule skips gh's repository option after the subcommand, as the parsed rule does
test('an issue write behind a program outside the table with -R after issue is refused', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  expect((await $.tool.call({ tool: 'Bash', command: 'ionice gh issue -R o/r close 1' })).deny).toContain('Raw GitHub issue')
})

// contract: herdr's pane run runs its command, so a command on the closed list in it is refused, while the text pane send-text types is data
test('a declared unit\'s denied git subcommand run through herdr pane run is refused, and send-text text is data', async ($, on) => {
  await arrangeUnit($, on)
  expect((await $.tool.call({ tool: 'Bash', command: 'herdr pane run w1:p2 \'git push\'' })).deny).toContain('(it runs `git push`)')
  expect((await $.tool.call({ tool: 'Bash', command: 'herdr pane send-text w1:p2 \'git push\'' })).deny).toBeUndefined()
})

// contract: the closed list applies to a session with no flow too
test('a session with no flow is refused a denied git subcommand', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  expect((await $.tool.call({ tool: 'Bash', command: 'git -C x push' })).deny).toContain('(it runs `git push`)')
})
