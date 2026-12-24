import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { test } from '../../support/kit'
import { conformanceGraph } from '../../support/graph-fixture'
import { declareFlow, readFlowStatus, readPromptContext, readStepStates, runFlowCommand } from '../../support/helpers'
import { buildParentGraph, buildPullRequest, noFlow } from '../../support/builders'
import { parseSession } from '../../../hooks/domain/records'
import { commitOid, createWorld, declarationFile, records } from '../../support/world'
import type { Checkout, Graph, Options } from '../../support/world'

/**
 * Builds the options of a session with no flow on a repository whose issues 1 to 3 are ready for an agent, fresh for each test.
 * @returns The world options.
 */
const readyIssues = (): Options => ({ session: noFlow, issueLabels: { 1: ['ready-for-agent'], 2: ['ready-for-agent'], 3: ['ready-for-agent'] } })

/**
 * Tells whether a git argv asks whether one commit is an ancestor of another.
 * @param argv - The command's arguments.
 * @param base - The commit asked about.
 * @param tip - The commit whose history is searched.
 * @returns Whether the argv is that ancestry read.
 */
const isAncestryOf = (argv: string[], base: string, tip: string): boolean =>
  argv.includes('--is-ancestor') && argv.at(-2) === base && argv.at(-1) === tip

/**
 * Declares issue 1 under a flow and reads how it was refused, whether as a deny or as a failed call.
 * @param $ - The test's engine.
 * @param flow - The flow to declare.
 * @returns The deny or the failure's message, or an empty string when the declaration went through.
 */
async function readRefusal($: Engine, flow: string): Promise<string> {
  return await declareFlow($, flow, [1]).then(result => result.deny ?? (result.isError ? String(result.text ?? result.result ?? 'error') : ''),
    (error: unknown) => `threw: ${String(error)}`)
}

function branch(): Checkout {
  return { branch: 'feat', graph: structuredClone(conformanceGraph) }
}

test('switching branches preserves done Code and Commit and names the checkout in pane and prompt', async ($, on) => {
  const checkout = branch()
  const world = createWorld(on, checkout, { session: { flow: 'trivial' } })
  expect((await readStepStates(world)).Commit).toBe('done')
  checkout.branch = 'other'
  checkout.dirty = { 'src/elsewhere.ts': 'uncommitted' }
  const status = await readFlowStatus($)
  expect(status).toContain('✓ Code')
  expect((await readStepStates(world)).Commit).toBe('done')
  expect(status).toContain("other, not this unit's branch")
  expect(await readPromptContext($)).toContain("checked out: other (not this unit's branch)")
})

test('only the linked worktree holding the unit branch contributes dirty content', async ($, on) => {
  const checkout = branch()
  checkout.graph!.refs.feat = 'm1'
  checkout.worktrees = { '/repo': { branch: 'other', dirty: { 'foreign': 'x' } }, '/linked': { branch: 'feat' } }
  const world = createWorld(on, checkout, { session: { flow: 'trivial' } })
  checkout.branch = 'other'
  expect(await readFlowStatus($)).toContain('▸ Code\n')
  checkout.worktrees['/linked']!.dirty = { 'src/new.ts': 'new' }
  expect(await readFlowStatus($)).toContain('✓ Code')
  expect(await readFlowStatus($)).toContain('▸ Verify · no verify command configured')
  checkout.worktrees['/repo']!.dirty = { 'foreign': 'another edit' }
  expect(await readFlowStatus($)).toContain('✓ Code')
  expect((await readStepStates(world)).Commit).not.toBe('done')
})

test('two units use separate slices and the earlier unit freezes at the later base', async ($, on) => {
  const checkout = branch()
  checkout.graph!.refs.feat = 'f1'
  const world = createWorld(on, checkout, readyIssues())
  const { chat, sessions } = world
  await declareFlow($, 'small-feature', [1])
  chat.id = 'second'
  expect((await declareFlow($, 'small-feature', [2])).deny).toBeUndefined()
  expect(sessions.get('second')?.units[0]?.base).toBe('f1')
  expect(await readFlowStatus($)).toContain('▸ Code\n')
  chat.id = 'empty-third'
  expect((await declareFlow($, 'small-feature', [3])).deny).toContain('empty slice')
  chat.id = 'second'
  checkout.graph!.refs.feat = 'f2'
  expect((await readStepStates(world)).Commit).toBe('done')
  checkout.dirty = { 'src/a.ts': 'a0' }
  expect(await readFlowStatus($)).toContain('▸ Verify · no verify command configured')
  chat.id = 'sid'
  const first = await readFlowStatus($)
  expect(first).toContain('feat · frozen')
  expect((await readStepStates(world)).Commit).toBe('done')
  expect((await declareFlow($, 'small-feature', [1])).deny).toContain('declare on a new branch')
})

test('frozen Code reads the end tree even when later commits restore the base tree', async ($, on) => {
  const checkout = branch()
  checkout.graph!.refs.feat = 'f1'
  const { chat } = createWorld(on, checkout, readyIssues())
  await runFlowCommand($, 'trivial')
  chat.id = 'second'
  await declareFlow($, 'small-feature', [2])
  checkout.graph!.commits.revert = { parents: ['f1'], files: { 'src/a.ts': 'a0' } }
  checkout.graph!.refs.feat = 'revert'
  chat.id = 'sid'
  expect(await readFlowStatus($)).toContain('✓ Code')
  expect(await readFlowStatus($)).toContain('feat · frozen')
})

test('an empty latest slice refuses another unit, including one declared from another chat', async ($, on) => {
  const checkout = branch()
  checkout.graph!.refs.feat = 'm1'
  const { chat, sessions } = createWorld(on, checkout, readyIssues())
  await declareFlow($, 'small-feature', [1])
  chat.id = 'second'
  expect((await declareFlow($, 'small-feature', [2])).deny).toContain('empty slice')
  expect(sessions.get('second')?.unit).toBeNull()
})

test('re-declaring a rewritten first unit restores its slice from the live merge-base', async ($, on) => {
  const checkout = branch()
  checkout.graph!.refs.feat = 'm2'
  const world = createWorld(on, checkout, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] } })
  const { sessions } = world
  expect((await declareFlow($, 'small-feature', [1])).deny).toBeUndefined()
  expect(sessions.get('sid')?.units[0]?.base).toBe('m2')
  checkout.graph!.commits.c = { parents: ['m2'], files: { 'src/a.ts': 'a1', 'src/m.ts': 'm2' } }
  checkout.graph!.refs.feat = 'c'
  expect((await readStepStates(world)).Commit).toBe('done')
  checkout.graph!.commits.rebased = { parents: ['m1'], files: { 'src/a.ts': 'a1' } }
  checkout.graph!.refs.feat = 'rebased'
  expect(await readFlowStatus($)).toContain('feat · rewritten')
  expect((await declareFlow($, 'small-feature', [1])).deny).toBeUndefined()
  expect(sessions.get('sid')?.units[0]?.base).toBe('m1')
  const repaired = await readFlowStatus($)
  expect(repaired).not.toContain('rewritten')
  expect(repaired).toContain('✓ Code')
  expect((await readStepStates(world)).Commit).toBe('done')
})

test('an ancestry read git cannot answer never shows the branch as rewritten nor orders a re-declare', async ($, on) => {
  const checkout = branch()
  checkout.graph!.refs.feat = 'm2'
  const failing = { isOn: false }
  const world = createWorld(on, checkout, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] },
    failRun: argv => failing.isOn && argv.includes('--is-ancestor') ? { exitCode: 128, stderr: 'fatal: unable to read tree' } : undefined })
  expect((await declareFlow($, 'small-feature', [1])).deny).toBeUndefined()
  checkout.graph!.commits.c = { parents: ['m2'], files: { 'src/a.ts': 'a1' } }
  checkout.graph!.refs.feat = 'c'
  expect((await readStepStates(world)).Commit).toBe('done')
  failing.isOn = true
  expect(await readFlowStatus($)).not.toContain('rewritten')
  expect(await readPromptContext($)).not.toContain('re-declare')
})

test('a re-declaration whose kept-base ancestry git cannot answer writes no record', async ($, on) => {
  const checkout = branch()
  checkout.graph!.refs.feat = 'm2'
  const failing = { isOn: false }
  const world = createWorld(on, checkout, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] },
    failRun: argv => failing.isOn && isAncestryOf(argv, 'm2', 'c') ? { exitCode: 128, stderr: 'fatal: unable to read tree' } : undefined })
  expect((await declareFlow($, 'small-feature', [1])).deny).toBeUndefined()
  checkout.graph!.commits.c = { parents: ['m2'], files: { 'src/a.ts': 'a1' } }
  checkout.graph!.refs.feat = 'c'
  const before = structuredClone(world.sessions.get('sid'))
  failing.isOn = true
  expect(await readRefusal($, 'small-feature')).toBeTruthy()
  expect(world.sessions.get('sid')).toEqual(before)
})

test('a merged PR whose delivery git cannot answer writes no declaration', async ($, on) => {
  const failing = { isOn: true }
  const world = createWorld(on, branch(), { session: noFlow, issueLabels: { 1: ['ready-for-agent'] },
    prs: [buildPullRequest({ state: 'MERGED', headRefName: 'feat', headRefOid: commitOid('f1') })],
    failRun: argv => failing.isOn && isAncestryOf(argv, commitOid('f1'), 'f2') ? { exitCode: 128, stderr: 'fatal: unable to read tree' } : undefined })
  expect(await readRefusal($, 'small-feature')).toBeTruthy()
  expect(world.files.has(await declarationFile({ branch: 'feat', issues: [1] }))).toBe(false)
  expect(world.sessions.get('sid')?.units ?? []).toEqual([])
  failing.isOn = false
  expect((await declareFlow($, 'small-feature', [1])).deny).toBeUndefined()
  expect(world.sessions.get('sid')?.units[0]?.base, 'the delivered PR makes the tip the base').toBe('f2')
})

test('a branch base whose fork-point ancestry git cannot answer writes no declaration', async ($, on) => {
  // why: main's first-parent chain meets feat at c0, below their merge-base s1, so only the ancestry read picks s1.
  const graph: Graph = {
    commits: { c0: { parents: [], files: {} }, s1: { parents: ['c0'], files: { 'src/s.ts': 's' } },
      mx: { parents: ['c0', 's1'], files: { 'src/s.ts': 's' } }, f1: { parents: ['s1'], files: { 'src/s.ts': 's', 'src/a.ts': 'a' } } },
    refs: { main: 'mx', 'origin/main': 'mx', feat: 'f1' },
  }
  const failing = { isOn: true }
  const world = createWorld(on, { branch: 'feat', graph }, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] },
    failRun: argv => failing.isOn && isAncestryOf(argv, 'c0', 's1') ? { exitCode: 128, stderr: 'fatal: unable to read tree' } : undefined })
  expect(await readRefusal($, 'small-feature')).toBeTruthy()
  expect(world.files.has(await declarationFile({ branch: 'feat', issues: [1] }))).toBe(false)
  expect(world.sessions.get('sid')?.units ?? []).toEqual([])
  failing.isOn = false
  expect((await declareFlow($, 'small-feature', [1])).deny).toBeUndefined()
  expect(world.sessions.get('sid')?.units[0]?.base, 'the merge-base above the fork point is the base').toBe('s1')
})

test('re-declaring a rewritten later unit still takes the tip as its base', async ($, on) => {
  const checkout = branch()
  checkout.graph!.refs.feat = 'f1'
  const world = createWorld(on, checkout, readyIssues())
  const { chat, sessions } = world
  await declareFlow($, 'small-feature', [1])
  chat.id = 'second'
  await declareFlow($, 'small-feature', [2])
  checkout.graph!.refs.feat = 'o1'
  const status = await readFlowStatus($)
  expect(status).not.toContain('?/7')
  expect(status).toMatch(/ \d+\/7\n/)
  expect(status).toContain('feat · rewritten')
  expect(status).toContain('? Commit')
  expect(status).toContain('? PR')
  expect(await readPromptContext($)).toContain('branch history rewritten since this unit was declared — re-declare')
  expect((await declareFlow($, 'small-feature', [2])).deny).toBeUndefined()
  expect(sessions.get('second')?.units[0]?.base).toBe('o1')
  expect(await readFlowStatus($)).not.toContain('rewritten')
  expect(await readFlowStatus($)).toContain('▸ Code\n')
  expect((await readStepStates(world)).Commit).not.toBe('done')
})

test('a continuation in a separate chat preserves an inherited base and advances only after a rewrite', async ($, on) => {
  const checkout = branch()
  checkout.graph!.refs.feat = 'f1'
  const world = createWorld(on, checkout, readyIssues())
  const { chat, sessions } = world
  await declareFlow($, 'small-feature', [1])
  chat.id = 'second'
  await declareFlow($, 'small-feature', [2])
  checkout.graph!.refs.feat = 'f2'
  chat.id = 'third'
  await declareFlow($, 'small-feature', [2])
  expect(sessions.get('third')?.units[0]?.base).toBe('f1')
  expect((await readStepStates(world)).Commit).toBe('done')
})

test('a fast-forward of the unit into its base branch keeps the slice from its recorded base', async ($, on) => {
  const checkout = branch()
  const { sessions } = createWorld(on, checkout, readyIssues())
  await runFlowCommand($, 'trivial')
  expect(sessions.get('sid')?.units[0]).toMatchObject({ base: 'm1', baseBranch: 'main' })
  expect(await readFlowStatus($)).toContain('✓ Code')
  checkout.graph!.refs.main = 'f2'
  checkout.graph!.refs['origin/main'] = 'f2'
  const status = await readFlowStatus($)
  expect(status).toContain('Slice       m1..f2')
  expect(status).toContain('✓ Code')
})

for (const [name, baseBranch, base, advanced] of [['a child unit', 'par', 'p1', 'p2'], ['a default-branch unit', 'main', 'm1', 'm2']] as const) {
  test(`${name} rebased onto its advanced base branch keeps only its own commit in the slice`, async ($, on) => {
    const graph: Graph = {
      commits: { m0: { parents: [], files: {} }, m1: { parents: ['m0'], files: { m: '1' } }, m2: { parents: ['m1'], files: { m: '2' } },
        p1: { parents: ['m0'], files: { p: '1' } }, p2: { parents: ['p1'], files: { p: '2' } },
        r1: { parents: [advanced], files: { ...(baseBranch === 'par' ? { p: '2' } : { m: '2' }), u: '1' } } },
      refs: { main: baseBranch === 'main' ? 'm2' : 'm0', 'origin/main': baseBranch === 'main' ? 'm2' : 'm0', par: 'p2', feat: 'r1' },
    }
    createWorld(on, { branch: 'feat', graph }, { session: { flow: 'trivial' }, unit: { base, baseBranch } })
    expect(await readFlowStatus($)).toContain(`Slice       ${advanced}..r1\n`)
  })
}

test('a unit declared on the default branch has no Code or Commit evidence', async ($, on) => {
  const checkout = { ...branch(), branch: 'main', dirty: { 'src/new': 'new' } }
  const world = createWorld(on, checkout, { session: { flow: 'trivial' } })
  const status = await readFlowStatus($)
  expect(status).toContain("▸ Code · re-declare on the unit's branch")
  expect(status).toContain('○ Commit\n')
  expect(status).not.toContain('✓ Code')
  expect((await readStepStates(world)).Commit).not.toBe('done')
})

test('default-branch declarations neither acquire bases nor freeze or block other units', async ($, on) => {
  const checkout = { ...branch(), branch: 'main' }
  const { chat, sessions } = createWorld(on, checkout, readyIssues())
  expect((await declareFlow($, 'small-feature', [1])).deny).toBeUndefined()
  expect((await declareFlow($, 'small-feature', [2])).deny).toBeUndefined()
  expect(sessions.get('sid')?.units.map(entry => entry.base)).toEqual([undefined, undefined])
  expect((await declareFlow($, 'small-feature', [1])).deny).toBeUndefined()
  chat.id = 'another-default-chat'
  expect((await declareFlow($, 'small-feature', [3])).deny).toBeUndefined()
  expect(sessions.get(chat.id)?.units[0]?.base).toBeUndefined()
  chat.id = 'sid'
  expect((await declareFlow($, 'small-feature', [1])).deny).toBeUndefined()
  expect(await readFlowStatus($)).not.toContain('frozen')
  expect(await readFlowStatus($)).not.toContain('rewritten')
})

test('continuing a default-branch unit discards an inherited base without judging its history', async ($, on) => {
  const checkout = { ...branch(), branch: 'main' }
  const { sessions } = createWorld(on, checkout, { ...readyIssues(), unit: { base: 'f1' } })
  expect((await declareFlow($, 'small-feature', [1])).deny).toBeUndefined()
  expect(sessions.get('sid')?.units[0]?.base).toBeUndefined()
  expect(await readFlowStatus($)).not.toContain('rewritten')
})

test('known limit: detached HEAD at main is not on the default branch', async ($, on) => {
  const checkout = { ...branch(), branch: 'feat', dirty: { new: 'new' } }
  checkout.graph!.refs.feat = checkout.graph!.refs.main!
  createWorld(on, checkout, { session: { flow: 'trivial' } })
  checkout.branch = 'HEAD'
  checkout.graph!.refs.HEAD = checkout.graph!.refs.main!
  const prompt = await readPromptContext($)
  expect(prompt).not.toContain('create a branch')
  expect(prompt).not.toContain("re-declare on the unit's branch")
  expect(prompt).toContain("checked out: HEAD (not this unit's branch)")
})

test('Code compares trees rather than the number of commits and only the current step displays a fact', async ($, on) => {
  const checkout = branch()
  checkout.graph!.commits.empty = { parents: ['m1'], files: { 'src/a.ts': 'a0' } }
  checkout.graph!.refs.feat = 'empty'
  const world = createWorld(on, checkout, { session: { flow: 'trivial' } })
  const status = await readFlowStatus($)
  expect(status).toContain('▸ Code\n')
  expect((await readStepStates(world)).Commit).toBe('done')
  expect(status).not.toContain('no verify command configured')
  expect(status).not.toContain('uncommitted changes')
})

test('skip unions across session records and done wins over a recorded skip', async ($, on) => {
  const checkout = branch()
  checkout.graph!.refs.feat = 'm1'
  const { chat, files } = createWorld(on, checkout, readyIssues())
  await runFlowCommand($, 'trivial')
  expect((await runFlowCommand($, 'skip CoDe reviewed elsewhere')).text).toContain('Skipped Code')
  expect(await readFlowStatus($)).toContain('↷ Code · reviewed elsewhere')
  expect(await readFlowStatus($)).toContain('▸ Verify · no verify command configured')
  chat.id = 'second'
  await runFlowCommand($, 'trivial')
  expect(await readFlowStatus($)).toContain('↷ Code · reviewed elsewhere')
  const saved = parseSession(JSON.parse(files.get(`${records}/s/sid.json`) ?? 'null'))
  expect(saved?.units[0]?.skips).toEqual([{ step: 'code', reason: 'reviewed elsewhere' }])
  checkout.graph!.refs.feat = 'f1'
  expect(await readFlowStatus($)).toContain('✓ Code')
  expect(await readFlowStatus($)).not.toContain('reviewed elsewhere')
})

test('skip refuses absent flow, unknown step, empty reason, and every non-composer origin', async ($, on) => {
  createWorld(on, branch(), readyIssues())
  expect((await runFlowCommand($, 'skip code why')).text).toContain('No flow declared')
  await runFlowCommand($, 'trivial')
  expect((await runFlowCommand($, 'skip absent why')).text).toContain('Unknown step')
  expect((await runFlowCommand($, 'skip code')).text).toContain('non-empty reason')
  expect((await runFlowCommand($, 'skip code why', { kind: 'plugin', name: 'working-agreement' })).text).toContain("user's to run")
})

test('base ancestry orders three slices independently of session filename order', async ($, on) => {
  const checkout = branch()
  checkout.graph!.refs.feat = 'f1'
  const world = createWorld(on, checkout, readyIssues())
  const { chat } = world
  await declareFlow($, 'small-feature', [1])
  chat.id = 'z-last-filename'
  await declareFlow($, 'small-feature', [2])
  checkout.graph!.refs.feat = 'f2'
  chat.id = 'a-first-filename'
  await declareFlow($, 'small-feature', [3])
  expect(await readFlowStatus($)).toContain('▸ Code\n')
  chat.id = 'z-last-filename'
  expect(await readFlowStatus($)).toContain('feat · frozen')
  expect((await readStepStates(world)).Commit).toBe('done')
  chat.id = 'sid'
  expect(await readFlowStatus($)).toContain('feat · frozen')
  expect((await readStepStates(world)).Commit).toBe('done')
})

test('a base repaired in another chat replaces the inherited rewritten base for every chat', async ($, on) => {
  const checkout = branch()
  checkout.graph!.refs.feat = 'f1'
  const { chat } = createWorld(on, checkout, readyIssues())
  await declareFlow($, 'small-feature', [1])
  chat.id = 'second'
  await declareFlow($, 'small-feature', [2])
  checkout.graph!.refs.feat = 'o1'
  chat.id = 'repair'
  await declareFlow($, 'small-feature', [2])
  chat.id = 'second'
  expect(await readFlowStatus($)).not.toContain('rewritten')
  expect(await readFlowStatus($)).toContain('▸ Code\n')
})

/**
 * Builds a branch cut from an integration branch that is ahead of the default branch.
 * @param next - The integration branch, named as spawn names a holder's unit branch where a test needs one.
 * @returns The graph: main at c0, next at n1, feat at f1 on top of n1.
 */
function cutFromNext(next = 'next'): Graph {
  return {
    commits: { c0: { parents: [], files: {} }, n1: { parents: ['c0'], files: { 'src/next.ts': 'n' } }, f1: { parents: ['n1'], files: { 'src/next.ts': 'n', 'src/a.ts': 'a' } } },
    refs: { main: 'c0', 'origin/main': 'c0', [next]: 'n1', [`origin/${next}`]: 'n1', feat: 'f1', 'origin/feat': 'f1' }, upstreams: { feat: 'origin/feat' },
  }
}

for (const [label, prs, base] of [['a PR into next', [buildPullRequest({ baseRefName: 'next', headRefOid: 'f1' })], 'n1'], ['no PR', [], 'c0']] as const) {
  test(`a unit on a branch cut from next with ${label} starts its slice at the merge-base with ${base === 'n1' ? 'next' : 'the default branch'}`, async ($, on) => {
    const { sessions } = createWorld(on, { branch: 'feat', graph: cutFromNext() }, { session: noFlow, prs: [...prs] })
    expect((await declareFlow($, 'small-feature', [1])).deny).toBeUndefined()
    expect(sessions.get('sid')?.units[0]?.base).toBe(base)
    expect(await readFlowStatus($)).toContain(`Slice       ${base}..f1`)
  })
}

test('a PR into another base than the unit base came from is a mismatch that names re-declaration', async ($, on) => {
  const options: Options = { session: noFlow, prs: [], issueLabels: { 1: ['ready-for-agent'] } }
  const { clock } = createWorld(on, { branch: 'feat', graph: cutFromNext() }, options)
  await declareFlow($, 'small-feature', [1])
  await runFlowCommand($, 'skip verify covered separately')
  options.prs = [buildPullRequest({ baseRefName: 'next', headRefOid: 'f1' })]
  await clock.advance(61000)
  const status = await readFlowStatus($)
  expect(status).toContain("▸ PR #5 · PR #5 targets next, but the unit's base was taken from main")
  expect(status).toContain('Slice       c0..f1 · base from main, PR into next')
  expect(await readPromptContext($)).toContain("call declare_flow again with the same flow and issues, so the unit's base is taken from next")
})

test('a unit cut from its holder\'s branch with its base taken from main is told to re-declare, and re-declaration alone makes it that branch\'s child', async ($, on) => {
  const holder = 'feat/70-next'
  // why: the hierarchy and the reflog already place the unit under next, so only the PR's retarget, and the re-declaration, change.
  const options: Options = { session: noFlow, prs: [buildPullRequest({ baseRefName: 'main', headRefOid: 'f1' })], issueLabels: { 1: ['ready-for-agent'] },
    holders: { 70: holder }, parents: { 1: 70 } }
  const checkout: Checkout = { branch: 'feat', graph: { ...cutFromNext(holder), created: { feat: holder } } }
  const { clock, sessions } = createWorld(on, checkout, options)
  await declareFlow($, 'small-feature', [1])
  await runFlowCommand($, 'skip verify covered separately')
  expect(sessions.get('sid')?.units[0]).toMatchObject({ base: 'c0', baseBranch: 'main' })
  options.prs = [buildPullRequest({ baseRefName: holder, headRefOid: 'f1' })]
  await clock.advance(61000)
  const status = await readFlowStatus($)
  expect(status).toContain(`▸ PR #5 · #1's unit was cut from ${holder}, the branch the hierarchy gives, but its base was taken from main`)
  expect(status).toContain(`Slice       c0..f1 · base from main, PR into ${holder}`)
  expect(await readPromptContext($)).toContain(`call declare_flow again with the same flow and issues, so the unit's base is taken from ${holder}`)
  expect((await declareFlow($, 'small-feature', [1])).deny).toBeUndefined()
  expect(sessions.get('sid')?.units[0]).toMatchObject({ base: 'n1', baseBranch: holder })
  const redeclared = await readFlowStatus($)
  expect(redeclared).toContain('Slice       n1..f1')
  expect(redeclared).toContain('▸ Integrate\n')
})

test('a unit cut from its holder\'s branch whose PR into main was closed instead of retargeted becomes that branch\'s child by re-declaration alone', async ($, on) => {
  const holder = '70-next'
  // why: a closed PR cannot be retargeted, and it stays the latest PR the declaration reads.
  const options: Options = { session: noFlow, prs: [buildPullRequest({ baseRefName: 'main', headRefOid: 'f1' })], issueLabels: { 1: ['ready-for-agent'] },
    holders: { 70: holder }, parents: { 1: 70 } }
  const checkout: Checkout = { branch: 'feat', graph: { ...cutFromNext(holder), created: { feat: holder } } }
  const { sessions } = createWorld(on, checkout, options)
  await declareFlow($, 'small-feature', [1])
  expect(sessions.get('sid')?.units[0]).toMatchObject({ base: 'c0', baseBranch: 'main' })
  options.prs = [buildPullRequest({ baseRefName: 'main', headRefOid: 'f1', state: 'CLOSED' })]
  expect((await declareFlow($, 'small-feature', [1])).deny).toBeUndefined()
  expect(sessions.get('sid')?.units[0]).toMatchObject({ base: 'n1', baseBranch: holder })
  await runFlowCommand($, 'skip verify covered separately')
  expect(await readFlowStatus($)).toContain('▸ Integrate\n')
})

test('a newer closed PR into the default branch does not move a base that an older merged PR delivered onto the holder\'s branch', async ($, on) => {
  const holder = 'feat/70-next'
  const graph = cutFromNext(holder)
  graph.commits.f0 = { parents: ['n1'], files: { 'src/next.ts': 'n', 'src/a.ts': 'a0' } }
  graph.commits.f1 = { parents: ['f0'], files: { 'src/next.ts': 'n', 'src/a.ts': 'a' } }
  const options: Options = { session: noFlow, issueLabels: { 1: ['ready-for-agent'] }, holders: { 70: holder }, parents: { 1: 70 },
    prs: [buildPullRequest({ number: 1, state: 'MERGED', baseRefName: 'main', headRefName: 'feat', headRefOid: commitOid('f0') }),
      buildPullRequest({ number: 2, state: 'CLOSED', baseRefName: 'main', headRefName: 'feat', headRefOid: commitOid('f1') })] }
  const { sessions } = createWorld(on, { branch: 'feat', graph: { ...graph, created: { feat: holder } } }, options)
  expect((await declareFlow($, 'small-feature', [1])).deny).toBeUndefined()
  expect(sessions.get('sid')?.units[0]?.base).toBe('f1')
})

test('a unit whose origin became provable after its declaration takes its holder\'s branch as base by re-declaration alone', async ($, on) => {
  const holder = '70-next'
  const options: Options = { session: noFlow, prs: [], issueLabels: { 1: ['ready-for-agent'] }, holders: { 70: holder }, parents: { 1: 70 } }
  const checkout: Checkout = { branch: 'feat', graph: cutFromNext(holder) }
  const { sessions } = createWorld(on, checkout, options)
  await declareFlow($, 'small-feature', [1])
  expect(sessions.get('sid')?.units[0]).toMatchObject({ base: 'c0', baseBranch: 'main' })
  checkout.graph!.created = { feat: holder }
  expect((await declareFlow($, 'small-feature', [1])).deny).toBeUndefined()
  expect(sessions.get('sid')?.units[0]).toMatchObject({ base: 'n1', baseBranch: holder })
  await runFlowCommand($, 'skip verify covered separately')
  expect(await readFlowStatus($)).toContain('▸ Integrate\n')
})

test('a unit with no holder keeps its default base after re-declaring, though its reflog proves another branch', async ($, on) => {
  const checkout: Checkout = { branch: 'feat', graph: { ...cutFromNext(), created: { feat: 'next' } } }
  const { sessions } = createWorld(on, checkout, { prs: [], issueLabels: { 1: ['ready-for-agent'] }, unit: { base: 'c0', baseBranch: 'main' } })
  expect((await declareFlow($, 'small-feature', [1])).deny).toBeUndefined()
  expect(sessions.get('sid')?.units[0]).toMatchObject({ base: 'c0', baseBranch: 'main' })
})

test('a hierarchy read that fails at re-declaration keeps the default base, and the hold names the failed read', async ($, on) => {
  const holder = 'feat/70-next'
  const failing = { isOn: false }
  const options: Options = { session: noFlow, prs: [], issueLabels: { 1: ['ready-for-agent'] }, holders: { 70: holder }, parents: { 1: 70 },
    failRun: argv => failing.isOn && argv.some(arg => /i\d+:issue\(number:\d+\)\{number parent\{/.test(arg)) ? { exitCode: 1, stderr: 'HTTP 502: Bad Gateway' } : undefined }
  const checkout: Checkout = { branch: 'feat', graph: cutFromNext(holder) }
  const { clock, sessions } = createWorld(on, checkout, options)
  await declareFlow($, 'small-feature', [1])
  checkout.graph!.created = { feat: holder }
  failing.isOn = true
  expect((await declareFlow($, 'small-feature', [1])).deny).toBeUndefined()
  expect(sessions.get('sid')?.units[0]).toMatchObject({ base: 'c0', baseBranch: 'main' })
  await runFlowCommand($, 'skip verify covered separately')
  await clock.advance(61000)
  const status = await readFlowStatus($)
  expect(status).toContain("▸ PR · whether the hierarchy still allows feat's base is unknown: the ancestor chain of #1 is unreadable")
  expect(status).toContain('HTTP 502: Bad Gateway')
})

test('a PR base that is not fetched refuses the declaration with the fetch to run', async ($, on) => {
  const graph = cutFromNext()
  const { next, 'origin/next': originNext, ...refs } = graph.refs
  createWorld(on, { branch: 'feat', graph: { ...graph, refs } }, { session: noFlow, prs: [buildPullRequest({ baseRefName: 'next', headRefOid: 'f1' })] })
  expect((await declareFlow($, 'small-feature', [1])).deny).toContain('next is not fetched — run git fetch origin next')
})

test('a child unit\'s slice starts at its fork point on the parent branch through sibling merges, parent advances and merges both ways', async ($, on) => {
  const graph = buildParentGraph()
  // why: the parent was pushed at the cut and never since, so only the local branch knows where it went.
  graph.refs['origin/par'] = 'p1'
  createWorld(on, { branch: 'b', graph }, { session: noFlow })
  await declareFlow($, 'small-feature', [1])
  expect(await readFlowStatus($)).toContain('Slice       p1..b1\n')
  graph.refs.par = 'ma'
  expect(await readFlowStatus($), 'a sibling integrated with --no-ff').toContain('Slice       p1..b1\n')
  graph.refs.par = 'p2'
  expect(await readFlowStatus($), 'the parent advanced').toContain('Slice       p1..b1\n')
  graph.refs.b = 'b2'
  // why: the merged parent tip carries the sibling's and the parent's files, so the slice diff holds only src/b.ts.
  expect(await readFlowStatus($), 'the parent merged into the child').toContain('Slice       p2..b2\n')
  graph.refs.par = 'mpar'
  expect(await readFlowStatus($), 'the child integrated with --no-ff').toContain('Slice       p2..b2\n')
})

test('merging the default branch into a unit after declaring keeps its commits out of the slice, even from a stale local default branch', async ($, on) => {
  const graph: Graph = {
    commits: { c0: { parents: [], files: {} }, f1: { parents: ['c0'], files: { 'src/a.ts': 'a' } }, m2: { parents: ['c0'], files: { 'src/m.ts': 'm' } },
      mf: { parents: ['f1', 'm2'], files: { 'src/a.ts': 'a', 'src/m.ts': 'm' } } },
    refs: { main: 'c0', 'origin/main': 'c0', feat: 'f1' },
  }
  createWorld(on, { branch: 'feat', graph }, { session: noFlow })
  await declareFlow($, 'small-feature', [1])
  graph.refs['origin/main'] = 'm2'
  graph.refs.feat = 'mf'
  expect(await readFlowStatus($), 'origin/main fetched and merged, local main left behind').toContain('Slice       m2..mf\n')
  graph.refs.main = 'm2'
  expect(await readFlowStatus($)).toContain('Slice       m2..mf\n')
})

test('a deleted parent branch takes the fork point from its origin copy, then the recorded base, never an unknown slice', async ($, on) => {
  const graph = buildParentGraph()
  createWorld(on, { branch: 'b', graph }, { session: noFlow })
  await declareFlow($, 'small-feature', [1])
  graph.refs.b = 'b2'
  const { par, ...withoutLocal } = graph.refs
  graph.refs = { ...withoutLocal, 'origin/par': 'p2' }
  expect(await readFlowStatus($)).toContain('Slice       p2..b2\n')
  const { 'origin/par': originPar, ...withoutEither } = graph.refs
  graph.refs = withoutEither
  expect(await readFlowStatus($)).toContain('Slice       p1..b2\n')
})

test('a frozen unit measures its fork point from its slice end, so a parent merged in after the next unit stays out of it', async ($, on) => {
  const graph = buildParentGraph()
  const { chat } = createWorld(on, { branch: 'b', graph }, { session: noFlow, issueLabels: { 1: ['ready-for-agent'], 2: ['ready-for-agent'] } })
  await declareFlow($, 'small-feature', [1])
  chat.id = 'second'
  await declareFlow($, 'small-feature', [2])
  graph.refs = { ...graph.refs, par: 'p2', b: 'b2' }
  chat.id = 'sid'
  expect(await readFlowStatus($)).toContain('Slice       p1..b1\n')
})

test('a child retargeted to the default branch after its parent was merged there takes the merge-base, so the parent\'s delivered commits stay out', async ($, on) => {
  const graph = buildParentGraph()
  graph.commits.mm = { parents: ['c0', 'p2'], files: { 'src/par.ts': 'p2', 'src/a.ts': 'a2' } }
  const options: Options = { session: noFlow, prs: [] }
  const { sessions } = createWorld(on, { branch: 'b', graph }, options)
  await declareFlow($, 'small-feature', [1])
  graph.refs = { ...graph.refs, main: 'mm', 'origin/main': 'mm' }
  options.prs = [buildPullRequest({ headRefName: 'b', headRefOid: 'b1' })]
  expect((await declareFlow($, 'small-feature', [1])).result).toContain('base from main (PR #5).')
  expect(sessions.get('sid')?.units[0]).toMatchObject({ base: 'p1', baseBranch: 'main' })
  expect(await readFlowStatus($)).toContain('Slice       p1..b1\n')
})
