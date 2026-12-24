import { expect } from 'claude-code/testing'
import { test } from '../support/kit'
import { coordinator, diagnoseRuns, approvalCommand, verifyFile, verifyId } from '../support/builders'
import { callNoun, nounCaller } from '../support/noun-caller'
import { delegationCheckout, gatedCheckout, gateOptions, readObservedEndFile, seedDelegatedChild, seedGeneration, seedUnit, tipA } from '../support/parallel-worktrees'
import { createTestPort, createWorld, declarationFile, records } from '../support/world'
import type { Checkout, World } from '../support/world'
import { resolveUnitBranch } from '../../hooks/core/unit-state'
import { sessionMemory } from '../../hooks/core/session-memory'
import type { HierarchyIssue, UnitBranch, WorkingAgreementFlow, WorkingAgreementFlowArgs, WorkingAgreementFlowCall } from '../../types'

/**
 * Checks out a branch of a repository whose main is m0, with the given extra branches at m0.
 * @param branch - The checked-out branch.
 * @param branches - The other branches.
 * @returns The checkout.
 */
const checkoutOn = (branch: string, branches: string[] = []): Checkout => ({ branch, graph: {
  commits: { m0: { parents: [], files: { 'src/a.ts': 'a0' } } },
  refs: { main: 'm0', 'origin/main': 'm0', [branch]: 'm0', ...Object.fromEntries(branches.map(name => [name, 'm0'])) },
} })

/**
 * Calls op 1 of the core's noun as the layer does, through the world's port.
 * @param world - The world.
 * @param args - The form and the fields.
 * @returns The answer.
 */
const readFlow = (world: World, args: WorkingAgreementFlowArgs): Promise<WorkingAgreementFlow> => createTestPort(world).readFlow(args)

/**
 * Resolves an issue's unit branch as a caller of the issue form does, by its own resolver: here the core's rule.
 * @param world - The world.
 * @param issue - The issue.
 * @returns The unit branch.
 */
const resolvedFor = (world: World, issue: number): Promise<UnitBranch> => resolveUnitBranch(createTestPort(world), issue)

/**
 * Counts the gh calls the world answered.
 * @param world - The world.
 * @returns How many.
 */
const countGh = (world: World): number => world.runs.filter(run => run.startsWith('gh ')).length

// contract: op 1's default answer holds only boundary, route and handoff, and a named field is answered only when it is selected
test('op 1 answers the default fields by default and only the named fields when named', async (_$, on) => {
  const world = createWorld(on, checkoutOn('feat/1-x'))
  await world.ready
  expect(Object.keys(await readFlow(world, { form: 'session' })).sort()).toEqual(['boundary', 'handoff', 'route'])
  expect(Object.keys(await readFlow(world, { form: 'session', fields: ['steps', 'faults'] })).sort()).toEqual(['faults', 'steps'])
})

// contract: carriedFrom, steps, faults and the handoff's mail freeze and turn answer for this session's unit
test('op 1 answers carriedFrom, steps, faults and the handoff\'s freeze and turn', async (_$, on) => {
  const world = createWorld(on, checkoutOn('feat/1-x'), { unit: { carriedFrom: 'old-sid', steps: ['spec'] } })
  await world.ready
  const answer = await readFlow(world, { form: 'session', fields: ['carriedFrom', 'steps', 'faults', 'handoff'] })
  expect(answer.carriedFrom).toEqual({ kind: 'found', value: 'old-sid' })
  expect(answer.steps).toEqual({ kind: 'found', value: ['spec'] })
  expect(answer.faults).toEqual({ kind: 'found', value: [] })
  expect(answer.handoff).toMatchObject({ kind: 'found', value: { mailFrozen: false, handoffTurnId: null } })
})

// contract: the session form reads carriedFrom from this session's own unit entry alone, so a unit record that cannot be read leaves it known
test('op 1 answers carriedFrom from the session\'s own entry while its unit record cannot be read', async (_$, on) => {
  const world = createWorld(on, checkoutOn('feat/1-x'), { unit: { carriedFrom: 'old-sid' }, failRead: path => path.includes('/working-agreement/u/') })
  await world.ready
  expect((await readFlow(world, { form: 'session', fields: ['carriedFrom'] })).carriedFrom).toEqual({ kind: 'found', value: 'old-sid' })
})

// contract: a field the unit's entry does not hold answers absent, never found with an empty value
test('op 1 answers absent for a value the unit\'s entry does not hold', async (_$, on) => {
  const world = createWorld(on, checkoutOn('feat/1-x'))
  await world.ready
  expect((await readFlow(world, { form: 'session', fields: ['carriedFrom'] })).carriedFrom).toEqual({ kind: 'absent' })
})

// contract: with the mirrors unreadable, unit.sessions answers unreadable with why, never an empty list
test('op 1 answers unit.sessions unreadable when the mirrors cannot be listed', async (_$, on) => {
  const world = createWorld(on, checkoutOn('feat/1-x'), { listFails: directory => directory === `${records}/s` })
  await world.ready
  await seedUnit(world, 'other', { branch: 'feat/1-x', issues: [1] })
  const sessions = (await readFlow(world, { form: 'session', fields: ['unit.sessions'] }))['unit.sessions']
  expect(sessions?.kind).toBe('unreadable')
})

// contract: unit.declaredBase reads the declaration's records alone: it runs no gh call, and answers absent when no base is recorded
test('op 1 answers unit.declaredBase from the records alone, with no GitHub read', async (_$, on) => {
  const world = createWorld(on, checkoutOn('feat/1-x'), { unit: { base: 'm0', baseBranch: 'main' }, gh: () => ({ exitCode: 1, stderr: 'gh: down' }) })
  await world.ready
  const before = countGh(world)
  expect((await readFlow(world, { form: 'session', fields: ['unit.declaredBase'] }))['unit.declaredBase']).toEqual({ kind: 'found', value: { declaredBase: 'm0', baseBranch: 'main' } })
  expect(countGh(world)).toBe(before)
  const bare = createWorld(on, checkoutOn('feat/1-x'))
  await bare.ready
  expect((await readFlow(bare, { form: 'session', fields: ['unit.declaredBase'] }))['unit.declaredBase']).toEqual({ kind: 'absent' })
})

// contract: unit.declaredBase is unreadable, naming the file, when the unit's own declaration is malformed, and found when only another unit's is
test('op 1\'s unit.declaredBase fails on the unit\'s own malformed declaration only', async (_$, on) => {
  const world = createWorld(on, checkoutOn('main', ['feat/2-x', 'feat/3-y']))
  const identity = { branch: 'feat/2-x', issues: [2] }
  await seedUnit(world, 'other', identity, { base: 'm0', baseBranch: 'main' })
  await seedUnit(world, 'third', { branch: 'feat/3-y', issues: [3] })
  const read = async (): Promise<WorkingAgreementFlow['unit.declaredBase']> => (await readFlow(world, { form: 'unit', identity, fields: ['unit.declaredBase'] }))['unit.declaredBase']
  world.files.set(await declarationFile({ branch: 'feat/3-y', issues: [3] }), JSON.stringify({ identity: { branch: 'feat/3-y', issues: [3] } }))
  expect(await read()).toEqual({ kind: 'found', value: { declaredBase: 'm0', baseBranch: 'main' } })
  const own = await declarationFile(identity)
  world.files.set(own, JSON.stringify({ identity }))
  expect(await read()).toMatchObject({ kind: 'unreadable', why: expect.stringContaining(own) })
})

// contract: the issue form answers the unit branch the caller resolved, declared for a declaration that holds it and named for a branch named for it
test('op 1\'s issue form answers declared or named', async (_$, on) => {
  const world = createWorld(on, checkoutOn('main', ['feat/2-x', 'feat/3-y']))
  await seedUnit(world, 'other', { branch: 'feat/2-x', issues: [2] })
  expect((await readFlow(world, { form: 'issue', issue: 2, resolved: await resolvedFor(world, 2), fields: [] })).issue).toEqual({ kind: 'found', value: { branch: 'feat/2-x', how: 'declared' } })
  expect((await readFlow(world, { form: 'issue', issue: 3, resolved: await resolvedFor(world, 3), fields: [] })).issue).toEqual({ kind: 'found', value: { branch: 'feat/3-y', how: 'named' } })
})

// contract: the issue form without resolved is refused, typed, answering no other field and resolving nothing
test('op 1 refuses an issue form that carries no resolution', async (_$, on) => {
  const world = createWorld(on, checkoutOn('main', ['feat/2-x']))
  await seedUnit(world, 'other', { branch: 'feat/2-x', issues: [2] })
  await world.ready
  // why: the noun carries plain data, so a caller the types never checked can leave the resolution out.
  const bare = await readFlow(world, { form: 'issue', issue: 2, fields: ['unit.identity', 'declarers'] } as unknown as WorkingAgreementFlowArgs)
  expect(bare).toEqual({ issue: { kind: 'refused', why: expect.stringContaining('resolved') } })
  expect(world.runs.filter(run => /for-each-ref|show-ref/.test(run))).toEqual([])
})

// group: The list form
// contract: the list form answers each call as its own form does, at its position: an issue whose declaration is unreadable answers unreadable alone, naming its check, while the others answer
test('op 1\'s list form answers each call on its own, in order', async (_$, on) => {
  const world = createWorld(on, checkoutOn('main', ['feat/2-x', 'feat/3-y']))
  await seedUnit(world, 'other', { branch: 'feat/2-x', issues: [2] })
  await seedUnit(world, 'third', { branch: 'feat/3-y', issues: [3] })
  // why: the damaged declaration's JSON still names issue 3, so it fails only issue 3's judgement; one that is not JSON fails every issue's, as no reader can tell whose it is.
  const damaged = await declarationFile({ branch: 'feat/3-y', issues: [3] })
  world.files.set(damaged, JSON.stringify({ identity: { branch: 'feat/3-y', issues: [3] } }))
  const calls = await Promise.all([2, 3, 8].map(async issue => ({ form: 'issue' as const, issue, resolved: await resolvedFor(world, issue), fields: ['unit.identity' as const] })))
  const { list } = await readFlow(world, { form: 'list', calls: [...calls, { form: 'session', fields: ['declarers'] }] })
  expect(list?.map(answer => answer['unit.identity']?.kind)).toEqual(['found', 'unreadable', 'absent', undefined])
  expect(list?.[1]?.['unit.identity']).toMatchObject({ why: expect.stringContaining(`; check ${damaged}`) })
  expect(list?.[3]).toEqual(await readFlow(world, { form: 'session', fields: ['declarers'] }))
})

// contract: one list call from another plugin's hook, whatever forms it names, reads each record and lists each bucket at most once, and its answers equal the ones each call gives alone
test('op 1 reads each record at most once in one call', { plugins: [nounCaller] }, async ($, on) => {
  const reads = new Map<string, number>()
  const count = (key: string): void => { if (key.startsWith(records)) reads.set(key, (reads.get(key) ?? 0) + 1) }
  const world = createWorld(on, checkoutOn('feat/1-x', ['feat/2-x', 'feat/3-y']), { beforeRead: count, beforeList: count })
  await seedUnit(world, 'other', { branch: 'feat/2-x', issues: [2] })
  await seedUnit(world, 'third', { branch: 'feat/3-y', issues: [3] })
  const calls: WorkingAgreementFlowCall[] = [{ form: 'session', fields: ['boundary', 'route', 'session', 'flow', 'unit.identity', 'unit.position', 'declarers'] },
    ...await Promise.all([2, 3].map(async issue => ({ form: 'issue' as const, issue, resolved: await resolvedFor(world, issue), fields: ['unit.identity' as const, 'unit.succession' as const] }))),
    { form: 'branch', branch: 'feat/2-x', fields: [] }, { form: 'mirror', session: 'other' }, { form: 'named', issue: 3 },
    { form: 'unit', identity: { branch: 'feat/3-y', issues: [3] }, fields: ['unit.declaration', 'unit.sessions', 'unit.redVerifies'] },
    { form: 'branch-declaration', branch: 'feat/2-x', fields: ['unit.declaredBase', 'unit.sessions'] },
    { form: 'start', chain: [], blockers: [{ number: 2, state: 'OPEN', stateReason: null, labels: ['ready-for-agent'] }], resolved: [[2, await resolvedFor(world, 2)]], live: { kind: 'found', value: [] } }]
  const alone: unknown[] = []
  for (const call of calls) alone.push(await callNoun($, 'flow', call))
  reads.clear()
  expect(await callNoun($, 'flow', { form: 'list', calls })).toEqual({ list: alone })
  expect([...reads].filter(([, times]) => times > 1)).toEqual([])
  expect(reads.get(`${records}/s/other.json`)).toBe(1)
})

// contract: a call that observes writes the unit's observed end, so the calls after it in the list read the records again
test('op 1 reads a record again for the calls after an observing one', async (_$, on) => {
  const reads = { count: 0 }
  const world = createWorld(on, checkoutOn('main', ['feat/2-x']), { beforeRead: path => { if (path === `${records}/s/other.json`) reads.count += 1 } })
  await seedUnit(world, 'other', { branch: 'feat/2-x', issues: [2] })
  const mirror: WorkingAgreementFlowCall = { form: 'mirror', session: 'other' }
  // why: the observing call names a field that reads no mirror, so only the two mirror calls are counted.
  await readFlow(world, { form: 'list', calls: [mirror, { form: 'session', fields: ['faults'], observe: true }, mirror] })
  expect(reads.count).toBe(2)
})

// group: The session's own facts
// contract: the session field answers the raw record while the unit's declaration is damaged, which makes only flow absent or unreadable, so one damaged declaration hides nothing but the flow
test('op 1 answers the raw session apart from its flow', async (_$, on) => {
  const world = createWorld(on, checkoutOn('feat/1-x'))
  await world.ready
  const ask = (): Promise<WorkingAgreementFlow> => readFlow(world, { form: 'session', fields: ['session', 'flow'] })
  expect(await ask()).toMatchObject({ session: { kind: 'found', value: { isUnseeded: false, record: { sessionId: 'sid', unit: { branch: 'feat/1-x' } } } }, flow: { kind: 'found', value: 'small-feature' } })
  world.files.set(await declarationFile({ branch: 'feat/1-x', issues: [1] }), 'not json')
  const damaged = await ask()
  expect([damaged.session?.kind, damaged.flow?.kind]).toEqual(['found', 'unreadable'])
})

// contract: stateOwner names the session the engine state holds, which after a session change is another one's, and the mirror form answers another session's record, absent when it wrote none
test('op 1 answers the state\'s owner and another session\'s mirror', async (_$, on) => {
  const world = createWorld(on, checkoutOn('main', ['feat/2-x']))
  await seedUnit(world, 'other', { branch: 'feat/2-x', issues: [2] })
  world.seedChat('renamed', { ...world.sessions.get('sid')!, sessionId: 'sid' })
  world.chat.id = 'renamed'
  expect((await readFlow(world, { form: 'session', fields: ['stateOwner'] })).stateOwner).toEqual({ kind: 'found', value: 'sid' })
  expect((await readFlow(world, { form: 'mirror', session: 'other' })).mirror).toMatchObject({ kind: 'found', value: { sessionId: 'other', unit: { issues: [2] } } })
  expect((await readFlow(world, { form: 'mirror', session: 'nobody' })).mirror).toEqual({ kind: 'absent' })
  world.files.set(`${records}/s/other.json`, 'not json')
  expect((await readFlow(world, { form: 'mirror', session: 'other' })).mirror).toMatchObject({ kind: 'unreadable', why: expect.stringContaining('other.json') })
})

// contract: liveCopy answers the marker's state, github the connection, and modulesAhead the modules ahead of the core, unreadable while a refresh left their order unknown
test('op 1 answers the live copy, the GitHub connection and the modules ahead', async (_$, on) => {
  const world = createWorld(on, checkoutOn('main'))
  await world.ready
  world.files.set('/workspace/.devkit/live.json', JSON.stringify({ state: 'standby' }))
  sessionMemory.modulesAhead = ['outer']
  expect(await readFlow(world, { form: 'session', fields: ['liveCopy', 'github', 'modulesAhead'] })).toEqual({ liveCopy: { kind: 'found', value: { kind: 'not-live', state: 'standby' } },
    github: { kind: 'found', value: 'connected' }, modulesAhead: { kind: 'found', value: ['outer'] } })
  sessionMemory.modulesAhead = null
  expect((await readFlow(world, { form: 'session', fields: ['modulesAhead'] })).modulesAhead).toEqual({ kind: 'unreadable', why: expect.stringContaining('until a new session') })
})

// contract: the named form answers the one branch named for an issue, every match when nothing singles one out, and absent for none
test('op 1\'s named form answers the branch, the matches or none', async (_$, on) => {
  const world = createWorld(on, checkoutOn('main', ['feat/3-y', 'fix/3-z', 'feat/4-a']))
  await world.ready
  const ask = async (issue: number): Promise<WorkingAgreementFlow['named']> => (await readFlow(world, { form: 'named', issue })).named
  expect(await ask(4)).toMatchObject({ kind: 'found', value: { kind: 'found', value: { branch: 'feat/4-a', how: 'named' } } })
  expect(await ask(3)).toEqual({ kind: 'found', value: { kind: 'ambiguous', matches: ['feat/3-y', 'fix/3-z'] } })
  expect(await ask(8)).toEqual({ kind: 'found', value: { kind: 'absent' } })
})

// group: The start form
// contract: the start form names every ancestor and blocker the caller left unresolved in one answer, judges none by the core's own naming rule, and judges once they are passed
test('op 1\'s start form names every missing branch at once, then judges from those passed', async (_$, on) => {
  const world = createWorld(on, checkoutOn('main', ['feat/5-parent', 'feat/6-blocker']))
  await world.ready
  const issue = (number: number): HierarchyIssue => ({ number, state: 'OPEN', stateReason: null, labels: ['ready-for-agent'] })
  const ask = async (resolved: [number, UnitBranch][]): Promise<WorkingAgreementFlow['start']> =>
    (await readFlow(world, { form: 'start', chain: [issue(5)], blockers: [issue(6)], resolved, live: { kind: 'found', value: [] } })).start
  expect(await ask([])).toEqual({ kind: 'found', value: { kind: 'unresolved', issues: [5, 6] } })
  expect(await ask([[5, { kind: 'absent' }]])).toEqual({ kind: 'found', value: { kind: 'unresolved', issues: [6] } })
  expect(await ask([[5, { kind: 'absent' }], [6, { kind: 'absent' }]])).toEqual({ kind: 'found', value: { kind: 'base', blockers: [6], conflicts: [],
    base: { isReady: false, reason: 'its dependency #6 has no unit branch yet' } } })
  expect(await ask([[5, { kind: 'unknown', reason: 'the spawn record is unreadable' }], [6, { kind: 'absent' }]])).toEqual({ kind: 'unreadable', why: 'the spawn record is unreadable' })
})

// contract: a blocker that is a container makes the start form name, in the one answer that names the blocker, its ancestors and every descendant, a grandchild included
test('op 1\'s start form names a container blocker\'s ancestors and descendants at once', async (_$, on) => {
  const world = createWorld(on, checkoutOn('main'), { parents: { 6: 4 }, subIssues: { 6: [{ number: 8, state: 'open', labels: [] }], 8: [{ number: 10, state: 'open', labels: [] }] } })
  await world.ready
  const issue = (number: number): HierarchyIssue => ({ number, state: 'OPEN', stateReason: null, labels: ['ready-for-agent'] })
  const { start } = await readFlow(world, { form: 'start', chain: [issue(5)], blockers: [issue(6)], resolved: [], live: { kind: 'found', value: [] } })
  const named = start?.kind === 'found' && start.value.kind === 'unresolved' ? [...start.value.issues].sort((a, b) => a - b) : start
  expect(named).toEqual([4, 5, 6, 8, 10])
})

// contract: the starts of one list are judged against one read of the open PRs, so when that read fails every start that needs it answers unreadable with the same cause
test('op 1 judges every start of a list against one read of the open PRs', async (_$, on) => {
  const failed = { count: 0 }
  const world = createWorld(on, checkoutOn('main'), { failRun: argv => {
    if (failed.count || !argv.some(arg => arg.includes('pullRequests(states:OPEN'))) return undefined
    failed.count += 1
    return { exitCode: 1, stderr: 'HTTP 401: Bad credentials' }
  } })
  await world.ready
  const start = (blocker: number): WorkingAgreementFlowCall => ({ form: 'start', chain: [], blockers: [{ number: blocker, state: 'OPEN', stateReason: null, labels: ['delivered'] }],
    resolved: [[blocker, { kind: 'absent' }]], live: { kind: 'found', value: [] } })
  const { list } = await readFlow(world, { form: 'list', calls: [start(6), start(7)] })
  expect(list?.map(answer => answer.start)).toEqual([6, 7].map(blocker => ({ kind: 'unreadable', why: expect.stringMatching(new RegExp(`#${blocker} is delivered is unknown: .*Bad credentials`)) as unknown })))
})

// contract: the branch-declaration form judges the unit declared on that branch, not this session's
test('op 1\'s branch-declaration form answers the unit declared on the branch', async (_$, on) => {
  const world = createWorld(on, checkoutOn('feat/1-x', ['feat/2-x']))
  await seedUnit(world, 'other', { branch: 'feat/2-x', issues: [2] }, { base: 'm0', baseBranch: 'main' })
  const answer = await readFlow(world, { form: 'branch-declaration', branch: 'feat/2-x', fields: ['unit.declaredBase', 'unit.sessions'] })
  expect(answer['unit.declaredBase']).toEqual({ kind: 'found', value: { declaredBase: 'm0', baseBranch: 'main' } })
  expect(answer['unit.sessions']).toEqual({ kind: 'found', value: [{ id: 'other', handoff: null }] })
})

// contract: the branch form answers each declaration on the branch, with whether it is ahead, where it landed and whether it is released each only when named, and the unit fields are unreadable naming the forms that name one unit
test('op 1\'s branch form answers its declarations, and a unit field names the forms to use', async (_$, on) => {
  const world = createWorld(on, checkoutOn('feat/1-x', ['feat/2-x']))
  await seedUnit(world, 'other', { branch: 'feat/2-x', issues: [2] }, { base: 'm0', baseBranch: 'main' })
  const answer = await readFlow(world, { form: 'branch', branch: 'feat/2-x', fields: ['unit.identity', 'ahead', 'landing', 'released'] })
  expect(answer.branch).toEqual({ kind: 'found', value: { declarations: [{ identity: { branch: 'feat/2-x', issues: [2] }, ahead: false, landing: null, released: false }] } })
  expect(answer['unit.identity']).toMatchObject({ kind: 'unreadable', why: expect.stringContaining('unit, branch-declaration or issue form') })
  expect((await readFlow(world, { form: 'branch', branch: 'feat/2-x', fields: [] })).branch).toEqual({ kind: 'found', value: { declarations: [{ identity: { branch: 'feat/2-x', issues: [2] } }] } })
})

// contract: a branch form that names neither ahead nor landing reads no tip, so a deleted branch still answers its declarations
test('op 1\'s branch form answers the declarations of a deleted branch when it names no judgement against the tip', async (_$, on) => {
  const world = createWorld(on, checkoutOn('feat/1-x'))
  await seedUnit(world, 'other', { branch: 'feat/2-x', issues: [2] }, { base: 'm0', baseBranch: 'main' })
  expect((await readFlow(world, { form: 'branch', branch: 'feat/2-x', fields: ['released'] })).branch)
    .toEqual({ kind: 'found', value: { declarations: [{ identity: { branch: 'feat/2-x', issues: [2] }, released: false }] } })
})

// contract: the branch form's unsettled names a descendant with no unit, and judges a descendant by the unit branch the caller resolved for it instead
test('op 1\'s branch form answers its unsettled descendants, judged from the resolutions given', async (_$, on) => {
  const world = createWorld(on, checkoutOn('feat/1-x', ['feat/2-x']), { parents: { 9: 2 } })
  await seedUnit(world, 'other', { branch: 'feat/2-x', issues: [2] })
  expect((await readFlow(world, { form: 'branch', branch: 'feat/2-x', fields: ['unsettled'] })).branch)
    .toMatchObject({ kind: 'found', value: { unsettled: [{ issue: 9, state: 'no unit' }] } })
  // why: a unit branch that is the holder's own settles the issue there, which the core's own resolution, finding no branch, never gives.
  expect((await readFlow(world, { form: 'branch', branch: 'feat/2-x', resolved: [[9, { kind: 'found', value: { branch: 'feat/2-x', session: null, isSpawned: true } }]], fields: ['unsettled'] })).branch)
    .toMatchObject({ kind: 'found', value: { unsettled: [] } })
})

// contract: the unit form names one unit by its exact identity on a branch that holds two declarations, which the branch-declaration form refuses, naming the unit form
test('op 1\'s unit form names one unit of a branch holding two', async (_$, on) => {
  const world = createWorld(on, checkoutOn('feat/1-x', ['feat/2-x']))
  await seedUnit(world, 'other', { branch: 'feat/2-x', issues: [2] }, { base: 'm0', baseBranch: 'main' })
  await seedUnit(world, 'third', { branch: 'feat/2-x', issues: [3] }, { base: 'm1', baseBranch: 'main' })
  expect((await readFlow(world, { form: 'branch-declaration', branch: 'feat/2-x', fields: ['unit.declaredBase'] }))['unit.declaredBase'])
    .toMatchObject({ kind: 'unreadable', why: expect.stringContaining('name one with the unit form') })
  expect((await readFlow(world, { form: 'unit', identity: { branch: 'feat/2-x', issues: [3] }, fields: ['unit.declaredBase'] }))['unit.declaredBase'])
    .toEqual({ kind: 'found', value: { declaredBase: 'm1', baseBranch: 'main' } })
})

// contract: unit.declaredBase, unit.declaration, unit.sessions and unit.redVerifies are answered from the unit's identity alone, through the issue form too, while a field that needs the session speaking for the unit is unreadable as its succession has no head
test('op 1 answers the identity fields while the speaking session cannot be read', async (_$, on) => {
  const world = createWorld(on, checkoutOn('main', ['feat/2-x']))
  const identity = { branch: 'feat/2-x', issues: [2] }
  await seedUnit(world, 'other', identity, { base: 'm0', baseBranch: 'main' })
  await seedUnit(world, 'twin', identity, { base: 'm0', baseBranch: 'main' })
  const answer = await readFlow(world, { form: 'issue', issue: 2, resolved: await resolvedFor(world, 2), fields: ['unit.position', 'unit.declaredBase', 'unit.declaration', 'unit.sessions', 'unit.redVerifies'] })
  expect(answer['unit.position']).toMatchObject({ kind: 'unreadable', why: expect.any(String) })
  expect(answer['unit.sessions']).toEqual({ kind: 'found', value: expect.arrayContaining([{ id: 'other', handoff: null }]) })
  expect(answer['unit.declaredBase']).toEqual({ kind: 'found', value: { declaredBase: 'm0', baseBranch: 'main' } })
  expect(answer['unit.declaration']).toEqual({ kind: 'found', value: { identity, flow: 'small-feature', generation: null } })
  expect(answer['unit.redVerifies']).toEqual({ kind: 'found', value: 0 })
})

// contract: unit.identity, unit.declaration and unit.succession answer found for a declared unit, absent for an issue with no unit branch, and unreadable for an unreadable declaration; a failed mirror listing makes unit.succession unreadable, marked shared
test('op 1 answers unit.identity, unit.declaration and unit.succession found, absent or unreadable', async (_$, on) => {
  const identity = { branch: 'feat/2-x', issues: [2] }
  const fields: WorkingAgreementFlowCall['fields'] = ['unit.identity', 'unit.declaration', 'unit.succession']
  const world = createWorld(on, checkoutOn('main', ['feat/2-x']))
  await seedUnit(world, 'other', identity)
  const found = await readFlow(world, { form: 'unit', identity, fields })
  expect(found['unit.identity']).toMatchObject({ kind: 'found', value: { identity, flow: 'small-feature', generation: null } })
  expect(found['unit.declaration']).toEqual({ kind: 'found', value: { identity, flow: 'small-feature', generation: null } })
  expect(found['unit.succession']).toMatchObject({ kind: 'found', value: { kind: 'valid', head: { id: 'other' } } })
  const absent = await readFlow(world, { form: 'issue', issue: 8, resolved: await resolvedFor(world, 8), fields })
  expect([absent['unit.identity'], absent['unit.declaration'], absent['unit.succession']]).toEqual([{ kind: 'absent' }, { kind: 'absent' }, { kind: 'absent' }])
  world.files.set(await declarationFile(identity), 'not json')
  const unreadable = await readFlow(world, { form: 'unit', identity, fields: ['unit.identity', 'unit.declaration'] })
  expect([unreadable['unit.identity']?.kind, unreadable['unit.declaration']?.kind]).toEqual(['unreadable', 'unreadable'])
  const unlisted = createWorld(on, checkoutOn('main', ['feat/2-x']), { listFails: directory => directory === `${records}/s` })
  await seedUnit(unlisted, 'other', identity)
  expect((await readFlow(unlisted, { form: 'unit', identity, fields: ['unit.succession'] }))['unit.succession']).toMatchObject({ kind: 'unreadable', isShared: true })
})

/**
 * Seeds the delegated child `a` (issue 2) and gives its unit a lifetime, so a position read of it at a tip can record its observed end.
 * @param on - The hook registrar.
 * @returns The coordinator's world.
 */
async function arrangeChild(on: Parameters<typeof createWorld>[0]): Promise<World> {
  const world = createWorld(on, gatedCheckout(), { session: coordinator, ...gateOptions })
  await seedDelegatedChild(world)
  await seedGeneration(world, { branch: 'a', issues: [2] }, 'child:a:1')
  const mirror = `${records}/s/child.json`
  const seeded = JSON.parse(world.files.get(mirror)!) as { units: object[] }
  world.files.set(mirror, JSON.stringify({ ...seeded, units: seeded.units.map(entry => ({ ...entry, generation: 'child:a:1' })) }))
  await world.clock.settle()
  return world
}

// contract: unit.position judges the unit at the tip given, and with observe its observed end for that tip is on disk when the answer returns; without observe none is written
test('op 1\'s unit.position judges at the pinned tip, recording the observed end only with observe', async (_$, on) => {
  const world = await arrangeChild(on)
  const plain = await readFlow(world, { form: 'issue', issue: 2, resolved: await resolvedFor(world, 2), fields: ['unit.position'], tip: tipA })
  expect(plain['unit.position']).toMatchObject({ kind: 'found', value: { slice: { end: tipA } } })
  expect(await readObservedEndFile(world, { branch: 'a', issues: [2] }, 'sid')).toBeUndefined()
  await readFlow(world, { form: 'issue', issue: 2, resolved: await resolvedFor(world, 2), fields: ['unit.position'], tip: tipA, observe: true })
  expect(await readObservedEndFile(world, { branch: 'a', issues: [2] }, 'sid')).toBe(tipA)
})

// contract: unit.position answers, beside the step, whether the current step waits on an approval and the user-only command it waits on, the Verify fact and the approval Verify waits on with its config blob, the branch the unit's base was recorded from and the slice's tree, each always answered
test('op 1\'s unit.position answers the approval, Verify, base branch and tree fields', async (_$, on) => {
  const world = createWorld(on, delegationCheckout(), { session: coordinator, verifyFile, approvedConfig: '{}' })
  await seedUnit(world, 'unit-1', { branch: 'par', issues: [1] }, { skips: ['grill', 'spec', 'code'].map(step => ({ step, reason: 'covered' })) })
  const read = (await readFlow(world, { form: 'issue', issue: 1, resolved: await resolvedFor(world, 1), fields: ['unit.position'] }))['unit.position']
  expect(read).toMatchObject({ kind: 'found', value: { current: { step: { id: 'verify' }, isWaitingApproval: true, command: null },
    verify: { isWaitingApproval: true, approval: expect.stringContaining(approvalCommand()), approvalBlob: expect.stringContaining(verifyId()) } } })
  const value = read?.kind === 'found' ? read.value : null
  // why: this unit records no base branch, which the position answers as null, never leaves out.
  expect([typeof value?.verify.fact, value?.baseBranch, typeof value?.slice?.tree]).toEqual(['string', null, 'string'])
})

// contract: declarers answers, through the session form only, every session whose mirror declares a unit under whatever identity, with the branch and the issues it declares, so a caller filters it by issue; the issue form answers none; and it is unreadable, never empty, when the mirrors cannot be listed
test('op 1\'s declarers answers every declaring session with its issues, through the session form, or unreadable', async (_$, on) => {
  const world = createWorld(on, checkoutOn('main', ['feat/2-x', 'feat/2-y']))
  await seedUnit(world, 'other', { branch: 'feat/2-x', issues: [2] })
  await seedUnit(world, 'twin', { branch: 'feat/2-y', issues: [2, 5] })
  const found = (await readFlow(world, { form: 'session', fields: ['declarers'] })).declarers
  expect(found?.kind).toBe('found')
  const declarers = (found?.kind === 'found' ? found.value : []) as { id: string; branch: string; issues?: number[] }[]
  expect([...declarers].sort((a, b) => a.id.localeCompare(b.id)))
    .toEqual([{ id: 'other', branch: 'feat/2-x', issues: [2] }, { id: 'sid', branch: 'main', issues: expect.any(Array) }, { id: 'twin', branch: 'feat/2-y', issues: [2, 5] }])
  expect(declarers.filter(({ issues }) => issues?.includes(5)).map(({ id }) => id)).toEqual(['twin'])
  const issueForm = await readFlow(world, { form: 'issue', issue: 2, resolved: await resolvedFor(world, 2), fields: ['declarers'] })
  expect(issueForm.declarers).toBeUndefined()
  const unlisted = createWorld(on, checkoutOn('main', ['feat/2-x']), { listFails: directory => directory === `${records}/s` })
  await seedUnit(unlisted, 'other', { branch: 'feat/2-x', issues: [2] })
  expect((await readFlow(unlisted, { form: 'session', fields: ['declarers'] })).declarers).toMatchObject({ kind: 'unreadable', why: expect.any(String) })
})

// contract: unit.diagnose answers that Diagnose waits for approval, and with an approval the diagnosis comment and the red it pins: pinned for the cited red, unmatched for a red recorded nowhere before it
test('op 1\'s unit.diagnose answers the wait and, with an approval, the pinned red', async (_$, on) => {
  const diagnosis = { url: 'https://github.com/o/r/issues/3#issuecomment-10', createdAt: new Date(3).toISOString(), body: 'Cause: x. Red: ./check' }
  const world = createWorld(on, { branch: 'feat' }, { session: { flow: 'fix', issues: [3], info: { 3: { title: 'bug', labels: ['ready-for-agent'] } } },
    unit: { runs: [diagnoseRuns[0]!] }, comments: { 3: [diagnosis] }, issueLabels: { 3: ['ready-for-agent'] } })
  await world.ready
  const read = async (cited?: string[]): Promise<WorkingAgreementFlow['unit.diagnose']> =>
    (await readFlow(world, { form: 'session', fields: ['unit.diagnose'], ...cited ? { approve: { diagnosis: diagnosis.url, cited } } : {} }))['unit.diagnose']
  expect(await read()).toMatchObject({ kind: 'found', value: { isWaitingApproval: true } })
  expect(await read(diagnoseRuns[0]!.argv)).toMatchObject({ kind: 'found', value: { diagnosisUrl: diagnosis.url, red: { kind: 'pinned', argv: diagnoseRuns[0]!.argv } } })
  expect(await read(['./other'])).toMatchObject({ kind: 'found', value: { red: { kind: 'unmatched' } } })
})
