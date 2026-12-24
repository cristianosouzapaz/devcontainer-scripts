import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { coveredSkips, seedUnit } from '../support/parallel-worktrees'
import { noFlow } from '../support/builders'
import { callModTool, inside, readRevision } from '../support/helpers'
import type { HerdrWorkspace } from '../support/herdr'
import { issueStartFields } from '../support/hierarchy'
import { test } from '../support/kit'
import { mailBox, readBox, unitAt, followEpoch } from '../support/mail'
import { common, buildScope, markSpawned, records, scopeFile, testEpoch, makeUnitBoxes } from '../support/world'
import { deriveSessionId } from '../../hooks/core/spawn-record'
import type { World } from '../support/world'
import { namedAgent, serveUnit, createAgent, repository, createSpawnWorld, herdrRuns, unitArgvs, flagValue, readSpawnRecord, seedFinishedUnit, startedSession, arrangeFinishedBeside, readMail, promptOf } from '../support/spawn'

/** Another session's mirror that reads until a step of the call has run, then fails: its path, and whether that step ran. */
interface MirrorFault { path: string; isArmed: () => boolean }

/**
 * Seeds another session's valid mirror, which a fault on its path makes unreadable once armed.
 * @param world - The world.
 * @returns The mirror's path.
 */
function seedLateMirror(world: World): string {
  const path = `${records}/s/late.json`
  world.files.set(path, JSON.stringify({ ...world.sessions.get('sid')!, sessionId: 'late', unit: null, units: [] }))
  return path
}

test('a worktree without a session is reopened, resumes the session it started, and its open assign gets an inform, never a second assign', async ($, on) => {
  const workspaces: HerdrWorkspace[] = []
  const checkout = repository()
  const world = createSpawnWorld(on, workspaces, { 12: {} }, {}, checkout)
  await callModTool($, 'spawn', { number: 12 })
  const sessionId = startedSession(world)
  // why: the user closed the workspace; git still lists the checkout.
  workspaces.length = 0
  checkout.worktrees = { ...checkout.worktrees, '/wt/feat/12-spawn-a-unit': { branch: 'feat/12-spawn-a-unit' } }
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('resumed'), isError: false })
  expect(herdrRuns(world, 'worktree open')[0]).toContain('--path /wt/feat/12-spawn-a-unit')
  expect(herdrRuns(world, 'agent start')[1]).toContain(`--resume ${sessionId}`)
  expect(readBox(world, mailBox(12), 'cur')).toEqual([expect.objectContaining({ kind: 'assign' }), expect.objectContaining({ kind: 'inform', body: expect.stringMatching(/^This session was resumed\. Go on with issue #12 /) })])
})

// contract: a spawn of a unit whose record names the session a handoff continued it in resumes that session and keeps it, never the derived one
test('a reopened unit whose handoff rebound its spawn record resumes the recorded session and keeps it', async ($, on) => {
  const workspaces: HerdrWorkspace[] = []
  const checkout = repository()
  const world = createSpawnWorld(on, workspaces, { 12: {} }, {}, checkout)
  await callModTool($, 'spawn', { number: 12 })
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...readSpawnRecord(world, 12), sessionId: 'handed-off' }))
  workspaces.length = 0
  checkout.worktrees = { ...checkout.worktrees, '/wt/feat/12-spawn-a-unit': { branch: 'feat/12-spawn-a-unit' } }
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('resumed'), isError: false })
  expect(flagValue(unitArgvs(world)[1], '--resume')).toBe('handed-off')
  expect(readSpawnRecord(world, 12).sessionId).toBe('handed-off')
})

// contract: a resumed unit whose assign is answered, or whose prompted record names no assign, is sent nothing and resumes with no prompt
test('a resumed unit whose assign got its done, or whose prompted record names no assign, is sent nothing', async ($, on) => {
  const workspaces: HerdrWorkspace[] = []
  const checkout = repository()
  const world = createSpawnWorld(on, workspaces, { 12: {} }, {}, checkout)
  await callModTool($, 'spawn', { number: 12 })
  const assign = readBox(world, mailBox(12), 'cur')[0]?.id ?? ''
  const done = { v: 2, id: 'd1', kind: 'done', from: followEpoch(world, mailBox(12)).split('/').at(-1), to: 'coordinator-sid', issue: 12, in_reply_to: assign, seq: 1, created_at: '2026-01-01T00:00:00.000Z',
    expects: '', attempt: 1, body: 'Finished.', refs: [], author: 'agent', options: [] }
  world.files.set(`${records}/mail/coordinator-sid/cur/d1.1.json`, JSON.stringify(done))
  const reopen = async (): Promise<string> => {
    workspaces.length = 0
    checkout.worktrees = { ...checkout.worktrees, '/wt/feat/12-spawn-a-unit': { branch: 'feat/12-spawn-a-unit' } }
    return (await callModTool($, 'spawn', { number: 12 })).text
  }
  expect(await reopen()).not.toContain('acknowledged')
  expect(readBox(world, mailBox(12), 'cur')).toHaveLength(1)
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...readSpawnRecord(world, 12), assignId: undefined }))
  expect(await reopen()).not.toContain('acknowledged')
  expect(promptOf(unitArgvs(world).at(-1))).toBeUndefined()
  expect(readMail(world, 12).map(message => message.kind)).toEqual(['assign'])
})

test('a reopened unit resumes only a saved conversation: a session that never took a prompt starts again under its own id', async ($, on) => {
  const workspaces: HerdrWorkspace[] = []
  const checkout = repository()
  const world = createSpawnWorld(on, workspaces, { 12: {} }, { herdrEnv: { ...inside, CLAUDE_CONFIG_DIR: '/claude' } }, checkout)
  await callModTool($, 'spawn', { number: 12 })
  const sessionId = startedSession(world)
  const reopen = async (): Promise<string | undefined> => {
    workspaces.length = 0
    checkout.worktrees = { ...checkout.worktrees, '/wt/feat/12-spawn-a-unit': { branch: 'feat/12-spawn-a-unit' } }
    expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
    return herdrRuns(world, 'agent start').at(-1)
  }
  expect(await reopen()).toContain(`--session-id ${sessionId}`)
  world.files.set(`/claude/projects/-wt-feat-12-spawn-a-unit/${sessionId}.jsonl`, '{}\n')
  expect(await reopen()).toContain(`--resume ${sessionId}`)
})

test('a resumed unit\'s result says how far its branch is behind its parent\'s tip and that its worktree holds uncommitted changes', async ($, on) => {
  const workspaces: HerdrWorkspace[] = []
  const checkout = repository()
  const world = createSpawnWorld(on, workspaces, { 12: { blockedBy: [{ number: 7, state: 'OPEN' }] } }, {}, checkout)
  await seedFinishedUnit(world, checkout, 'feat/7-parent-work', 7)
  expect((await callModTool($, 'spawn', { number: 12 })).text).not.toContain('behind')
  workspaces.length = 0
  checkout.graph = { ...checkout.graph!, commits: { ...checkout.graph!.commits, p2: { parents: ['p1'], files: { a: '2' } } },
    refs: { ...checkout.graph!.refs, 'feat/7-parent-work': 'p2' } }
  checkout.worktrees = { ...checkout.worktrees, '/wt/feat/12-spawn-a-unit': { branch: 'feat/12-spawn-a-unit', isDirty: true } }
  const resumed = (await callModTool($, 'spawn', { number: 12 })).text
  expect(resumed).toContain('resumed')
  expect(resumed).toContain('feat/12-spawn-a-unit is 1 commit(s) behind feat/7-parent-work\'s tip')
  expect(resumed).toContain('/wt/feat/12-spawn-a-unit has uncommitted changes')
})

/**
 * Resumes a started unit whose parent is feat/7-parent-work while one git read, armed once the resumed session starts, exits 128.
 * @param $ - The engine.
 * @param on - The test's hook registration.
 * @param isFailing - Whether an argv is the read under test.
 * @returns The resumed spawn's text.
 */
async function resumeWithFailingRead($: Engine, on: On, isFailing: (argv: string[]) => boolean): Promise<string> {
  const workspaces: HerdrWorkspace[] = []
  const checkout = repository()
  const armed = { from: Infinity }
  const world: World = createSpawnWorld(on, workspaces, { 12: { blockedBy: [{ number: 7, state: 'OPEN' }] } }, {
    failRun: argv => world.herdrCalls.slice(armed.from).some(call => call.argv[1] === 'agent' && call.argv[2] === 'start') && isFailing(argv)
      ? { exitCode: 128, stderr: 'fatal: bad object' } : undefined }, checkout)
  await seedFinishedUnit(world, checkout, 'feat/7-parent-work', 7)
  await callModTool($, 'spawn', { number: 12 })
  workspaces.length = 0
  checkout.worktrees = { ...checkout.worktrees, '/wt/feat/12-spawn-a-unit': { branch: 'feat/12-spawn-a-unit' } }
  armed.from = world.herdrCalls.length
  const resumed = await callModTool($, 'spawn', { number: 12 })
  expect(resumed.isError).toBe(false)
  expect(resumed.text).toContain('resumed')
  return resumed.text
}

for (const [read, isFailing, said] of [
  ['the repository state', (argv: string[]) => argv.includes('--show-toplevel'),
    'the repository root is unreadable: fatal: bad object; the discovery walk answered: unreadable /repo/.git; check git rev-parse --show-toplevel'],
  ['the parent reflog', (argv: string[]) => argv.includes('--walk-reflogs'),
    'the reflog of feat/12-spawn-a-unit is unreadable: fatal: bad object; check git reflog refs/heads/feat/12-spawn-a-unit'],
  ['the behind count', (argv: string[]) => argv.includes('rev-list') && argv.includes('--count'),
    'how far feat/12-spawn-a-unit is behind feat/7-parent-work is unreadable: fatal: bad object; check git rev-list --count feat/12-spawn-a-unit..feat/7-parent-work'],
  ['the worktree list', (argv: string[]) => argv.includes('worktree') && argv.includes('list'),
    'the worktree list is unreadable: fatal: bad object; check git worktree list --porcelain'],
  ['the worktree status', (argv: string[]) => argv.includes('status') && argv.includes('/wt/feat/12-spawn-a-unit'),
    'the status of /wt/feat/12-spawn-a-unit is unreadable: fatal: bad object; check git -C /wt/feat/12-spawn-a-unit status'],
] as const) {
  // contract: a resumed unit's standing read that git cannot make is named as unreadable with its check, never dropped as an all-clear
  test(`a resumed unit whose ${read} cannot be read says so instead of an all-clear`, async ($, on) => {
    expect(await resumeWithFailingRead($, on, isFailing)).toContain(`; ${said}`)
  })
}

// contract: a resumed unit with no parent behind it and a clean worktree gets no standing clause
test('a resumed unit level with its parent and clean says nothing of its standing', async ($, on) => {
  const resumed = await resumeWithFailingRead($, on, () => false)
  for (const word of ['behind', 'uncommitted', 'unreadable']) expect(resumed).not.toContain(word)
})

// contract: a branch cut whose base ref git cannot read refuses as unreadable with its check, never as an unresolvable ref, and cuts nothing
test('a branch cut whose base ref cannot be read refuses as unreadable, and one absent still cannot resolve', async ($, on) => {
  const ref = 'refs/heads/feat/7-parent-work'
  const command = `for-each-ref --format=%(refname) %(objectname) %(symref) ${ref}`
  const answer = { value: { exitCode: 128, stderr: 'fatal: bad object' } as { exitCode: number; stdout?: string; stderr?: string } }
  // why: the blocker's state reads the same ref before its PRs; only a read after them, in the same spawn call, is the cut's own.
  const call = { from: Infinity }
  const isCutRead = (argv: string[]): boolean => argv.slice(2).join(' ') === command
    && world.runs.slice(call.from).some(run => run.startsWith('gh api graphql') && run.includes('-f head=feat/7-parent-work'))
  const checkout = repository()
  const world = createSpawnWorld(on, [], { 12: { blockedBy: [{ number: 7, state: 'OPEN' }] } }, {
    failRun: argv => isCutRead(argv) ? answer.value : undefined }, checkout)
  await seedFinishedUnit(world, checkout, 'feat/7-parent-work', 7)
  const spawn = async (): Promise<Awaited<ReturnType<typeof callModTool>>> => {
    // why: a PR list is kept for a minute, and the cut's own ref read is told by the PR read before it, which each spawn must make.
    await world.clock.advance(61000)
    call.from = world.runs.length
    return callModTool($, 'spawn', { number: 12 })
  }
  const unreadable = await spawn()
  expect(unreadable.isError).toBe(true)
  expect(unreadable.text).toContain(`the base ref ${ref} is unreadable: fatal: bad object; check git ${command}`)
  expect(unreadable.text).not.toContain('cannot resolve')
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('')
  // why: a silent exit 1, which a signal also reads as, proves nothing, so it refuses like any failure.
  answer.value = { exitCode: 1 }
  expect((await spawn()).text).toContain(`the base ref ${ref} is unreadable: git exited 1`)
  answer.value = { exitCode: 0, stdout: '' }
  const absent = await spawn()
  expect(absent.isError).toBe(true)
  expect(absent.text).toContain(`cannot resolve ${ref}`)
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('')
})

test('a unit workspace whose session ended gets its session back in its own pane', async ($, on) => {
  const world = createSpawnWorld(on, [{ id: 'w5', label: 'wa-spawn:12', path: '/wt/12-spawn-a-unit' }], { 12: {} }, {},
    repository({ '/wt/12-spawn-a-unit': { branch: '12-spawn-a-unit' } }))
  markSpawned(world, [12], 'sid', () => '/wt/12-spawn-a-unit')
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(herdrRuns(world, 'worktree')).toEqual([])
  expect(herdrRuns(world, 'agent start')[0]).toContain('--pane w5:p1')
})

test('beyond the cap spawn refuses and names the running units, while a running one is still reused', async ($, on) => {
  const running = [1, 2, 3, 4].map(issue => ({ id: `w${issue}`, label: `wa-spawn:${issue}`, path: `/wt/${issue}`, agent: namedAgent(issue) }))
  const world = createSpawnWorld(on, running, { 12: {}, 3: {} })
  markSpawned(world, [1, 2, 3, 4], 'sid', issue => `/wt/${issue}`)
  const outcome = await callModTool($, 'spawn', { number: 12 })
  expect(outcome.isError).toBe(true)
  for (const issue of [1, 2, 3, 4]) expect(outcome.text).toContain(`#${issue}`)
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('')
  world.files.set(`${records}/spawn/3.json`, JSON.stringify({ mailEpoch: testEpoch(3), isStarted: true, mode: 'default', model: 'default', sessionId: await deriveSessionId(common, 3), isPrompted: true, path: '/wt/3' }))
  makeUnitBoxes(world, 3)
  expect(await callModTool($, 'spawn', { number: 3 })).toEqual({ text: expect.stringContaining('already runs'), isError: false })
})

// contract: the cap stays strict: any unreadable spawn record leaves the running units unknown, so spawn refuses and nothing starts
test('spawn is refused, naming the record, while any spawn record is unreadable', async ($, on) => {
  const running = [1, 2, 3].map(issue => ({ id: `w${issue}`, label: `wa-spawn:${issue}`, path: `/wt/${issue}`, agent: namedAgent(issue) }))
  const world = createSpawnWorld(on, running, { 12: {} })
  await world.ready
  markSpawned(world, [1, 2, 3], 'sid', issue => `/wt/${issue}`)
  world.files.set(`${records}/spawn/9.json`, '{not json')
  const spawned = await callModTool($, 'spawn', { number: 12 })
  expect(spawned.isError).toBe(true)
  expect(spawned.text).toContain(`${records}/spawn/9.json`)
  expect(herdrRuns(world, 'agent start')).toEqual([])
})

// contract: a session mirror that cannot be read refuses spawn and plan, naming the file: nothing starts, and no plan is composed
test('a session mirror that is not JSON refuses spawn and plan, naming the file, and nothing starts', async ($, on) => {
  const running = [1].map(issue => ({ id: `w${issue}`, label: `wa-spawn:${issue}`, path: `/wt/${issue}`, agent: namedAgent(issue) }))
  const world = createSpawnWorld(on, running, { 12: {} })
  await world.ready
  const path = `${records}/s/broken.json`
  world.files.set(path, '{')
  const outcome = await callModTool($, 'spawn', { number: 12 })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain(`the session mirror ${path} is unreadable: not JSON`)
  expect(outcome.text).toContain('nothing started')
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('')
  expect(herdrRuns(world, 'agent start')).toEqual([])
  const plan = await callModTool($, 'plan')
  expect(plan.isError).toBe(true)
  expect(plan.text).toContain(`the session mirror ${path} is unreadable: not JSON`)
})

// contract: a session mirror unreadable while spawn counts the cap leaves the count known when no counted unit needs it: the count goes on and is never made unknown by it
test('a session mirror unreadable when spawn counts the cap leaves the count known, and spawn goes on past the cap', async ($, on) => {
  const fault: MirrorFault = { path: '', isArmed: () => false }
  const running = [{ id: 'w1', label: 'wa-spawn:1', path: '/wt/1', agent: namedAgent(1) }]
  const world = createSpawnWorld(on, running, { 12: {} }, { failRead: path => path === fault.path && fault.isArmed() })
  await world.ready
  const path = seedLateMirror(world)
  fault.path = path
  const before = world.herdrCalls.length
  fault.isArmed = () => world.herdrCalls.slice(before).some(call => call.argv.slice(1, 3).join(' ') === 'workspace list')
  const outcome = await callModTool($, 'spawn', { number: 12 })
  expect(outcome.text).not.toContain('running units unknown')
  expect(outcome.text).not.toContain('units already run')
})

// contract: a mirror that turns unreadable after spawn's own reads refuses a blocked issue's base, naming the file: no branch is cut and no session starts
test('a session mirror unreadable when spawn judges a dependency refuses the spawn, naming the file, and nothing starts', async ($, on) => {
  const fault: MirrorFault = { path: '', isArmed: () => false }
  const checkout = repository()
  const world = createSpawnWorld(on, [], { 12: { blockedBy: [{ number: 7, state: 'OPEN' }] } }, { failRead: path => path === fault.path && fault.isArmed() }, checkout)
  await seedFinishedUnit(world, checkout, 'feat/7-parent-work', 7)
  const path = seedLateMirror(world)
  fault.path = path
  const before = world.runs.length
  fault.isArmed = () => world.runs.slice(before).some(command => command.includes('issue(number:12)') && command.includes(issueStartFields))
  const outcome = await callModTool($, 'spawn', { number: 12 })
  expect(outcome.isError).toBe(true)
  // why: the blocker's landed-decision read meets the mirror first, so the file is named inside that read's clause.
  expect(outcome.text).toContain('#12 waits: ')
  expect(outcome.text).toContain(`the session mirror ${path} is unreadable: the read failed`)
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('')
  expect(herdrRuns(world, 'agent start')).toEqual([])
})

// contract: a mirror that turns unreadable after spawn's own reads refuses a sub-issue's base on its parent's branch, naming the file: no branch is cut and no session starts
test('a session mirror unreadable when spawn judges a sub-issue\'s blockers refuses the spawn, naming the file, and nothing starts', async ($, on) => {
  const fault: MirrorFault = { path: '', isArmed: () => false }
  const { graph } = repository()
  const checkout = repository()
  checkout.graph = { ...graph, commits: { ...graph?.commits, c2: { parents: ['p1'], files: { a: '1', c: '1' } } },
    refs: { ...graph?.refs, 'chore/5-integrate': 'c2' }, created: { 'feat/7-parent-work': 'chore/5-integrate' }, moved: ['feat/7-parent-work'] }
  const world = createSpawnWorld(on, [], { 12: { parent: 5, blockedBy: [{ number: 7, state: 'OPEN' }] } },
    { failRead: path => path === fault.path && fault.isArmed() }, checkout)
  await seedFinishedUnit(world, checkout, 'feat/7-parent-work', 7)
  world.files.set(scopeFile('sid'), buildScope('sid', [12]))
  const path = seedLateMirror(world)
  fault.path = path
  const before = world.runs.length
  fault.isArmed = () => world.runs.slice(before).some(command => command.includes('issue(number:12)') && command.includes(issueStartFields))
  const outcome = await callModTool($, 'spawn', { number: 12 })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('#12 waits: ')
  expect(outcome.text).toContain(`the session mirror ${path} is unreadable: the read failed`)
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('')
  expect(herdrRuns(world, 'agent start')).toEqual([])
})

test('the cap counts only live units still working: an integrated unit and a workspace whose session is gone free their slots', async ($, on) => {
  const { graph } = repository()
  const checkout = repository()
  checkout.graph = { ...graph, commits: { ...graph?.commits, c2: { parents: ['p1'], files: { a: '1', c: '1' } } },
    refs: { ...graph?.refs, 'feat/5-collect': 'c2' }, created: { 'feat/7-parent-work': 'feat/5-collect' }, moved: ['feat/7-parent-work'] }
  const gone = [1, 2, 3].map(issue => ({ id: `w${issue}`, label: `wa-spawn:${issue}`, path: `/wt/${issue}` }))
  const world = createSpawnWorld(on, [...gone, { id: 'w7', label: 'wa-spawn:7', path: '/wt/7', agent: namedAgent(7) }], { 12: {} }, {}, checkout)
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).not.toBe('')
})

test('a unit workspace closed while spawn counts the cap holds no slot, and spawn goes on', async ($, on) => {
  const live = [1, 2, 3, 4].map(issue => ({ id: `w${issue}`, label: `wa-spawn:${issue}`, path: `/wt/${issue}`, agent: namedAgent(issue) }))
  const agent = createAgent()
  const server = serveUnit(live, agent)
  const closed = { exitCode: 1, stdout: JSON.stringify({ error: { code: 'workspace_not_found', message: 'workspace w4 not found' } }) }
  // why: the user closes issue 4's workspace after spawn listed the workspaces, before it lists w4's panes.
  const close = (): typeof closed => {
    live.splice(live.findIndex(each => each.id === 'w4'), 1)
    return closed
  }
  const world = createSpawnWorld(on, live, { 12: {} }, { herdrReply: args => args.join(' ') === 'pane list --workspace w4' ? close() : server(args) }, repository(), agent)
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('started'), isError: false })
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).not.toBe('')
})

test('the cap counts a live unit reopened on a branch its parent already holds, until its new work lands', async ($, on) => {
  const { graph } = repository()
  const checkout = repository()
  checkout.graph = { ...graph, commits: { ...graph?.commits, c2: { parents: ['p1'], files: { a: '1', c: '1' } } },
    refs: { ...graph?.refs, 'feat/5-collect': 'c2' }, created: { 'feat/7-parent-work': 'feat/5-collect' }, moved: ['feat/7-parent-work'] }
  checkout.worktrees = { ...checkout.worktrees, '/wt/7': { branch: 'feat/7-parent-work' } }
  const live = [1, 2, 3, 7].map(issue => ({ id: `w${issue}`, label: `wa-spawn:${issue}`, path: `/wt/${issue}`, agent: namedAgent(issue) }))
  const world = createSpawnWorld(on, live, { 12: {} }, {}, checkout)
  await seedUnit(world, 'unit-7', { branch: 'feat/7-parent-work', issues: [7] }, { skips: [], base: 'p1', baseBranch: 'feat/5-collect' }, 'fix')
  markSpawned(world, [1, 2, 3], 'sid', issue => `/wt/${issue}`)
  markSpawned(world, [7], 'unit-7', () => '/wt/7')
  const outcome = await callModTool($, 'spawn', { number: 12 })
  expect(outcome).toEqual({ text: expect.stringContaining('#7 (/wt/7)'), isError: true })
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('')
})

test('the cap leaves out live units that finished:a child awaiting Integrate and a unit awaiting its PR', async ($, on) => {
  const { graph } = repository()
  const checkout = repository()
  checkout.graph = { ...graph, commits: { ...graph?.commits, e1: { parents: ['m0'], files: { e: '1' } } },
    refs: { ...graph?.refs, 'feat/5-collect': 'm0', '8-idle-parent': 'e1' }, created: { 'feat/7-parent-work': 'feat/5-collect', '8-idle-parent': 'main' } }
  checkout.worktrees = { ...checkout.worktrees, '/wt/7': { branch: 'feat/7-parent-work' }, '/wt/8': { branch: '8-idle-parent' } }
  const live = [1, 2, 7, 8].map(issue => ({ id: `w${issue}`, label: `wa-spawn:${issue}`, path: `/wt/${issue}`, agent: namedAgent(issue) }))
  const world = createSpawnWorld(on, live, { 12: {}, 7: {}, 8: {} }, {}, checkout)
  for (const [issue, branch, entry] of [[7, 'feat/7-parent-work', { base: 'm0', baseBranch: 'feat/5-collect' }], [8, '8-idle-parent', { base: 'm0' }]] as const) {
    await seedUnit(world, `unit-${issue}`, { branch, issues: [issue] }, { skips: coveredSkips(), ...entry })
  }
  world.files.set(scopeFile('sid'), buildScope('sid', [7, 8]))
  expect((await callModTool($, 'plan')).text).toMatch(/^core tick: .*\n#7 .* · unit finished · .*\n#8 .* · unit finished · /)
  world.files.set(scopeFile('sid'), buildScope('sid', [7, 8, 12]))
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).not.toBe('')
})

// contract: an assign to a finished unit that holds no slot is refused while the cap is full, naming the running units, and nothing reaches its mailbox
test('an assign to a finished unit at the cap is refused, naming the running units, and nothing is sent', async ($, on) => {
  const world = await arrangeFinishedBeside(on, [1, 2, 3, 4])
  markSpawned(world, [1, 2, 3, 4], 'sid', issue => `/wt/${issue}`)
  const outcome = await callModTool($, 'unit_prompt', { number: 7, text: 'Run merge_parent.', kind: 'assign' })
  expect(outcome).toEqual({ text: expect.stringContaining('the cap is 4'), isError: true })
  for (const issue of [1, 2, 3, 4]) expect(outcome.text).toContain(`#${issue}`)
  expect(readBox(world, mailBox(7), 'new')).toEqual([])
})

// contract: an assign to a finished unit counts it from the send on, so a spawn right after it is refused at the cap before the unit commits
test('an assign to a finished unit below the cap counts it at once, and the next spawn is refused', async ($, on) => {
  const world = await arrangeFinishedBeside(on, [1, 2, 3])
  markSpawned(world, [1, 2, 3], 'sid', issue => `/wt/${issue}`)
  expect((await callModTool($, 'unit_prompt', { number: 7, text: 'Run merge_parent.', kind: 'assign' })).isError).toBe(false)
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('#7 (/wt/7)'), isError: true })
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('')
})

// contract: a workspace whose agent is gone is resumed only into a free slot: at the cap spawn refuses and no session starts, below it spawn resumes it in its pane
test('spawn at the cap refuses an open workspace whose agent is gone, and no session starts, and below the cap resumes it', async ($, on) => {
  const workspaces: HerdrWorkspace[] = [1, 2, 3, 4].map(issue => ({ id: `w${issue}`, label: `wa-spawn:${issue}`, path: `/wt/${issue}`, agent: namedAgent(issue) }))
  workspaces.push({ id: 'w5', label: 'wa-spawn:12', path: '/wt/12-spawn-a-unit' })
  const world = createSpawnWorld(on, workspaces, { 12: {} }, {}, repository({ '/wt/12-spawn-a-unit': { branch: '12-spawn-a-unit' } }))
  markSpawned(world, [1, 2, 3, 4, 12], 'sid', issue => issue === 12 ? '/wt/12-spawn-a-unit' : `/wt/${issue}`)
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('the cap is 4'), isError: true })
  expect(herdrRuns(world, 'agent start')).toEqual([])
  workspaces.shift()
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(herdrRuns(world, 'agent start')[0]).toContain('--pane w5:p1')
})

// contract: a follow-up to a finished unit that holds no slot is refused while the cap is full: no decision is posted and no step is relayed
test('follow_up_unit to a finished unit at the cap is refused, and nothing is posted or relayed', async ($, on) => {
  const world = await arrangeFinishedBeside(on, [1, 2, 3, 4])
  markSpawned(world, [1, 2, 3, 4], 'sid', issue => `/wt/${issue}`)
  const outcome = await callModTool($, 'follow_up_unit', { number: 7, issue: 7, alternatives: '- none', cost: 'low', reason: 'The PR is open.' })
  expect(outcome).toEqual({ text: expect.stringContaining('the cap is 4'), isError: true })
  expect(world.runs.filter(command => command.includes('Delegated decision'))).toEqual([])
  expect(readBox(world, mailBox(7), 'new')).toEqual([])
})

// contract: a finished unit that replied done to its assign holds no slot again
test('a finished unit whose assign got its done stops counting, and the next spawn starts', async ($, on) => {
  const world = await arrangeFinishedBeside(on, [1, 2, 3])
  markSpawned(world, [1, 2, 3], 'sid', issue => `/wt/${issue}`)
  expect((await callModTool($, 'unit_prompt', { number: 7, text: 'Run merge_parent.', kind: 'assign' })).isError).toBe(false)
  // why: the cap counts units 1-3 and the assigned unit 7 before the done, so the spawn after it proves the done freed the slot.
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('#7 (/wt/7)'), isError: true })
  const assign = JSON.parse([...world.files.entries()].find(([path]) => path.startsWith(`${mailBox(7)}/new/`))![1]) as Record<string, unknown>
  const done = { ...assign, id: 'done-7', kind: 'done', from: unitAt(7), to: assign.from, in_reply_to: assign.id, seq: 1, attempt: 1, expects: '', body: 'merged' }
  world.files.set(`${records}/mail/${String(assign.from)}/cur/done-7.1.json`, JSON.stringify(done))
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('started'), isError: false })
})

// contract: an inform hands no new work, so the cap never refuses it
test('an inform to a finished unit at the cap is sent', async ($, on) => {
  const world = await arrangeFinishedBeside(on, [1, 2, 3, 4])
  markSpawned(world, [1, 2, 3, 4], 'sid', issue => `/wt/${issue}`)
  // why: the cap is full, as a spawn refused there shows, so the inform is sent at the cap.
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('the cap is 4'), isError: true })
  expect((await callModTool($, 'unit_prompt', { number: 7, text: 'FYI.' })).isError).toBe(false)
  expect(readBox(world, mailBox(7), 'new')).toEqual([expect.objectContaining({ kind: 'inform' })])
})

// contract: whether a finished unit owes a done is read strictly: an unreadable mailbox at the cap refuses the assign, naming the read, and sends nothing
test('an assign at the cap whose owed mail cannot be read is refused naming the mailbox, and nothing is sent', async ($, on) => {
  const unreadable = `${mailBox(7)}/cur/old.1.json`
  const world = await arrangeFinishedBeside(on, [1, 2, 3], { failRead: path => path === unreadable })
  world.files.set(unreadable, '{}')
  const outcome = await callModTool($, 'unit_prompt', { number: 7, text: 'Run merge_parent.', kind: 'assign' })
  expect(outcome).toEqual({ text: expect.stringContaining('running units unknown'), isError: true })
  expect(outcome.text).toContain('old.1.json')
  expect(readBox(world, mailBox(7), 'new')).toEqual([])
})

// contract: escalate_unit never resumes a unit whose agent is gone, so it starts no session past the cap
test('escalate_unit at the cap on a unit whose agent is gone starts no session', async ($, on) => {
  const live = [1, 2, 3, 4].map(issue => ({ id: `w${issue}`, label: `wa-spawn:${issue}`, path: `/wt/${issue}`, agent: namedAgent(issue) }))
  const world = createSpawnWorld(on, [...live, { id: 'w5', label: 'wa-spawn:12', path: '/wt/12-spawn-a-unit' }], { 12: {} }, {},
    repository({ '/wt/12-spawn-a-unit': { branch: '12-spawn-a-unit' } }))
  await world.ready
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ mailEpoch: testEpoch(12), isStarted: true, isPrompted: true, mode: 'default', model: 'default', sessionId: 'unit-12', effort: 'low', path: '/wt/12-spawn-a-unit' }))
  makeUnitBoxes(world, 12)
  expect((await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).isError).toBe(true)
  expect(herdrRuns(world, 'agent start')).toEqual([])
})

// contract: plan says spawn reuses a unit's workspace only while its agent runs; an open workspace with no agent waits for a free slot at the cap
test('plan at the cap says a workspace with no agent waits for a free slot, and one whose agent runs is reused', async ($, on) => {
  const live = [1, 2, 3, 4].map(issue => ({ id: `w${issue}`, label: `wa-spawn:${issue}`, path: `/wt/${issue}`, agent: namedAgent(issue) }))
  const own: HerdrWorkspace = { id: 'w5', label: 'wa-spawn:12', path: '/wt/12-spawn-a-unit' }
  const world = createSpawnWorld(on, [...live, own], { 12: {} }, {}, repository({ '/wt/12-spawn-a-unit': { branch: '12-spawn-a-unit' } }))
  markSpawned(world, [1, 2, 3, 4, 12], 'sid', issue => issue === 12 ? '/wt/12-spawn-a-unit' : `/wt/${issue}`)
  await world.ready
  expect((await callModTool($, 'plan')).text).toContain('waits for a free slot')
  own.agent = namedAgent(12)
  expect((await callModTool($, 'plan')).text).toContain('spawn reuses it')
})

// contract: an assign and a spawn judge one count under the spawn lock: a spawn landing between the assign's count and its mail write is refused once the assign counts
test('a spawn racing an assign to a finished unit below the cap leaves at most the cap running', async ($, on) => {
  const race: { spawn?: Promise<{ text: string; isError: boolean }> } = {}
  const counted = [1, 2, 3]
  const live = [...counted, 7].map(issue => ({ id: `w${issue}`, label: `wa-spawn:${issue}`, path: `/wt/${issue}`, agent: namedAgent(issue) }))
  const agent = createAgent()
  const server = serveUnit(live, agent)
  // why: the spawn is called the moment the assign's gate lists the workspaces, before its mail is written.
  const reply = (args: string[]): ReturnType<typeof server> => {
    if (!race.spawn && args.join(' ') === 'workspace list') race.spawn = callModTool($, 'spawn', { number: 12 })
    return server(args)
  }
  const world = await arrangeFinishedBeside(on, counted, { herdrReply: reply })
  markSpawned(world, counted, 'sid', issue => `/wt/${issue}`)
  expect((await callModTool($, 'unit_prompt', { number: 7, text: 'Run merge_parent.', kind: 'assign' })).isError).toBe(false)
  expect(await race.spawn).toEqual({ text: expect.stringContaining('the cap is 4'), isError: true })
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('')
})

test('the coordinator messages and reads a unit through the mod, and no other session can', async ($, on) => {
  const world = createSpawnWorld(on, [{ id: 'w1', label: 'wa-spawn:12', path: '/wt/u', agent: namedAgent(12) }], { 12: {} })
  markSpawned(world, [12], 'unit-12', () => '/wt/u')
  expect((await callModTool($, 'unit_prompt', { number: 12, text: 'Take option A.' })).isError).toBe(false)
  expect([...world.files.values()].some(text => text.includes('"body":"Take option A."'))).toBe(true)
  expect(herdrRuns(world, 'agent prompt')).toEqual([])
  expect(await callModTool($, 'unit_read', { number: 12 })).toEqual({ text: 'unit output', isError: false })
})

test('a session without the coordinator role cannot message a unit', async ($, on) => {
  const world = createSpawnWorld(on, [], {}, { session: noFlow })
  expect((await callModTool($, 'unit_prompt', { number: 12, text: 'x' })).isError).toBe(true)
  expect(herdrRuns(world, 'agent')).toEqual([])
})

test('unit_read gives a unit that is not idle its visible screen, under a note saying so', async ($, on) => {
  const world = createSpawnWorld(on, [{ id: 'w1', label: 'wa-spawn:12', path: '/wt/u', agent: namedAgent(12) }], { 12: {} }, {}, repository(), { ...createAgent(), readRefusal: 'agent_not_idle' })
  markSpawned(world, [12], 'unit-12', () => '/wt/u')
  expect(await callModTool($, 'unit_read', { number: 12, lines: 80 })).toEqual({
    text: 'Unit not idle: returned only its visible screen (80 lines requested); read again once it is idle for the full history.\nvisible screen', isError: false,
  })
})

test('unit_read passes any other herdr refusal through without a second read', async ($, on) => {
  const world = createSpawnWorld(on, [{ id: 'w1', label: 'wa-spawn:12', path: '/wt/u', agent: namedAgent(12) }], { 12: {} }, {}, repository(), { ...createAgent(), readRefusal: 'agent_not_found' })
  markSpawned(world, [12], 'unit-12', () => '/wt/u')
  expect(await callModTool($, 'unit_read', { number: 12 })).toEqual({ text: expect.stringContaining('agent_not_found'), isError: true })
  expect(herdrRuns(world, 'agent read').filter(line => line.includes('--source visible'))).toEqual([])
})

test('unit_read refuses a line count that is not a whole number from 1 to 500', async ($, on) => {
  createSpawnWorld(on, [], { 12: {} })
  for (const lines of [1.5, 0, 501]) expect((await callModTool($, 'unit_read', { number: 12, lines })).text).toContain('lines must be a whole number')
})

test('a coordinator in auto mode spawns and resumes its unit in auto mode, and the result names it', async ($, on) => {
  const workspaces: HerdrWorkspace[] = []
  const checkout = repository()
  const world = createSpawnWorld(on, workspaces, { 12: {} }, {}, checkout)
  await $.classic.UserPromptSubmit({ prompt: 'spawn #12', permission_mode: 'auto' } as never)
  expect((await callModTool($, 'spawn', { number: 12 })).text).toContain('in auto mode')
  workspaces.length = 0
  checkout.worktrees = { ...checkout.worktrees, '/wt/feat/12-spawn-a-unit': { branch: 'feat/12-spawn-a-unit' } }
  expect((await callModTool($, 'spawn', { number: 12 })).text).toContain('resumed')
  expect(unitArgvs(world).map(argv => flagValue(argv, '--permission-mode'))).toEqual(['auto', 'auto'])
})

// contract: a resume takes the coordinator's current permission mode, never the one the unit first started in
test('a unit started in default mode resumes in the auto mode its coordinator now reports, and records it', async ($, on) => {
  const workspaces: HerdrWorkspace[] = []
  const checkout = repository()
  const world = createSpawnWorld(on, workspaces, { 12: {} }, {}, checkout)
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  workspaces.length = 0
  checkout.worktrees = { ...checkout.worktrees, '/wt/feat/12-spawn-a-unit': { branch: 'feat/12-spawn-a-unit' } }
  await $.classic.UserPromptSubmit({ prompt: 'spawn #12', permission_mode: 'auto' } as never)
  expect((await callModTool($, 'spawn', { number: 12 })).text).toContain('resumed')
  expect(unitArgvs(world).map(argv => flagValue(argv, '--permission-mode'))).toEqual(['default', 'auto'])
  expect(readSpawnRecord(world, 12)).toMatchObject({ mode: 'auto' })
})

for (const mode of ['bypassPermissions', 'plan', undefined]) {
  test(`a coordinator in ${mode ?? 'an unreported'} mode spawns its unit in default mode`, async ($, on) => {
    const world = createSpawnWorld(on, [], { 12: {} })
    if (mode) await $.classic.UserPromptSubmit({ prompt: 'spawn #12', permission_mode: mode } as never)
    expect((await callModTool($, 'spawn', { number: 12 })).text).toContain('in default mode')
    expect(herdrRuns(world, 'agent start')[0]).toContain('-- --permission-mode default ')
  })
}
