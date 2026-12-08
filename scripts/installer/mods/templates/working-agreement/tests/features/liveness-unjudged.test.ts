import { expect } from 'claude-code/testing'

import { renewModuleState } from '../../hooks/lib/module-state'
import { holdSpawnLock, releaseSpawnLock } from '../support/helpers'
import { test } from '../support/kit'
import { arrange, deadReport, reports, spawnFile, spawnLock, stallFile, standClose, sweep, tokenFile, unitProcess } from '../support/liveness-lifecycle'
import { unitSession } from '../support/mail'
import type { World } from '../support/world'

/** When the standing closes of these tests were dispatched, apart from the world's clock. */
const closedAt = '2026-01-01T00:00:00.000Z'
/** Each close origin with the recovery its report names. */
const recoveries = [['merge', 'run merge_child for #12\'s branch again'], ['retire', 'retire_unit 12'], ['escalate', 'escalate_unit 12'], ['spawn', 'spawn 12']]

/**
 * Words the report of issue 12's run of unjudged sweeps.
 * @param since - When the run began.
 * @param reason - Why the sweeps judged nothing.
 * @returns The report.
 */
const unjudgedReport = (since: string, reason: string): string => `#12: cannot tell: unjudged since ${since}: ${reason}`

/**
 * Reads the world's clock as an ISO time.
 * @param world - The world.
 * @returns The time.
 */
const isoNow = (world: World): string => new Date(world.clock.now()).toISOString()

/**
 * Runs sweeps one after another, each under a hold of the spawn lock by the next holder in turn.
 * @param world - The world.
 * @param holders - The holders' ids, one per sweep.
 * @returns Once they ran.
 */
async function sweepHeldBy(world: World, holders: string[]): Promise<void> {
  const [holder, ...rest] = holders
  if (holder === undefined) return
  const ticket = world.hostLocks.seed(spawnLock, holder)
  await sweep(world, 1)
  world.hostLocks.end(spawnLock, ticket)
  await sweepHeldBy(world, rest)
}

for (const [origin, recovery] of recoveries) {
  // group: Close unconfirmed
  // contract: a listed unit whose spawn record holds a dispatched close, its process ended, gets no stall or dead verdict on valid sweeps, and the sixth tells the coordinator once that it cannot tell since the close's time, naming the origin's recovery
  test(`a listed unit with a standing ${origin} close is told once on the sixth sweep, naming its recovery`, async (_$, on) => {
    const { world } = arrange(on)
    standClose(world, origin ?? '', closedAt)
    world.files.delete(`/proc/${unitProcess.pid}/stat`)
    await sweep(world, 5)
    expect(reports(world)).toEqual([])
    await sweep(world, 3)
    expect(reports(world)).toEqual([unjudgedReport(closedAt, `close unconfirmed; ${recovery ?? ''}`)])
  })
}

// contract: a unit herdr no longer lists whose spawn record still holds a dispatched close is counted, not dropped, and the sixth sweep tells the coordinator once
test('an unlisted unit with a standing close is counted and told once on the sixth sweep', async (_$, on) => {
  const { world, herdr } = arrange(on)
  herdr.workspaces.length = 0
  standClose(world, 'retire', closedAt)
  await sweep(world, 5)
  expect(reports(world)).toEqual([])
  await sweep(world, 2)
  expect(reports(world)).toEqual([unjudgedReport(closedAt, 'close unconfirmed; retire_unit 12')])
})

// contract: a valid, lock-free, token-stable sweep whose unit holds a standing close counts as unjudged and does not reset the run, so five sweeps discarded for a hold and that sweep give the report on it, naming the run's first time
test('a valid sweep with a standing close does not reset the run of discarded sweeps', async (_$, on) => {
  const { world } = arrange(on)
  const since = isoNow(world)
  holdSpawnLock(world)
  await sweep(world, 5)
  releaseSpawnLock(world)
  standClose(world, 'merge', closedAt)
  expect(reports(world)).toEqual([])
  await sweep(world, 1)
  expect(reports(world)).toEqual([unjudgedReport(since, 'close unconfirmed; run merge_child for #12\'s branch again')])
})

// group: Holders
// contract: six sweeps in a row discarded for holds by alternating holders give one report naming the holder that held the lock at the sixth sweep's last lock read
test('alternating holders give one report naming the last holder', async (_$, on) => {
  const { world } = arrange(on)
  const since = isoNow(world)
  await sweepHeldBy(world, ['sess-a', 'sess-b', 'sess-a', 'sess-b', 'sess-a', 'sess-b'])
  expect(reports(world)).toEqual([unjudgedReport(since, 'its observations overlapped spawn-lock holds (holder sess-b)')])
})

// contract: a holder with an empty id is reported as an unknown holder
test('a holder with an empty id is named an unknown holder', async (_$, on) => {
  const { world } = arrange(on)
  const since = isoNow(world)
  await sweepHeldBy(world, ['', '', '', '', '', ''])
  expect(reports(world)).toEqual([unjudgedReport(since, 'its observations overlapped spawn-lock holds (unknown holder)')])
})

// contract: sweeps discarded only because the lifecycle token changed, the lock free at both samples, name no holder
test('token-only changes name no holder', async (_$, on) => {
  const bump = { count: 0 }
  const held: { world?: World } = {}
  const { world } = arrange(on, { beforeRun: argv => {
    if (!argv.join(' ').startsWith('herdr workspace list') || !held.world) return
    bump.count += 1
    held.world.files.set(tokenFile, JSON.stringify({ v: 1, token: `t${bump.count}` }))
  } })
  held.world = world
  const since = isoNow(world)
  await sweep(world, 6)
  expect(reports(world)).toEqual([unjudgedReport(since, 'its observations overlapped spawn-lock holds')])
})

// group: Reloads and recovery
// contract: a run already told is not told again in the same episode after a reload
test('a reload after the report sends no second report in the episode', async (_$, on) => {
  const { world } = arrange(on)
  holdSpawnLock(world)
  await sweep(world, 6)
  expect(reports(world)).toHaveLength(1)
  renewModuleState()
  await sweep(world, 4)
  expect(reports(world)).toHaveLength(1)
})

// contract: a run counted across a reload is told on its sixth sweep, the third after a reload that followed three, naming the run's first time
test('a reload before the report keeps the count and the first time', async (_$, on) => {
  const { world } = arrange(on)
  const since = isoNow(world)
  holdSpawnLock(world)
  await sweep(world, 3)
  await world.clock.advance(60000)
  renewModuleState()
  await sweep(world, 2)
  expect(reports(world)).toEqual([])
  await sweep(world, 1)
  expect(reports(world)).toEqual([unjudgedReport(since, 'its observations overlapped spawn-lock holds (holder holder)')])
})

// contract: a valid judged sweep with no standing close ends the run, so six new unjudged sweeps give one new report with a new time
test('a judged sweep ends the run, and a new run is told with its own time', async (_$, on) => {
  const { world } = arrange(on)
  const first = isoNow(world)
  holdSpawnLock(world)
  await sweep(world, 6)
  releaseSpawnLock(world)
  await sweep(world, 1)
  expect(world.files.has(stallFile)).toBe(false)
  await world.clock.advance(60000)
  const second = isoNow(world)
  holdSpawnLock(world)
  await sweep(world, 6)
  const reason = 'its observations overlapped spawn-lock holds (holder holder)'
  expect(reports(world)).toEqual([unjudgedReport(first, reason), unjudgedReport(second, reason)])
})

for (const fault of ['lock', 'token']) {
  // group: Unreadable token or lock
  // contract: an unreadable lifecycle token or spawn lock during a run keeps the stall record's report key and run, and counts on with the read failure as its reason
  test(`an unreadable ${fault} during a run keeps the record and counts on`, async (_$, on) => {
    const { world } = arrange(on, { failRun: argv => fault === 'lock' && argv[0] === 'perl' && argv[2] === 'list' ? { exitCode: 2, stderr: 'host-lock: cannot open lock' } : undefined })
    if (fault === 'token') world.files.set(tokenFile, 'not json')
    const since = '2026-02-01T00:00:00.000Z'
    world.files.set(stallFile, JSON.stringify({ v: 1, session: unitSession, stall: 'blocked', key: 'reported', unjudged: { count: 2, since, notified: false } }))
    await sweep(world, 1)
    expect(JSON.parse(world.files.get(stallFile) ?? '{}')).toMatchObject({ key: 'reported', unjudged: { count: 3, since, notified: false } })
    await sweep(world, 3)
    expect(reports(world)).toEqual([expect.stringMatching(new RegExp(`^#12: cannot tell: unjudged since ${since}: the lifecycle token or the spawn lock cannot be read: `))])
  })
}

for (const discard of ['hold', 'close']) {
  // group: Staged reads
  // contract: herdr's blocked is kept only from judged sweeps: a sweep discarded for a hold or a standing close between two that see blocked resets it, so the second sends nothing, and the next is reported
  test(`a ${discard} sweep between two blocked sweeps resets blocked continuity`, async (_$, on) => {
    const { world, agent } = arrange(on)
    agent.status = 'blocked'
    await sweep(world, 1)
    const record = world.files.get(spawnFile) ?? ''
    if (discard === 'hold') holdSpawnLock(world)
    else standClose(world, 'merge', closedAt)
    await sweep(world, 1)
    releaseSpawnLock(world)
    world.files.set(spawnFile, record)
    await sweep(world, 1)
    expect(reports(world)).toEqual([])
    await sweep(world, 1)
    expect(reports(world)).toEqual([expect.stringMatching(/^#12 is stalled: herdr reports it blocked/)])
  })
}

// group: Preservation
// contract: with no hold during the sweeps, a unit whose process ended is reported dead once
test('a dead unit with no hold is reported dead once', async (_$, on) => {
  const { world } = arrange(on)
  world.files.delete(`/proc/${unitProcess.pid}/stat`)
  await sweep(world, 2)
  expect(reports(world)).toEqual([deadReport])
})

// contract: with no hold during the sweeps, a unit whose herdr read fails is reported once as one the mod cannot tell
test('a unit whose herdr read fails with no hold is reported cannot-tell once', async (_$, on) => {
  const { world, herdr } = arrange(on)
  herdr.waitError = 'agent_not_running'
  await sweep(world, 2)
  expect(reports(world)).toEqual([expect.stringMatching(/^The mod cannot tell whether #12 is live, idle or stalled/)])
})
