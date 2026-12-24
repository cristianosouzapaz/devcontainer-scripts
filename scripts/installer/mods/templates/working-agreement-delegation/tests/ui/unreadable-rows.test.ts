import { expect } from 'claude-code/testing'

import { coordinator } from '../support/builders'
import { readFlowReport, readFlowStatus, readPromptContext, readStatusRow, startSession } from '../support/helpers'
import { test } from '../support/kit'
import { buildScope, coordinatorHost, createWorld, markSpawned, records, scopeFile, seedDelegation } from '../support/world'
import type { Options, World } from '../support/world'
import { tickMs } from '../../hooks/core/timing'

const spawnRecord = `${records}/spawn/1.json`
const unreadableSpawn = { failRead: (path: string): boolean => path === spawnRecord }
const smallFeatureOn1: Options = { session: { flow: 'small-feature', issues: [1], info: { 1: { title: 'a', labels: [] } } } }

/**
 * Lets one periodic refresh run and settle.
 * @param world - The test world.
 */
async function tick(world: Pick<World, 'clock'>): Promise<void> {
  await world.clock.advance(tickMs)
  await world.clock.settle()
}

// contract: an unreadable delegation lookup shows Delegation · unreadable with the failed read and its check, even when the unit took no delegated step
test('an unreadable delegation lookup with no delegated step shows Delegation · unreadable', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { ...smallFeatureOn1, ...unreadableSpawn })
  world.files.set(scopeFile('coord'), buildScope('coord', [1]))
  markSpawned(world, [1])
  expect(readStatusRow(await readFlowReport($), 'Delegation')).toMatch(/^Delegation {2}unreadable · .+ is unreadable: .+; check \S/)
})

// contract: an own scope that is no valid scope shows Delegating · unreadable in /flow report, and in /flow status under the core's own text and the coordinator's line
test('an invalid own scope shows Delegating · unreadable in /flow report and in /flow status, which still prints the rest', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator })
  world.files.set(scopeFile('sid'), JSON.stringify({ v: 2 }))
  await startSession($)
  expect(readStatusRow(await readFlowReport($), 'Delegating')).toMatch(new RegExp(`^Delegating {2}unreadable · the delegation scope ${scopeFile('sid')} is unreadable: .+; check `))
  expect(await readFlowStatus($)).toMatch(new RegExp(`^No flow declared \\(talk\\)\\.[\\s\\S]*\\n\\nCoordinator: .*\\nDelegating {2}unreadable · the delegation scope ${scopeFile('sid')} is unreadable: `))
})

// contract: the prompt of a unit whose spawn record cannot be read says that whether the unit is delegated is unknown, and names the record
test('an unreadable spawn record makes the prompt say the delegation is unknown, naming the record', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { ...smallFeatureOn1, ...unreadableSpawn })
  seedDelegation(world, 'coord', [1])
  expect(await readPromptContext($)).toContain(`whether this unit is delegated is unknown — the spawn record ${spawnRecord} is unreadable: `)
})

// contract: a coordinator whose liveness cannot be read after the lookup found its scope is reported as of unknown liveness, never as no delegation
test('a coordinator liveness unread after the lookup is reported unknown, never as no delegation', async ($, on) => {
  const stat = `/proc/${coordinatorHost.pid}/stat`
  const probe = { armed: false, reads: 0 }
  const world = createWorld(on, { branch: 'feat' }, { ...smallFeatureOn1, failRead: path => path === stat && probe.armed && ++probe.reads > 1 })
  seedDelegation(world, 'coord', [1])
  await startSession($)
  probe.armed = true
  expect(readStatusRow(await readFlowReport($), 'Delegation')).toMatch(/^Delegation {2}coordinator liveness unknown( ·|$)/)
  expect(probe.reads).toBeGreaterThan(1)
})

// contract: an unreadable own scope notifies the coordinator once per distinct failure, never once per tick, while /flow report shows it
test('an unreadable own scope notifies once per distinct failure, never once per tick', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator })
  world.files.set(scopeFile('sid'), '{')
  await startSession($)
  const told = (): string[] => world.notifications.filter(text => text.startsWith('this coordinator cannot read its scope'))
  await tick(world)
  await tick(world)
  expect(told()).toHaveLength(1)
  world.files.set(scopeFile('sid'), JSON.stringify({ v: 2 }))
  await tick(world)
  await tick(world)
  expect(told()).toHaveLength(2)
  expect(readStatusRow(await readFlowReport($), 'Delegating')).toContain('unreadable · ')
})

// contract: an own scope that reads again lets the same failure notify once more when it returns
test('an own scope unreadable, readable, then unreadable with the same failure notifies twice', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator })
  world.files.set(scopeFile('sid'), '{')
  await startSession($)
  const told = (): string[] => world.notifications.filter(text => text.startsWith('this coordinator cannot read its scope'))
  await tick(world)
  expect(told()).toHaveLength(1)
  world.files.set(scopeFile('sid'), buildScope('sid', [1]))
  await tick(world)
  world.files.set(scopeFile('sid'), '{')
  await tick(world)
  expect(told()).toHaveLength(2)
  expect(new Set(told()).size).toBe(1)
})

