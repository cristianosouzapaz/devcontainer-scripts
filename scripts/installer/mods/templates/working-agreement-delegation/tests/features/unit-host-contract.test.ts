import { expect } from 'claude-code/testing'
import { findUnit, readUnitHost } from '../../hooks/core/unit-host'
import { callModTool, inside } from '../support/helpers'
import { createHerdr } from '../support/herdr'
import type { AgentStatus, HerdrWorkspace } from '../support/herdr'
import { test } from '../support/kit'
import { createTestPort, createWorld, markSpawned, records } from '../support/world'
import type { World } from '../support/world'
import type { UnitHost } from '../../hooks/core/unit-host'
import { createAgent, createSpawnWorld, herdrRuns, readSpawnRecord, spawnCheap, spawnPastHostWait } from '../support/spawn'

/** A world inside herdr and the unit host it reads. */
interface HostWorld { world: World; host: UnitHost }

/**
 * Builds a world inside herdr whose one unit workspace runs an agent in the given status.
 * @param on - The engine's handlers.
 * @param status - The agent's status, as herdr reports it.
 * @param path - The workspace's checkout, as herdr spells it.
 * @returns The world and its unit host.
 */
async function hostWorld(on: Parameters<typeof createWorld>[0], status: AgentStatus, path = '/wt/u'): Promise<HostWorld> {
  const workspaces: HerdrWorkspace[] = [{ id: 'w1', label: 'wa-spawn:12', path, agent: { status, name: 'issue-12' } }]
  const world = createWorld(on, { branch: 'main' }, { herdrEnv: inside, herdrReply: createHerdr({ workspaces }) })
  await world.ready
  const host = await readUnitHost(createTestPort(world))
  if (!host) throw new Error('no unit host inside herdr')
  return { world, host }
}

// contract: list answers the units the host holds as a worktree path and an opaque handle each, never an issue
test('list returns each unit as its path and a handle', async (_$, on) => {
  const { world, host } = await hostWorld(on, 'idle')
  expect(await host.list(createTestPort(world))).toEqual([{ path: '/wt/u', handle: expect.any(String) }])
})

// contract: a unit is matched to its spawn record by canonical path, so a host spelling the recorded checkout with a trailing slash or through a symlink still finds it
test('a unit the host spells another way than its record is still found', async (_$, on) => {
  const { world, host } = await hostWorld(on, 'idle', '/wt/u/')
  markSpawned(world, [12], 'sid', () => '/wt/u')
  expect(await findUnit(createTestPort(world), host, 12)).toEqual({ path: '/wt/u/', handle: expect.any(String), issue: 12 })
})

// contract: a listing resolves each unit the host lists once and no spawn record's path, so finished units' records cost no process
test('a listing runs realpath once per listed unit, whatever the number of spawn records', async (_$, on) => {
  const { world, host } = await hostWorld(on, 'idle')
  markSpawned(world, [12, 13, 14, 15], 'sid', issue => `/wt/${issue === 12 ? 'u' : issue}`)
  const before = world.runs.length
  expect(await findUnit(createTestPort(world), host, 12)).toEqual({ path: '/wt/u', handle: expect.any(String), issue: 12 })
  expect(world.runs.slice(before).filter(run => run.startsWith('realpath '))).toEqual(['realpath -m -- /wt/u'])
})

// contract: spawn records its unit's checkout canonical, so a host listing that spells it through a symlink still finds the unit
test('spawn records the checkout canonical, and the host listing finds the unit', async ($, on) => {
  const { world } = await spawnCheap($, on, undefined, { symlinks: { '/wt': '/real/wt' } })
  expect(readSpawnRecord(world, 12).path).toBe('/real/wt/feat/12-spawn-a-unit')
  const port = createTestPort(world)
  const host = await readUnitHost(port)
  if (!host) throw new Error('no unit host inside herdr')
  expect(await findUnit(port, host, 12)).toEqual({ path: '/wt/feat/12-spawn-a-unit', handle: expect.any(String), issue: 12 })
})

// contract: herdr's done reads as idle, and its unknown is a read failure, never none or idle
test('state reads herdr done as idle and herdr unknown as a read failure', async (_$, on) => {
  const done = await hostWorld(on, 'done')
  const port = createTestPort(done.world)
  const [unit] = await done.host.list(port)
  expect(await done.host.state(port, unit?.handle)).toBe('idle')
  const unknown = await hostWorld(on, 'unknown')
  const unknownPort = createTestPort(unknown.world)
  const [same] = await unknown.host.list(unknownPort)
  await expect(unknown.host.state(unknownPort, same?.handle)).rejects.toThrow()
})

// contract: start passes a 64-argument argv to the host unchanged and returns the unit's handle
test('start passes a 64-argument argv unchanged', async (_$, on) => {
  const { world, host } = await hostWorld(on, 'idle')
  const port = createTestPort(world)
  const argv = Array.from({ length: 64 }, (_, index) => `--arg-${index}=a b "${index}"`)
  const [unit] = await host.list(port)
  const { handle } = await host.start(port, { root: '/repo', issue: 12, branch: 'feat/12-x', handle: unit?.handle, checkout: undefined, argv })
  expect(typeof handle).toBe('string')
  const started = world.herdrCalls.map(call => call.argv).find(each => each[1] === 'agent' && each[2] === 'start') ?? []
  expect(started.slice(started.indexOf('--') + 1)).toEqual(argv)
})

for (const code of ['target_busy', 'target_unavailable']) {
  // contract: a start on a unit's pane the host is still restoring answers resuming, a host-neutral outcome: spawn closes nothing, starts nothing, keeps the record and says it is busy or unavailable without herdr's code
  test(`a spawn answered ${code} on the unit's pane says the unit is busy or unavailable, in no host's words`, async ($, on) => {
    const workspaces: HerdrWorkspace[] = []
    const agent = createAgent()
    const restoring = { isOn: false }
    const world = createSpawnWorld(on, workspaces, { 12: {} }, {
      failRun: argv => restoring.isOn && argv.join(' ').startsWith('herdr agent start') ? { exitCode: 1, stderr: JSON.stringify({ error: { code, message: `pane ${code}` } }) } : undefined,
    }, undefined, agent)
    expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
    for (const workspace of workspaces) delete workspace.agent
    Object.assign(agent, { isLive: false })
    restoring.isOn = true
    const record = world.files.get(`${records}/spawn/12.json`)
    const outcome = await spawnPastHostWait($, world)
    expect(outcome.text).toContain('busy or unavailable')
    expect(outcome.text).not.toContain(code)
    expect(outcome.text).toContain('close it with `herdr workspace close ')
    expect(outcome.text.replace(/`herdr workspace close [^`]*`/, '')).not.toContain('herdr')
    expect(herdrRuns(world, 'workspace close')).toEqual([])
    expect(world.files.get(`${records}/spawn/12.json`)).toBe(record)
  })
}
