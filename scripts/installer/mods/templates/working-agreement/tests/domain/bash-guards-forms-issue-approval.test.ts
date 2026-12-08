import { expect } from 'claude-code/testing'

import { expectUnanalysed, lastEntryPins, lastEntryRefusals, newEntryRefusals } from '../support/bash-guards'
import { noFlow } from '../support/builders'
import { test } from '../support/kit'
import { createWorld, records } from '../support/world'

for (const [command, construct] of newEntryRefusals) {
  // contract: new refusal, allowed at base 038a3f7e and at 67db77f8: sed's w flag written without a space and sort's -o in any spelling write the file they name, so they leave the table
  test(`the records guard refuses ${JSON.stringify(command)} as a form outside the table, naming \`${construct}\``, async ($, on) => {
    createWorld(on, { branch: 'feat' }, { session: noFlow })
    expectUnanalysed((await $.tool.call({ tool: 'Bash', command })).deny ?? '', construct)
  })
}

for (const [command, construct] of lastEntryPins) {
  // contract: regression pin: refused at base 038a3f7e and allowed at 0a412974, a records line whose command uses a form outside the table's admission rule is refused as unanalysed, naming that form
  test(`the records guard refuses ${JSON.stringify(command)} as a form outside the table, naming \`${construct}\``, async ($, on) => {
    createWorld(on, { branch: 'feat' }, { session: noFlow })
    expectUnanalysed((await $.tool.call({ tool: 'Bash', command })).deny ?? '', construct)
  })
}

for (const [command, construct] of lastEntryRefusals) {
  // contract: new refusal, allowed at base 038a3f7e and at 0a412974: a gh download, clone or output file, sort's -T and git config edit write where the table does not model, so they leave it
  test(`the records guard refuses ${JSON.stringify(command)} as a form outside the table, naming \`${construct}\``, async ($, on) => {
    createWorld(on, { branch: 'feat' }, { session: noFlow })
    expectUnanalysed((await $.tool.call({ tool: 'Bash', command })).deny ?? '', construct)
  })
}

// contract: a form outside the table that may name the records only as text, such as a commit message, is refused with advice to pass that text from a file, not to read with a known reader alone
test('the records guard refuses a git commit naming the records in its message, pointing to git commit -F', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  const deny = (await $.tool.call({ tool: 'Bash', command: `git commit -m "see ${records}/x"` })).deny ?? ''
  expect(deny).toContain('uses `git commit`, a form outside the guard\'s table of known commands')
  expect(deny).toContain('pass that text from a file (git commit -F)')
})

// contract: a program outside the table is refused on a records line with advice to read the records with a known reader, never to split the line
test('the records guard refuses tree on the records, pointing to cat, grep, jq or the Read tool', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  const deny = (await $.tool.call({ tool: 'Bash', command: `tree ${records}` })).deny ?? ''
  expect(deny).toContain('runs `tree`, which is not in the guard\'s table of known commands')
  expect(deny).toContain('read the records with cat, grep or jq, or with the Read tool')
  expect(deny).not.toContain('split it')
})

// contract: words of an issue write that are only an argument, such as a search pattern, pass the issue guard
test('the issue guard lets a search for issue-write words run', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  for (const command of ['rg \'gh issue comment\' docs/', 'grep -rn "gh label create" src/']) {
    expect((await $.tool.call({ tool: 'Bash', command })).deny).toBeUndefined()
  }
})

// contract: an issue write in command position is refused behind a wrapper, an assignment, a pipe or gh's repository option on either side of the subcommand, and a line the parser does not read keeps the raw-line rule
test('the issue guard refuses gh issue and label writes where they run', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  for (const command of ['gh issue comment 3 -b x', 'env gh issue create -t x', 'command gh issue close 1', 'echo x | gh issue comment 3 -F -', 'ls; gh label delete bug',
    'gh -R o/r issue close 1', 'gh issue -R o/r close 1', 'gh label --repo=o/r delete bug', 'echo $(gh issue comment 1 -b x)', 'echo 1 | xargs gh issue close']) {
    expect((await $.tool.call({ tool: 'Bash', command })).deny).toContain('Raw GitHub issue')
  }
})

// contract: the raw-write hint names the milestone tool and the issue_edit remove fields, so a removal or a milestone write has a tool to go to
test('the issue guard hint names the milestone tool and the remove fields', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  const deny = (await $.tool.call({ tool: 'Bash', command: 'gh issue edit 3 --remove-milestone' })).deny
  for (const name of ['milestone (create, close)', 'removeLabels', 'removeAssignees', 'removeParent', 'removeMilestone', 'removeBlockedBy']) expect(deny).toContain(name)
})

// contract: regression pins from the review of 34a8b202: the base refuses each issue write, and 34a8b202 let it through
test('the issue guard refuses an issue write behind an assignment with += or behind builtin', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  for (const command of ['X+=1 gh issue close 1', 'builtin command gh issue close 1']) {
    expect((await $.tool.call({ tool: 'Bash', command })).deny).toContain('Raw GitHub issue')
  }
})

// contract: a command that only names the approval script as a file operand passes the approval guard
test('the approval guard lets git add, grep and shellcheck name the approval script', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  for (const command of ['git add scripts/approve-verify.sh', 'grep -n blob scripts/approve-verify.sh', 'shellcheck scripts/approve-verify.sh']) {
    expect((await $.tool.call({ tool: 'Bash', command })).deny).toBeUndefined()
  }
})

// contract: pin: the approval script is refused where it runs, in command position or as an interpreter's script, as the base refuses it
test('the approval guard refuses the script run through an interpreter or a wrapper', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  for (const command of ['bash scripts/approve-verify.sh 0123', 'env ./approve-verify.sh 0123', 'ls; sh approve-verify.sh 0123', 'bash < approve-verify.sh']) {
    expect((await $.tool.call({ tool: 'Bash', command })).deny).toContain('The Verify config approval is the user\'s alone')
  }
})
