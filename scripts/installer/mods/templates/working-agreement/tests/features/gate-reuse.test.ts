import { expect } from 'claude-code/testing'

import { readTreeVerdict } from '../../hooks/core/gate-runs'
import { writeVerifyEvidence } from '../../hooks/core/verify'
import { readGitOutput } from '../../hooks/lib/git'
import type { GateRunEnqueue, GateRunSettled, VerifyRecord } from '../../types'
import { noFlow } from '../support/builders'
import { driveGateRun } from '../support/gate-runs'
import { test } from '../support/kit'
import { gatedCheckout, tipA } from '../support/parallel-worktrees'
import { configBlob, createTestPort, createWorld } from '../support/world'
import type { Checkout, Graph, World } from '../support/world'

/** A world whose gate command exits with the code its test sets per command. */
interface ReuseWorld { world: World; live: Checkout; codes: Record<string, number> }

/** A config whose `always` command runs in every gate and whose two rules each run their own command for their own paths. */
const ruleConfig = JSON.stringify({ always: [['./always']], rules: [
  { stage: 'gate', paths: ['src/x/**'], run: ['./x'] },
  { stage: 'gate', paths: ['src/y/**'], run: ['./y'] },
] })
/** A config of three `always` commands, in this order. */
const threeCommands = JSON.stringify({ always: [['./p'], ['./a'], ['./b']] })
/** The commit merge_parent leaves on child `a`, with the tree the parent's tip merged into `a`'s tip has. */
const mergedA = `ac${'0'.repeat(38)}`
/** The commit child `a` makes after merge_parent. */
const nextA = `a3${'0'.repeat(38)}`
/** A further commit of child `a` after `nextA`. */
const lastA = `a4${'0'.repeat(38)}`
/** The unit the gates and the seeded records ran for. */
const origin = { branch: 'a', issues: [2] }

/**
 * Gives child `a`'s commits files under both rules' paths.
 * @param git - The reference workflow's history, left unchanged.
 * @returns The history with those files.
 */
const withRuleFiles = (git: Graph): Graph => ({ ...git, commits: { ...git.commits,
  a1: { ...git.commits.a1!, files: { ...git.commits.a1!.files, 'src/x/f': 'x1', 'src/y/f': 'y1' } },
  a2: { ...git.commits.a2!, files: { ...git.commits.a2!.files, 'src/x/f': 'x1', 'src/y/f': 'y1' } } } })

/**
 * Builds a world gated under a config, whose commands exit with the codes the test sets.
 * @param on - The test's hook registration.
 * @param config - The committed and approved config.
 * @returns The world, its checkout and the exit code of each command, by its argv as JSON; a command left out passes.
 */
function buildReuseWorld(on: Parameters<typeof createWorld>[0], config = ruleConfig): ReuseWorld {
  const codes: Record<string, number> = {}
  const live = gatedCheckout(withRuleFiles, config)
  const world: World = createWorld(on, live, { session: noFlow, verifyFile: config, approvedConfig: config, spawnOutput: 'failing', spawnCode: () => codes[world.runs.at(-1) ?? ''] ?? 0 })
  return { world, live, codes }
}

/**
 * Runs a gate over `par`'s tip to its end.
 * @param world - The world.
 * @param key - The run's key, one for each gate, since a key asked again answers the run it already has.
 * @param change - What differs from the top gate of child `a`'s tip, such as the commit, or a bisection prefix that stops at its first red.
 * @returns Its outcome as op 2 reads it.
 * @throws When the gate never settled.
 */
async function gateCommit(world: World, key: string, change: Partial<GateRunEnqueue> = {}): Promise<GateRunSettled> {
  const read = await driveGateRun(world, createTestPort(world), { key, target: tipA, base: 'p1', root: '/par', origin, isFailSlow: true, ...change })
  if (read.kind !== 'settled') throw new Error(`the gate did not settle: ${JSON.stringify(read)}`)
  return read.run
}

/**
 * Moves child `a` on: a merge_parent commit whose tree is the merge of its tip into the parent, then a commit changing the given files.
 * @param live - The checkout, whose history this changes.
 * @param files - The files the new commit changes.
 */
function advanceChild(live: Checkout, files: Record<string, string>): void {
  const { commits } = live.graph!
  const merged = { ...commits[tipA]!.files }
  commits[mergedA] = { parents: [tipA, 'p1'], files: merged }
  commits[nextA] = { parents: [mergedA], files: { ...merged, ...files } }
}

/**
 * Counts the spawns of one command.
 * @param world - The world.
 * @param argv - The command.
 * @returns How many ran.
 */
const countRuns = (world: World, argv: string[]): number => world.runs.filter(run => run === JSON.stringify(argv)).length

/**
 * Reads a commit's tree as the gate does.
 * @param world - The world.
 * @param commit - The commit.
 * @returns The tree.
 */
const readTree = async (world: World, commit: string): Promise<string> => (await readGitOutput(createTestPort(world).processes, ['rev-parse', `${commit}^{tree}`]))!

/**
 * Writes a gate record of one command, as an earlier gate leaves it.
 * @param world - The world.
 * @param changes - The record's tree, outcome and any other field that differs.
 */
async function seedRecord(world: World, changes: Partial<VerifyRecord> & Pick<VerifyRecord, 'tree'>): Promise<void> {
  await writeVerifyEvidence(createTestPort(world), { base: 'p1', configBlob: configBlob(ruleConfig), commands: [['./x']], outcome: { kind: 'pass' },
    runId: 'seeded', at: 1, stage: 'gate', ...changes }, origin)
}

// contract: a re-gate after a red reuses a command green on a merge_parent commit's tree when nothing its rules match changed, runs the always commands and the red one, names the reuse, and its pass is then the recorded verdict of its tree
test('a re-gate reuses a green command from a tree in the stack\'s own commits', async (_$, on) => {
  const { world, live, codes } = buildReuseWorld(on)
  codes['["./y"]'] = 1
  expect((await gateCommit(world, 'g1:0')).end).toEqual({ kind: 'red', redArgv: ['./y'] })
  advanceChild(live, { 'src/y/f': 'y2' })
  delete codes['["./y"]']
  const again = await gateCommit(world, 'g2:0', { target: nextA })
  expect(again.end).toEqual({ kind: 'pass' })
  expect(again.commands.filter(command => command.reused).map(command => command.argv)).toEqual([['./x']])
  expect(again.text).toMatch(new RegExp(`\\["\\./x"\\] reused: green on tree ${(await readTree(world, tipA)).slice(0, 12)} \\(Verify \\S+\\)`))
  expect([countRuns(world, ['./always']), countRuns(world, ['./x']), countRuns(world, ['./y'])]).toEqual([2, 1, 2])
  expect(await readTreeVerdict(createTestPort(world), { target: nextA, base: 'p1' })).toMatchObject({ kind: 'pass' })
})

// contract: a change after the reused tree to a path the command's rule matches runs the command again
test('a change to a command\'s rule paths runs it again', async (_$, on) => {
  const { world, live, codes } = buildReuseWorld(on)
  codes['["./y"]'] = 1
  await gateCommit(world, 'g1:0')
  advanceChild(live, { 'src/x/f': 'x2', 'src/y/f': 'y2' })
  delete codes['["./y"]']
  expect((await gateCommit(world, 'g2:0', { target: nextA })).text).not.toContain('reused')
  expect(countRuns(world, ['./x'])).toBe(2)
})

// contract: a command green on an older tree and red on a newer one the top builds on, with no change to its paths, runs: the newest candidate tree decides, so an older green never answers for a newer red
test('a newer red on a command stops an older green from answering for it', async (_$, on) => {
  const { world, live } = buildReuseWorld(on)
  advanceChild(live, { 'src/y/f': 'y2' })
  live.graph!.commits[lastA] = { parents: [nextA], files: { ...live.graph!.commits[nextA]!.files, 'src/y/f': 'y3' } }
  // why: the older tree's green is the later record, so only the candidate order, never the record time, lets the newer red decide.
  await seedRecord(world, { tree: await readTree(world, tipA), at: 3 })
  await seedRecord(world, { tree: await readTree(world, nextA), outcome: { kind: 'fail', code: 1, signal: null }, at: 2 })
  expect((await gateCommit(world, 'g1:0', { target: lastA })).text).not.toContain('reused')
  expect(countRuns(world, ['./x'])).toBe(1)
})

// contract: nothing is reused from a tree outside the top's commits since the parent's tip, even with equal rule paths, a tree the parent's tip holds among them, from another config blob, or from a record whose argv does not cover the command's
test('a green record outside the stack, under another config or of another argv is not reused', async (_$, on) => {
  const { world, live } = buildReuseWorld(on)
  const ruleFiles = { 'src/x/f': 'x1', 'src/y/f': 'y1' }
  live.graph!.commits.zz = { parents: ['p1'], files: { ...live.graph!.commits[tipA]!.files, 'src/z.ts': 'z' } }
  // why: the parent tip's ancestor holds the rule paths as the top does, so only the bound at the parent's tip keeps its tree out.
  live.graph!.commits.c0 = { ...live.graph!.commits.c0!, files: { ...live.graph!.commits.c0!.files, ...ruleFiles } }
  const top = await readTree(world, tipA)
  await seedRecord(world, { tree: await readTree(world, 'zz') })
  await seedRecord(world, { tree: await readTree(world, 'c0') })
  await seedRecord(world, { tree: top, configBlob: configBlob('{"always":[]}') })
  await seedRecord(world, { tree: top, commands: [['./x', '--other']] })
  const run = await gateCommit(world, 'g1:0')
  expect(run.end).toEqual({ kind: 'pass' })
  expect(run.text).not.toContain('reused')
  expect(countRuns(world, ['./x'])).toBe(1)
})

// contract: an always command merged with a rule's command into one runner argv is never reused, even green on the top's own tree
test('an always command merged into a rule\'s runner is never reused', async (_$, on) => {
  // why: a second selected command keeps the seeded record from being a pass of the whole selection, which answers the gate without a run.
  const merged = JSON.stringify({ always: [['./r', 'a']], rules: [{ stage: 'gate', paths: ['src/x/**'], run: ['./r', 'b'] }, { stage: 'gate', paths: ['src/y/**'], run: ['./y'] }] })
  const { world } = buildReuseWorld(on, merged)
  await seedRecord(world, { tree: await readTree(world, tipA), configBlob: configBlob(merged), commands: [['./r', 'a', 'b']] })
  expect((await gateCommit(world, 'g1:0')).text).not.toContain('reused')
  expect(countRuns(world, ['./r', 'a', 'b'])).toBe(1)
})

// contract: a change under test/runners/ since the green tree reuses nothing, and the always commands run in every gate
test('a change under the runners reuses nothing and always commands always run', async (_$, on) => {
  const { world, live, codes } = buildReuseWorld(on)
  codes['["./y"]'] = 1
  await gateCommit(world, 'g1:0')
  advanceChild(live, { 'src/y/f': 'y2', 'test/runners/r.sh': 'r2' })
  delete codes['["./y"]']
  expect((await gateCommit(world, 'g2:0', { target: nextA })).text).not.toContain('reused')
  expect([countRuns(world, ['./always']), countRuns(world, ['./x'])]).toEqual([2, 2])
})

// contract: a gate where one command exits 75 records the others, so the next gate of the same commit runs only that command and the always commands
test('a gate with one command at 75 records the others for the next gate', async (_$, on) => {
  const { world, codes } = buildReuseWorld(on)
  codes['["./x"]'] = 75
  expect((await gateCommit(world, 'g1:0')).end).toEqual({ kind: 'not-verified', cause: 'exit-75' })
  delete codes['["./x"]']
  const again = await gateCommit(world, 'g2:0')
  expect(again.end).toEqual({ kind: 'pass' })
  expect(again.text).toContain('["./y"] reused: green on tree')
  expect([countRuns(world, ['./always']), countRuns(world, ['./x']), countRuns(world, ['./y'])]).toEqual([2, 2, 1])
})

// contract: a top whose first command is red runs every other selected command and names each red in config order, and the same tree names the same reds every run
test('a top red on its first command runs the rest and names every red in order', async (_$, on) => {
  const { world, codes } = buildReuseWorld(on)
  codes['["./always"]'] = 1
  codes['["./y"]'] = 1
  for (const key of ['g1:0', 'g2:0']) {
    const { end, text } = await gateCommit(world, key)
    expect(end).toEqual({ kind: 'red', redArgv: ['./always'] })
    expect(text.indexOf('["./always"]')).toBeGreaterThan(-1)
    expect(text.indexOf('["./always"]')).toBeLessThan(text.indexOf('["./y"]'))
    expect(text).not.toMatch(/Verify failed on tree \S+: \["\.\/x"\]/)
  }
  expect([countRuns(world, ['./always']), countRuns(world, ['./x']), countRuns(world, ['./y'])]).toEqual([2, 1, 2])
})

// contract: at the top a red beside an exit of 75 reads red on the command that failed and names the 75 as not judged, and a 75 alone reads not verified
test('a red beside a 75 reads red and a 75 alone not verified', async (_$, on) => {
  const { world, codes } = buildReuseWorld(on)
  codes['["./always"]'] = 75
  codes['["./y"]'] = 1
  const red = await gateCommit(world, 'g1:0')
  expect(red.end).toEqual({ kind: 'red', redArgv: ['./y'] })
  expect(red.text).toContain('["./always"] not judged: exit 75')
  codes['["./y"]'] = 0
  expect((await gateCommit(world, 'g2:0')).end).toEqual({ kind: 'not-verified', cause: 'exit-75' })
})

// contract: a top red on commands A and B reads A, the first in config order, as its red and names both, while a bisection prefix red on both stops at A and never runs B
test('a top red on two commands reads the first as its red, where a prefix stops', async (_$, on) => {
  const { world, codes } = buildReuseWorld(on, threeCommands)
  codes['["./a"]'] = 1
  codes['["./b"]'] = 1
  const top = await gateCommit(world, 'g1:0')
  expect(top.end).toEqual({ kind: 'red', redArgv: ['./a'] })
  expect(top.text).toMatch(/Verify failed on tree \S+: \["\.\/b"\]/)
  const prefix = await gateCommit(world, 'g1:1', { target: 'a1', isFailSlow: false })
  expect(prefix.end).toEqual({ kind: 'red', redArgv: ['./a'] })
  expect([countRuns(world, ['./a']), countRuns(world, ['./b'])]).toEqual([2, 1])
})

// contract: a prefix red on a command before the top's first red reads its own command as its red, never the top's
test('a prefix red before the top\'s first red reads its own command', async (_$, on) => {
  const { world, codes } = buildReuseWorld(on, threeCommands)
  codes['["./a"]'] = 1
  expect((await gateCommit(world, 'g1:0')).end).toEqual({ kind: 'red', redArgv: ['./a'] })
  codes['["./p"]'] = 1
  expect((await gateCommit(world, 'g1:1', { target: 'a1', isFailSlow: false })).end).toEqual({ kind: 'red', redArgv: ['./p'] })
})
