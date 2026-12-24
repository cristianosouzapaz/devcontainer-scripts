import { expect } from 'claude-code/testing'

import { coordinator, noFlow } from '../support/builders'
import { readStatusRow, runFlowCommand, startSession } from '../support/helpers'
import { mergeThroughGate } from '../support/gates'
import { answerHierarchy } from '../support/hierarchy'
import { test } from '../support/kit'
import { delegationCheckout, gatedCheckout, gateOptions, seedSpawnedChild, seedUnit, tipA } from '../support/parallel-worktrees'
import { buildScope, coordinatorFile, coordinatorHost, createWorld, delegatedFile, markSpawned, records, scopeFile, seedDelegation } from '../support/world'

/**
 * Writes a well-formed delegated decision comment.
 * @param question - The decision's question.
 * @param cost - Its cost of going back.
 * @param id - The comment's number.
 * @returns The comment.
 */
const decision = (question: string, cost: string, id: number): { url: string; body: string } => ({
  url: `https://github.com/o/r/issues/2#issuecomment-${id}`,
  body: `## Delegated decision\n\n### Question\n${question}\n\n### Alternatives considered\nA; B.\n\n### Choice\nA.\n\n### Reason\nSimpler.\n\n### Cost of going back\n${cost}`,
})

// contract: /flow report lists each decision with its cost, whether it is routine or required and open, its question and URL, high cost first; routine decisions stay listed here, the pre-action marker included
test('/flow report is the coordinator\'s own rows, then the rendered report itself: each issue\'s step, commits, merge, decisions high-cost first and notices, then the signing commands', async ($, on) => {
  const world = createWorld(on, gatedCheckout(git => ({ ...git, moved: ['a'], cuts: { a: 'p1' } })), { session: coordinator, ...gateOptions, comments: { 2: [decision('Which store?', 'low', 1), decision('Which branch?', 'high', 2),
    { url: decision('Approve?', 'low', 3).url, body: `${decision('Approve?', 'low', 3).body}\n\n### Review\nroutine: approve_unit, no amendments, cost low` }] } as never })
  await seedSpawnedChild(world)
  await mergeThroughGate($, world, { child: 'a', tip: tipA })
  await startSession($)
  const result = await runFlowCommand($, 'report')
  const [own = '', ...sections] = (result.text ?? '').split('\n\n')
  expect(own.split('\n').at(-1)).toMatch(/^Checks {6}/)
  expect(sections.join('\n\n').replace(/\S+\/sign\/par\.sh/g, '<script>')).toBe([
    // why: the gate's pass on the merged tree is a gate-stage pass, which never stands for a unit's own Verify.
    '#1 · par', 'Step        PR', "Level       the account's default model, no effort override", 'Verify      not run', 'Commits     merge-a', 'Merge       none', 'Decision    none', 'Notice      none', '',
    '#2 · a', 'Step        finished', "Level       the account's default model, no effort override", 'Verify      not run', 'Commits     a1 a200000', 'Merge       into par',
    'Decision    high · required, open · Which branch? · https://github.com/o/r/issues/2#issuecomment-2',
    'Decision    low · required, open · Which store? · https://github.com/o/r/issues/2#issuecomment-1',
    'Decision    low · routine · Approve? · https://github.com/o/r/issues/2#issuecomment-3', 'Notice      none', '',
    'To sign  par',
    '  Commits      4 above origin/main (4 unsigned, 0 signed)',
    '  Child refs   1 move with it (a)',
    '  Checks       tree unchanged · every commit signed · verify: off (no keyring)',
    '  Pre-check    ✔ every child is inside the head',
    '', 'Run',
    '  1. bash <script> --dry-run    # lists, moves nothing',
    '  2. bash <script>',
    '  3. git -C /par push -u origin par',
  ].join('\n'))
  expect(world.prompts).toEqual([])
})

test('/flow report shows unreadable decisions as unknown', async ($, on) => {
  const world = createWorld(on, delegationCheckout(), { session: coordinator, comments: { 1: { error: 'HTTP 502' }, 2: { error: 'HTTP 502' } } as never })
  await seedSpawnedChild(world)
  expect((await runFlowCommand($, 'report')).text).toMatch(/Decision\s+unknown/)
})

// contract: /flow report in a session no spawn record names says it is not delegated and what its guards measured, and nothing of any issue
test('/flow report in a plain session shows only that it is not delegated and its checks', async ($, on) => {
  createWorld(on, delegationCheckout(), { session: noFlow })
  expect((await runFlowCommand($, 'report')).text).toBe('Delegation  not delegated\nChecks      none measured yet')
})

// contract: /flow report in a delegated unit shows its delegation and how it was spawned, and not the coordinator's report of its issues
test('/flow report in a delegated unit shows its own rows and no report of issues', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: { flow: 'fix', issues: [1], info: { 1: { title: 'a', labels: ['ready-for-agent'] } } } })
  seedDelegation(world, 'coord', [1])
  const report = (await runFlowCommand($, 'report')).text
  expect(readStatusRow(report, 'Delegation')).toBe('Delegation  on')
  expect(readStatusRow(report, 'Spawned')).toMatch(/^Spawned {5}in .+ mode, /)
  expect(report).not.toContain('Decision')
})

// contract: /flow report in a unit whose role record cannot be read says the role is unknown, then the unit's own rows, and never the report of delegated issues
test('/flow report with an unreadable role in a unit keeps the unit\'s rows and gives no report', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: { flow: 'fix', issues: [1], info: { 1: { title: 'a', labels: ['ready-for-agent'] } } } })
  seedDelegation(world, 'coord', [1])
  world.files.set(coordinatorFile('sid'), 'not json')
  const report = (await runFlowCommand($, 'report')).text
  expect(readStatusRow(report, 'Flow')).toContain('role unknown')
  expect(readStatusRow(report, 'Delegation')).toBe('Delegation  on')
  expect(report).not.toContain('This coordinator delegates')
})

// contract: the Checks row of /flow report counts the checks of the layer's own guards
test('/flow report counts the layer\'s own guard checks', async ($, on) => {
  createWorld(on, delegationCheckout(), { session: noFlow })
  on('tool.check', () => ({ decision: 'allow' }))
  await $.tool.check({ tool: 'Bash', input: { command: 'ls' } })
  expect(readStatusRow((await runFlowCommand($, 'report')).text, 'Checks')).toMatch(/^Checks {6}tool\.check 1 run, max \d+ ms of the budget, none timed out$/)
})

test('/flow report with nothing delegated says so and gives no signing commands', async ($, on) => {
  createWorld(on, delegationCheckout(), { session: coordinator })
  const text = (await runFlowCommand($, 'report')).text ?? ''
  expect(text).toBe('Checks      none measured yet\n\nThis coordinator delegates no issue.')
})

test('/flow report for a coordinator that delegates the issues it creates, with none yet, says so', async ($, on) => {
  const world = createWorld(on, delegationCheckout(), { session: coordinator })
  await world.ready
  world.files.set(scopeFile('sid'), JSON.stringify({ v: 1, sessionId: 'sid', issues: [], coversCreated: true, host: coordinatorHost }))
  expect((await runFlowCommand($, 'report')).text).toBe('Delegating  issues it creates\nChecks      none measured yet\n\nThis coordinator delegates the issues it creates; none yet.')
})

test('/flow report gives no signing commands when no delegated commit is left', async ($, on) => {
  const world = createWorld(on, delegationCheckout(), { session: coordinator })
  await seedSpawnedChild(world)
  for (const sha of ['a1', tipA]) world.files.delete(delegatedFile(sha))
  const text = (await runFlowCommand($, 'report')).text ?? ''
  expect(text).toMatch(/#2 · a\n[^#]*Commits\s+none/)
  expect(text).not.toContain('To sign')
})

test('/flow report lists the issues by number, byte-identical on every run over the same records', async ($, on) => {
  const world = createWorld(on, delegationCheckout(), { session: coordinator })
  await seedSpawnedChild(world, [2, 1])
  const first = (await runFlowCommand($, 'report')).text ?? ''
  expect(first.indexOf('#1 · par')).toBeLessThan(first.indexOf('#2 · a'))
  expect((await runFlowCommand($, 'report')).text).toBe(first)
})

// contract: a coordinator that delegates only a parent issue gets a section for each covered issue that has something to report, and none for one that has nothing, a declaration on the default branch included, which holds no unit
test('/flow report lists a covered sub-issue with a unit and a decision, and not one with neither', async ($, on) => {
  const world = createWorld(on, delegationCheckout(), { session: coordinator, parents: { 9: 1 }, comments: { 2: [decision('Which branch?', 'high', 2)] } as never })
  await seedSpawnedChild(world, [1])
  await seedUnit(world, 'triage', { branch: 'main', issues: [9] })
  const text = (await runFlowCommand($, 'report')).text ?? ''
  expect(text).toMatch(/^#1 · par$/m)
  expect(text).toMatch(/^#2 · a$/m)
  expect(text).toContain('Decision    high · required, open · Which branch? · https://github.com/o/r/issues/2#issuecomment-2')
  expect(text).not.toMatch(/^#9\b/m)
})

// contract: a covered issue keeps its section after its unit was retired and the issue closed as not planned, at any depth under the delegated parent
test('/flow report lists a retired unit of a nested issue closed as not planned', async ($, on) => {
  const world = createWorld(on, delegationCheckout(), { session: coordinator,
    gh: answerHierarchy({ 1: {}, 30: { parent: 1 }, 12: { parent: 30, state: 'CLOSED', stateReason: 'NOT_PLANNED' } }) })
  await world.ready
  world.files.set(scopeFile('sid'), buildScope('sid', [1]))
  const ref = 'refs/retired/12/20000101T000000Z'
  world.files.set(`${records}/retired/12-20000101T000000Z.json`,
    JSON.stringify({ v: 1, issue: 12, branch: 'fix/12-x', ref, checkout: null, restore: `git branch restored/12 ${ref}`, reclaim: null }))
  const text = (await runFlowCommand($, 'report')).text ?? ''
  expect(text).toMatch(/^#12$/m)
  expect(text).toContain(`Retired     ${ref} · resume: git branch restored/12 ${ref}`)
})

// contract: an issue tree that cannot be read is named as unknown with its cause, beside the sections of the issues the scope names
test('/flow report names an unreadable issue tree as unknown', async ($, on) => {
  const world = createWorld(on, delegationCheckout(), { session: coordinator, isSleepInstant: true,
    gh: args => args.some(arg => arg.includes('{number parent{') || arg.includes('{subIssues(')) ? { exitCode: 1, stderr: 'HTTP 502' } : undefined })
  await seedSpawnedChild(world, [1])
  const text = (await runFlowCommand($, 'report')).text ?? ''
  expect(text).toMatch(/^#1 · par$/m)
  expect(text).toMatch(/^Delegated issues: unknown[^\n]*HTTP 502/m)
})

// contract: a decision record that cannot be read may hide a covered issue, so its file is named as unknown; a unit no delegated issue covers gets no section
test('/flow report names an unreadable decision record as unknown, and leaves out a unit outside its scope', async ($, on) => {
  const world = createWorld(on, delegationCheckout(), { session: coordinator })
  await seedSpawnedChild(world, [1])
  markSpawned(world, [7], 'other')
  world.files.set(`${records}/dd/5.json`, '{')
  const text = (await runFlowCommand($, 'report')).text ?? ''
  expect(text).toMatch(/^#2 · a$/m)
  expect(text).not.toMatch(/^#7\b/m)
  expect(text).toContain(`Delegated issues: unknown (${records}/dd/5.json could not be read)`)
})

// contract: a clone that recorded hundreds of issues still gets the covered ones listed, since no gh argument asks for so many at once that it reaches the 128 KiB Linux allows one
test('/flow report lists the covered issues among 200 more recorded ones', async ($, on) => {
  const world = createWorld(on, delegationCheckout(), { session: coordinator, parents: { 400: 1 },
    gh: args => args.some(arg => arg.length >= 128 * 1024) ? { exitCode: 126, stderr: 'gh: Argument list too long' } : undefined })
  await seedSpawnedChild(world, [1])
  markSpawned(world, Array.from({ length: 200 }, (_, index) => 201 + index), 'other')
  const text = (await runFlowCommand($, 'report')).text ?? ''
  expect(text).not.toContain('Delegated issues: unknown')
  expect(text).toMatch(/^#2 · a$/m)
  expect(text).toMatch(/^#400$/m)
  expect(text).not.toMatch(/^#399\b/m)
})

for (const [name, scope] of [['by number', [1, 2]], ['through its parent', [1]]] as const) {
  // contract: a unit spawn never started, found by its declaration as spawn and merge_child find it, is reported with its branch, step, commits and merge, never as no unit or no merge
  test(`/flow report shows a declared unit with no spawn record, delegated ${name}, as merged`, async ($, on) => {
    const world = createWorld(on, gatedCheckout(git => ({ ...git, moved: ['a'], cuts: { a: 'p1' } })), { session: coordinator, ...gateOptions })
    await seedSpawnedChild(world, [...scope])
    world.files.delete(`${records}/spawn/2.json`)
    expect((await mergeThroughGate($, world, { child: 'a', tip: tipA })).text).toContain('Merged a into par')
    expect((await runFlowCommand($, 'report')).text).toMatch(/^#2 · a\nStep +finished\n[^#]*Commits +a1 a200000\nMerge +into par$/m)
  })

  // contract: a declared unit whose branch cannot be looked up is reported as unknown, never as no unit or no merge
  test(`/flow report shows a declared unit, delegated ${name}, whose lookup fails as unknown`, async ($, on) => {
    const fault = { isOn: false }
    const world = createWorld(on, delegationCheckout(), { session: coordinator, listFails: directory => fault.isOn && directory === `${records}/u` })
    await seedSpawnedChild(world, [...scope])
    world.files.delete(`${records}/spawn/2.json`)
    fault.isOn = true
    expect((await runFlowCommand($, 'report')).text).toMatch(/^#2\nStep +unknown\n[^#]*Merge +unknown$/m)
  })
}

// contract: the sessions that declare a unit may name a covered issue, so a failed read of them is named as unknown
test('/flow report names unreadable declaring sessions as unknown', async ($, on) => {
  const fault = { isOn: false }
  const world = createWorld(on, delegationCheckout(), { session: coordinator, listFails: directory => fault.isOn && directory === `${records}/s` })
  await seedSpawnedChild(world, [1])
  fault.isOn = true
  expect((await runFlowCommand($, 'report')).text).toMatch(/^Delegated issues: unknown \([^\n]*listing failed/m)
})

// contract: a branch cut from its parent with no commit since is reported as no merge, however its tip sits inside the parent
test('/flow report shows a just-cut branch as no merge, not as merged into its parent', async ($, on) => {
  const world = createWorld(on, delegationCheckout(git => ({ ...git, refs: { ...git.refs, a: 'p1' } })), { session: coordinator })
  await seedSpawnedChild(world)
  expect((await runFlowCommand($, 'report')).text).toMatch(/#2 · a\n[^#]*Merge\s+none \(no commits since the cut\)\n/)
})

// contract: a branch whose reflog does not prove where it was cut is reported with an unknown merge state, never as merged
test('/flow report shows a branch with no reflog as merge state unknown', async ($, on) => {
  const world = createWorld(on, delegationCheckout(git => ({ ...git, refs: { ...git.refs, a: 'p1' }, created: {} })), { session: coordinator })
  await seedSpawnedChild(world)
  expect((await runFlowCommand($, 'report')).text).toMatch(/#2 · a\n[^#]*Merge\s+merge state unknown \(branch history unavailable\); check with git log par\.\.a\n/)
})

// contract: a branch that moved and was reset back to the commit it was cut at is reported as no merge
test('/flow report shows a branch reset back to its cut as no merge', async ($, on) => {
  const world = createWorld(on, delegationCheckout(git => ({ ...git, refs: { ...git.refs, a: 'p1' }, moved: ['a'], cuts: { a: 'p1' } })), { session: coordinator })
  await seedSpawnedChild(world)
  expect((await runFlowCommand($, 'report')).text).toMatch(/#2 · a\n[^#]*Merge\s+none \(no commits since the cut\)\n/)
})

// contract: a merged branch whose reflog no longer holds its creation entry is reported with an unknown merge state, never as merged
test('/flow report shows a merged branch whose reflog expired as merge state unknown', async ($, on) => {
  const world = createWorld(on, delegationCheckout(git => ({ ...git, refs: { ...git.refs, par: 'ma' }, moved: ['a'], created: {} })), { session: coordinator })
  await seedSpawnedChild(world)
  expect((await runFlowCommand($, 'report')).text).toMatch(/#2 · a\n[^#]*Merge\s+merge state unknown \(branch history unavailable\); check with git log par\.\.a\n/)
})

// contract: an ancestry read that fails is reported as an unknown merge state, never as no merge
test('/flow report shows a failed ancestry read as merge state unknown', async ($, on) => {
  const world = createWorld(on, delegationCheckout(), { session: coordinator, failing: 'git merge-base --is-ancestor refs/heads/a ' })
  await seedSpawnedChild(world)
  expect((await runFlowCommand($, 'report')).text).toMatch(/#2 · a\n[^#]*Merge\s+merge state unknown \(branch history unavailable\); check with git log par\.\.a\n/)
})

// contract: an ancestry read a signal ended is reported as an unknown merge state, never as no merge
test('/flow report shows an ancestry read a signal ended as merge state unknown', async ($, on) => {
  const world = createWorld(on, delegationCheckout(), { session: coordinator,
    failRun: argv => argv.includes('--is-ancestor') && argv.includes('refs/heads/a') ? { signal: 'SIGKILL' } : undefined })
  await seedSpawnedChild(world)
  expect((await runFlowCommand($, 'report')).text).toMatch(/#2 · a\n[^#]*Merge\s+merge state unknown \(branch history unavailable\); check with git log par\.\.a\n/)
})
