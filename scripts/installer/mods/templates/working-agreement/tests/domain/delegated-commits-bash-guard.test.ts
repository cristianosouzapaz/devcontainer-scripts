import { expect } from 'claude-code/testing'

import { arrange } from '../support/delegated-commits'
import { declareFlow } from '../support/helpers'
import { test } from '../support/kit'
import { configBlob, root } from '../support/world'
import type { World } from '../support/world'

/** An approved Verify config whose runners are a project script and a tool, as any project may name its own. */
const runnerConfig = '{"always":[["scripts/check.sh"]],"rules":[{"paths":["src/**"],"run":["tools/suite","unit"]}]}'

/** An issue snapshot whose answer carries no parent field, so the issue sync records none. */
const unparentedIssue = JSON.stringify({ data: { repository: { issue: { state: 'OPEN', title: 't', url: 'https://github.com/o/r/issues/31', labels: { nodes: [] } } } } })

for (const command of ['git push origin feat', 'git rebase main', 'git branch -D other', 'gh pr create --fill', 'gh api repos/o/r/pulls -f title=x', 'gh api repos/o/r/pulls -ftitle=x', 'git pu']) {
  test(`a delegated unit's ${command} is refused before it runs`, async ($, on) => {
    arrange(on)
    await declareFlow($, 'fix', [3])
    expect((await $.tool.call({ tool: 'Bash', command })).deny).toContain('refused before it runs')
  })
}

for (const command of ['claude plugin test .', 'cd /repo && ./scripts/check.sh', 'scripts/check.sh --fast', 'bash scripts/check.sh', 'tools/suite unit',
  '/repo/tools/suite', 'bats tests/unit', 'npx bats x.bats']) {
  test(`a delegated unit's ${command} is refused for the run and verify tools`, async ($, on) => {
    arrange(on, true, { verifyFile: runnerConfig, approvedConfig: runnerConfig })
    await declareFlow($, 'small-feature', [3])
    expect((await $.tool.call({ tool: 'Bash', command })).deny).toContain('the run tool')
  })
}

test('a script no approved Verify config runs is no heavy test run', async ($, on) => {
  arrange(on, true, { verifyFile: runnerConfig, approvedConfig: runnerConfig })
  await declareFlow($, 'small-feature', [3])
  expect((await $.tool.call({ tool: 'Bash', command: 'scripts/free.sh' })).deny).toBeUndefined()
})

test('a runner the unit removed from its tree\'s config is still refused while the approved config runs it', async ($, on) => {
  const { checkout } = arrange(on, true, { verifyFile: '{"always":[["scripts/check.sh"]]}', approvedConfig: runnerConfig })
  checkout.graph = { ...checkout.graph!, blobs: { [configBlob(runnerConfig)]: runnerConfig } }
  await declareFlow($, 'small-feature', [3])
  expect((await $.tool.call({ tool: 'Bash', command: 'tools/suite unit' })).deny).toContain('the run tool')
})

test('when the approved config cannot be read, a runner of the tree\'s config is refused too', async ($, on) => {
  const tree = '{"always":[["scripts/other.sh"]]}'
  const { world } = arrange(on, true, { verifyFile: tree, approvedConfig: runnerConfig })
  world.files.set(`${root}/.claude/working-agreement.json`, tree)
  await declareFlow($, 'small-feature', [3])
  expect((await $.tool.call({ tool: 'Bash', command: 'scripts/other.sh' })).deny).toContain('the run tool')
})

for (const [command, isDelegated] of [['claude plugin test .', false], ['grep -rn bats test', true], ['cat scripts/check.sh', true]] as const) {
  test(`${command} is no test run ${isDelegated ? 'under' : 'without'} delegation`, async ($, on) => {
    arrange(on, isDelegated)
    await declareFlow($, 'small-feature', [3])
    expect((await $.tool.call({ tool: 'Bash', command })).deny).toBeUndefined()
  })
}

for (const [command, isDelegated] of [['gh pr view 3', true], ['gh pr diff 3', true], ['gh api -X GET repos/o/r/pulls -f state=open', true], ['git merge-base main feat', true], ['gh pr create --fill', false]] as const) {
  test(`${command} runs ${isDelegated ? 'under' : 'without'} delegation`, async ($, on) => {
    arrange(on, isDelegated)
    await declareFlow($, 'fix', [3])
    expect((await $.tool.call({ tool: 'Bash', command })).deny).toBeUndefined()
  })
}

/**
 * Counts the gh calls that read native parents for a delegation judgement.
 * @param world - The world.
 * @returns The number of parent reads.
 */
const countParentReads = (world: World): number => world.runs.filter(run => /i\d+:issue\(number:\d+\)\{number parent\{/.test(run)).length

for (const [name, isRecorded, isDown, refusal] of [
  ['with a recorded parent and GitHub up', true, false, 'Under delegation this command is refused'],
  ['with a recorded parent and GitHub down', true, true, 'Under delegation this command is refused'],
  ['without a recorded parent and GitHub up', false, false, 'This unit may be delegated, so this command is refused'],
  ['without a recorded parent and GitHub down', false, true, 'This unit may be delegated, so this command is refused'],
] as const) {
  // contract: the Bash word guard judges delegation from the parent the issue sync recorded and never reads one from GitHub; an issue with no recorded parent counts as covered, the refusal says the unit may be delegated and names the issue sync's failed refresh of the parent, and a call it does not refuse runs the call-start refresh
  test(`the word guard reads no parent from GitHub ${name}`, async ($, on) => {
    const github = { isDown: false }
    const { world } = arrange(on, true, { parents: { 31: 3 }, gh: args => github.isDown ? { exitCode: 1, stderr: 'offline' }
      : !isRecorded && args.some(arg => arg.includes('{state title url labels')) ? { stdout: unparentedIssue }
        : !isRecorded && args.some(arg => arg.includes('{number parent{')) ? { exitCode: 1, stderr: 'HTTP 502' } : undefined })
    await declareFlow($, 'small-feature', [3, 31])
    github.isDown = isDown
    const before = countParentReads(world)
    const refused = (await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })).deny
    expect(refused).toContain(refusal)
    if (!isRecorded) expect(refused).toContain('the ancestor chain of #31 is unreadable: the issue sync\'s last refresh failed: the ancestor chain of #31 is unreadable (gh api graphql): ')
    expect(refused).not.toContain('on GitHub')
    const runs = world.runs.length
    expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toBeUndefined()
    expect(world.runs.slice(runs).some(run => run.startsWith('git '))).toBe(true)
    expect(countParentReads(world)).toBe(before)
  })
}
