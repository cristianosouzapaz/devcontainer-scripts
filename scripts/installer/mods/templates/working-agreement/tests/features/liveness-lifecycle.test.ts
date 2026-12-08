import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { expect } from 'claude-code/testing'

import { reportStalledUnits } from '../../hooks/core/liveness'
import { sessionMemory } from '../../hooks/core/session-memory'
import { withSpawnLock } from '../../hooks/core/spawn-record'
import { succeed } from '../../hooks/lib/result'
import { coordinator } from '../support/builders'
import { driveKitGate, mergeThroughGate } from '../support/gates'
import { callModTool, holdSpawnLock, inside, releaseSpawnLock } from '../support/helpers'
import { createHerdr } from '../support/herdr'
import type { HerdrHost, HerdrWorkspace } from '../support/herdr'
import { test } from '../support/kit'
import { arrange, deadReport, hookReads, reports, seedUnread, spawnFile, stallFile, sweep, tokenFile, unitProcess } from '../support/liveness-lifecycle'
import { gatedCheckout, gateOptions, seedDelegatedChild, tipA } from '../support/parallel-worktrees'
import { createScene, delegate } from '../support/retire'
import { readSpawnRecord, spawnCheap } from '../support/spawn'
import { buildStat, coordinatorHost, createGate, createTestPort, createWorld, makeUnitBoxes, records, testEpoch } from '../support/world'
import type { Options, World } from '../support/world'

/** The process of issue 2's unit in the merge scene. */
const childStat = `/proc/${unitProcess.pid}/stat`

/**
 * Builds a coordinator inside herdr that delegates child issue 2, whose finished unit merge_child integrates, idle in its workspace with a
 * running process; herdr's close drops its agent and the process ends with it.
 * @param on - The test's hook registration.
 * @param options - Options added to the world's.
 * @returns The world and herdr's state.
 */
async function arrangeMerge(on: On, options: Options = {}): Promise<{ world: World; host: HerdrHost }> {
  const host: HerdrHost = { workspaces: [{ id: 'w2', label: 'wa-spawn:2', path: '/a', agent: { status: 'idle', name: 'issue-2' } }] }
  const world = createWorld(on, gatedCheckout(), { session: coordinator, ...gateOptions, herdrEnv: inside, herdrReply: createHerdr(host), ...options })
  host.onClose = () => {
    delete host.workspaces[0]?.agent
    world.files.delete(childStat)
  }
  await seedDelegatedChild(world)
  world.files.set(`${records}/spawn/2.json`, JSON.stringify({ mailEpoch: testEpoch(2), isStarted: true, mode: 'default', model: 'default', isPrompted: true, sessionId: 'child' }))
  makeUnitBoxes(world, 2)
  world.files.set(`${records}/host/child.json`, JSON.stringify({ ...coordinatorHost, ...unitProcess }))
  world.files.set(childStat, buildStat(unitProcess.pid, unitProcess.pidStart))
  sessionMemory.stallReports.clear()
  sessionMemory.blockedUnits.clear()
  return { world, host }
}

/**
 * Reads the mod's reports about issue 2's unit in the coordinator's mailbox: a stall, a death or a cannot-tell, never a merge's own notice.
 * @param world - The world.
 * @returns The bodies.
 */
const childReports = (world: World): string[] => reports(world).filter(body => /^#2[ :]/.test(body) || body.includes('cannot tell'))

/**
 * Settles child a's merge gate ahead of the sweep, so the merge_child a test runs inside the sweep only merges: the gate's coordinator tick
 * moves the clock and runs a sweep of its own, which inside the sweep's wait would time herdr out or report the unit twice.
 * @param $ - The engine.
 * @param world - The world.
 * @returns Once the gate's pass is recorded and the sweep state it left is cleared.
 */
async function settleGate($: Engine, world: World): Promise<void> {
  const queued = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  const parent = /gate queued for (\S+):/.exec(queued.text)?.[1]
  expect(parent).toBeDefined()
  await driveKitGate($, world, parent)
  sessionMemory.stallReports.clear()
  sessionMemory.blockedUnits.clear()
}

// group: Lifecycle changes during a sweep
// contract: a merge_child close that runs and ends while the sweep waits on the unit's agent, herdr answering that wait agent_not_running, sends the coordinator no report then or on any later sweep
test('a merge_child close during the sweep\'s agent wait sends no report then or later', async ($, on) => {
  const probe = { isArmed: true }
  const scene: { world?: World; host?: HerdrHost } = {}
  const { world, host } = await arrangeMerge(on, { beforeRun: async argv => {
    if (!probe.isArmed || !argv.join(' ').startsWith('herdr agent wait') || !scene.world || !scene.host) return
    probe.isArmed = false
    expect((await callModTool($, 'merge_child', { child: 'a', tip: tipA })).text).toContain('#2\'s session is closed')
    scene.host.waitError = 'agent_not_running'
  } })
  await settleGate($, world)
  Object.assign(scene, { world, host })
  await sweep(world, 1)
  expect(probe.isArmed).toBe(false)
  expect(childReports(world)).toEqual([])
  await sweep(world, 7)
  expect(childReports(world)).toEqual([])
})

// contract: a retirement that completes and frees the spawn lock after the sweep listed the unit and before its first read of the unit sends no report then or on any later sweep
test('a retirement between the listing and the unit\'s first read sends no report', async ($, on) => {
  const { world } = await createScene(on)
  delegate(world, [12])
  const probe = { isArmed: true }
  const port = hookReads(world, { before: async path => {
    if (!probe.isArmed || path !== spawnFile) return
    probe.isArmed = false
    expect(world.herdrCalls.some(call => call.argv.join(' ').startsWith('herdr workspace list'))).toBe(true)
    expect((await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })).isError).toBe(false)
  } })
  await sweep(world, 1, port)
  expect(probe.isArmed).toBe(false)
  await sweep(world, 7)
  expect(reports(world).filter(body => body.startsWith('#12') || body.includes('cannot tell'))).toEqual([])
})

// contract: a hold that takes the spawn lock and replaces the token after the sweep's first token read and before its first lock read, ending the unit's process, and frees the lock before the sweep's last lock read, sends no report; the next sweep reports the unit dead
test('a hold taken between the two entry reads sends no report', async (_$, on) => {
  const probe = { isArmed: true, isHolding: false }
  const release = createGate()
  const held: { world?: World; hold?: Promise<unknown> } = {}
  const { world } = arrange(on, { beforeRun: async argv => {
    const line = argv.join(' ')
    if (probe.isHolding && line.startsWith('herdr workspace list')) {
      probe.isHolding = false
      release.open()
      await held.hold
    }
    if (!probe.isArmed || argv[0] !== 'perl' || argv[2] !== 'list' || !held.world) return
    probe.isArmed = false
    const world = held.world
    const bumped = createGate()
    held.hold = withSpawnLock(createTestPort(world), async () => {
      world.files.delete(`/proc/${unitProcess.pid}/stat`)
      bumped.open()
      await release.promise
      return succeed('held')
    })
    await bumped.promise
    probe.isHolding = true
  } })
  held.world = world
  world.files.set(tokenFile, JSON.stringify({ v: 1, token: 'before' }))
  await sweep(world, 1)
  expect(probe.isArmed).toBe(false)
  expect(await held.hold).toEqual({ isOk: true, value: 'held' })
  expect(reports(world)).toEqual([])
  await sweep(world, 1)
  expect(reports(world)).toEqual([deadReport])
})

// contract: an escalation that resumes the unit under the same session id during the sweep's reads sends nothing on that sweep, and the next sweep judges the resumed process: a live idle unit with no old mail gets nothing
test('an escalation during the sweep sends nothing, and the resumed unit is judged on the next sweep', async ($, on) => {
  const probe = { isArmed: true }
  const port = (world: World): ReturnType<typeof hookReads> => hookReads(world, { before: async path => {
    if (!probe.isArmed || !path.startsWith(`${records}/host/`)) return
    probe.isArmed = false
    expect((await callModTool($, 'escalate_unit', { number: 12, reason: 'an unexpected design decision' })).isError).toBe(false)
  } })
  const { world, agent } = await spawnCheap($, on)
  const session = readSpawnRecord(world, 12).sessionId
  await sweep(world, 1, port(world))
  agent.isWorking = false
  expect(probe.isArmed).toBe(false)
  expect(readSpawnRecord(world, 12).sessionId).toBe(session)
  expect(reports(world)).toEqual([])
  await sweep(world, 1)
  expect(reports(world)).toEqual([])
})

// contract: a report from a valid observation is sent even when a merge_child close lands after the sweep's last token read and before the report is delivered, and no later sweep reports the closed unit
test('a valid observation\'s report is delivered once though a close lands before it', async ($, on) => {
  const probe = { reads: 0, isArmed: true }
  const { world } = await arrangeMerge(on)
  await settleGate($, world)
  world.files.set(tokenFile, JSON.stringify({ v: 1, token: 'stable' }))
  seedUnread(world, 6 * 60000, 2)
  const port = hookReads(world, { after: async path => {
    if (path !== tokenFile || !probe.isArmed) return
    probe.reads += 1
    if (probe.reads < 2) return
    probe.isArmed = false
    expect((await callModTool($, 'merge_child', { child: 'a', tip: tipA })).text).toContain('#2\'s session is closed')
  } })
  await sweep(world, 1, port)
  expect(probe.isArmed).toBe(false)
  const mail = ['#2 is interrupted or held: herdr reports it idle with mail unread for over 5 min, and the mod does not wake it; read its pane with `unit_read 2`.']
  expect(childReports(world)).toEqual(mail)
  await sweep(world, 7)
  expect(childReports(world)).toEqual(mail)
})

// contract: a coordinator tick that runs while merge_child closes the integrated child's session, its agent already gone from herdr and its process not yet ended, sends the coordinator no cannot-tell report, and the next tick leaves no stall record
test('a tick during merge_child\'s close of the integrated child sends the coordinator no cannot-tell report', async ($, on) => {
  const workspaces: HerdrWorkspace[] = [{ id: 'w2', label: 'wa-spawn:2', path: '/a', agent: { status: 'idle', name: 'issue-2' } }]
  const reached = createGate()
  // why: herdr drops the agent first, and the process ends and the workspace leaves its list only when the close returns.
  const herdrDelayMs = (args: string[]): number => {
    if (args[0] !== 'workspace' || args[1] !== 'close') return 0
    delete workspaces[0]?.agent
    reached.open()
    return 1000
  }
  const world = createWorld(on, gatedCheckout(), { session: coordinator, ...gateOptions, herdrEnv: inside, herdrReply: createHerdr({ workspaces }), herdrDelayMs })
  await seedDelegatedChild(world)
  world.files.set(`${records}/spawn/2.json`, JSON.stringify({ mailEpoch: testEpoch(2), isStarted: true, mode: 'default', model: 'default', isPrompted: true, sessionId: 'child' }))
  makeUnitBoxes(world, 2)
  world.files.set(`${records}/host/child.json`, JSON.stringify({ ...coordinatorHost, ...unitProcess }))
  world.files.set(`/proc/${unitProcess.pid}/stat`, buildStat(unitProcess.pid, unitProcess.pidStart))
  const merging = mergeThroughGate($, world, { child: 'a', tip: tipA })
  await reached.promise
  await reportStalledUnits(createTestPort(world))
  world.files.delete(`/proc/${unitProcess.pid}/stat`)
  await world.clock.advance(1000)
  expect((await merging).text).toContain('#2\'s session is closed')
  const modMail = [...world.files.entries()].filter(([path]) => path.startsWith(`${records}/mail/`) && path.includes('/new/'))
    .map(([, text]) => JSON.parse(text) as { author: string; body: string }).filter(message => message.author === 'mod').map(message => message.body)
  expect(modMail.filter(body => body.includes('cannot tell'))).toEqual([])
  await reportStalledUnits(createTestPort(world))
  expect(world.files.has(`${records}/stalls/2.json`)).toBe(false)
})

// contract: a hold of the spawn lock that begins and ends between a sweep's two lock samples, ending the unit's process, is seen by its changed lifecycle token: the sweep judges nothing, and the next sweep judges the unit again
test('a hold that begins and ends between the lock samples leaves the sweep unjudged', async (_$, on) => {
  const probe = { isLockRead: false, isArmed: true }
  const held: { world?: World } = {}
  // why: the hold runs as the sweep lists the workspaces, after its first lock sample and before it reads the unit's process.
  const { world } = arrange(on, { beforeRun: async argv => {
    if (argv[0] === 'perl' && argv[2] === 'list') probe.isLockRead = true
    if (!probe.isArmed || !probe.isLockRead || !argv.join(' ').startsWith('herdr workspace list') || !held.world) return
    probe.isArmed = false
    expect(await withSpawnLock(createTestPort(held.world), async () => succeed('held'))).toEqual({ isOk: true, value: 'held' })
    held.world.files.delete(`/proc/${unitProcess.pid}/stat`)
  } })
  held.world = world
  await sweep(world, 1)
  expect(probe.isArmed).toBe(false)
  expect(world.files.has(tokenFile)).toBe(true)
  expect(reports(world)).toEqual([])
  await sweep(world, 1)
  expect(reports(world)).toEqual([deadReport])
})

// contract: a dead unit seen while the spawn lock is held is counted unjudged, never reported; once the lock is free it is judged and reported dead once, and its run of unjudged sweeps ends
test('a dead unit under a held spawn lock is reported only once a sweep judges it', async (_$, on) => {
  const { world } = arrange(on)
  world.files.delete(`/proc/${unitProcess.pid}/stat`)
  holdSpawnLock(world)
  await sweep(world, 2)
  expect(reports(world)).toEqual([])
  expect(JSON.parse(world.files.get(stallFile) ?? '{}')).toMatchObject({ unjudged: { count: 2, notified: false } })
  releaseSpawnLock(world)
  await sweep(world, 2)
  expect(reports(world)).toEqual([deadReport])
  expect(JSON.parse(world.files.get(stallFile) ?? '{}')).not.toHaveProperty('unjudged')
})

// contract: a spawn lock hold whose lifecycle token cannot be written runs no work and refuses, saying nothing changed
test('a hold whose lifecycle token cannot be written runs no work and says nothing changed', async (_$, on) => {
  const { world } = arrange(on, { writeFails: path => path.startsWith(`${records}/locks/.tmp-`) ? 'disk full' : undefined })
  const ran = { isRun: false }
  const hold = await withSpawnLock(createTestPort(world), async () => {
    ran.isRun = true
    return succeed('held')
  }, ', so nothing changed')
  expect(ran.isRun).toBe(false)
  expect(hold).toMatchObject({ isOk: false, error: expect.stringContaining('lifecycle token could not be written') })
  expect(hold).toMatchObject({ error: expect.stringContaining('so nothing changed') })
})
