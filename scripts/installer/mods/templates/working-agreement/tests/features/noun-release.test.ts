import { expect } from 'claude-code/testing'
import { pruneRecords } from '../../hooks/core/pruning'
import { test } from '../support/kit'
import { seedUnit } from '../support/parallel-worktrees'
import { coordinatorHost, createTestPort, createWorld, declarationFile, records, deleteHostRecord, seedHostRecord } from '../support/world'
import type { Checkout, Options, World } from '../support/world'

/** The unit op 6 releases. */
const unit = { branch: 'feat/2-x', issues: [2] }

/** The branch's list of settled handoff notices. */
const reported = `${records}/reported/${encodeURIComponent(unit.branch)}.json`

/** A repository whose main and the unit branch are at m0. */
const checkout: Checkout = { branch: 'main', graph: { commits: { m0: { parents: [], files: { 'src/a.ts': 'a0' } } }, refs: { main: 'm0', 'origin/main': 'm0', [unit.branch]: 'm0' } } }

/**
 * Builds a world holding the unit declared by the session `other`, whose process is recorded live or ended.
 * @param on - The hook registrar.
 * @param isLive - Whether the session's process still runs.
 * @param options - World options.
 * @returns The world.
 */
async function arrange(on: Parameters<typeof createWorld>[0], isLive = false, options: Options = {}): Promise<World> {
  const world = createWorld(on, checkout, options)
  await seedUnit(world, 'other', unit)
  seedHostRecord(world, 'other', JSON.stringify(isLive ? coordinatorHost : { ...coordinatorHost, pid: 999, pidStart: '1' }))
  return world
}

// contract: op 6 releases a unit whose session ended, removing its declaration first and its session's mirror last, and answers the removed paths in that order
test('op 6 releases a unit, its mirror last', async (_$, on) => {
  const world = await arrange(on)
  const answer = await createTestPort(world).releaseUnit({ issue: 2, branch: unit.branch, sessions: ['other'] })
  const declaration = await declarationFile(unit)
  expect(answer).toEqual({ kind: 'released', removed: [declaration, `${records}/s/other.json`], leftovers: [], left: [] })
  expect(world.files.has(declaration)).toBe(false)
  expect(world.files.has(`${records}/s/other.json`)).toBe(false)
})

// contract: op 6 with a max moves at most that many paths, answering the rest as left in its order, and a later call moves the next one
test('op 6 with max 1 moves one path per call, naming the rest as left', async (_$, on) => {
  const world = await arrange(on)
  const declaration = await declarationFile(unit)
  const call = { issue: 2, branch: unit.branch, sessions: ['other'], max: 1 }
  expect(await createTestPort(world).releaseUnit(call)).toEqual({ kind: 'released', removed: [declaration], leftovers: [], left: [`${records}/s/other.json`] })
  expect(world.files.has(`${records}/s/other.json`)).toBe(true)
  expect(await createTestPort(world).releaseUnit(call)).toEqual({ kind: 'released', removed: [`${records}/s/other.json`], leftovers: [], left: [] })
  expect(await createTestPort(world).releaseUnit(call)).toEqual({ kind: 'released', removed: [], leftovers: [], left: [] })
})

// contract: op 6 refuses, removing nothing, while a session of the unit runs or while another unit is declared on its branch
test('op 6 refuses while the unit\'s session runs or another unit is declared on its branch', async (_$, on) => {
  const live = await arrange(on, true)
  expect(await createTestPort(live).releaseUnit({ issue: 2, branch: unit.branch, sessions: ['other'] }))
    .toEqual({ kind: 'refused', why: expect.stringContaining('session other still runs: end that session first') })
  expect(live.files.has(await declarationFile(unit))).toBe(true)
  const shared = await arrange(on)
  await seedUnit(shared, 'six', { branch: unit.branch, issues: [6] })
  expect(await createTestPort(shared).releaseUnit({ issue: 2, branch: unit.branch, sessions: ['other'] }))
    .toEqual({ kind: 'refused', why: expect.stringContaining('#6') })
  expect(shared.files.has(await declarationFile(unit))).toBe(true)
})

// contract: op 6 stops at a removal that fails, naming the path and the kind failed, with what it removed and what is left in order
test('op 6 stops on a failed removal, naming the path and what is left', async (_$, on) => {
  const world = await arrange(on, false, { renameFails: target => target.startsWith(`${records}/s/.tmp-`) })
  const answer = await createTestPort(world).releaseUnit({ issue: 2, branch: unit.branch, sessions: ['other'] })
  expect(answer).toEqual({ kind: 'stopped', removed: [await declarationFile(unit)], leftovers: [], path: `${records}/s/other.json`, left: [`${records}/s/other.json`],
    stop: 'failed', text: expect.stringContaining(`cannot move ${records}/s/other.json`) })
})

// contract: op 6 removes the branch's list of settled handoff notices with the unit's records, before the mirror
test('op 6 releases the branch\'s reported notices with the unit', async (_$, on) => {
  const world = await arrange(on)
  world.files.set(reported, '[]')
  const answer = await createTestPort(world).releaseUnit({ issue: 2, branch: unit.branch, sessions: ['other'] })
  expect(answer).toEqual({ kind: 'released', removed: [await declarationFile(unit), reported, `${records}/s/other.json`], leftovers: [], left: [] })
  expect(world.files.has(reported)).toBe(false)
})

for (const [name, host, words] of [
  ['cannot be read', 'not json', 'as its host record cannot be read'],
  ['names a process of another pid namespace', JSON.stringify({ ...coordinatorHost, pidns: 'pid:[4026532999]' }), 'cannot be matched to this session\'s pid namespace and boot'],
] as const) {
  // group: A session's host record
  // contract: op 6 refuses, removing nothing, a session whose host record exists but cannot be read or matched to this host, naming the session and its host record
  test(`op 6 refuses a session whose host record ${name}`, async (_$, on) => {
    const world = await arrange(on)
    seedHostRecord(world, 'other', host)
    const answer = await createTestPort(world).releaseUnit({ issue: 2, branch: unit.branch, sessions: ['other'] })
    expect(answer).toEqual({ kind: 'refused', why: expect.stringContaining(`whether #2's session other ended is unknown`) })
    expect(answer).toEqual({ kind: 'refused', why: expect.stringContaining(words) })
    expect(answer).toEqual({ kind: 'refused', why: expect.stringContaining(`${records}/host/other.json`) })
    expect(world.files.has(await declarationFile(unit))).toBe(true)
    expect(world.files.has(`${records}/s/other.json`)).toBe(true)
  })

  // contract: op 6's probe form refuses that session too, removing nothing, so its caller closes no workspace and moves no checkout or branch first
  test(`op 6's probe refuses a session whose host record ${name}`, async (_$, on) => {
    const world = await arrange(on)
    seedHostRecord(world, 'other', host)
    const answer = await createTestPort(world).releaseUnit({ issue: 2, branch: unit.branch, sessions: ['other'], probe: true })
    expect(answer).toEqual({ kind: 'refused', why: expect.stringContaining(words) })
    expect(answer).toEqual({ kind: 'refused', why: expect.stringContaining(`${records}/host/other.json`) })
    expect(world.files.has(await declarationFile(unit))).toBe(true)
    expect(world.files.has(`${records}/s/other.json`)).toBe(true)
  })
}

// contract: op 6 releases a unit whose session has no host record, as it never recorded a process its caller did not already judge
test('op 6 releases a unit whose session has no host record', async (_$, on) => {
  const world = await arrange(on)
  deleteHostRecord(world, 'other')
  expect(await createTestPort(world).releaseUnit({ issue: 2, branch: unit.branch, sessions: ['other'] }))
    .toEqual({ kind: 'released', removed: [await declarationFile(unit), `${records}/s/other.json`], leftovers: [], left: [] })
})

// contract: op 6 refuses, removing nothing, while a core path it would remove can be proven neither present nor absent, naming the path; its probe form answers that refusal too, and otherwise clear, removing nothing, whether or not the session still runs
test('op 6 and its probe form refuse on an unreadable core path, and the probe answers clear otherwise', async (_$, on) => {
  const unread = await arrange(on, false, { listFails: directory => directory === `${records}/reported`, statFails: path => path === reported })
  unread.files.set(reported, '[]')
  const refusal = { kind: 'refused', why: `${reported} could not be read, so whether the release must remove it is unknown; check ${reported}; nothing was removed` }
  expect(await createTestPort(unread).releaseUnit({ issue: 2, branch: unit.branch, sessions: ['other'] })).toEqual(refusal)
  expect(await createTestPort(unread).releaseUnit({ issue: 2, branch: unit.branch, sessions: ['other'], probe: true })).toEqual(refusal)
  expect(unread.files.has(await declarationFile(unit))).toBe(true)
  const live = await arrange(on, true)
  expect(await createTestPort(live).releaseUnit({ issue: 2, branch: unit.branch, sessions: ['other'], probe: true })).toEqual({ kind: 'clear' })
  expect(live.files.has(await declarationFile(unit))).toBe(true)
  expect(live.files.has(`${records}/s/other.json`)).toBe(true)
})

// contract: the prune removes a branch's list of settled handoff notices once no declaration is on that branch, and keeps the list of a declared branch
test('the prune removes the reported notices of a branch with no declaration', async (_$, on) => {
  const world = await arrange(on)
  const orphan = `${records}/reported/${encodeURIComponent('feat/9-gone')}.json`
  world.files.set(reported, '[]')
  world.files.set(orphan, '[]')
  await pruneRecords(createTestPort(world))
  expect(world.files.has(orphan)).toBe(false)
  expect(world.files.has(reported)).toBe(true)
})

// contract: op 6 stops with the kind unknown when a removal's call goes unanswered
test('op 6 stops unknown on an unanswered removal', async (_$, on) => {
  const world = await arrange(on, false, { beforeRun: argv => { if (argv[0] === 'mv' && argv[3] === `${records}/s/other.json`) throw new Error('the process call rejected') } })
  expect(await createTestPort(world).releaseUnit({ issue: 2, branch: unit.branch, sessions: ['other'] }))
    .toMatchObject({ kind: 'stopped', path: `${records}/s/other.json`, stop: 'unknown' })
})
