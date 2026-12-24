import { expect } from 'claude-code/testing'

import { coordinator } from '../support/builders'
import { callModTool } from '../support/helpers'
import { readGateFile } from '../support/gates'
import { test } from '../support/kit'
import { coveredSkips, gatedCheckout, gateOptions, seedSpawnedChild, seedUnit, tipA } from '../support/parallel-worktrees'
import { buildScope, coordinatorHost, createWorld, delegatedFile, markSpawned, records, scopeFile, seedHostRecord } from '../support/world'
import type { Checkout, Options, World } from '../support/world'

/**
 * Arranges child `a` of `par` with no unit session seeded, its parent spawned, the coordinator's scope over issues 1 and 2 and the child's delegated commits.
 * @param on - The hook registrar.
 * @param parents - The native parents of issues outside the scope.
 * @param beforeRun - The probe the world runs before each process call.
 * @returns The live checkout and the world.
 */
async function arrangeChild(on: Parameters<typeof createWorld>[0], parents: Record<number, number> = {}, beforeRun?: Options['beforeRun']): Promise<{ live: Checkout; world: World }> {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, parents, ...beforeRun ? { beforeRun } : {} })
  await world.ready
  await seedUnit(world, 'parent', { branch: 'par', issues: [1] }, { skips: coveredSkips() })
  markSpawned(world, [1], 'parent')
  world.files.set(scopeFile('sid'), buildScope('sid', [1, 2]))
  for (const sha of ['a1', tipA]) world.files.set(delegatedFile(sha), JSON.stringify({ v: 1, key: sha, sha, branch: 'a' }))
  return { live, world }
}

/** The child unit's entry fields: past Commit, cut from `par` at `p1`. */
const finished = () => ({ skips: coveredSkips(), base: 'p1', baseBranch: 'par' })

// contract: a unit of two issues whose spawn records name different sessions, both declaring the child branch, is refused before any gate, naming both sessions
test('a child whose two issues\' spawn records name different sessions on its branch is refused, naming both', async ($, on) => {
  const { live, world } = await arrangeChild(on, { 21: 2 })
  const identity = { branch: 'a', issues: [2, 21] }
  await seedUnit(world, 'first', identity, finished())
  await seedUnit(world, 'second', identity, finished())
  markSpawned(world, [2], 'first')
  markSpawned(world, [21], 'second')
  const merged = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  expect(merged.isError).toBe(true)
  expect(merged.text).toContain('first')
  expect(merged.text).toContain('second')
  expect(merged.text).toContain('nothing was merged and no ref moved')
  expect(live.graph?.refs.par).toBe('p1')
  expect(readGateFile(world)).toBeUndefined()
})

// contract: a child whose spawn record names a session that declares another unit on the same branch is no delegated pair, named with that session, whatever other mirror declares the child's unit
test('a child whose spawn record names a session of another unit on its branch is refused as no known pair, naming the session', async ($, on) => {
  const { live, world } = await arrangeChild(on)
  await seedUnit(world, 'child', { branch: 'a', issues: [2] }, finished())
  await seedUnit(world, 'other', { branch: 'a', issues: [3] }, finished())
  markSpawned(world, [2], 'other')
  const merged = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  expect(merged.isError).toBe(true)
  expect(merged.text).toContain('no delegated child/parent pair the mod knows')
  expect(merged.text).toContain('other')
  expect(live.graph?.refs.par).toBe('p1')
  expect(readGateFile(world)).toBeUndefined()
})

// contract: a child whose spawn record names a session with no mirror is refused with the unit-session resolver's own words, naming that session, though a predecessor's mirror declares the child
test('a child whose spawn record names a session with no record is refused naming it, though a predecessor\'s mirror declares the child', async ($, on) => {
  const { live, world } = await arrangeChild(on)
  await seedUnit(world, 'child', { branch: 'a', issues: [2] }, finished())
  markSpawned(world, [2], 'gone')
  const merged = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  expect(merged.isError).toBe(true)
  expect(merged.text).toContain('#2\'s spawned unit session gone has no unit record yet')
  expect(live.graph?.refs.par).toBe('p1')
  expect(readGateFile(world)).toBeUndefined()
})

for (const [name, mirror, failRead] of [
  ['is not valid JSON', '{', false],
  ['holds valid JSON that is no session record', JSON.stringify({ v: 1, sessionId: 7 }), false],
  ['cannot be read from disk', undefined, true],
] as const) {
  // contract: a child whose spawn record's session mirror is unreadable — malformed, of an invalid shape or failing its read — is refused naming that file, with no gate and no ref moved
  test(`a child whose spawn session's mirror ${name} is refused naming the file`, async ($, on) => {
    const path = `${records}/s/child.json`
    const live = gatedCheckout()
    const world = createWorld(on, live, { session: coordinator, ...gateOptions, ...failRead ? { failRead: (read: string) => read === path } : {} })
    await seedSpawnedChild(world)
    if (mirror !== undefined) world.files.set(path, mirror)
    expect(world.files.has(path)).toBe(true)
    const merged = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
    expect(merged.isError).toBe(true)
    expect(merged.text).toContain(path)
    expect(live.graph?.refs.par).toBe('p1')
    expect(readGateFile(world)).toBeUndefined()
  })
}

// contract: a child whose spawn record's session has ended is judged from that session's mirror and reaches the gate, never refused for being dead
test('a child whose spawned session has ended is judged from its mirror and reaches the gate', async ($, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions })
  await seedSpawnedChild(world)
  seedHostRecord(world, 'child', JSON.stringify({ ...coordinatorHost, pid: 999, pidStart: '1' }))
  expect((await callModTool($, 'merge_child', { child: 'a', tip: tipA })).text).toContain('gate queued for par')
})

// contract: a spawn record rebound to a continuation between the session a child is judged from and the lifetime its merge binds is refused before any gate, naming both sessions, never merged on the predecessor's facts
test('a child whose spawn record is rebound to its continuation mid-call is refused, never judged from the predecessor', async ($, on) => {
  const probe: { world?: World; isArmed: boolean } = { isArmed: false }
  // why: the native parent read of the child's issue, outside the scope, falls between the session's selection and the lifetime read, as a concurrent rebind may.
  const { live, world } = await arrangeChild(on, { 21: 2, 2: 1 }, argv => {
    if (!probe.isArmed || !argv.some(arg => arg.includes('issue(number:21){number parent'))) return
    probe.isArmed = false
    markSpawned(probe.world!, [21], 'next')
  })
  probe.world = world
  const identity = { branch: 'a', issues: [21] }
  await seedUnit(world, 'old', identity, finished())
  await seedUnit(world, 'next', identity, { base: 'p1', baseBranch: 'par' })
  markSpawned(world, [21], 'old')
  probe.isArmed = true
  const merged = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  expect(probe.isArmed).toBe(false)
  expect(merged.isError).toBe(true)
  expect(merged.text).toContain('judged from session old')
  expect(merged.text).toContain('now names next')
  expect(live.graph?.refs.par).toBe('p1')
  expect(readGateFile(world)).toBeUndefined()
})
