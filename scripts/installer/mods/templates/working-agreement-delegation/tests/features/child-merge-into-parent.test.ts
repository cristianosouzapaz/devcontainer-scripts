import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { coordinator, noFlow } from '../support/builders'
import { advancePar, mergeA } from '../support/child-merge'
import { callModTool, declareFlow, runFlowCommand, settleWhileClockRuns } from '../support/helpers'
import { driveKitGate, mergeThroughGate } from '../support/gates'
import { test } from '../support/kit'
import { childCheckout, coveredSkips, delegationCheckout, gatedCheckout, gateOptions, readDelegated, seedDelegatedChild, seedUnit,
  tipA } from '../support/parallel-worktrees'
import { buildScope, createTestPort, createWorld, delegatedFile, listStrayRecords, markSpawned, records, scopeFile, seedDelegation } from '../support/world'
import type { Checkout, Options, World } from '../support/world'
import type { VerifyEvidence } from '../../types'
import { writeVerifyEvidence } from '../../.claude-plugin/types/working-agreement/hooks/core/verify'

/**
 * Declares a flow on issue 2, a Fix unless told otherwise, in the session's worktree, delegated by the coordinator `coord`.
 * @param $ - The test engine.
 * @param on - The hook registrar.
 * @param live - The checkout.
 * @param flow - The flow the child declares.
 * @returns The world.
 */
async function arrangeChild($: Engine, on: On, live: Checkout, flow = 'fix'): Promise<World> {
  const world = createWorld(on, live, { session: noFlow })
  seedDelegation(world, 'coord', [2])
  await declareFlow($, flow, [2])
  return world
}

test('a finished child merges into its unmoved parent, and the signing commands sign the parent that carries it', async ($, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions })
  await seedDelegatedChild(world)
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged).toEqual({ text: expect.stringContaining(`Merged a into par (merge ${mergeA}), recorded as delegated`), isError: false })
  expect(merged.text).toMatch(/Verify \S+ passed on tree/)
  expect(live.graph?.refs.par).toBe(mergeA)
  expect(listStrayRecords(world)).toEqual([])
  expect(world.sessions.get('sid')?.violations ?? []).toEqual([])
  const status = (await runFlowCommand($, 'status')).text ?? ''
  expect(status).toContain('To sign  par\n  Commits      4 above origin/main (4 unsigned, 0 signed)\n  Child refs   1 move with it (a)')
  expect(status.split('\n').filter(line => /^ {2}\d\. /.test(line)).map(line => line.trim())).toEqual([
    expect.stringMatching(/^1\. bash \S+\/sign\/par\.sh --dry-run/), expect.stringMatching(/^2\. bash \S+\/sign\/par\.sh$/), '3. git -C /par push -u origin par',
  ])
})

test('a finished child merges into the unit branch of a delegated parent issue that no session declared a unit on', async ($, on) => {
  const round = 'chore/1-round'
  const live = gatedCheckout(git => ({ ...git, refs: { ...git.refs, [round]: 'p1' }, created: { a: round } }))
  live.worktrees = { '/repo': { branch: 'main' }, '/round': { branch: round }, '/a': { branch: 'a' } }
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, parents: { 2: 1 } })
  await world.ready
  await seedUnit(world, 'child', { branch: 'a', issues: [2] }, { skips: coveredSkips(), base: 'p1', baseBranch: round })
  markSpawned(world, [2], 'child')
  world.files.set(scopeFile('sid'), buildScope('sid', [1, 2]))
  for (const sha of ['a1', tipA]) world.files.set(delegatedFile(sha), JSON.stringify({ v: 1, key: sha, sha, branch: 'a' }))
  expect((await mergeThroughGate($, world, { child: 'a', tip: tipA })).text).toContain(`Merged a into ${round} (merge ${mergeA}), recorded as delegated`)
  expect(live.graph?.refs[round]).toBe(mergeA)
})

// contract: a child whose unit declares its delegated group and the group's native sub-issues is a known merge_child pair
test('a finished child that declares its delegated group and the group\'s sub-issues is merged', async ($, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, parents: { 2: 1, 21: 2 } })
  await world.ready
  await seedUnit(world, 'child', { branch: 'a', issues: [2, 21] }, { skips: coveredSkips(), base: 'p1', baseBranch: 'par' })
  await seedUnit(world, 'parent', { branch: 'par', issues: [1] }, { skips: coveredSkips() })
  markSpawned(world, [2], 'child')
  markSpawned(world, [1], 'parent')
  world.files.set(scopeFile('sid'), buildScope('sid', [1, 2]))
  for (const sha of ['a1', tipA]) world.files.set(delegatedFile(sha), JSON.stringify({ v: 1, key: sha, sha, branch: 'a' }))
  expect((await mergeThroughGate($, world, { child: 'a', tip: tipA })).text).toContain(`Merged a into par (merge ${mergeA}), recorded as delegated`)
  expect(live.graph?.refs.par).toBe(mergeA)
})

/**
 * Arranges a finished child `a` of `par` whose unit declares issue 2 and its native sub-issue 21, in a coordinator delegating issues 1 and 2.
 * @param on - The hook registrar.
 * @param options - Further world options, such as the parents GitHub answers.
 * @returns The live checkout and the world.
 */
async function arrangeSubIssueChild(on: Parameters<typeof createWorld>[0], options: Options): Promise<{ live: Checkout; world: World }> {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, ...options })
  await world.ready
  await seedUnit(world, 'child', { branch: 'a', issues: [2, 21] }, { skips: coveredSkips(), base: 'p1', baseBranch: 'par' })
  await seedUnit(world, 'parent', { branch: 'par', issues: [1] }, { skips: coveredSkips() })
  markSpawned(world, [2], 'child')
  markSpawned(world, [1], 'parent')
  world.files.set(scopeFile('sid'), buildScope('sid', [1, 2]))
  for (const sha of ['a1', tipA]) world.files.set(delegatedFile(sha), JSON.stringify({ v: 1, key: sha, sha, branch: 'a' }))
  return { live, world }
}

// contract: merge_child judges a pair from native parents read fresh at each call, so a parent GitHub moves into the scope between two calls of one process is seen by the second
test('a child\'s sub-issue moved under a scope issue between two merge_child calls is merged by the second call', async ($, on) => {
  const parents: Record<number, number> = { 2: 1, 21: 9 }
  const { live, world } = await arrangeSubIssueChild(on, { parents })
  const refused = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(refused).toEqual({ text: expect.stringContaining('a → par is no delegated child/parent pair the mod knows'), isError: true })
  expect(live.graph?.refs.par).toBe('p1')
  parents[21] = 2
  expect((await mergeThroughGate($, world, { child: 'a', tip: tipA })).text).toContain(`Merged a into par (merge ${mergeA}), recorded as delegated`)
  expect(live.graph?.refs.par).toBe(mergeA)
})

// contract: merge_child refuses a pair whose sub-issue's native parent cannot be read, naming the read and that nothing was merged, never calling it an unknown pair
test('a child whose sub-issue\'s native parent cannot be read is refused, naming the read, and nothing is merged', async ($, on) => {
  const { live, world } = await arrangeSubIssueChild(on, { gh: args => args.some(arg => arg.includes('{number parent{')) ? { exitCode: 1, stderr: 'HTTP 502' } : undefined })
  const refused = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(refused.isError).toBe(true)
  expect(refused.text).toContain('whether a → par is a delegated child/parent pair could not be read: the ancestor chain of #21 on GitHub is unreadable: ')
  expect(refused.text).toContain('Nothing was merged and no ref moved; call merge_child again once GitHub answers.')
  expect(refused.text).not.toContain('no delegated child/parent pair the mod knows')
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a session mirror that cannot be read refuses merge_child, naming the file, and nothing is merged
test('a session mirror that is not JSON refuses merge_child, naming the file, and nothing is merged', async ($, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions })
  await seedDelegatedChild(world)
  const path = `${records}/s/broken.json`
  world.files.set(path, '{')
  const refused = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(refused.isError).toBe(true)
  expect(refused.text).toContain(`the session mirror ${path} is unreadable: not JSON`)
  expect(refused.text).toContain('Nothing was merged and no ref moved.')
  expect(live.graph?.refs.par).toBe('p1')
})

test('a finished child merges into a moved parent by a merge commit Verify passed in a temporary worktree, recorded as delegated on the parent', async ($, on) => {
  const live = gatedCheckout(advancePar({ 'src/par.ts': 'p3' }))
  const world = createWorld(on, live, { session: coordinator, ...gateOptions })
  await seedDelegatedChild(world)
  expect((await mergeThroughGate($, world, { child: 'a', tip: tipA })).text).toContain(`Merged a into par (merge ${mergeA}), recorded as delegated`)
  expect(live.graph?.commits[mergeA]?.parents).toEqual(['p3', tipA])
  expect(world.runs.some(run => run.startsWith('git worktree add ') && run.endsWith(` ${mergeA}`))).toBe(true)
  expect(live.worktrees?.['/par.verify']).toBeUndefined()
  expect(listStrayRecords(world)).toEqual([])
  const delegated = readDelegated(world)
  expect(delegated).toContainEqual(expect.objectContaining({ sha: mergeA, branch: 'par' }))
})

// contract: a merge_child whose record write fails after the parent moved answers stopped, naming the merged tip, never that it could not run
test('a merge whose record write fails after the parent moved answers stopped, naming the merged tip', async ($, on) => {
  const live = gatedCheckout(advancePar({ 'src/par.ts': 'p3' }))
  const failures = { left: 2 }
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, failRun: argv => {
    if (argv[0] !== 'mv' || !(argv.at(-1) ?? '').includes('/delegated/') || live.graph?.refs.par !== mergeA || failures.left <= 0) return undefined
    failures.left -= 1
    return { exitCode: 1, stderr: 'disk full' }
  } })
  await seedDelegatedChild(world)
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.text).toContain(`merge_child stopped: a was merged into par at ${mergeA}, but its record was not written (disk full)`)
  expect(merged.text).not.toContain('could not run')
  expect(live.graph?.refs.par).toBe(mergeA)
})

test('a branch outside the pair that moves while the merged tree is verified leaves the merge recorded as delegated', async ($, on) => {
  const live = gatedCheckout(advancePar({ 'src/par.ts': 'p3' }))
  const moveOther = () => { live.graph = { ...live.graph!, commits: { ...live.graph!.commits, o1: { parents: ['p1'], files: live.graph!.commits.p1!.files } }, refs: { ...live.graph!.refs, other: 'o1' } } }
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, afterSpawn: moveOther })
  await seedDelegatedChild(world)
  expect((await mergeThroughGate($, world, { child: 'a', tip: tipA })).text).toContain(`Merged a into par (merge ${mergeA}), recorded as delegated`)
  expect(readDelegated(world)).toContainEqual(expect.objectContaining({ sha: mergeA, branch: 'par' }))
})

// contract: a child whose branch moves while its gate runs is refused at the recall by its tip check, so the parent never moves and nothing is recorded as delegated
test('a child that moves while its gate runs is refused at the recall, and the parent stays where it was', async ($, on) => {
  const live = gatedCheckout(advancePar({ 'src/par.ts': 'p3' }))
  const moveChild = () => { live.graph = { ...live.graph!, commits: { ...live.graph!.commits, a3: { parents: [tipA], files: live.graph!.commits[tipA]!.files } }, refs: { ...live.graph!.refs, a: 'a3' } } }
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, afterSpawn: moveChild })
  await seedDelegatedChild(world)
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.isError).toBe(true)
  expect(merged.text).toContain(`a's tip is a3, not the tip given, ${tipA}, so nothing was merged and no ref moved`)
  expect(live.graph?.refs.par).toBe('p3')
  expect(readDelegated(world)).not.toContainEqual(expect.objectContaining({ sha: mergeA }))
})

// contract: a red gate's outcome names the command, its output and its log, and says nothing was merged; the parent stays where it was
test('a child whose merge into the moved parent fails Verify leaves the parent tip where it was, naming the command, its output and its log', async ($, on) => {
  const live = gatedCheckout(advancePar({ 'src/par.ts': 'p3' }))
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, spawnCode: 1, spawnOutput: 'check: 1 failing' })
  await seedDelegatedChild(world)
  expect((await callModTool($, 'merge_child', { child: 'a', tip: tipA })).text).toContain('gate queued for par')
  const outcome = (await driveKitGate($, world))?.outcome
  expect(live.graph?.refs.par).toBe('p3')
  expect(outcome?.end).toBe('red')
  expect(outcome?.text).toContain('Verify failed on tree')
  expect(outcome?.text).toContain('["./check"]')
  expect(outcome?.text).toContain('check: 1 failing')
  expect(outcome?.text).toMatch(/see \S+\.log/)
  expect(outcome?.text).toContain('Nothing was merged: this gate did not move par')
  expect(outcome?.text).not.toContain('call merge_child with')
  expect(live.worktrees?.['/par.verify']).toBeUndefined()
})

test('a merged tree Verify already passed on moves the parent without another run', async ($, on) => {
  const live = gatedCheckout(advancePar({ 'src/par.ts': 'p3' }))
  const spawns = { count: 0 }
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, afterSpawn: () => { spawns.count += 1 } })
  await seedDelegatedChild(world)
  expect((await mergeThroughGate($, world, { child: 'a', tip: tipA })).isError).toBe(false)
  live.graph = { ...live.graph!, refs: { ...live.graph!.refs, par: 'p3' } }
  const again = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(again.text).toMatch(/Verify \S+ already passed on tree/)
  expect(live.graph?.refs.par).toBe(mergeA)
  expect(spawns.count).toBe(1)
})

test('a unit-stage pass on the merged tree does not let the gate skip its Verify', async ($, on) => {
  const live = gatedCheckout(advancePar({ 'src/par.ts': 'p3' }))
  const spawns = { count: 0 }
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, afterSpawn: () => { spawns.count += 1 } })
  await seedDelegatedChild(world)
  await mergeThroughGate($, world, { child: 'a', tip: tipA })
  const [path, text] = [...world.files].find(([file]) => file.startsWith(`${records}/v/`))!
  const gatePass = JSON.parse(text) as VerifyEvidence
  world.files.delete(path)
  await writeVerifyEvidence(createTestPort(world), { ...gatePass.run, stage: 'unit' }, gatePass.origin)
  live.graph = { ...live.graph!, refs: { ...live.graph!.refs, par: 'p3' } }
  const again = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  expect(again.text).toContain('gate queued for par')
  await driveKitGate($, world)
  expect(spawns.count).toBe(2)
})

test('the gate runs the gate and both rules and names the unit-only rules it leaves out', async ($, on) => {
  const config = JSON.stringify({ always: [['./check']], rules: [{ paths: ['src/**'], run: ['./unit-only'], stage: 'unit' },
    { paths: ['src/**'], run: ['./gate-only'], stage: 'gate' }, { paths: ['src/**'], run: ['./default'] }] })
  const live = gatedCheckout(advancePar({ 'src/par.ts': 'p3' }), config)
  const world = createWorld(on, live, { session: coordinator, verifyFile: config, approvedConfig: config })
  await seedDelegatedChild(world)
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.text).toContain('Selection: rules src/** · gate stage · left out as unit-only: ./unit-only')
  const stored = [...world.files].filter(([file]) => file.startsWith(`${records}/v/`)).map(([, json]) => (JSON.parse(json) as VerifyEvidence).run)
  const whole = stored.filter(run => JSON.stringify(run.commands) === JSON.stringify([['./check'], ['./gate-only'], ['./default']]))
  expect(whole).toEqual([expect.objectContaining({ stage: 'gate' })])
  expect(stored.every(run => run.tree === whole[0]?.tree && run.runId === whole[0]?.runId)).toBe(true)
})

test('a finished child that merged its parent\'s tip merges with --no-ff, so the parent\'s first-parent line keeps its earlier integrations', async ($, on) => {
  const bridged = `ab${'0'.repeat(38)}`
  const live = gatedCheckout(git => {
    const moved = advancePar({ 'src/par.ts': 'p3' })(git)
    return { ...moved, commits: { ...moved.commits, [bridged]: { parents: ['a2', 'p3'], files: { 'src/par.ts': 'p3', 'src/a.ts': 'a2' } } }, refs: { ...moved.refs, a: bridged } }
  })
  const world = createWorld(on, live, { session: coordinator, ...gateOptions })
  await seedDelegatedChild(world)
  expect((await mergeThroughGate($, world, { child: 'a', tip: bridged })).text).toContain(`Merged a into par (merge merge-${bridged}), recorded as delegated`)
  expect(live.graph?.commits[`merge-${bridged}`]?.parents).toEqual(['p3', bridged])
})

// contract: a conflicting child is handed over as a merge of the commit the call bound, under its branch's message, never of the branch
test('a conflicting child is handed back naming the conflicting paths, leaving the parent where it was', async ($, on) => {
  const live = delegationCheckout(advancePar({ 'src/par.ts': 'p1', 'src/a.ts': 'theirs' }))
  const world = createWorld(on, live, { session: coordinator })
  await seedDelegatedChild(world)
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.isError).toBe(true)
  expect(merged.text).toContain('conflicts in src/a.ts')
  expect(merged.text).toContain(`merging it is the user's: git -C /par merge --no-ff -m "Merge branch 'a' into par" ${tipA}`)
  expect(live.graph?.refs.par).toBe('p3')
})

test('a delegated child brings its moved parent\'s tip in with merge_parent, recorded as delegated', async ($, on) => {
  const live = childCheckout(advancePar({ 'src/par.ts': 'p3' }))
  const world = await arrangeChild($, on, live)
  const merged = await callModTool($, 'merge_parent', {})
  expect(merged).toEqual({ text: expect.stringContaining('Merged par into a'), isError: false })
  expect(live.graph?.refs.a).toBe('merge-p3')
  expect(live.graph?.commits['merge-p3']?.parents).toEqual(['a2', 'p3'])
  expect(readDelegated(world)).toContainEqual(expect.objectContaining({ sha: 'merge-p3', branch: 'a' }))
  expect(world.sessions.get('sid')?.violations ?? []).toEqual([])
})

test('a conflicting parent tip stops merge_parent for the unit to resolve, and the commit tool concludes the merge as delegated', async ($, on) => {
  const live = childCheckout(advancePar({ 'src/par.ts': 'p1', 'src/a.ts': 'theirs' }))
  const world = await arrangeChild($, on, live, 'small-feature')
  const merged = await callModTool($, 'merge_parent', {})
  expect(merged.isError).toBe(false)
  expect(merged.text).toContain('conflicts in src/a.ts')
  expect(live.graph?.refs.a).toBe('a2')
  live.worktrees!['/repo']!.staged = { 'src/a.ts': 'resolved' }
  expect((await callModTool($, 'commit', { message: 'chore: bring par in' })).isError).toBe(false)
  expect(live.graph?.commits['commit-a2']).toEqual(expect.objectContaining({ parents: ['a2', 'p3'], files: { 'src/par.ts': 'p1', 'src/a.ts': 'resolved' } }))
  expect(readDelegated(world)).toContainEqual(expect.objectContaining({ sha: 'commit-a2', branch: 'a' }))
  expect(world.sessions.get('sid')?.violations ?? []).toEqual([])
})

test('a delegated child whose branch conflicts with its parent\'s tip is refused Verify, naming the paths', async ($, on) => {
  const live = childCheckout(advancePar({ 'src/par.ts': 'p1', 'src/a.ts': 'theirs' }))
  await arrangeChild($, on, live)
  const verified = await callModTool($, 'verify', {})
  expect(verified.text).toContain('conflicts in src/a.ts')
  expect(verified.text).toContain('merge_parent')
})

// contract: merge_parent judges the delegation from native parents read fresh, and an unreadable one refuses it, naming the read, with nothing merged
test('merge_parent is refused, naming the read, when a declared sub-issue\'s native parent cannot be read', async ($, on) => {
  const live = childCheckout(advancePar({ 'src/par.ts': 'p3' }))
  const world = createWorld(on, live, { session: noFlow, gh: args => args.some(arg => arg.includes('{number parent{')) ? { exitCode: 1, stderr: 'HTTP 502' } : undefined })
  seedDelegation(world, 'coord', [2])
  await declareFlow($, 'fix', [2, 21])
  const refused = await callModTool($, 'merge_parent', {})
  expect(refused.isError).toBe(true)
  expect(refused.text).toContain('whether this unit is delegated could not be read (the ancestor chain of #21 on GitHub is unreadable: ')
  expect(refused.text).toContain('nothing was merged; call merge_parent again once GitHub answers, or send a question to the coordinator.')
  expect(live.graph?.refs.a).toBe('a2')
})

// contract: merge_parent whose ancestry read of the parent's tip in the unit's branch fails attempts no merge, names the read, and moves no ref
test('merge_parent is refused, naming the read, with nothing merged, when git cannot tell whether the parent\'s tip is in the branch', async ($, on) => {
  const live = childCheckout(advancePar({ 'src/par.ts': 'p3' }))
  const world = createWorld(on, live, { session: noFlow, failRun: argv => argv.includes('--is-ancestor') && argv.at(-2) === 'par' && argv.at(-1) === 'a'
    ? { exitCode: 128, stderr: 'fatal: bad object' } : undefined })
  seedDelegation(world, 'coord', [2])
  await declareFlow($, 'fix', [2])
  const refs = { ...live.graph?.refs }
  const refused = await callModTool($, 'merge_parent', {})
  expect(refused.isError).toBe(true)
  expect(refused.text).toContain('whether par is in a\'s history is unreadable: fatal: bad object')
  expect(refused.text).toContain('; nothing merged.')
  expect(world.runs.filter(run => /^git (?:-C \S+ )?merge(?: |$)/.test(run))).toEqual([])
  expect(live.graph?.refs).toEqual(refs)
})

test('merge_parent is refused outside a delegated unit', async ($, on) => {
  const live = childCheckout(advancePar({ 'src/par.ts': 'p3' }))
  createWorld(on, live, { session: noFlow })
  await declareFlow($, 'fix', [2])
  expect((await callModTool($, 'merge_parent', {})).isError).toBe(true)
  expect(live.graph?.refs.a).toBe('a2')
})

for (const end of ['signal', 'timeout'] as const) {
  // contract: merge_parent whose git merge a signal or a timeout ended answers unknown naming git status and git merge --abort as the checks, and runs no abort
  test(`merge_parent whose merge a ${end} ended is unknown, and no abort runs`, async ($, on) => {
    const live = childCheckout(advancePar({ 'src/par.ts': 'p3' }))
    const world = createWorld(on, live, { session: noFlow, failRun: argv => argv.includes('merge') && argv.includes('--no-ff')
      ? end === 'signal' ? { signal: 'SIGKILL' } : { isHung: true } : undefined })
    seedDelegation(world, 'coord', [2])
    await declareFlow($, 'fix', [2])
    const merged = await settleWhileClockRuns(world, callModTool($, 'merge_parent', {}))
    expect(merged.isError).toBe(true)
    expect(merged.text).toContain('merge_parent did not finish (git merge of par into a did not finish (')
    expect(merged.text).toContain('no git merge --abort was run')
    expect(merged.text).toContain('check git -C /repo status and, once nothing there is anyone\'s own work, git -C /repo merge --abort')
    expect(world.runs.filter(run => run.includes('merge --abort'))).toEqual([])
  })
}

// contract: a merge-tree read a signal ended is never read as clean or conflicted: merge_parent, Verify's parent check and merge_child each say nothing of conflicts and merge nothing
test('a merge-tree read a signal ended is never read as clean or conflicted', async ($, on) => {
  const live = childCheckout(advancePar({ 'src/par.ts': 'p1', 'src/a.ts': 'theirs' }))
  const world = createWorld(on, live, { session: noFlow, failRun: argv => argv.includes('merge-tree') ? { signal: 'SIGKILL' } : undefined })
  seedDelegation(world, 'coord', [2])
  await declareFlow($, 'fix', [2])
  const merged = await callModTool($, 'merge_parent', {})
  expect(merged.isError).toBe(true)
  expect(merged.text).toContain('SIGKILL')
  expect(merged.text).not.toMatch(/conflicts in|merges cleanly|Merged par/)
  const verified = await callModTool($, 'verify', {})
  expect(verified.text).toMatch(/Verify refused: .*no record written\./)
  expect(verified.text).toContain('SIGKILL')
  expect(verified.text).not.toContain('conflicts in')
  expect(live.graph?.refs.a).toBe('a2')
  expect(world.runs.some(run => run.includes('merge-tree'))).toBe(true)
})
