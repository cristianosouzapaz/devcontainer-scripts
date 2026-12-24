import { expect } from 'claude-code/testing'
import { seedUnit } from '../support/parallel-worktrees'
import { noFlow } from '../support/builders'
import { awaitSpawnWaiter, callModTool, coreTickNone, holdSpawnLock, readRevision, releaseSpawnLock, runFlowCommand } from '../support/helpers'
import type { HerdrWorkspace } from '../support/herdr'
import { test } from '../support/kit'
import { noteCoreTick } from '../../.claude-plugin/types/working-agreement/hooks/core/noun'
import { tickMs } from '../../hooks/core/timing'
import { rebindIssues } from '../../hooks/core/rebind'
import { readDeclaringSession } from '../../hooks/core/unit-session'
import { escalateIdleUnits } from '../../hooks/core/escalation'
import { common, buildScope, buildStat, coordinatorHost, createTestPort, declarationFile, markSpawned, records, root, scopeFile, testEpoch, makeUnitBoxes, seedHostRecord } from '../support/world'
import { deriveSessionId } from '../../hooks/core/spawn-record'
import type { Options, World } from '../support/world'
import { createEmptyUnit } from '../../hooks/domain/records'
import type { SessionRecord } from '../../hooks/domain/records'
import { spawnLockFile, namedAgent, serveUnit, repository, createSpawnWorld, herdrRuns, unitArgvs, flagValue, spawnCheap, readSpawnRecord } from '../support/spawn'

/**
 * Declares issue 7 on its branch and builds the session `unit7` that holds its entry, the single member of its succession, with no spawn record.
 * @param world - The world.
 * @returns The session's record, for a test to mirror with a handoff of its own.
 */
async function declareUnit7(world: World): Promise<SessionRecord> {
  const identity = { branch: 'feat/7-parent-work', issues: [7] }
  world.files.set(await declarationFile(identity), JSON.stringify({ v: 1, identity, flow: 'fix' }))
  return { ...world.sessions.get('sid')!, sessionId: 'unit7', unit: identity, units: [{ ...createEmptyUnit(), identity }] }
}

test('plan lists each delegated issue with its blockers\' unit states, the issues spawn would start now first with their base', async ($, on) => {
  const world = createSpawnWorld(on, [], { 7: {}, 12: { blockedBy: [{ number: 7, state: 'OPEN' }] }, 13: { blockedBy: [{ number: 9, state: 'OPEN' }] }, 14: { labels: ['needs-triage'] } })
  await world.ready
  world.files.set(scopeFile('sid'), buildScope('sid', [14, 13, 12, 7]))
  const plan = await callModTool($, 'plan')
  expect(plan.isError).toBe(false)
  expect(plan.text.split('\n')).toEqual([
    coreTickNone,
    '#7 feat(mod): spawn a unit · unit working · blocked by none · has its unit, its workspace closed: spawn resumes it (0/4 units running; spawn rechecks under its lock)',
    '#12 feat(mod): spawn a unit · unit none · blocked by #7 (working) · #12 waits: #7\'s unit is working',
    '#13 feat(mod): spawn a unit · unit none · blocked by #9 (none) · #13 waits: its dependency #9 has no unit branch yet',
    expect.stringMatching(/^#14 feat\(mod\): spawn a unit · unit none · blocked by none · #14 is needs-triage, and only a ready-for-agent issue gets a unit/),
  ])
  expect((await callModTool($, 'plan')).text).toBe(plan.text)
  // why: plan reads the host to count the cap, and changes nothing there.
  expect(herdrRuns(world, '').filter(run => !/^herdr (workspace|pane) list\b/.test(run))).toEqual([])
})

test('plan bases a child of an integrated blocker on the branch that integrated it, as spawn does', async ($, on) => {
  const { graph } = repository()
  const checkout = repository()
  checkout.graph = { ...graph, commits: { ...graph?.commits, c2: { parents: ['p1'], files: { a: '1', c: '1' } } },
    refs: { ...graph?.refs, 'feat/5-collect': 'c2' }, created: { 'feat/7-parent-work': 'feat/5-collect' }, moved: ['feat/7-parent-work'] }
  const world = createSpawnWorld(on, [], { 12: { blockedBy: [{ number: 7, state: 'OPEN' }] } }, {}, checkout)
  await world.ready
  world.files.set(scopeFile('sid'), buildScope('sid', [12]))
  expect((await callModTool($, 'plan')).text).toBe(`${coreTickNone}\n#12 feat(mod): spawn a unit · unit none · blocked by #7 (integrated) · can start now from feat/5-collect (0/4 units running; spawn rechecks under its lock)`)
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('c2')
})

// contract: another session's mirror whose cached issue info no longer validates is still read with its units: plan answers with that unit's state, never calling the mirror unreadable
test('plan answers past a mirror whose cached sub-issue rows are invalid, with the unit that mirror holds', async ($, on) => {
  const checkout = repository()
  checkout.graph = { ...checkout.graph!, refs: { ...checkout.graph!.refs, 'feat/12-spawn-a-unit': 'm0' } }
  const world = createSpawnWorld(on, [], { 12: {} }, {}, checkout)
  await world.ready
  world.files.set(scopeFile('sid'), buildScope('sid', [12]))
  const identity = { branch: 'feat/12-spawn-a-unit', issues: [12] }
  world.files.set(await declarationFile(identity), JSON.stringify({ v: 1, identity, flow: 'fix' }))
  const stale = { title: 'feat', labels: [], subIssues: [{ state: 'open', labels: ['ready-for-agent'] }] }
  world.files.set(`${records}/s/installed.json`, JSON.stringify({ ...world.sessions.get('sid')!, sessionId: 'installed', role: undefined, unit: identity,
    units: [{ identity, skills: [], verifyRuns: [], runs: [] }], info: { 12: stale } }))
  const plan = await callModTool($, 'plan')
  expect(plan).toEqual({ text: expect.stringMatching(/^#12 feat\(mod\): spawn a unit · unit working · /m), isError: false })
  expect(plan.text).not.toContain('unreadable')
})

// contract: when whether a finished dependency's branch is in the branch it was cut from is unreadable, plan and spawn hold the dependent and name that read
test('plan and spawn hold a child of a finished blocker whose collector read is unreadable, naming the read', async ($, on) => {
  const { graph } = repository()
  const checkout = repository()
  checkout.graph = { ...graph, commits: { ...graph?.commits, c2: { parents: ['p1'], files: { a: '1', c: '1' } } },
    refs: { ...graph?.refs, 'feat/5-collect': 'c2' }, created: { 'feat/7-parent-work': 'feat/5-collect' }, moved: ['feat/7-parent-work'] }
  const failRun: Options['failRun'] = argv => argv.includes('--is-ancestor') && argv.includes('refs/heads/feat/7-parent-work') && argv.includes('refs/heads/feat/5-collect')
    ? { exitCode: 128, stderr: 'fatal: bad object refs/heads/feat/5-collect' } : undefined
  const world = createSpawnWorld(on, [], { 12: { blockedBy: [{ number: 7, state: 'OPEN' }] } }, { failRun }, checkout)
  await world.ready
  world.files.set(scopeFile('sid'), buildScope('sid', [12]))
  const reason = 'whether refs/heads/feat/7-parent-work is in refs/heads/feat/5-collect\'s history is unreadable: fatal: bad object refs/heads/feat/5-collect'
  const plan = (await callModTool($, 'plan')).text
  expect(plan).toContain(`#12 waits: ${reason}`)
  expect(plan).not.toContain('can start now')
  const spawned = await callModTool($, 'spawn', { number: 12 })
  expect(spawned.text).toContain(reason)
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('')
})

// contract: when a finished dependency's reflog cannot be read, plan and spawn hold the dependent and name that read, never starting it from the dependency's own branch
test("plan and spawn hold a child of a finished blocker whose branch's reflog exits 128, naming the read", async ($, on) => {
  const { graph } = repository()
  const checkout = repository()
  checkout.graph = { ...graph, commits: { ...graph?.commits, c2: { parents: ['p1'], files: { a: '1', c: '1' } } },
    refs: { ...graph?.refs, 'feat/5-collect': 'c2' }, created: { 'feat/7-parent-work': 'feat/5-collect' }, moved: ['feat/7-parent-work'] }
  const failRun: Options['failRun'] = argv => argv.slice(2).join(' ') === 'log --walk-reflogs --format=%gs refs/heads/feat/7-parent-work --'
    ? { exitCode: 128, stderr: 'fatal: lock held' } : undefined
  const world = createSpawnWorld(on, [], { 12: { blockedBy: [{ number: 7, state: 'OPEN' }] } }, { failRun }, checkout)
  await world.ready
  world.files.set(scopeFile('sid'), buildScope('sid', [12]))
  const reason = 'the reflog of feat/7-parent-work is unreadable: fatal: lock held; check git reflog refs/heads/feat/7-parent-work'
  const plan = (await callModTool($, 'plan')).text
  expect(plan).toContain(`#12 waits: ${reason}`)
  expect(plan).not.toContain('can start now')
  const spawned = await callModTool($, 'spawn', { number: 12 })
  expect(spawned.text).toContain(reason)
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('')
})

test('an issue another running session has declared gets no unit from spawn, and plan names that session, until that session is gone', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: {} })
  await world.ready
  world.files.set(scopeFile('sid'), buildScope('sid', [12]))
  // why: a declaration on the default branch holds nothing, and a branch with no ref releases its own hold, so only the running session keeps the issue.
  await seedUnit(world, 'manual', { branch: 'manual-work', issues: [12] }, {})
  seedHostRecord(world, 'manual', JSON.stringify(coordinatorHost))
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('declared by session manual'), isError: true })
  expect((await callModTool($, 'plan')).text).toContain('declared by session manual')
  expect(herdrRuns(world, 'worktree create')).toEqual([])
  seedHostRecord(world, 'manual', JSON.stringify({ ...coordinatorHost, pid: 404 }))
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
})

// contract: a sub-issue under a delegated, branchless integration issue is held: spawn starts nothing and plan names the integration issue as the reason
test('a sub-issue whose delegated integration issue has no unit is held, never cut from the default branch, and plan names it', async ($, on) => {
  const world = createSpawnWorld(on, [], { 5: { labels: ['ready-for-human', 'roadmap'] }, 12: { parent: 5 } })
  await world.ready
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('held: integration issue #5 has no unit branch'), isError: true })
  expect(herdrRuns(world, 'worktree')).toEqual([])
  expect((await callModTool($, 'plan')).text).toContain('#12 feat(mod): spawn a unit · unit none · parent #5 (no unit branch)')
})

test('spawn records the base it cut a unit from, and its result and plan name it, the default branch included', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: {} })
  await world.ready
  expect((await callModTool($, 'spawn', { number: 12 })).text).toContain(' cut from main')
  expect((await callModTool($, 'plan')).text.split('\n').slice(1).join('\n')).toMatch(/^#12 feat\(mod\): spawn a unit · unit \w+ · the account's default model, no effort override · cut from main · /)
})

test('spawn and plan name the dependency branch a blocked unit was cut from', async ($, on) => {
  const { graph } = repository()
  const checkout = repository()
  checkout.graph = { ...graph, commits: { ...graph?.commits, c2: { parents: ['p1'], files: { a: '1', c: '1' } } },
    refs: { ...graph?.refs, 'feat/5-collect': 'c2' }, created: { 'feat/7-parent-work': 'feat/5-collect' }, moved: ['feat/7-parent-work'] }
  const world = createSpawnWorld(on, [], { 12: { blockedBy: [{ number: 7, state: 'OPEN' }] } }, {}, checkout)
  await world.ready
  expect((await callModTool($, 'spawn', { number: 12 })).text).toContain(' cut from feat/5-collect')
  expect((await callModTool($, 'plan')).text).toContain(' · cut from feat/5-collect · ')
})

test('a unit whose branch spawn did not cut reads base not recorded in plan, with the reflog check, never today\'s default branch', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: { title: 'spawn a unit' } }, {}, repository({ '/wt/12': { branch: '12-spawn-a-unit' } }))
  await world.ready
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ mailEpoch: testEpoch(12), isStarted: true, mode: 'default', model: 'default', sessionId: await deriveSessionId(common, 12), isPrompted: true }))
  makeUnitBoxes(world, 12)
  const plan = (await callModTool($, 'plan')).text
  expect(plan).toContain(' · base not recorded: check with `git reflog show 12-spawn-a-unit | tail -1` (the entry may have expired) · ')
  expect(plan).not.toContain('cut from')
})

test('a spawn record that cannot be read gives base unknown in plan, with the reflog check, never base not recorded', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: {} }, { failRead: path => path.endsWith('/spawn/12.json') }, repository({ '/wt/12': { branch: '12-spawn-a-unit' } }))
  await world.ready
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ mailEpoch: testEpoch(12), isStarted: true, mode: 'default', model: 'default', sessionId: await deriveSessionId(common, 12), isPrompted: true, base: 'main' }))
  makeUnitBoxes(world, 12)
  const plan = (await callModTool($, 'plan')).text
  // why: the unreadable record leaves the unit branch unresolved too, so the check names no branch and the reason follows it.
  expect(plan).toMatch(/ · base unknown \(the spawn record \S+\/spawn\/12\.json is unreadable: the read failed \(.+\); check \S+\): check with `git reflog show <unit branch> \| tail -1` \(the entry may have expired\) \(the spawn record \S+\/spawn\/12\.json is unreadable/)
  expect(plan).not.toContain('base not recorded')
  expect(plan).not.toContain('cut from')
})

// contract: an issue whose unit branch cannot be resolved has its own line naming the failed read, and plan still tells every other issue's line
test('one issue\'s unresolvable unit branch is told on its own line while the rest of the plan is told', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: {}, 13: {} }, { failRead: path => path.endsWith('/spawn/12.json') }, repository({ '/wt/12': { branch: '12-spawn-a-unit' } }))
  await world.ready
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ mailEpoch: testEpoch(12), isStarted: true, mode: 'default', model: 'default', sessionId: await deriveSessionId(common, 12), isPrompted: true, base: 'main' }))
  makeUnitBoxes(world, 12)
  const plan = await callModTool($, 'plan')
  expect(plan.isError).toBe(false)
  const lines = plan.text.split('\n')
  expect(lines.find(line => line.startsWith('#12 '))).toMatch(/the spawn record \S+\/spawn\/12\.json is unreadable/)
  expect(lines.find(line => line.startsWith('#13 '))).toMatch(/ · unit none · /)
})

test('the recorded base is in the spawn record on disk and survives an escalation rewrite of it', async ($, on) => {
  const { world } = await spawnCheap($, on)
  expect(JSON.parse(world.files.get(`${records}/spawn/12.json`) ?? '{}')).toMatchObject({ base: 'main' })
  expect((await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).isError).toBe(false)
  expect(JSON.parse(world.files.get(`${records}/spawn/12.json`) ?? '{}')).toMatchObject({ base: 'main' })
  expect((await callModTool($, 'plan')).text).toContain(' · cut from main · ')
})

test('spawn on a branch that already exists records no base and says base not recorded with the reflog check', async ($, on) => {
  const world = createSpawnWorld(on, [], { 7: {} })
  await world.ready
  expect((await callModTool($, 'spawn', { number: 7 })).text).toContain('on feat/7-parent-work, base not recorded: check with `git reflog show feat/7-parent-work | tail -1` (the entry may have expired)')
  expect(JSON.parse(world.files.get(`${records}/spawn/7.json`) ?? '{}')).not.toHaveProperty('base')
})

test('a cut that loses to another spawn, whose branch spawn then finds, records no base', async ($, on) => {
  const checkout = repository()
  const lose: Options['failRun'] = argv => {
    if (!argv.includes('update-ref') || !argv.includes('refs/heads/feat/12-spawn-a-unit')) return undefined
    // why: another spawn created the branch between this spawn's look and its create-only write.
    checkout.graph = { ...checkout.graph ?? { commits: {}, refs: {} }, refs: { ...checkout.graph?.refs, 'feat/12-spawn-a-unit': 'p1' } }
    return { exitCode: 1, stderr: 'fatal: reference already exists' }
  }
  const world = createSpawnWorld(on, [], { 12: {} }, { failRun: lose }, checkout)
  await world.ready
  const outcome = await callModTool($, 'spawn', { number: 12 })
  expect(outcome).toEqual({ text: expect.stringContaining('on feat/12-spawn-a-unit, base not recorded'), isError: false })
  expect(JSON.parse(world.files.get(`${records}/spawn/12.json`) ?? '{}')).not.toHaveProperty('base')
})

test('a base the spawn record cannot take after the cut stops spawn, naming the branch it created and the check, never refused', async ($, on) => {
  // why: spawn writes its record through the spawn lock's fenced rename, which its holder answers as failed.
  const world = createSpawnWorld(on, [], { 12: {} }, { renameFails: target => target.endsWith('/spawn/12.json') })
  await world.ready
  const outcome = await callModTool($, 'spawn', { number: 12 })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('stopped')
  expect(outcome.text).not.toContain('refused')
  expect(outcome.text).toContain('feat/12-spawn-a-unit was created from main, but its spawn record could not take that base')
  expect(outcome.text).toContain('`git reflog show feat/12-spawn-a-unit | tail -1`')
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('m0')
  expect(herdrRuns(world, 'agent start')).toEqual([])
})

test('plan counts the running units against the cap for an issue spawn would start', async ($, on) => {
  const running = [1, 2, 3].map(issue => ({ id: `w${issue}`, label: `wa-spawn:${issue}`, path: `/wt/${issue}`, agent: namedAgent(issue) }))
  const world = createSpawnWorld(on, running, { 12: {} })
  await world.ready
  for (const issue of [1, 2, 3]) markSpawned(world, [issue], `unit-${issue}`, () => `/wt/${issue}`)
  expect((await callModTool($, 'plan')).text).toBe(`${coreTickNone}\n#12 feat(mod): spawn a unit · unit none · blocked by none · can start now from main (3/4 units running; spawn rechecks under its lock)`)
})

test('at the cap plan says an issue waits for a free slot and lists it after the startable ones, while an open workspace is reused', async ($, on) => {
  const running = [20, 21, 22, 23].map(issue => ({ id: `w${issue}`, label: `wa-spawn:${issue}`, path: `/wt/${issue}`, agent: namedAgent(issue) }))
  const world = createSpawnWorld(on, running, { 3: {}, 7: {}, 21: {} })
  await world.ready
  for (const issue of [20, 21, 22, 23]) markSpawned(world, [issue], `unit-${issue}`, () => `/wt/${issue}`)
  const lines = (await callModTool($, 'plan')).text.split('\n')
  expect(lines).toHaveLength(4)
  expect(lines[0]).toBe(coreTickNone)
  expect(lines[1]).toBe('#21 feat(mod): spawn a unit · unit none · the account\'s default model, no effort override · base not recorded: check with `git reflog show <unit branch> | tail -1` (the entry may have expired) · blocked by none · can start now from main (its agent runs)')
  expect(lines.slice(2)).toEqual([
    '#3 feat(mod): spawn a unit · unit none · blocked by none · waits for a free slot (4/4 units running; spawn rechecks under its lock)',
    '#7 feat(mod): spawn a unit · unit working · blocked by none · has its unit, its workspace closed: waits for a free slot (4/4 units running; spawn rechecks under its lock)',
  ])
})

test('at the cap a unit whose workspace is open is reused by plan and spawn alike, and one whose workspace is closed waits in both', async ($, on) => {
  const running = [7, 21, 22, 23].map(issue => ({ id: `w${issue}`, label: `wa-spawn:${issue}`, path: `/wt/${issue}`, agent: namedAgent(issue) }))
  const world = createSpawnWorld(on, running, { 7: {}, 8: {} }, {}, repository({ '/wt/7': { branch: 'feat/7-parent-work' } }))
  await world.ready
  for (const issue of [21, 22, 23]) markSpawned(world, [issue], `unit-${issue}`, () => `/wt/${issue}`)
  world.files.set(`${records}/spawn/7.json`, JSON.stringify({ mailEpoch: testEpoch(7), isStarted: true, mode: 'default', model: 'default', sessionId: await deriveSessionId(common, 7), isPrompted: true, path: '/wt/7' }))
  makeUnitBoxes(world, 7)
  const plan = (await callModTool($, 'plan')).text
  expect(plan).toMatch(/^#7 .* · has its unit: spawn reuses it \(its agent runs\)$/m)
  expect(plan).toMatch(/^#8 .* · has its unit, its workspace closed: waits for a free slot \(4\/4 units running; spawn rechecks under its lock\)$/m)
  expect(await callModTool($, 'spawn', { number: 7 })).toEqual({ text: expect.stringContaining('already runs'), isError: false })
  expect(await callModTool($, 'spawn', { number: 8 })).toEqual({ text: expect.stringContaining('units already run, the cap is 4'), isError: true })
})

// contract: plan's line for a unit whose succession head shows a failed handoff ends with the first clause naming what failed; a carry still pending or a session with no failed handoff adds nothing
test('plan appends a failed handoff\'s first clause to the unit\'s line', async ($, on) => {
  const world = createSpawnWorld(on, [], { 7: {} })
  await world.ready
  const unitSession = await declareUnit7(world)
  world.files.set(`${records}/s/unit7.json`, JSON.stringify({ ...unitSession, handoff: { state: 'failed', reason: 'turn interrupted' } }))
  expect((await callModTool($, 'plan')).text).toMatch(/^#7 .* · handoff failed: turn interrupted$/m)
  const rebind = 'cleared and carried #7; its spawn record /r/spawn/7.json was not changed (it names session third), so this session is not #7\'s delegated unit; check that file'
  world.files.set(`${records}/s/unit7.json`, JSON.stringify({ ...unitSession, handoff: { state: 'failed', reason: rebind } }))
  expect((await callModTool($, 'plan')).text).toMatch(/^#7 .* · handoff failed: its spawn record \/r\/spawn\/7\.json was not changed \(it names session third\), so this session is not #7's delegated unit$/m)
  world.files.set(`${records}/s/unit7.json`, JSON.stringify({ ...unitSession, handoff: { state: 'failed', reason: 'cleared and carried #7; the rebind has not finished yet' },
    handoffNotice: { kind: 'pending', key: 'k', document: '/tmp/handoff.md', isAutomatic: true } }))
  expect((await callModTool($, 'plan')).text).not.toContain('handoff failed')
  world.files.set(`${records}/s/unit7.json`, JSON.stringify(unitSession))
  expect((await callModTool($, 'plan')).text).not.toContain('handoff failed')
})

// contract: plan's line for a unit whose handoff an API error failed carries the whole reason, which says whether automatic handoff retries
test('plan words a handoff an API error failed whole, retry included', async ($, on) => {
  const world = createSpawnWorld(on, [], { 7: {} })
  await world.ready
  const unitSession = await declareUnit7(world)
  const reason = 'the /handoff turn ended on an API error (rate_limit); automatic handoff retries at the next quiet turn that answers'
  world.files.set(`${records}/s/unit7.json`, JSON.stringify({ ...unitSession,
    handoff: { state: 'failed', reason, apiError: { key: 'k', promptId: 'P', kind: 'rate_limit' } } }))
  const line = (await callModTool($, 'plan')).text.split('\n').find(entry => entry.startsWith('#7 '))
  expect(line?.endsWith(` · handoff failed: ${reason}`)).toBe(true)
})

test('a failed workspace listing leaves whether spawn can reuse a unit unknown in plan, with the herdr check', async ($, on) => {
  const live = [{ id: 'w1', label: 'wa-spawn:1', path: '/wt/1', agent: namedAgent(1) }]
  const server = serveUnit(live)
  const world = createSpawnWorld(on, live, { 7: {} }, { herdrReply: args => args.slice(0, 2).join(' ') === 'workspace list' ? { exitCode: 1, stderr: 'herdr: server not running' } : server(args) })
  await world.ready
  const plan = (await callModTool($, 'plan')).text.split('\n').slice(1).join('\n')
  expect(plan).toMatch(/^#7 feat\(mod\): spawn a unit · unit working · blocked by none · has its unit; whether spawn can reuse it now is unknown: .*server not running.*; check with `herdr workspace list`$/)
  expect(plan).not.toContain('spawn reuses it')
})

test('four running units, one listed malformed, leave the count unknown in plan and refuse spawn alike, never a free slot', async ($, on) => {
  const live = [1, 2, 3].map(issue => ({ id: `w${issue}`, label: `wa-spawn:${issue}`, path: `/wt/${issue}`, agent: namedAgent(issue) }))
  const server = serveUnit(live)
  const listing = (): string => JSON.stringify({ result: { workspaces: [...live.map(each => ({ workspace_id: each.id, label: each.label, worktree: { checkout_path: each.path } })),
    { workspace_id: 'w4', label: 'wa-spawn:4', worktree: {} }] } })
  const world = createSpawnWorld(on, live, { 12: {} }, { herdrReply: args => args.slice(0, 2).join(' ') === 'workspace list' ? listing() : server(args) })
  await world.ready
  const plan = (await callModTool($, 'plan')).text.split('\n').slice(1).join('\n')
  expect(plan).toMatch(/^#12 feat\(mod\): spawn a unit · unit none · blocked by none · would start from main, but running units unknown: .*entry 4 malformed \(wa-spawn:4\).*; check with `herdr workspace list`$/)
  expect(plan).not.toMatch(/\d\/4 units running/)
  const spawned = await callModTool($, 'spawn', { number: 12 })
  expect(spawned).toEqual({ text: expect.stringMatching(/running units unknown: .*entry 4 malformed \(wa-spawn:4\).*; check with `herdr workspace list`/), isError: true })
  expect(spawned.text).not.toContain('stopped')
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('')
})

for (const [name, reply, reason] of [
  ['herdr fails to list the workspaces', (args: string[]) => args.slice(0, 2).join(' ') === 'workspace list' ? { exitCode: 1, stderr: 'herdr: server not running' } : undefined, 'server not running'],
  ['herdr answers the workspace list without a list', (args: string[]) => args.slice(0, 2).join(' ') === 'workspace list' ? '{"result":{}}' : undefined, 'without a workspace list'],
  ['herdr answers a pane list without a list', (args: string[]) => args.slice(0, 2).join(' ') === 'pane list' ? '{"result":{}}' : undefined, 'without a pane list'],
] as const) {
  test(`plan says the running units are unknown when ${name}, never that the issue can start`, async ($, on) => {
    const live = [{ id: 'w1', label: 'wa-spawn:1', path: '/wt/1', agent: namedAgent(1) }]
    const server = serveUnit(live)
    const world = createSpawnWorld(on, live, { 12: {} }, { herdrReply: args => reply(args) ?? server(args) })
    await world.ready
    markSpawned(world, [1], 'unit-1', () => '/wt/1')
    const plan = (await callModTool($, 'plan')).text.split('\n').slice(1).join('\n')
    expect(plan).toMatch(new RegExp(`^#12 feat\\(mod\\): spawn a unit · unit none · blocked by none · would start from main, but running units unknown: .*${reason}.*; check with \`herdr workspace list\`$`))
    expect(plan).not.toContain('can start now')
    expect(plan).not.toMatch(/\d\/4 units running/)
  })
}

// contract: plan's head line words each answer of the core's beat: not run yet for none, then the time of the core's last tick, then the time of a later one
test('plan\'s head line words the core\'s beat: not run yet, then the time of its last tick, then a later one', async ($, on) => {
  const world = createSpawnWorld(on, [], {})
  await world.ready
  world.files.set(scopeFile('sid'), JSON.stringify({ v: 1, sessionId: 'sid', issues: [], coversCreated: true, host: coordinatorHost }))
  const head = async (): Promise<string> => (await callModTool($, 'plan')).text.split('\n')[0] ?? ''
  expect(await head()).toBe(coreTickNone)
  for (const at of ['2026-01-01T00:01:00.000Z', '2026-01-01T00:02:00.000Z']) {
    noteCoreTick(Date.parse(at))
    expect(await head()).toBe(`core tick: last ran ${at}`)
  }
})

test('plan for a coordinator that delegates the issues it creates, with none yet, says so', async ($, on) => {
  const world = createSpawnWorld(on, [], {})
  await world.ready
  world.files.set(scopeFile('sid'), JSON.stringify({ v: 1, sessionId: 'sid', issues: [], coversCreated: true, host: coordinatorHost }))
  expect((await callModTool($, 'plan')).text).toBe(`${coreTickNone}\nThis coordinator delegates the issues it creates; none yet.`)
})

test('plan is refused outside a coordinator session', async ($, on) => {
  createSpawnWorld(on, [], {}, { session: noFlow })
  expect(await callModTool($, 'plan')).toEqual({ text: expect.stringContaining('only a coordinator'), isError: true })
})

test('spawn with a model, an effort and a reason starts the unit on them and records all three for plan and the report', async ($, on) => {
  const { world } = await spawnCheap($, on)
  expect([flagValue(unitArgvs(world)[0], '--model'), flagValue(unitArgvs(world)[0], '--effort')]).toEqual(['haiku', 'low'])
  expect((await callModTool($, 'plan')).text).toContain('model haiku, effort low (a typo fix)')
  expect((await runFlowCommand($, 'report')).text).toContain('model haiku, effort low (a typo fix)')
})

for (const [name, args, refusal] of [
  ['an effort outside low, medium and high', { effort: 'max', reason: 'r' }, 'effort must be one of low, medium, high'],
  ['a model or effort without a reason', { model: 'haiku' }, 'reason must say'],
  ['a model name that reads as an option', { model: '--dangerously-skip-permissions', reason: 'r' }, 'model must be a model name'],
] as const) {
  test(`spawn refuses ${name} and starts nothing`, async ($, on) => {
    const world = createSpawnWorld(on, [], { 12: {} })
    expect(await callModTool($, 'spawn', { number: 12, ...args })).toEqual({ text: expect.stringContaining(refusal), isError: true })
    expect(herdrRuns(world, '')).toEqual([])
  })
}

test('an unknown model makes spawn fail with the CLI\'s own message, before any branch or worktree exists', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: {} }, { claude: () => ({ stdout: JSON.stringify({ is_error: true, result: 'There\'s an issue with the selected model (nope).' }) }) })
  expect(await callModTool($, 'spawn', { number: 12, model: 'nope', reason: 'r' }))
    .toEqual({ text: expect.stringContaining('does not run model nope, so nothing is started: There\'s an issue with the selected model'), isError: true })
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('')
  expect(herdrRuns(world, 'worktree')).toEqual([])
  expect(world.files.has(`${records}/spawn/12.json`)).toBe(false)
})

test('a resumed unit keeps its recorded model and effort, whatever the new call gives', async ($, on) => {
  const { world, workspaces } = await spawnCheap($, on)
  workspaces.length = 0
  const resumed = await callModTool($, 'spawn', { number: 12, effort: 'high', reason: 'other' })
  expect(resumed.text).toContain('its recorded model and effort are kept')
  expect([flagValue(unitArgvs(world)[1], '--model'), flagValue(unitArgvs(world)[1], '--effort')]).toEqual(['haiku', 'low'])
  expect(unitArgvs(world)[1]).toContain('--resume')
})

// contract: an escalation of a unit whose record names the session a handoff continued it in resumes that session and keeps it
test('an escalation of a unit whose handoff rebound its spawn record resumes the recorded session and keeps it', async ($, on) => {
  const { world } = await spawnCheap($, on)
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...readSpawnRecord(world, 12), sessionId: 'handed-off' }))
  expect((await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).isError).toBe(false)
  expect(flagValue(unitArgvs(world)[1], '--resume')).toBe('handed-off')
  expect(readSpawnRecord(world, 12)).toMatchObject({ sessionId: 'handed-off', effort: 'high' })
})

for (const first of ['rebind', 'escalation'] as const) {
  // contract: an escalation and a handoff's rebind serialize on the spawn lock, and whichever runs second keeps the first's changes: the rebound session and the raised level
  test(`an escalation and a handoff's rebind racing on the spawn lock keep each other's changes when the ${first} runs first`, async ($, on) => {
    const { world } = await spawnCheap($, on)
    const before = readSpawnRecord(world, 12)
    const rebind = (): Promise<unknown> => rebindIssues(createTestPort(world), [12], String(before.sessionId), 'handed-off')
    const escalate = (): Promise<unknown> => callModTool($, 'escalate_unit', { number: 12, reason: 'r' })
    holdSpawnLock(world)
    const runs = first === 'rebind' ? [rebind(), escalate()] : [escalate(), rebind()]
    releaseSpawnLock(world)
    await Promise.all(runs)
    expect(readSpawnRecord(world, 12)).toMatchObject({ isStarted: true, isPrompted: true, mode: before.mode, startedAt: before.startedAt, assignId: before.assignId,
      sessionId: 'handed-off', effort: 'high', reason: 'escalated: coordinator request: r' })
  })
}

// contract: an escalation request on a working unit reads and writes the spawn record under the spawn lock, so a rebind that honours the lock never lands between its read and its write and is lost
test('an escalation request keeps a handoff\'s rebind that honours the spawn lock', async ($, on) => {
  const record = `${records}/spawn/12.json`
  const race = { reads: 0, isArmed: false, isWritten: false }
  // why: a writer that honours the spawn lock stands in for the rebind; it writes during the request's second record read only while no one holds the lock.
  const { world, agent } = await spawnCheap($, on, undefined, { failRead: path => {
    if (!race.isArmed || path !== record || ++race.reads !== 2) return false
    const isHeld = world.hostLocks.queues.get(`${records}/locks/spawn`)?.some(ticket => ticket.isLocked) ?? false
    if (!isHeld) {
      world.files.set(record, JSON.stringify({ ...readSpawnRecord(world, 12), sessionId: 'handed-off' }))
      race.isWritten = true
    }
    return false
  } })
  agent.isWorking = true
  const before = readSpawnRecord(world, 12)
  race.isArmed = true
  expect((await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).isError).toBe(false)
  race.isArmed = false
  // why: a rebind that found the lock held runs once the request released it.
  if (!race.isWritten) await rebindIssues(createTestPort(world), [12], String(before.sessionId), 'handed-off')
  expect(readSpawnRecord(world, 12)).toMatchObject({ isStarted: true, mode: before.mode, startedAt: before.startedAt, sessionId: 'handed-off', escalation: 'r' })
})

for (const [name, isAnswered, expected] of [
  ['answered as failed', true, '#12\'s unit works, and its escalation request was not recorded: rename failed; nothing was changed, so run escalate_unit again'],
  ['never answered', false, '#12\'s unit works, and whether its escalation request was recorded is unknown: its write was not answered (the lock holder ended'],
] as const) {
  // contract: an escalation request's outcome follows what its fenced rename established
  test(`an escalation request whose rename is ${name} says what was established`, async ($, on) => {
    const fault = { isArmed: false }
    // why: an answered failure fails every attempt, as a rename that cannot succeed does; an unanswered one ends the holder at the first.
    const { world, agent } = await spawnCheap($, on, undefined, { renameFails: target => {
      if (!fault.isArmed || target !== `${records}/spawn/12.json`) return false
      if (isAnswered) return true
      fault.isArmed = false
      world.hostLocks.kill(spawnLockFile, 'sid')
      return false
    } })
    agent.isWorking = true
    fault.isArmed = true
    const outcome = await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })
    expect(outcome.isError).toBe(true)
    expect(outcome.text).toContain(expected)
  })
}

// contract: an escalation request whose spawn lock is lost between staging its write and the rename never renames over a competing writer's record, and never says it was recorded
test('an escalation request that loses the spawn lock before its rename leaves a competing writer\'s record in place', async ($, on) => {
  const race = { isArmed: false, competitor: '' }
  const { world, agent } = await spawnCheap($, on, undefined, { afterWrite: path => {
    if (!race.isArmed || !path.startsWith(`${records}/spawn/.tmp-`)) return
    race.isArmed = false
    world.hostLocks.kill(spawnLockFile, 'sid')
    race.competitor = JSON.stringify({ ...readSpawnRecord(world, 12), sessionId: 'handed-off' })
    world.files.set(`${records}/spawn/12.json`, race.competitor)
  } })
  agent.isWorking = true
  race.isArmed = true
  const outcome = await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })
  expect(world.files.get(`${records}/spawn/12.json`)).toBe(race.competitor)
  expect(outcome.isError).toBe(true)
  expect(outcome.text).not.toContain('recorded and applied')
})

// contract: an escalation clear whose spawn lock is lost between staging its write and the rename never renames over a competing writer's record, and the sweep tells it
test('an escalation clear that loses the spawn lock before its rename leaves a competing writer\'s record in place, and is told', async ($, on) => {
  const race = { isArmed: false, competitor: '' }
  const { world } = await spawnCheap($, on, undefined, { afterWrite: path => {
    if (!race.isArmed || !path.startsWith(`${records}/spawn/.tmp-`)) return
    race.isArmed = false
    world.hostLocks.kill(spawnLockFile, 'sid')
    race.competitor = JSON.stringify({ ...readSpawnRecord(world, 12), sessionId: 'handed-off' })
    world.files.set(`${records}/spawn/12.json`, race.competitor)
  } })
  const topLevel = { ...readSpawnRecord(world, 12), model: 'default', effort: 'high' }
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...topLevel, escalation: 'r' }))
  race.isArmed = true
  const notices = await escalateIdleUnits(createTestPort(world))
  expect(world.files.get(`${records}/spawn/12.json`)).toBe(race.competitor)
  expect(notices.map(each => each.notice)).toEqual([expect.stringMatching(/^#12 is at the escalation target, (but its escalation request could not be cleared|and whether its escalation request was cleared is unknown)/)])
})

// contract: an escalation clear whose rename goes unanswered says whether it was cleared is unknown, with what to check, and the tick delivers that to the coordinator
test('an escalation clear whose rename goes unanswered reaches the coordinator\'s mailbox as unknown', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await spawnCheap($, on, undefined, { renameFails: target => {
    if (fault.isArmed && target === `${records}/spawn/12.json`) {
      fault.isArmed = false
      world.hostLocks.kill(spawnLockFile, 'sid')
    }
    return false
  } })
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  const topLevel = { ...readSpawnRecord(world, 12), model: 'default', effort: 'high' }
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...topLevel, escalation: 'r' }))
  fault.isArmed = true
  await world.clock.advance(tickMs)
  await world.clock.settle()
  const mail = [...world.files.entries()].filter(([path]) => path.startsWith(`${records}/mail/coordinator-sid/new/`)).map(([, text]) => JSON.parse(text) as { body: string })
  expect(mail.map(each => each.body)).toContainEqual(expect.stringContaining('#12 is at the escalation target, and whether its escalation request was cleared is unknown (the lock holder ended'))
})

// contract: an escalation request whose unit's spawn record was removed while it waited for the spawn lock says no request was recorded, never that it was
test('an escalation request whose unit is retired while it waits for the spawn lock says no request was recorded', async ($, on) => {
  const { world, agent } = await spawnCheap($, on)
  agent.isWorking = true
  holdSpawnLock(world)
  const requested = callModTool($, 'escalate_unit', { number: 12, reason: 'r' })
  await awaitSpawnWaiter(world)
  world.files.delete(`${records}/spawn/12.json`)
  releaseSpawnLock(world)
  const outcome = await requested
  expect(outcome).toEqual({ isError: true, text: expect.stringContaining('#12 has no unit spawn started any more: its spawn record was removed, or no longer names a started unit, '
    + 'since escalate_unit first read it, so no escalation request was recorded; check it with plan') })
  expect(world.files.has(`${records}/spawn/12.json`)).toBe(false)
})

// contract: a spawn after a handoff takes the superseded session, whose mirror still declares the issue and whose process still runs, for the unit's own, never for another declaring session
test('a spawn after a handoff is not refused by the superseded session that still declares the issue in a live process', async ($, on) => {
  const workspaces: HerdrWorkspace[] = []
  const checkout = repository()
  const world = createSpawnWorld(on, workspaces, { 12: {} }, {}, checkout)
  await callModTool($, 'spawn', { number: 12 })
  const first = String(readSpawnRecord(world, 12).sessionId)
  const identity = { branch: 'feat/12-spawn-a-unit', issues: [12] }
  const declare = (session: string): void => {
    world.files.set(`${records}/s/${session}.json`, JSON.stringify({ ...world.sessions.get('sid'), role: undefined, sessionId: session, info: {}, unit: identity,
      units: [{ identity, skills: [], verifyRuns: [], runs: [] }] }))
    seedHostRecord(world, session, JSON.stringify(coordinatorHost))
  }
  declare(first)
  expect(await readDeclaringSession(createTestPort(world), 12)).toEqual({ kind: 'absent' })
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...readSpawnRecord(world, 12), sessionId: 'elsewhere' }))
  expect(await readDeclaringSession(createTestPort(world), 12)).toEqual({ kind: 'found', value: first })
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...readSpawnRecord(world, 12), sessionId: first }))
  expect(await rebindIssues(createTestPort(world), [12], first, 'handed-off')).toMatchObject([{ kind: 'rebound' }])
  declare('handed-off')
  expect(await readDeclaringSession(createTestPort(world), 12)).toEqual({ kind: 'absent' })
  workspaces.length = 0
  checkout.worktrees = { ...checkout.worktrees, '/wt/feat/12-spawn-a-unit': { branch: 'feat/12-spawn-a-unit' } }
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('resumed'), isError: false })
  expect(flagValue(unitArgvs(world)[1], '--resume')).toBe('handed-off')
  // why: the superseded session resumed on its own in another process declares the issue beside the unit, so it counts again.
  world.files.set('/proc/201/stat', buildStat(201, '7100'))
  seedHostRecord(world, first, JSON.stringify({ ...coordinatorHost, pid: 201, pidStart: '7100' }))
  expect(await readDeclaringSession(createTestPort(world), 12)).toEqual({ kind: 'found', value: first })
})
