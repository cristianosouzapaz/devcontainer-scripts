import { expect } from 'claude-code/testing'
import { readBaseBranchUnits } from '../../hooks/core/branch-units'
import { pruneRecords } from '../../hooks/core/pruning'
import type { Identity, SessionRecord } from '../../hooks/domain/records'
import { noFlow } from '../support/builders'
import { conformanceGraph } from '../support/graph-fixture'
import { test } from '../support/kit'
import { createTestPort, createWorld, declarationFile, records } from '../support/world'
import type { World } from '../support/world'

/** A unit that can be judged, and one whose declaration is damaged, neither with a local branch. */
const sound: Identity = { branch: 'gone', issues: [2] }
const broken: Identity = { branch: 'lost', issues: [3] }
/** The text of a damaged declaration whose JSON still names its branch. */
const damaged = JSON.stringify({ identity: broken })

/**
 * Starts a flowless session's world holding the two units, each in its own ended session's mirror, cut from the branch given.
 * @param on - The test's hook registrar.
 * @param bases - The branch each unit was cut from.
 * @returns The world, the declarations' paths and the mirrors' paths.
 */
async function arrange(on: Parameters<typeof createWorld>[0], bases: { sound: string; broken: string }): Promise<{ world: World; declarations: Record<'sound' | 'broken', string>; mirrors: Record<'sound' | 'broken', string> }> {
  const world = createWorld(on, { branch: 'feat', graph: structuredClone(conformanceGraph) }, { session: noFlow, issues: { 2: 'CLOSED', 3: 'CLOSED' } })
  await world.ready
  const seed = async (owner: 'sound' | 'broken', identity: Identity): Promise<string> => {
    const record: SessionRecord = { ...world.sessions.get('sid')!, sessionId: owner, unit: identity,
      units: [{ identity, base: 'm1', baseBranch: bases[owner], skills: [], verifyRuns: [], runs: [], generation: `${owner}:1` }] }
    world.files.set(`${records}/s/${owner}.json`, JSON.stringify(record))
    const path = await declarationFile(identity)
    world.files.set(path, JSON.stringify({ v: 1, identity, flow: 'fix', generation: `${owner}:1` }))
    world.files.set(`${records}/reported/${identity.branch}.json`, '["k1"]')
    return path
  }
  return { world, declarations: { sound: await seed('sound', sound), broken: await seed('broken', broken) },
    mirrors: { sound: `${records}/s/sound.json`, broken: `${records}/s/broken.json` } }
}

// contract: a damaged declaration that names its branch keeps only that branch's records from the pruning; every other retired unit is pruned as before
test('pruning leaves alone only the unit whose declaration is damaged', async (_$, on) => {
  const { world, declarations, mirrors } = await arrange(on, { sound: 'main', broken: 'main' })
  world.files.set(declarations.broken, damaged)
  await pruneRecords(createTestPort(world))
  const kept = (paths: string[]): boolean[] => paths.map(path => world.files.has(path))
  expect(kept([mirrors.sound, declarations.sound, `${records}/reported/gone.json`])).toEqual([false, false, false])
  expect(kept([mirrors.broken, declarations.broken, `${records}/reported/lost.json`])).toEqual([true, true, true])
})

// contract: a declaration that is not JSON names no branch, so whose it is is unknown and the pruning removes no unit
test('pruning removes nothing while a declaration names no branch', async (_$, on) => {
  const { world, declarations, mirrors } = await arrange(on, { sound: 'main', broken: 'main' })
  world.files.set(declarations.broken, 'not json')
  await pruneRecords(createTestPort(world))
  expect([mirrors.sound, declarations.sound, mirrors.broken, declarations.broken].map(path => world.files.has(path))).toEqual([true, true, true, true])
})

// contract: the children cut from a branch are read whatever another branch's child's declaration holds; a damaged declaration of one of them fails the read, naming the file
test('a branch\'s children are read past another branch\'s damaged declaration, and never past their own', async (_$, on) => {
  const { world, declarations } = await arrange(on, { sound: 'par', broken: 'main' })
  world.files.set(declarations.broken, damaged)
  const read = await readBaseBranchUnits(createTestPort(world), 'par')
  expect(read.isOk ? read.value.map(unit => unit.identity) : read.error).toEqual([sound])
  world.files.set(declarations.sound, JSON.stringify({ identity: sound }))
  const own = await readBaseBranchUnits(createTestPort(world), 'par')
  expect(own.isOk ? 'read' : own.error).toContain(declarations.sound)
})
