import { expect } from 'claude-code/testing'

import { recordHead } from '../../hooks/core/delegated-commits'
import { noFlow } from '../support/builders'
import { arrange } from '../support/delegated-commits'
import { callModTool, declareFlow, settleWhileClockRuns } from '../support/helpers'
import { test } from '../support/kit'
import { readDelegated } from '../support/parallel-worktrees'
import { configBlob, createTestPort, createWorld, root } from '../support/world'
import type { Checkout } from '../support/world'

for (const command of ['git commit -F msg', 'git -c commit.gpgsign=false commit -F msg', 'git -C . commit -m x']) {
  test(`a delegated unit's ${command} is refused for the commit tool`, async ($, on) => {
    arrange(on)
    await declareFlow($, 'fix', [3])
    expect((await $.tool.call({ tool: 'Bash', command })).deny).toContain('commit tool')
  })
}

// contract: the commit tool commits a delegated unit's staged work unsigned on the unit's own branch and records the commit as delegated
test('a delegated unit\'s commit tool commits its staged work unsigned on its own branch and records it as delegated', async ($, on) => {
  const { world, checkout } = arrange(on)
  await declareFlow($, 'small-feature', [3])
  checkout.staged = { f: 'b' }
  const result = await callModTool($, 'commit', { message: 'fix: change' })
  expect(result.isError).toBe(false)
  expect(checkout.graph?.refs.feat).toBe('commit-a')
  expect(readDelegated(world)).toEqual([expect.objectContaining({ v: 1, sha: 'commit-a', branch: 'feat' })])
})

// contract: a commit whose record's name, the commit and its encoded branch, is longer than a file name may be is answered as not recorded, never in silence
test('a commit on a branch whose name does not fit its record\'s file name is answered as not recorded', async (_$, on) => {
  const branch = `feat/${'x'.repeat(250)}`
  const world = createWorld(on, { branch, graph: { commits: { a: { parents: [], files: { f: 'a' } } }, refs: { main: 'a', 'origin/main': 'a', [branch]: 'a' } } }, { session: noFlow })
  const recorded = await recordHead(createTestPort(world), branch, 'a commit')
  expect(recorded.isOk ? '' : recorded.error).toContain(`a commit was made on ${branch}; it is not recorded as delegated (the name ${branch} is too long for a record's file name) — tell the user.`)
  expect(readDelegated(world)).toEqual([])
})

// contract: the commit tool given paths stages exactly those files itself, with no git add from the agent, and commits them; another changed file stays changed and unstaged
test('a delegated unit\'s commit tool with paths commits exactly the named file and leaves the other changed and unstaged', async ($, on) => {
  const { world, checkout } = arrange(on)
  await declareFlow($, 'small-feature', [3])
  checkout.dirty = { f: 'b', g: 'x' }
  const result = await callModTool($, 'commit', { message: 'fix: change', paths: ['f'] })
  expect(result.isError).toBe(false)
  const tip = checkout.graph?.commits[checkout.graph.refs.feat ?? '']
  expect(tip?.files).toEqual({ f: 'b' })
  expect(checkout.staged?.g).toBeUndefined()
  expect(checkout.dirty).toEqual({ f: 'b', g: 'x' })
  expect(readDelegated(world)).toEqual([expect.objectContaining({ v: 1, sha: 'commit-a', branch: 'feat' })])
})

for (const [name, path] of [
  ['outside the worktree', '/elsewhere/f'],
  ['outside the worktree through ..', '../elsewhere/f'],
  ['outside the worktree through a symlinked directory', 'out/f'],
  ['with no change', 'u'],
] as const) {
  // contract: the commit tool refuses a path whose resolved real path is outside the unit's worktree, or a path with no change, and stages and commits nothing
  test(`a delegated unit's commit tool refuses a path ${name} and stages nothing`, async ($, on) => {
    const { world, checkout } = arrange(on, true, { symlinks: { [`${root}/out`]: '/elsewhere' } })
    checkout.graph = { ...checkout.graph!, commits: { a: { parents: [], files: { f: 'a', u: 'u' } } } }
    await declareFlow($, 'small-feature', [3])
    checkout.dirty = { f: 'b' }
    const result = await callModTool($, 'commit', { message: 'fix: change', paths: ['f', path] })
    expect(result.isError).toBe(true)
    expect(result.text).toContain(`\`${path}\``)
    expect(checkout.graph?.refs.feat).toBe('a')
    expect(checkout.staged ?? {}).toEqual({})
    expect(readDelegated(world)).toEqual([])
  })
}

// contract: the commit tool resolves a relative path against the worktree's top level, never the session's directory
test('a delegated unit\'s commit tool with the session in a subdirectory commits the root-relative path', async ($, on) => {
  const { checkout } = arrange(on, true, { cwd: `${root}/sub` })
  await declareFlow($, 'small-feature', [3])
  checkout.dirty = { f: 'b' }
  const result = await callModTool($, 'commit', { message: 'fix: change', paths: ['f'] })
  expect(result.isError).toBe(false)
  expect(checkout.graph?.commits[checkout.graph.refs.feat ?? '']?.files).toEqual({ f: 'b' })
})

// contract: with the session in a subdirectory holding a changed file of the same relative name, the commit tool stages the root-relative file only
test('a delegated unit\'s commit tool never stages the subdirectory\'s file of the same name', async ($, on) => {
  const { checkout } = arrange(on, true, { cwd: `${root}/sub` })
  await declareFlow($, 'small-feature', [3])
  checkout.dirty = { f: 'b', 'sub/f': 'x' }
  const result = await callModTool($, 'commit', { message: 'fix: change', paths: ['f'] })
  expect(result.isError).toBe(false)
  expect(checkout.graph?.commits[checkout.graph.refs.feat ?? '']?.files).toEqual({ f: 'b' })
  expect(checkout.dirty).toEqual({ f: 'b', 'sub/f': 'x' })
})

// contract: the commit tool given paths refuses while the index holds a staged change to another path, naming it, and leaves the index and the branch unchanged
test('a delegated unit\'s commit tool with paths refuses while another path is staged and changes nothing', async ($, on) => {
  const { world, checkout } = arrange(on)
  await declareFlow($, 'small-feature', [3])
  checkout.dirty = { f: 'b', g: 'x' }
  checkout.staged = { g: 'x' }
  const result = await callModTool($, 'commit', { message: 'fix: change', paths: ['f'] })
  expect(result.isError).toBe(true)
  expect(result.text).toContain('`g`')
  expect(checkout.graph?.refs.feat).toBe('a')
  expect(checkout.staged).toEqual({ g: 'x' })
  expect(readDelegated(world)).toEqual([])
})

// contract: the commit tool commits a delegated unit's staged work before and after a passing Verify alike, and records each commit as delegated
test('a delegated unit\'s commit tool commits before and after a passing Verify, each commit recorded as delegated', async ($, on) => {
  const config = '{"always":[["check"]]}'
  const { world, checkout } = arrange(on, true, { verifyFile: config, approvedConfig: config })
  // why: the config is committed, so each commit leaves the slice clean.
  const blob = configBlob(config)
  checkout.graph = { ...checkout.graph!, commits: { a: { parents: [], files: { f: 'a', '.claude/working-agreement.json': blob } } }, blobs: { [blob]: config } }
  await declareFlow($, 'small-feature', [3])
  checkout.staged = { f: 'b' }
  expect(await callModTool($, 'commit', { message: 'feat: first' })).toMatchObject({ isError: false })
  expect((await $.tool.call({ tool: 'mcp__working-agreement__verify' })).result).toContain('Verify passed')
  checkout.staged = { f: 'c' }
  expect(await callModTool($, 'commit', { message: 'feat: second' })).toMatchObject({ isError: false })
  expect(readDelegated(world)).toEqual([expect.objectContaining({ sha: 'commit-a', branch: 'feat' }), expect.objectContaining({ sha: 'commit-commit-a', branch: 'feat' })])
})

// contract: a unit spawned for a delegated group that declares the group and its native sub-issues is delegated, so its commit tool commits
test('a unit that declares its delegated group and the group\'s sub-issues commits through the tool', async ($, on) => {
  const { world, checkout } = arrange(on, true, { parents: { 31: 3 } })
  await declareFlow($, 'small-feature', [3, 31])
  checkout.staged = { f: 'b' }
  expect(await callModTool($, 'commit', { message: 'fix: change' })).toMatchObject({ isError: false })
  expect(readDelegated(world)).toEqual([expect.objectContaining({ v: 1, sha: 'commit-a', branch: 'feat' })])
})

// contract: the commit tool reads a sub-issue's native parent fresh at each call, so a GitHub outage after a good read refuses the commit, naming the unreadable parent, commits nothing and leaves the work staged
test('a unit that declares its group\'s sub-issues is refused the commit tool through a GitHub outage after the parent was read', async ($, on) => {
  const github = { isDown: false }
  const { world, checkout } = arrange(on, true, { parents: { 31: 3 }, gh: () => github.isDown ? { exitCode: 1, stderr: 'offline' } : undefined })
  await declareFlow($, 'small-feature', [3, 31])
  checkout.staged = { f: 'b' }
  expect(await callModTool($, 'commit', { message: 'fix: change' })).toMatchObject({ isError: false })
  github.isDown = true
  checkout.staged = { f: 'c' }
  const refused = await callModTool($, 'commit', { message: 'fix: more' })
  expect(refused.isError).toBe(true)
  expect(refused.text).toContain('whether this unit is delegated could not be read')
  expect(refused.text).toContain('nothing was committed and the work stays staged')
  expect(checkout.staged).toEqual({ f: 'c' })
  expect(readDelegated(world)).toHaveLength(1)
})

// contract: a declared issue the scope neither names nor holds as a native parent keeps the unit undelegated, so the commit tool is refused
test('a unit that declares an issue whose native parent is outside the scope is refused the commit tool', async ($, on) => {
  const { world, checkout } = arrange(on, true, { parents: { 31: 9 } })
  await declareFlow($, 'small-feature', [3, 31])
  checkout.staged = { f: 'b' }
  expect(await callModTool($, 'commit', { message: 'fix: change' })).toEqual({ text: expect.stringContaining('only a delegated unit commits through this tool'), isError: true })
  expect(readDelegated(world)).toEqual([])
})

// contract: a declared issue whose native parent cannot be read leaves the delegation unknown: the commit tool refuses with the row-2 text, naming the read, commits nothing and leaves the work staged
test('a unit that declares an issue whose native parent cannot be read is refused the commit tool, naming the read', async ($, on) => {
  const { world, checkout } = arrange(on, true, { gh: args => args.some(arg => arg.includes('{number parent{')) ? { exitCode: 1, stderr: 'HTTP 502' } : undefined })
  await declareFlow($, 'small-feature', [3, 31])
  checkout.staged = { f: 'b' }
  const refused = await callModTool($, 'commit', { message: 'fix: change' })
  expect(refused.isError).toBe(true)
  expect(refused.text).toContain('whether this unit is delegated could not be read (the ancestor chain of #31 on GitHub is unreadable: ')
  expect(refused.text).toContain('nothing was committed and the work stays staged; call commit again once GitHub answers, or send a question to the coordinator.')
  expect(checkout.staged).toEqual({ f: 'b' })
  expect(readDelegated(world)).toEqual([])
})

for (const [name, isDelegated, branch] of [['without delegation', false, 'feat'], ['on another branch', true, 'other']] as const) {
  test(`the commit tool is refused ${name}`, async ($, on) => {
    const { world, checkout } = arrange(on, isDelegated)
    await declareFlow($, 'fix', [3])
    checkout.branch = branch
    checkout.staged = { f: 'b' }
    expect((await callModTool($, 'commit', { message: 'fix: change' })).isError).toBe(true)
    expect(checkout.graph?.refs[branch]).toBe('a')
    expect(readDelegated(world)).toEqual([])
  })
}

for (const end of ['signal', 'timeout'] as const) {
  for (const isLanded of [true, false]) {
    // contract: a commit a signal or a timeout ended, landed or not, is unknown naming git status and git log -1, never "nothing was committed"
    test(`a delegated commit a ${end} ended, ${isLanded ? 'landed' : 'unapplied'}, is unknown`, async ($, on) => {
      const holder: { checkout?: Checkout } = {}
      const { world, checkout } = arrange(on, true, { failRun: argv => {
        if (!argv.includes('commit') || !argv.includes('--no-gpg-sign') || !holder.checkout?.graph) return undefined
        // why: a landed commit moved the branch before the process was ended.
        if (isLanded) holder.checkout.graph = { ...holder.checkout.graph, commits: { ...holder.checkout.graph.commits, landed: { parents: ['a'], files: { f: 'b' } } },
          refs: { ...holder.checkout.graph.refs, feat: 'landed' } }
        return end === 'signal' ? { signal: 'SIGKILL' } : { isHung: true }
      } })
      holder.checkout = checkout
      await declareFlow($, 'small-feature', [3])
      checkout.staged = { f: 'b' }
      const result = await settleWhileClockRuns(world, callModTool($, 'commit', { message: 'fix: change' }))
      expect(result.isError).toBe(true)
      expect(result.text).toContain('commit did not finish (git commit did not finish (')
      expect(result.text).toContain('whether it committed is unknown')
      expect(result.text).toContain('check git log -1 and git status')
      expect(result.text).not.toContain('nothing was committed')
      expect(readDelegated(world)).toEqual([])
    })
  }

  // contract: a staging git add a signal or a timeout ended is unknown: which paths are staged is unknown and nothing was committed
  test(`a delegated commit whose git add a ${end} ended is unknown and commits nothing`, async ($, on) => {
    const { world, checkout } = arrange(on, true, { failRun: argv => argv.includes('add') && argv.includes('--literal-pathspecs')
      ? end === 'signal' ? { signal: 'SIGKILL' } : { isHung: true } : undefined })
    await declareFlow($, 'small-feature', [3])
    checkout.dirty = { f: 'b' }
    const result = await settleWhileClockRuns(world, callModTool($, 'commit', { message: 'fix: change', paths: ['f'] }))
    expect(result.text).toContain('which paths are staged is unknown and nothing was committed')
    expect(result.text).toContain('check git log -1 and git status')
    expect(checkout.graph?.refs.feat).toBe('a')
  })
}
