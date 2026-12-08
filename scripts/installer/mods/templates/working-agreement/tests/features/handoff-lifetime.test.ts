import { expect } from 'claude-code/testing'

import { createEmptySession } from '../../hooks/domain/records'
import { pruneRecords } from '../../hooks/core/pruning'
import { temporaryExpiryMs } from '../../hooks/core/timing'
import { diagnosed, diagnosisComment } from '../support/builders'
import { handOffChat } from '../support/child-merge'
import { conformanceGraph } from '../support/graph-fixture'
import { readFlowStatus } from '../support/helpers'
import { test } from '../support/kit'
import { seedGeneration } from '../support/parallel-worktrees'
import { createTestPort, createWorld, records } from '../support/world'
import type { Options, World } from '../support/world'

/** The unit every case hands off. */
const identity = { branch: 'feat', issues: [1] }

/** The evidence a source entry holds beyond its lifetime, none of which a handoff carries. */
const evidence = {
  skills: ['diagnosing-bugs'], ...diagnosed, skips: [{ step: 'verify', reason: 'covered' }], delegated: ['/flow skip verify'], redVerifies: 2,
  approvedRed: { argv: ['./check'], tree: 'red', at: 1, runId: 'red' }, verifyApproved: { tree: 'tree', base: 'b0' },
  verifyRuns: [{ tree: 'tree', base: 'b0', configBlob: 'blob', commands: [['./check']], outcome: { kind: 'pass' }, runId: 'verify', at: 5, stage: 'unit' }],
}

/** Another unit's entry, holding a lifetime of its own, that a handoff of `feat` never carries. */
const unrelated = { identity: { branch: 'other', issues: [9] }, skills: [], verifyRuns: [], runs: [], generation: 'g9', base: 'z9', baseBranch: 'other' }

/**
 * Builds a Fix unit at Code whose handoff clears into chat `next`.
 * @param on - The hook registrar.
 * @param unit - The source entry's fields, laid over the Fix evidence.
 * @param session - Session fields laid over the Fix session.
 * @returns The world, in the unit's first chat, `sid`.
 */
function arrangeUnit(on: Parameters<typeof createWorld>[0], unit: Options['unit'], session: Options['session'] = {}): World {
  // why: this probe precedes the world, whose command handler ends the chain.
  on('command.run', { command: 'clear' }, (_$, event, next) => { world.chat.id = 'next'; return next(event) })
  const world = createWorld(on, { branch: 'feat', graph: structuredClone(conformanceGraph) }, {
    session: { flow: 'fix', ...session }, unit: { ...evidence, ...unit }, issueLabels: { 1: ['ready-for-agent'] }, issues: { 1: 'OPEN' }, comments: { 1: [diagnosisComment] },
  })
  return world
}

/**
 * Reads the steps `/flow status` shows, one line each, without the session's own rows.
 * @param $ - The engine.
 * @returns The step lines.
 */
async function readSteps($: Parameters<typeof readFlowStatus>[0]): Promise<string[]> {
  const text = await readFlowStatus($)
  if (text === undefined) throw new Error('/flow status answered nothing')
  return text.split('\n').filter(line => /^[✓▸○↷]/.test(line))
}

for (const [name, lifetime, before] of [
  ['its generation, base and base branch', { generation: 'g1', base: 'b0', baseBranch: 'main' }, []],
  ['no generation and no base branch', { base: 'b0' }, []],
  ['its generation and no base, after another unit\'s entry', { generation: 'g1' }, [unrelated]],
] as const) {
  // contract: a handoff carries into the continuation exactly one entry of the unit, the source's matching entry whatever other unit's entries precede it, holding only its identity, generation, base and base branch, an absent one staying absent, and its link to the source session, with no evidence, and the unit's merged evidence unchanged
  test(`a handoff carries the source's own lifetime entry with ${name} and no evidence`, async ($, on) => {
    const world = arrangeUnit(on, lifetime, { units: [...before, { identity, ...evidence, ...lifetime }] })
    if ('generation' in lifetime) await seedGeneration(world, identity, lifetime.generation)
    const steps = await readSteps($)
    await handOffChat($, world)
    expect(world.sessions.get('next')?.units).toStrictEqual([{ identity, skills: [], verifyRuns: [], runs: [], ...lifetime, carriedFrom: 'sid' }])
    expect(await readSteps($)).toEqual(steps)
  })
}

for (const [name, units] of [
  ['no entry at all', []],
  ['only another unit\'s entry', [unrelated]],
] as const) {
  // contract: a handoff never carries another unit's entry: the continuation holds only its own unit's entry, with the lifetime the source's entry holds at carry time and its link to the source session
  test(`a handoff from a session with ${name} carries only its own unit's entry`, async ($, on) => {
    const world = arrangeUnit(on, {}, { units: [...units] })
    await handOffChat($, world)
    const source = world.sessions.get('sid')!.units.find(entry => entry.identity.branch === 'feat')!
    const lifetime = Object.fromEntries((['generation', 'base', 'baseBranch'] as const).filter(key => source[key] !== undefined).map(key => [key, source[key]]))
    expect(world.sessions.get('next')?.unit).toEqual(identity)
    expect(world.sessions.get('next')?.units).toStrictEqual([{ identity, skills: [], verifyRuns: [], runs: [], ...lifetime, carriedFrom: 'sid' }])
  })
}

// contract: a continuation's mirror that holds only its carried lifetime entry is kept by the pruning sweep once it is older than the temporary-file expiry
test('an idle continuation holding only its carried lifetime is not pruned after the expiry', async ($, on) => {
  const world = arrangeUnit(on, { base: 'b0' })
  await handOffChat($, world)
  const mirror = `${records}/s/next.json`
  expect(world.files.has(mirror)).toBe(true)
  // why: an expired mirror of a chat that holds no unit is deleted by the same sweep, so the sweep is known to have run.
  const flowless = `${records}/s/flowless.json`
  world.files.set(flowless, JSON.stringify({ ...world.sessions.get('sid')!, sessionId: 'flowless', unit: null, units: [] }))
  for (const path of [mirror, flowless]) world.modified.set(path, world.clock.now() - temporaryExpiryMs - 1)
  world.chat.id = 'other'
  world.seedChat('other', { ...createEmptySession('other'), gh: 'connected' })
  await pruneRecords(createTestPort(world))
  expect(world.files.has(flowless)).toBe(false)
  expect(world.files.has(mirror)).toBe(true)
})
