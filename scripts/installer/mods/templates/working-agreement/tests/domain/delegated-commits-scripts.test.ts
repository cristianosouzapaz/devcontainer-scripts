import { expect } from 'claude-code/testing'

import { listScriptCandidates } from '../../hooks/domain/bash-guards-commits'
import { arrange } from '../support/delegated-commits'
import { declareFlow } from '../support/helpers'
import { test } from '../support/kit'
import { root } from '../support/world'

/** Skill directories reached through symlinks: one into the repository, as `.claude/skills/<name>` points at `.agents/skills/<name>`, one out of it. */
const skillLinks = { [`${root}/.claude/skills/ds`]: `${root}/.agents/skills/ds`, [`${root}/.claude/skills/out`]: '/tmp/s' }

for (const command of ['bash /tmp/s/commit.sh', 'python3 -u /tmp/s/commit.py', 'source /tmp/s/commit.sh', '. /tmp/s/commit.sh', 'node /tmp/s/commit.js']) {
  test(`a delegated unit's ${command} running an untracked script is refused before it runs`, async ($, on) => {
    const { world } = arrange(on)
    for (const name of ['commit.sh', 'commit.py', 'commit.js']) world.files.set(`/tmp/s/${name}`, 'git push origin feat\n')
    await declareFlow($, 'fix', [3])
    expect((await $.tool.call({ tool: 'Bash', command })).deny).toContain('untracked script')
  })
}

// contract: a tracked script reached through a symlinked directory runs under delegation
test('a delegated unit runs a tracked script reached through a symlinked directory', async ($, on) => {
  const { world, checkout } = arrange(on, true, { symlinks: skillLinks })
  world.files.set(`${root}/.agents/skills/ds/scripts/check.py`, 'print(1)\n')
  await declareFlow($, 'fix', [3])
  // why: the index decides what ls-files counts as tracked, so a staged file stands in for a committed one.
  checkout.staged = { '.agents/skills/ds/scripts/check.py': 'print(1)\n' }
  expect((await $.tool.call({ tool: 'Bash', command: 'python3 .claude/skills/ds/scripts/check.py' })).deny).toBeUndefined()
})

for (const command of ['python3 .claude/skills/ds/scripts/new.py', 'bash .claude/skills/out/commit.sh']) {
  // contract: an untracked script behind a symlink, or a symlink that leaves the repository, is still refused under delegation
  test(`a delegated unit's ${command} behind a symlink is still refused as untracked`, async ($, on) => {
    const { world } = arrange(on, true, { symlinks: skillLinks })
    world.files.set(`${root}/.agents/skills/ds/scripts/new.py`, 'print(1)\n')
    world.files.set('/tmp/s/commit.sh', 'echo hi\n')
    await declareFlow($, 'fix', [3])
    expect((await $.tool.call({ tool: 'Bash', command })).deny).toContain('untracked script')
  })
}

for (const [command, isDelegated] of [['bash f', true], ['python3 -m pytest', true], ['bash /tmp/s/commit.sh', false]] as const) {
  test(`${command} runs ${isDelegated ? 'under' : 'without'} delegation`, async ($, on) => {
    const { world } = arrange(on, isDelegated)
    world.files.set('/tmp/s/commit.sh', 'git push origin feat\n')
    world.files.set('/repo/f', 'a')
    await declareFlow($, 'fix', [3])
    expect((await $.tool.call({ tool: 'Bash', command })).deny).toBeUndefined()
  })
}

test('a script candidate is an interpreter\'s operand within its own simple command, and `.` sources only where a command starts', () => {
  expect(listScriptCandidates('bash -x a.sh b; cat c')).toEqual([['a.sh', 'b']])
  expect(listScriptCandidates('node --version && cat /tmp/x')).toEqual([[]])
  expect(listScriptCandidates('find . -name x.sh')).toEqual([])
  expect(listScriptCandidates('cd /r && . ./env.sh')).toEqual([['./env.sh']])
  expect(listScriptCandidates('/usr/bin/env python3 < /tmp/x.py')).toEqual([['/tmp/x.py']])
})
