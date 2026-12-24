import { expect } from 'claude-code/testing'
import { isAwaitingRestore } from '../../hooks/core/spawn-record'
import { callModTool } from '../support/helpers'
import type { HerdrWorkspace } from '../support/herdr'
import { test } from '../support/kit'
import { coordinatorHost, createTestPort, createWorld, markSpawned, records } from '../support/world'
import { createAgent, createSpawnWorld, herdrRuns, spawnPastHostWait, startedSession } from '../support/spawn'

/** A recorded process that ended in this boot. */
const ended = { ...coordinatorHost, pid: 404 }

/** A recorded process of an earlier boot, which no pane the host lists now can hold. */
const earlierBoot = { ...coordinatorHost, bootId: 'earlier' }

/** A recorded process of this boot in another pid namespace, as a container restart leaves it. */
const earlierContainer = { ...coordinatorHost, pidns: 'pid:[9]' }

for (const code of ['target_busy', 'target_unavailable']) {
  // contract: a spawn whose host start on the unit's own pane herdr answers target_busy or target_unavailable reads busy or unavailable, as while herdr restores it, never promising a resume: it closes no workspace, starts no session, keeps the spawn record and gives one next step, closing it after unit_read
  test(`a spawn answered ${code} on the unit's pane reads busy and changes nothing`, async ($, on) => {
    const workspaces: HerdrWorkspace[] = []
    const agent = createAgent()
    const restoring = { isOn: false }
    const world = createSpawnWorld(on, workspaces, { 12: {} }, {
      failRun: argv => restoring.isOn && argv.join(' ').startsWith('herdr agent start') ? { exitCode: 1, stderr: JSON.stringify({ error: { code, message: `pane ${code}` } }) } : undefined,
    }, undefined, agent)
    expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
    // why: after a herdr server start the pane is back, its agent not yet detected while herdr restores it.
    for (const workspace of workspaces) delete workspace.agent
    Object.assign(agent, { isLive: false })
    restoring.isOn = true
    const record = world.files.get(`${records}/spawn/12.json`)
    // why: a spawn that does not read the window waits out its ack wait, so the clock is moved past it.
    const outcome = await spawnPastHostWait($, world)
    expect(outcome.text).toContain("#12's session is busy or unavailable, as while the unit host restores it; nothing was started or closed; if unit_read 12 shows no session coming back, close it with `herdr workspace close ")
    expect(herdrRuns(world, 'workspace close')).toEqual([])
    expect(workspaces.every(workspace => !workspace.agent)).toBe(true)
    expect(world.files.get(`${records}/spawn/12.json`)).toBe(record)
  })
}

for (const [name, recorded, isListed] of [['waits for its restore', ended, true], ['waits for its restore after another boot', earlierBoot, true], ['waits for its restore after a container restart', earlierContainer, true], ['was killed', ended, false]] as const) {
  // contract: a unit whose recorded process ended, or ran in an earlier container or boot, is told apart by its host: a session the host still lists waits for its restore, so spawn answers busy or unavailable and changes nothing; one the host lists no more was killed, so spawn starts it again
  test(`a spawn of a unit whose session ${name} ${isListed ? 'reads busy and changes nothing' : 'starts it again'}`, async ($, on) => {
    const workspaces: HerdrWorkspace[] = []
    const agent = createAgent()
    const world = createSpawnWorld(on, workspaces, { 12: {} }, {}, undefined, agent)
    expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
    world.files.set(`${records}/dhost/${startedSession(world)}.json`, JSON.stringify(recorded))
    // why: herdr shows a pane it has yet to restore as idle, and drops the agent of a killed session.
    Object.assign(agent, { isLive: false, isWorking: false })
    if (!isListed) for (const workspace of workspaces) delete workspace.agent
    const record = world.files.get(`${records}/spawn/12.json`)
    const starts = herdrRuns(world, 'agent start').length
    const outcome = await spawnPastHostWait($, world)
    const busy = "#12's session is busy or unavailable, as while the unit host restores it; nothing was started or closed"
    if (isListed) expect(outcome.text).toContain(busy)
    else expect(outcome.text).not.toContain(busy)
    expect(herdrRuns(world, 'agent start')).toHaveLength(isListed ? starts : starts + 1)
    expect(herdrRuns(world, 'workspace close')).toEqual([])
    if (isListed) expect(world.files.get(`${records}/spawn/12.json`)).toBe(record)
  })
}

for (const [name, recorded] of [['waiting for its restore', ended], ['waiting for its restore after another boot', earlierBoot], ['waiting for its restore after a container restart', earlierContainer]] as const) {
  // contract: plan judges a unit in the restore window by spawn's own check: one the host lists whose recorded process ended, or ran in an earlier container or boot, reads busy or unavailable, never that its agent runs nor that it can start; one that recorded no process reads as running, as spawn takes it
  test(`plan never says that the agent of a unit ${name} runs`, async ($, on) => {
    const world = createSpawnWorld(on, [], { 12: {} })
    expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
    expect((await callModTool($, 'plan')).text).toContain('its agent runs')
    world.files.set(`${records}/dhost/${startedSession(world)}.json`, JSON.stringify(recorded))
    const plan = (await callModTool($, 'plan')).text
    expect(plan).toContain('its session is busy or unavailable, as while the unit host restores it: spawn starts nothing until it is back')
    expect(plan).not.toContain('its agent runs')
    expect(plan).not.toContain('can start now')
  })
}

// contract: a session the host lists that recorded no process is never said to wait for its restore: spawn reads it as live
test('a spawn of a unit whose session recorded no process reads it as live', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: {} }, {}, undefined, createAgent())
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(world.files.has(`${records}/dhost/${startedSession(world)}.json`)).toBe(false)
  expect((await spawnPastHostWait($, world)).text).toContain('its session is live')
})

// contract: a recorded process belongs to an earlier boot only when this host's boot id says so, so while that cannot be read the unit is not taken to wait for its restore
test('a unit is not taken to wait for its restore while the boot id cannot be read', async (_$, on) => {
  const world = createWorld(on, { branch: 'main' })
  markSpawned(world, [12], 'unit')
  world.files.set(`${records}/dhost/unit.json`, JSON.stringify(earlierBoot))
  world.files.delete('/proc/sys/kernel/random/boot_id')
  expect(await isAwaitingRestore(createTestPort(world), 12)).toBe(false)
})

// contract: spawn reports no resume command; only a session reports its own
test('spawn sends no resume report', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: {} })
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(herdrRuns(world, 'pane report-agent-session')).toEqual([])
})
