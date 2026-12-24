import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { denyDelegatedCommand } from '../../hooks/core/delegated-commits'
import { tickMs } from '../../hooks/core/timing'
import { arrange } from '../support/delegated-commits'
import { declareFlow, startSession } from '../support/helpers'
import { test } from '../support/kit'
import { configBlob, createTestPort, declarationFile, root } from '../support/world'
import type { Checkout, createWorld, World } from '../support/world'

/** Where a delegated unit's Verify config sits: its working tree, its declared base, and its landing branch's tip. */
interface Placed { tree?: string; base?: string; landing?: string }

/** A Verify config whose runners are a project script and a tool, as any project may name its own. */
const runnerConfig = '{"always":[["scripts/check.sh"]],"rules":[{"paths":["src/**"],"run":["tools/suite","unit"]}]}'

/** The working tree's Verify config file. */
const treeFile = `${root}/.claude/working-agreement.json`

/** What every refusal of a config read that failed says of the queued tools. */
const staysOpen = 'The run and verify tools stay open'

/**
 * Arranges a delegated unit on `feat` declared at its base `a` with the landing branch `main`, then places its Verify config: in the
 * working tree, in the base commit, or in `m`, a commit past the base that `main` then points to; `main` stays at the base without a landing config.
 * @param $ - The engine.
 * @param on - The hook registrar.
 * @param placed - The config at each place; a place left out holds none.
 * @returns The world and the live checkout.
 */
async function arrangeConfigs($: Engine, on: Parameters<typeof createWorld>[0], placed: Placed): Promise<{ world: World; checkout: Checkout }> {
  const arranged = arrange(on)
  await declareFlow($, 'small-feature', [3])
  const at = (config?: string): Record<string, string> => ({ f: 'a', ...config === undefined ? {} : { '.claude/working-agreement.json': configBlob(config) } })
  const graph = arranged.checkout.graph!
  arranged.checkout.graph = { ...graph, commits: { a: { parents: [], files: at(placed.base) }, m: { parents: ['a'], files: at(placed.landing) } },
    refs: placed.landing === undefined ? graph.refs : { ...graph.refs, main: 'm' }, blobs: Object.fromEntries([placed.base, placed.landing].flatMap(config => config === undefined ? [] : [[configBlob(config), config]])) }
  if (placed.tree !== undefined) arranged.world.files.set(treeFile, placed.tree)
  return arranged
}

for (const command of ['gh pr create --fill', 'gh api repos/o/r/pulls -f title=x', 'gh api repos/o/r/pulls -ftitle=x']) {
  test(`a delegated unit's ${command} is refused before it runs`, async ($, on) => {
    arrange(on)
    await declareFlow($, 'fix', [3])
    expect((await $.tool.call({ tool: 'Bash', command })).deny).toContain('refused before it runs')
  })
}

for (const command of ['claude plugin test .', 'cd /repo && ./scripts/check.sh', 'scripts/check.sh --fast', 'bash scripts/check.sh', 'tools/suite unit',
  '/repo/tools/suite', 'bats tests/unit', 'npx bats x.bats']) {
  // contract: a heavy test run from Bash, a runner of the working tree's Verify config or a built-in suite, is refused in a delegated unit for the run and verify tools
  test(`a delegated unit's ${command} is refused for the run and verify tools`, async ($, on) => {
    await arrangeConfigs($, on, { tree: runnerConfig })
    expect((await $.tool.call({ tool: 'Bash', command })).deny).toContain('the run tool')
  })
}

// contract: a script no Verify config runs is no heavy test run
test('a script no Verify config runs is no heavy test run', async ($, on) => {
  await arrangeConfigs($, on, { tree: runnerConfig, base: runnerConfig, landing: runnerConfig })
  expect((await $.tool.call({ tool: 'Bash', command: 'scripts/free.sh' })).deny).toBeUndefined()
})

for (const [place, placed] of [['its declared base', { base: runnerConfig }], ['its landing branch\'s tip', { landing: runnerConfig }]] as const) {
  // contract: a runner the unit deleted from its working tree's config is still refused while the config at its declared base, or at its landing branch's local tip, runs it
  test(`a runner the unit removed from its tree's config is still refused while ${place}'s config runs it`, async ($, on) => {
    await arrangeConfigs($, on, { tree: '{"always":[["scripts/check.sh"]]}', ...placed })
    expect((await $.tool.call({ tool: 'Bash', command: 'tools/suite unit' })).deny).toContain('the run tool')
  })
}

// contract: with no Verify config in the working tree, at the declared base or at the landing branch's tip, the heavy-run guard refuses no command
test('with no Verify config at any of the three places, a delegated unit\'s command runs', async ($, on) => {
  await arrangeConfigs($, on, {})
  expect((await $.tool.call({ tool: 'Bash', command: 'tools/suite unit' })).deny).toBeUndefined()
})

// contract: with the working tree's Verify config invalid JSON, any command of a delegated unit is refused, naming that config and that run and verify stay open
test('a delegated unit\'s command is refused naming the working tree\'s config when it is invalid JSON', async ($, on) => {
  const { world } = await arrangeConfigs($, on, { base: runnerConfig })
  world.files.set(treeFile, '{"always":')
  const deny = (await $.tool.call({ tool: 'Bash', command: 'ls' })).deny ?? ''
  expect(deny).toContain('the working tree\'s .claude/working-agreement.json cannot be read')
  expect(deny).toContain(staysOpen)
})

// contract: with the unit's declared base unreadable, any command of a delegated unit is refused, naming unit.declaredBase and the failed read
test('a delegated unit\'s command is refused naming unit.declaredBase when the unit\'s declaration is malformed', async ($, on) => {
  const { world } = await arrangeConfigs($, on, {})
  const own = await declarationFile({ branch: 'feat', issues: [3] })
  world.files.set(own, JSON.stringify({ identity: { branch: 'feat', issues: [3] } }))
  const deny = await denyDelegatedCommand(createTestPort(world), 'ls') ?? ''
  expect(deny).toContain('unit.declaredBase')
  expect(deny).toContain(own)
  expect(deny).toContain(staysOpen)
})

// contract: the landing branch is read as its local ref with no fetch, so with it missing locally any command of a delegated unit is refused, naming it
test('a delegated unit\'s command is refused naming the landing branch when it is missing locally', async ($, on) => {
  const { world, checkout } = await arrangeConfigs($, on, {})
  const graph = checkout.graph!
  checkout.graph = { ...graph, refs: Object.fromEntries(Object.entries(graph.refs).filter(([name]) => name !== 'main')) }
  const deny = await denyDelegatedCommand(createTestPort(world), 'ls') ?? ''
  expect(deny).toContain('refs/heads/main')
  expect(deny).toContain(staysOpen)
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

for (const [name, refresh, isDown, refusal, cause] of [
  ['with the parent refreshed and GitHub up', 'read', false, 'Under delegation this command is refused', null],
  ['with the parent refreshed and GitHub down', 'read', true, 'Under delegation this command is refused', null],
  ['before any parents refresh', 'none', false, 'This unit may be delegated, so this command is refused', 'the ancestor chain of #31 is unreadable: not yet read by the parents refresh'],
  ['with the last parents refresh failed', 'failed', false, 'This unit may be delegated, so this command is refused',
    'the ancestor chain of #31 is unreadable: the parents refresh\'s last read failed: '],
] as const) {
  // contract: the Bash word guard judges delegation from the parents the layer's refresh cached and never reads one from GitHub; an issue the cache holds no chain for, before any refresh or after a failed one, counts as covered, and the refusal says the unit may be delegated and names the refresh's state
  test(`the word guard reads no parent from GitHub ${name}`, async ($, on) => {
    const github = { isDown: false, isParentDown: refresh === 'failed' }
    const { world } = arrange(on, true, { parents: { 31: 3 }, gh: args => github.isDown ? { exitCode: 1, stderr: 'offline' }
      : github.isParentDown && args.some(arg => arg.includes('{number parent{')) ? { exitCode: 1, stderr: 'HTTP 403' } : undefined })
    if (refresh !== 'none') await startSession($)
    await declareFlow($, 'small-feature', [3, 31])
    if (refresh !== 'none') await world.clock.advance(tickMs)
    github.isDown = isDown
    const before = countParentReads(world)
    const refused = (await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })).deny
    expect(refused).toContain(refusal)
    if (cause !== null) expect(refused).toContain(cause)
    expect(refused).not.toContain('on GitHub')
    expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toBeUndefined()
    expect(countParentReads(world)).toBe(before)
  })
}
