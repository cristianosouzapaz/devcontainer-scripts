import { expect } from 'claude-code/testing'
import { seedUnit } from '../support/parallel-worktrees'
import { readGitOutput } from '../../hooks/lib/git'
import { noFlow } from '../support/builders'
import { become, callModTool, holdSpawnLock, inside, readPromptContext, readRevision, releaseSpawnLock } from '../support/helpers'
import type { HerdrWorkspace } from '../support/herdr'
import { test } from '../support/kit'
import { followEpoch, mailBox, readBox } from '../support/mail'
import { common, buildScope, coordinatorHost, createTestPort, listStrayRecords, records, scopeFile, testEpoch, makeUnitBoxes, seedHostRecord } from '../support/world'
import type { World } from '../support/world'
import { deriveSessionId } from '../../hooks/core/spawn-record'
import { hostWaitMs, createdCut, reflogCheck, runAs, serveUnit, createAgent, takeMail, repository, createSpawnWorld, herdrRuns, unitArgvs, flagValue, spawnCheap, readSpawnRecord, seedFinishedUnit, spawnPastHostWait, startedSession } from '../support/spawn'
import type { Agent } from '../support/spawn'

/**
 * Reads how spawn cut issue 12's branch: the commit it stands at, and the branch its first reflog entry names as the one it was created from.
 * @param world - The world.
 * @returns The tip and the parent, undefined when no entry names one.
 */
async function readCut(world: World): Promise<{ tip: string; parent: string | undefined }> {
  const reflog = await readGitOutput(createTestPort(world).processes, ['log', '--walk-reflogs', '--format=%gs', 'refs/heads/feat/12-spawn-a-unit', '--'])
  return { tip: await readRevision(world, 'feat/12-spawn-a-unit'), parent: /^branch: Created from (\S+)$/.exec(reflog?.split('\n').at(-1) ?? '')?.[1] }
}

test('spawn is refused outside a coordinator session and outside herdr', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: {} }, { session: noFlow })
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('only a coordinator'), isError: true })
  expect(herdrRuns(world, '')).toEqual([])
})

test('spawn outside a unit host names the unit host', async ($, on) => {
  createSpawnWorld(on, [], { 12: {} }, { herdrEnv: {} })
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('runs in no unit host'), isError: true })
})

// contract: spawn starts nothing for a ready-for-agent issue the user has not delegated to this coordinator, whether it delegates nothing or other issues
test('spawn refuses an issue outside the coordinator\'s delegation scope and starts nothing', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: {}, 13: {} }, { parents: {} })
  await world.ready
  world.files.delete(scopeFile('sid'))
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('this coordinator delegates nothing; starting its unit is the user\'s'), isError: true })
  world.files.set(scopeFile('sid'), buildScope('sid', [13]))
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('#12 is not in this coordinator\'s scope (#13); starting its unit is the user\'s: /flow delegate 12'), isError: true })
  expect(herdrRuns(world, '')).toEqual([])
  expect(world.files.has(`${records}/spawn/12.json`)).toBe(false)
})

test('a fresh issue gets its branch from the default branch, a labelled worktree, a started session and an acknowledged assign, never a typed prompt', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: { title: 'feat(mod): Spawn a unit!' } })
  const outcome = await callModTool($, 'spawn', { number: 12 })
  expect(outcome).toEqual({ text: expect.stringContaining('started'), isError: false })
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('m0')
  expect(listStrayRecords(world)).toEqual([])
  expect(herdrRuns(world, 'worktree create')[0]).toContain('--branch feat/12-spawn-a-unit')
  expect(herdrRuns(world, 'worktree create')[0]).toContain('--label wa-spawn:12')
  expect(flagValue(unitArgvs(world)[0], '--session-id')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  expect(flagValue(unitArgvs(world)[0], '--permission-mode')).toBe('default')
  expect(outcome.text).toMatch(/its start assignment \(message [\w-]+\) acknowledged/)
  expect(readBox(world, mailBox(12), 'cur')).toEqual([expect.objectContaining({ kind: 'assign', body: expect.stringMatching(/^Work on issue #12 on branch feat\/12-spawn-a-unit/) })])
  expect(readBox(world, mailBox(12), 'new')).toEqual([])
  expect([...herdrRuns(world, 'agent prompt'), ...herdrRuns(world, 'agent send-keys'), ...herdrRuns(world, 'pane send')]).toEqual([])
})

test('the coordinator\'s instructions end the start prompt verbatim under their heading, and only text is taken', async ($, on) => {
  const agent = createAgent()
  createSpawnWorld(on, [], { 12: {} }, {}, repository(), agent)
  expect(await callModTool($, 'spawn', { number: 12, instructions: 42 })).toEqual({ text: expect.stringContaining('instructions must be text'), isError: true })
  expect((await callModTool($, 'spawn', { number: 12, instructions: 'ask before a suite run:\n  verify waits for my go' })).isError).toBe(false)
  expect(agent.received).toEqual([expect.stringMatching(/ worktree\. Your coordinator is session [^\n]+\.\n\nUser's instructions:\nask before a suite run:\n {2}verify waits for my go$/)])
})

test('instructions for a unit already prompted are not sent, and the result says to send them with unit_prompt', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: {} })
  await callModTool($, 'spawn', { number: 12 })
  expect(await callModTool($, 'spawn', { number: 12, instructions: 'no verify' })).toEqual({ text: expect.stringContaining('send them with unit_prompt'), isError: false })
  expect(readBox(world, mailBox(12), 'cur')).toHaveLength(1)
  expect(readBox(world, mailBox(12), 'cur')[0]?.body).not.toContain("User's instructions")
})

// contract: a unit's first spawn keeps the instructions it was given on its spawn record, and a later spawn of the unit already prompted, with other instructions or none, leaves them as they are
test('the spawn record keeps the first spawn\'s instructions, and a later spawn of a prompted unit leaves them', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: {} })
  const kept = await callModTool($, 'spawn', { number: 12, instructions: 'ask before a suite run' })
  expect(kept.text).toContain('its instructions are kept for its successors')
  const first = readSpawnRecord(world, 12).instructions
  await callModTool($, 'spawn', { number: 12, instructions: 'no verify' })
  const other = readSpawnRecord(world, 12).instructions
  await callModTool($, 'spawn', { number: 12 })
  expect({ first, other, none: readSpawnRecord(world, 12).instructions }).toEqual({ first: 'ask before a suite run', other: 'ask before a suite run', none: 'ask before a suite run' })
})

// contract: a later spawn that reuses the unit's waiting start assignment leaves the instructions its spawn record keeps as they are, whatever instructions it is given
test('a spawn reusing the waiting start assignment leaves the kept instructions', async ($, on) => {
  const agent: Agent = { ...createAgent(), isDeaf: true }
  const world = createSpawnWorld(on, [], { 12: {} }, {}, repository(), agent)
  const first = callModTool($, 'spawn', { number: 12, instructions: 'ask before a suite run' })
  await world.clock.advance(121000)
  await first
  const assignId = readSpawnRecord(world, 12).assignId
  const later = callModTool($, 'spawn', { number: 12, instructions: 'no verify' })
  await world.clock.advance(121000)
  expect((await later).text).toContain('the instructions given are neither sent nor kept: send them with unit_prompt')
  expect({ instructions: readSpawnRecord(world, 12).instructions, isSame: readSpawnRecord(world, 12).assignId === assignId })
    .toEqual({ instructions: 'ask before a suite run', isSame: true })
})

// contract: a later spawn given no instructions that reuses the waiting start assignment says nothing of dropped instructions
test('a respawn given no instructions says nothing of dropped instructions', async ($, on) => {
  const agent: Agent = { ...createAgent(), isDeaf: true }
  const world = createSpawnWorld(on, [], { 12: {} }, {}, repository(), agent)
  const first = callModTool($, 'spawn', { number: 12, instructions: 'ask before a suite run' })
  await world.clock.advance(121000)
  await first
  const later = callModTool($, 'spawn', { number: 12 })
  await world.clock.advance(121000)
  expect((await later).text).not.toContain('neither sent nor kept')
})

// contract: a spawn that writes the start assignment again under its recorded id, its mail gone, keeps the instructions that assignment now carries
test('a spawn rewriting the start assignment whose mail is gone keeps the instructions it sends', async ($, on) => {
  const agent: Agent = { ...createAgent(), isDeaf: true }
  const world = createSpawnWorld(on, [], { 12: {} }, {}, repository(), agent)
  const first = callModTool($, 'spawn', { number: 12, instructions: 'ask before a suite run' })
  await world.clock.advance(121000)
  await first
  const box = followEpoch(world, mailBox(12))
  for (const path of [...world.files.keys()]) if (path.startsWith(`${box}/new/`)) world.files.delete(path)
  const later = callModTool($, 'spawn', { number: 12, instructions: 'no verify' })
  await world.clock.advance(121000)
  await later
  expect({ instructions: readSpawnRecord(world, 12).instructions, sent: readBox(world, mailBox(12), 'new').map(mail => mail.body.endsWith('no verify')) })
    .toEqual({ instructions: 'no verify', sent: [true] })
})

test('a title without a Conventional prefix gives an untyped branch, and another issue\'s branch is never taken for it', async ($, on) => {
  const world = createSpawnWorld(on, [], { 2: { title: 'Spawn a unit' } }, {},
    repository({ '/wt/12-spawn-a-unit': { branch: '12-spawn-a-unit' }, '/wt/fix/12-other': { branch: 'fix/12-other' } }))
  expect((await callModTool($, 'spawn', { number: 2 })).isError).toBe(false)
  expect(await readRevision(world, '2-spawn-a-unit')).toBe('m0')
})

for (const labels of [['needs-triage'], ['needs-info'], ['ready-for-human'], []]) {
  test(`an issue labelled ${labels[0] ?? 'with no triage label'} is refused by name and gets no unit`, async ($, on) => {
    const world = createSpawnWorld(on, [], { 12: { labels } })
    expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining(`#12 is ${labels[0] ?? 'not triaged'}`), isError: true })
    expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('')
    expect(herdrRuns(world, 'worktree')).toEqual([])
  })
}

// contract: a held spawn lock is waited on and never broken, however old; once its holder ends, the next spawn takes it
test('a held spawn lock is waited on, never broken, and taken once its holder ends', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: {} })
  await world.ready
  holdSpawnLock(world)
  await world.clock.advance(601000)
  const waiting = callModTool($, 'spawn', { number: 12 })
  await world.clock.advance(31000)
  expect(await waiting).toEqual({ text: expect.stringContaining('another spawn holds the lock'), isError: true })
  releaseSpawnLock(world)
  const taking = callModTool($, 'spawn', { number: 12 })
  await world.clock.advance(1000)
  expect((await taking).text).toContain('started')
})

test('a blocked issue starts from its dependency\'s branch once its dependency\'s unit is finished', async ($, on) => {
  const checkout = repository()
  const world = createSpawnWorld(on, [], { 12: { blockedBy: [{ number: 7, state: 'OPEN' }, { number: 3, state: 'CLOSED' }] } }, {}, checkout)
  await seedFinishedUnit(world, checkout, 'feat/7-parent-work', 7)
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('p1')
})

test('a blocked issue whose dependency\'s unit has no commit of its own waits for it, however far its steps went', async ($, on) => {
  const checkout = repository()
  const world = createSpawnWorld(on, [], { 12: { blockedBy: [{ number: 8, state: 'OPEN' }] } }, {}, checkout)
  await seedFinishedUnit(world, checkout, '8-idle-parent', 8)
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('#12 waits: #8\'s unit is working'), isError: true })
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('')
})

for (const [name, blockedBy, parent, base] of [
  ['a child is cut from its dependency\'s branch, which its reflog names as its parent', [{ number: 7, state: 'OPEN' }], 'feat/7-parent-work', 'p1'],
  ['a unit with no dependency is cut from the default branch, which its reflog names as its parent', [], 'main', 'm0'],
] as const) {
  // contract: spawn cuts a unit's branch at the tip of its finished dependency's branch, or of the default branch with no dependency, and the branch's first reflog entry names that branch, where the unit's declaration reads its parent
  test(name, async ($, on) => {
    const checkout = repository()
    const world = createSpawnWorld(on, [], { 12: { blockedBy: [...blockedBy] } }, {}, checkout)
    if (blockedBy.length) await seedFinishedUnit(world, checkout, parent, 7)
    expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
    expect(await readCut(world)).toEqual({ tip: base, parent })
  })
}

for (const [name, refs, base, parent] of [
  ['a child of a dependency its parent was just fast-forwarded to starts from that parent, which its reflog names',
    { 'feat/7-parent-work': 'p1', 'feat/5-collect': 'p1' }, 'p1', 'feat/5-collect'],
  ['a child of a dependency fast-forwarded into its parent starts from that parent\'s tip, which its reflog names',
    { 'feat/7-parent-work': 'p1', 'feat/5-collect': 'c2' }, 'c2', 'feat/5-collect'],
  ['a child of a dependency merged into its parent with a merge commit starts from that parent\'s tip, which its reflog names',
    { 'feat/7-parent-work': 'p1', 'feat/5-collect': 'c4' }, 'c4', 'feat/5-collect'],
  ['a child of a dependency not yet integrated into its parent starts from the dependency\'s branch, which its reflog names',
    { 'feat/7-parent-work': 'p2', 'feat/5-collect': 'c2' }, 'p2', 'feat/7-parent-work'],
] as const) {
  // contract: a child is cut at the tip of the branch its dependency was cut from once that branch holds the dependency, by fast-forward or merge commit, else at the dependency's own, and its first reflog entry names the branch it was cut from
  test(name, async ($, on) => {
    const { graph } = repository()
    const checkout = repository()
    // why: issue 7 was cut from issue 5's collecting branch and worked on; issue 5 took it by fast-forward (c2 follows p1) or by a merge commit after moving on (c3 merges c1 and p1), then moved on past it.
    checkout.graph = { ...graph, commits: { ...graph?.commits, c2: { parents: ['p1'], files: { a: '1', c: '1' } }, p2: { parents: ['p1'], files: { a: '2' } },
      c1: { parents: ['m0'], files: { b: '1' } }, c3: { parents: ['c1', 'p1'], files: { a: '1', b: '1' } }, c4: { parents: ['c3'], files: { a: '1', b: '1', c: '1' } } },
      refs: { ...graph?.refs, ...refs }, created: { 'feat/7-parent-work': 'feat/5-collect' }, moved: ['feat/7-parent-work'] }
    const world = createSpawnWorld(on, [], { 12: { blockedBy: [{ number: 7, state: 'OPEN' }] } }, {}, checkout)
    if (parent === 'feat/7-parent-work') await seedFinishedUnit(world, checkout, parent, 7)
    expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
    expect(await readCut(world)).toEqual({ tip: base, parent })
  })
}

for (const [name, blockedBy, scope] of [
  ['a sub-issue of an issue with a unit branch starts from that branch\'s tip, which its reflog names', [], [12]],
  ['a sub-issue of a delegated issue with a unit branch starts from that branch\'s tip, which its reflog names', [], [5, 12]],
  ['a sub-issue blocked by its own parent starts from the parent\'s tip, since the parent is where it lands, not what it waits for', [{ number: 5, state: 'OPEN' }], [12]],
] as const) {
  // contract: a sub-issue of an issue with a unit branch starts from that branch's tip, whether or not the parent is delegated, its first reflog entry and plan both naming that branch
  test(name, async ($, on) => {
    const { graph } = repository()
    const checkout = repository()
    // why: issue 5's integration branch has moved past main; its own unit is still working.
    checkout.graph = { ...graph, commits: { ...graph?.commits, c2: { parents: ['p1'], files: { a: '1', c: '1' } } }, refs: { ...graph?.refs, 'chore/5-integrate': 'c2' } }
    const world = createSpawnWorld(on, [], { 12: { parent: 5, blockedBy: [...blockedBy] } }, {}, checkout)
    await world.ready
    world.files.set(scopeFile('sid'), buildScope('sid', [...scope]))
    expect((await callModTool($, 'plan')).text).toContain('parent #5 (unit branch chore/5-integrate) · blocked by')
    expect((await callModTool($, 'plan')).text).toContain('can start now from chore/5-integrate')
    expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
    expect(await readCut(world)).toEqual({ tip: 'c2', parent: 'chore/5-integrate' })
  })
}

// why: issue 5's integration branch holds issue 7's work (p1) and issue 8's (q1) through i1; q2 is issue 8's work cut from issue 7's branch, held by i2; c2 holds issue 7's work only. Issues 7 and 8 have finished units unless they are listed as working.
for (const [name, blockedBy, refs, created, moved, working, tip] of [
  ['a sub-issue whose one blocker is integrated into its parent\'s branch starts from that branch\'s tip',
    [7], { 'chore/5-integrate': 'c2' }, { 'feat/7-parent-work': 'chore/5-integrate' }, ['feat/7-parent-work'], [], 'c2'],
  ['a sub-issue whose two blockers are both integrated into its parent\'s branch starts from that branch\'s tip',
    [7, 8], { 'chore/5-integrate': 'i1', '8-idle-parent': 'q1' }, { 'feat/7-parent-work': 'chore/5-integrate', '8-idle-parent': 'chore/5-integrate' },
    ['feat/7-parent-work', '8-idle-parent'], [], 'i1'],
  ['a sub-issue whose blocker was cut from a sibling\'s branch and is held by its parent\'s branch starts from that branch\'s tip',
    [7, 8], { 'chore/5-integrate': 'i2', '8-idle-parent': 'q2' }, { 'feat/7-parent-work': 'chore/5-integrate', '8-idle-parent': 'feat/7-parent-work' },
    ['feat/7-parent-work', '8-idle-parent'], [], 'i2'],
  ['a sub-issue with mixed blockers waits and names only the ones not integrated into its parent\'s branch, each with its reason',
    [7, 8, 9], { 'chore/5-integrate': 'c2', '8-idle-parent': 'q1' }, { 'feat/7-parent-work': 'chore/5-integrate', '8-idle-parent': 'chore/5-integrate' },
    ['feat/7-parent-work', '8-idle-parent'], [8], 'its dependency #8\'s unit is working; its dependency #9 has no unit branch yet'],
  ['a sub-issue whose finished blocker is not yet held by its parent\'s branch waits for it',
    [7, 8], { 'chore/5-integrate': 'c2', '8-idle-parent': 'q1' }, { 'feat/7-parent-work': 'chore/5-integrate', '8-idle-parent': 'chore/5-integrate' },
    ['feat/7-parent-work', '8-idle-parent'], [], 'its dependency #8 is not integrated into chore/5-integrate yet'],
  ['a sub-issue whose blocker\'s branch has not moved since it was cut waits for it, though its parent\'s branch holds its tip',
    [7, 8], { 'chore/5-integrate': 'c2', '8-idle-parent': 'm0' }, { 'feat/7-parent-work': 'chore/5-integrate', '8-idle-parent': 'chore/5-integrate' },
    ['feat/7-parent-work'], [], 'its dependency #8'],
] as const) {
  // contract: a sub-issue whose every blocker its parent's branch holds starts from that branch's tip, its first reflog entry naming that branch, however each blocker was cut; otherwise plan and spawn name only the blockers it still waits for, each with its reason, and no branch is cut
  test(name, async ($, on) => {
    const { graph } = repository()
    const checkout = repository()
    checkout.graph = { ...graph, commits: { ...graph?.commits, c2: { parents: ['p1'], files: { a: '1', c: '1' } }, q1: { parents: ['m0'], files: { b: '1' } },
      i1: { parents: ['p1', 'q1'], files: { a: '1', b: '1' } }, q2: { parents: ['p1'], files: { a: '1', b: '1' } }, i2: { parents: ['q2'], files: { a: '1', b: '1', c: '1' } } },
    refs: { ...graph?.refs, ...refs }, created: { ...created }, moved: [...moved] }
    const world = createSpawnWorld(on, [], { 12: { parent: 5, blockedBy: blockedBy.map(number => ({ number, state: 'OPEN' })) } }, {}, checkout)
    for (const [issue, branch] of [[7, 'feat/7-parent-work'], [8, '8-idle-parent']] as const) {
      if ((blockedBy as readonly number[]).includes(issue) && !(working as readonly number[]).includes(issue)) await seedFinishedUnit(world, checkout, branch, issue)
    }
    world.files.set(scopeFile('sid'), buildScope('sid', [12]))
    const isStart = /^[a-z0-9]+$/.test(tip)
    const plan = (await callModTool($, 'plan')).text
    const spawned = await callModTool($, 'spawn', { number: 12 })
    if (!isStart) {
      expect(spawned).toEqual({ text: expect.stringContaining(`#12 waits: ${tip}`), isError: true })
      expect(spawned.text).not.toContain('#7')
      expect(plan).toContain(`#12 waits: ${tip}`)
      expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('')
      return
    }
    expect(plan).toContain('can start now from chore/5-integrate')
    expect(spawned.isError).toBe(false)
    expect(await readCut(world)).toEqual({ tip, parent: 'chore/5-integrate' })
  })
}

test('an issue with two open blockers and no parent branch still waits, since a child unit has one parent', async ($, on) => {
  const checkout = repository()
  const world = createSpawnWorld(on, [], { 12: { blockedBy: [{ number: 7, state: 'OPEN' }, { number: 8, state: 'OPEN' }] } }, {}, checkout)
  await seedFinishedUnit(world, checkout, 'feat/7-parent-work', 7)
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('#12 waits: it is blocked by #7, #8, and a child unit has one parent'), isError: true })
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('')
})

test('a blocked issue whose dependency\'s unit is still working says what it waits for and starts nothing', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: { blockedBy: [{ number: 7, state: 'OPEN' }] } })
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('#12 waits: #7\'s unit is working'), isError: true })
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('')
  expect(herdrRuns(world, 'worktree')).toEqual([])
})

test('a blocked issue whose dependency has no branch says what it waits for and starts nothing', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: { blockedBy: [{ number: 9, state: 'OPEN' }] } })
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('#9'), isError: true })
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('')
  expect(herdrRuns(world, 'worktree')).toEqual([])
})

test('spawn again reuses the live session and starts nothing', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: {} })
  await callModTool($, 'spawn', { number: 12 })
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('already runs'), isError: false })
  expect(herdrRuns(world, 'worktree')).toHaveLength(1)
  expect(herdrRuns(world, 'agent start')).toHaveLength(1)
  expect(readBox(world, mailBox(12), 'cur')).toHaveLength(1)
})

test('spawn of a unit whose close waits for its turn to end cancels that close, keeping the rest of its record', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: {} })
  await callModTool($, 'spawn', { number: 12 })
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...readSpawnRecord(world, 12), isClosing: true }))
  expect((await callModTool($, 'spawn', { number: 12 })).text).toContain('already runs')
  await readPromptContext($)
  expect(herdrRuns(world, 'workspace close')).toEqual([])
})

test('a unit that does not acknowledge its assign within 120 s of its session\'s start makes spawn fail loudly, and a later spawn waits for that same message', async ($, on) => {
  const agent: Agent = { ...createAgent(), isDeaf: true }
  const world = createSpawnWorld(on, [], { 12: {} }, {}, repository(), agent)
  const spawning = callModTool($, 'spawn', { number: 12 })
  await world.clock.advance(119000)
  expect(readBox(world, mailBox(12), 'new')).toHaveLength(1)
  await world.clock.advance(2000)
  expect(await spawning).toEqual({ text: expect.stringMatching(/spawn stopped: #12 did not acknowledge its start assignment \(message [\w-]+\) within 120 s of its session's start: its session took no mail/), isError: true })
  expect(herdrRuns(world, 'workspace close')).toEqual([])
  // why: the unit's mod takes the message late, at its next prompt.
  agent.isDeaf = false
  takeMail(agent, 12)
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringMatching(/its start assignment \(message [\w-]+\) was acknowledged now/), isError: false })
  expect(readBox(world, mailBox(12), 'cur')).toHaveLength(1)
  expect(herdrRuns(world, 'agent start')).toHaveLength(1)
})

// contract: spawn's own start and resume messages wait in the mailbox before the host's start, on every host start, and the session takes them
test('a fresh start, an escalation restart and a resume each find their message waiting at the host\'s start, and take it', async ($, on) => {
  const { world, agent, workspaces } = await spawnCheap($, on)
  expect((await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).isError).toBe(false)
  Object.assign(agent, { isWorking: false, isLive: false })
  workspaces.length = 0
  expect((await callModTool($, 'spawn', { number: 12 })).text).toContain('resumed')
  expect(herdrRuns(world, 'agent start')).toHaveLength(3)
  expect(agent.unreadAtStart).toEqual([1, 1, 1])
  expect(agent.received).toEqual([expect.stringMatching(/^Work on issue #12 /), expect.stringMatching(/^This session was resumed\. /), expect.stringMatching(/^This session was resumed\. /)])
})

// contract: a start that fails before the host opened any workspace records no start and waits for no ack; its assign waits under the id its record keeps
test('a start that fails before any workspace exists records no start, waits for no ack, says so, and keeps its assign waiting under the recorded id', async ($, on) => {
  const workspaces: HerdrWorkspace[] = []
  const server = serveUnit(workspaces)
  const world = createSpawnWorld(on, workspaces, { 12: {} }, { herdrReply: args => args[0] === 'worktree'
    ? { exitCode: 1, stdout: JSON.stringify({ error: { code: 'git_failed', message: 'cannot create the worktree' } }) } : server(args) })
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('no workspace is listed for it now'), isError: true })
  const plan = (await callModTool($, 'plan')).text
  expect(plan).toContain('#12 ')
  expect(plan).not.toContain('default model')
  expect(readBox(world, mailBox(12), 'new')).toEqual([expect.objectContaining({ kind: 'assign', id: readSpawnRecord(world, 12).assignId })])
  expect(readSpawnRecord(world, 12).isStarted).toBeFalsy()
  expect(herdrRuns(world, 'agent start')).toEqual([])
})

// contract: a session that acks its assign is the unit even when herdr's start wait timed out
test('a start that outlasts the host\'s wait, whose session acks its assign, ends as a delegated unit that unit_read and the idle wait reach', async ($, on) => {
  const agent: Agent = { ...createAgent(), isSlow: true }
  const checkout = repository()
  const world = createSpawnWorld(on, [], { 12: {} }, {}, checkout, agent)
  expect(await spawnPastHostWait($, world, { model: 'haiku', effort: 'low', reason: 'a typo fix' })).toEqual({ text: expect.stringContaining('started'), isError: false })
  expect(herdrRuns(world, 'agent rename')).toEqual(['herdr agent rename w10:p1 issue-12'])
  expect(await callModTool($, 'unit_read', { number: 12 })).toEqual({ text: 'unit output', isError: false })
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('already runs'), isError: false })
  agent.isSlow = false
  agent.isWorking = false
  expect((await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).text).not.toContain('once it is idle')
  expect(herdrRuns(world, 'workspace close')).toHaveLength(1)
  // why: the unit's own session starts in the new worktree, on the spawned branch, and declares the issue there, so the checkout moves and the declaration is seeded.
  checkout.branch = 'feat/12-spawn-a-unit'
  checkout.worktrees = { ...checkout.worktrees, '/repo': { branch: checkout.branch } }
  await seedUnit(world, startedSession(world), { branch: checkout.branch, issues: [12] })
  become(world, startedSession(world))
  expect(await readPromptContext($)).toContain('This unit is delegated')
})

// contract: a start that never brings a session up and gets no ack closes its workspace, and spawn says so
test('no ack by the deadline and no live session: spawn closes the workspace and says so', async ($, on) => {
  const workspaces: HerdrWorkspace[] = []
  const world = createSpawnWorld(on, workspaces, { 12: {} }, {}, repository(), { ...createAgent(), isAbsent: true })
  expect(await spawnPastHostWait($, world)).toEqual({ text: expect.stringContaining('workspace was closed'), isError: true })
  expect(herdrRuns(world, 'workspace close')).toHaveLength(1)
  expect(workspaces).toEqual([])
})

// contract: a second spawn takes over the session an earlier spawn started for the issue, matched by its record
test('a second spawn adopts the session an earlier spawn started for the same issue and never refuses it as declared by that session', async ($, on) => {
  const agent: Agent = { ...createAgent(), isSlow: true }
  const world = createSpawnWorld(on, [], { 12: {} }, {}, repository(), agent)
  await spawnPastHostWait($, world)
  const session = startedSession(world)
  // why: an earlier spawn wrote the session id but never isStarted, and that session has declared the issue.
  const { isStarted, ...unstarted } = readSpawnRecord(world, 12)
  world.files.set(`${records}/spawn/12.json`, JSON.stringify(unstarted))
  await seedUnit(world, session, { branch: 'feat/12-spawn-a-unit', issues: [12] }, {})
  seedHostRecord(world, session, JSON.stringify(coordinatorHost))
  const again = await callModTool($, 'spawn', { number: 12 })
  expect(again.text).not.toContain('declared by')
  expect(again).toEqual({ text: expect.stringContaining('already runs'), isError: false })
  expect(herdrRuns(world, 'agent start')).toHaveLength(1)
})

// contract: a respawn resumes a session whose transcript exists, whatever the record says about its start
test('a respawn whose transcript exists and whose record lacks isStarted resumes the session', async ($, on) => {
  const workspaces: HerdrWorkspace[] = []
  const checkout = repository()
  const world = createSpawnWorld(on, workspaces, { 12: {} }, { herdrEnv: { ...inside, CLAUDE_CONFIG_DIR: '/claude' } }, checkout)
  await callModTool($, 'spawn', { number: 12 })
  const session = startedSession(world)
  const { isStarted, ...unstarted } = readSpawnRecord(world, 12)
  world.files.set(`${records}/spawn/12.json`, JSON.stringify(unstarted))
  world.files.set(`/claude/projects/-wt-feat-12-spawn-a-unit/${session}.jsonl`, '{}\n')
  workspaces.length = 0
  checkout.worktrees = { ...checkout.worktrees, '/wt/feat/12-spawn-a-unit': { branch: 'feat/12-spawn-a-unit' } }
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(herdrRuns(world, 'agent start').at(-1)).toContain(`--resume ${session}`)
})

// contract: the ack wait starts once the host's start returns and lasts longer than the host's own wait
test('the ack deadline counts from the host\'s start return and outlasts the host\'s wait', async ($, on) => {
  const agent: Agent = { ...createAgent(), isSlow: true, isDeaf: true }
  const world = createSpawnWorld(on, [], { 12: {} }, {}, repository(), agent)
  await world.ready
  const outcome: { value?: { text: string; isError: boolean } } = {}
  const spawning = callModTool($, 'spawn', { number: 12 }).then(value => Object.assign(outcome, { value }))
  await world.clock.advance(hostWaitMs + hostWaitMs + 1000)
  expect(outcome.value).toBeUndefined()
  // why: the unit's mod takes its mail late, at its first prompt.
  agent.isDeaf = false
  takeMail(agent, 12)
  await world.clock.advance(2000)
  await spawning
  expect(outcome.value).toEqual({ text: expect.stringMatching(/started .*its start assignment \(message [\w-]+\) acknowledged/), isError: false })
})

test('spawn of a live unit whose assign was never sent sends it, and waits for the unit to take it', async ($, on) => {
  const agent = createAgent()
  const world = createSpawnWorld(on, [{ id: 'w5', label: 'wa-spawn:12', path: '/wt/12-spawn-a-unit', agent: runAs(agent, 12) }], { 12: {} }, {},
    repository({ '/wt/12-spawn-a-unit': { branch: '12-spawn-a-unit' } }), agent)
  await world.ready
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ mailEpoch: testEpoch(12), isStarted: true, mode: 'default', model: 'default', sessionId: await deriveSessionId(common, 12), isPrompted: false, path: '/wt/12-spawn-a-unit' }))
  makeUnitBoxes(world, 12)
  const spawning = callModTool($, 'spawn', { number: 12 })
  await world.clock.advance(1000)
  expect(readBox(world, mailBox(12), 'new')).toEqual([expect.objectContaining({ kind: 'assign' })])
  // why: the live session's nudge prompt delivers it.
  takeMail(agent, 12)
  await world.clock.advance(1000)
  expect(await spawning).toEqual({ text: expect.stringMatching(/its start assignment \(message [\w-]+\) was acknowledged now/), isError: false })
  expect(herdrRuns(world, 'agent start')).toEqual([])
  expect((await callModTool($, 'spawn', { number: 12 })).text).toMatch(/already runs .* in \/wt\/12-spawn-a-unit; its session is live, so no message was sent\.$/)
  expect(readBox(world, mailBox(12), 'cur')).toHaveLength(1)
})

test('an assign longer than a message carries starts no session, and a spawn that cut the branch first stops naming it, never refused', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: {} })
  const outcome = await callModTool($, 'spawn', { number: 12, instructions: 'x'.repeat(9000) })
  expect(outcome).toEqual({ text: expect.stringContaining('over the 8000 a message carries'), isError: true })
  expect(outcome.text).toContain('stopped')
  expect(outcome.text).not.toContain('refused')
  expect(outcome.text).toContain(`before that, this spawn ${createdCut}; check it with ${reflogCheck}`)
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('m0')
  expect(herdrRuns(world, 'agent start')).toEqual([])
})

test('a failing herdr call reports herdr\'s own error', async ($, on) => {
  createSpawnWorld(on, [], { 12: {} }, { herdrResult: { exitCode: 2, stderr: 'agent_not_found' } })
  expect(await callModTool($, 'unit_read', { number: 12 })).toEqual({ text: expect.stringContaining('exit 2: agent_not_found'), isError: true })
})
