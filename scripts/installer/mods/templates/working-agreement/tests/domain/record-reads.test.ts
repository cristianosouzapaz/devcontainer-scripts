import { expect } from 'claude-code/testing'

import { test } from '../support/kit'
import { tickMs } from '../../hooks/core/timing'
import { listRecordNames } from '../../hooks/core/record-store'
import { readJson } from '../../hooks/lib/json'
import { buildChangedCheckout, buildSavedSession, buildVerifyRun, coreToolNames, noFlow, verifyFile } from '../support/builders'
import { readCurrentStep, readPromptContext } from '../support/helpers'
import { createTestPort, createWorld, records, root } from '../support/world'
import type { Options } from '../support/world'

const unreadable = 'could not be read'
const pass = buildVerifyRun()
const checkout = buildChangedCheckout()

const verified = (): Options => ({ approvedConfig: verifyFile, verifyFile, unit: { verifyRuns: [pass] } })

test('a present file whose read rejects, or that is not JSON, is a failed read; a missing file is absent', async (_$, on) => {
  const options: Options = {}
  const world = createWorld(on, { branch: 'feat' }, options)
  const port = createTestPort(world)
  world.files.set(`${records}/x/broken.json`, '{')
  world.files.set(`${records}/x/kept.json`, '{"v":1}')
  expect(await readJson(port.files, `${records}/x/missing.json`)).toBeUndefined()
  await expect(readJson(port.files, `${records}/x/broken.json`)).rejects.toThrow()
  options.readFailurePrefix = `${records}/x/`
  await expect(readJson(port.files, `${records}/x/kept.json`)).rejects.toThrow()
})

// contract: a record bucket no record was ever written to lists as empty, its absence confirmed by an ancestor's listing
test('a record bucket that does not exist lists as empty', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat' }, { isMissingListFailed: true })
  await world.ready
  expect(await listRecordNames(createTestPort(world), `${records}/never`)).toEqual([])
})

for (const [name, unlisted] of [['its parent lists it', [`${records}/bucket`]], ['its parent cannot be listed either', [`${records}/bucket`, records]]] as const) {
  // contract: a bucket whose listing and stat fail with EACCES throws rather than reading as no records
  test(`a record bucket whose listing and stat fail with EACCES throws when ${name}`, async (_$, on) => {
    const world = createWorld(on, { branch: 'feat' }, { listFails: directory => (unlisted as readonly string[]).includes(directory),
      statFails: path => path === `${records}/bucket` })
    world.files.set(`${records}/bucket/a.json`, '{"v":1}')
    await expect(listRecordNames(createTestPort(world), `${records}/bucket`)).rejects.toThrow()
  })
}

test("a unit declaration whose read rejects never drops the unit's Verify runs: the state is unreadable", async ($, on) => {
  const options = verified()
  createWorld(on, { ...checkout }, options)
  expect(await readCurrentStep($)).toBe('Commit')
  options.readFailurePrefix = `${records}/u/`
  const context = await readPromptContext($)
  expect(context).toContain(unreadable)
  expect(context).not.toMatch(/not run on this tree|no run yet|since the last Verify/)
})

test("another chat's mirror whose read rejects never drops the Verify runs it holds: the state is unreadable", async ($, on) => {
  const options: Options = { approvedConfig: verifyFile, verifyFile }
  const world = createWorld(on, { ...checkout }, options)
  const own = world.sessions.get('sid')!
  world.files.set(`${records}/s/other.json`, JSON.stringify({ ...own, sessionId: 'other', units: own.units.map(unit => ({ ...unit, verifyRuns: [pass] })) }))
  expect(await readCurrentStep($)).toBe('Commit')
  options.readFailurePrefix = `${records}/s/other.json`
  const context = await readPromptContext($)
  expect(context).toContain(unreadable)
  expect(context).not.toMatch(/not run on this tree|no run yet|since the last Verify/)
})

test('a unit declaration that is not JSON is unreadable, never an absent flow', async ($, on) => {
  const world = createWorld(on, { ...checkout }, verified())
  expect(await readCurrentStep($)).toBe('Commit')
  const path = [...world.files.keys()].find(file => file.startsWith(`${records}/u/`))!
  world.files.set(path, '{')
  expect(await readPromptContext($)).toContain(unreadable)
})

for (const [failure, text, options] of [
  ['rejects', 'mirror', { readFailurePrefix: `${records}/s/sid.json` }],
  ['is not JSON', '{', {}],
] as const) {
  test(`a startup mirror whose read ${failure} still registers the surface, seeds no empty record, and a tick seeds it once it reads`, async ($, on) => {
    const start: Options = { session: noFlow, isStateAbsent: true, ...options }
    const world = createWorld(on, { branch: 'feature' }, start)
    const saved = buildSavedSession()
    const mirror = JSON.stringify({ ...saved, blocked: { edits: 4 } })
    world.files.set(`${records}/s/sid.json`, text === 'mirror' ? mirror : text)
    await $.session.start({ cwd: root, surface: null, isInteractive: false })
    expect(world.registeredCommands.map(command => command.name)).toContain('flow')
    expect(world.registeredTools.map(tool => tool.name).sort()).toEqual([...coreToolNames].sort())
    expect(world.sessions.get('sid')).toBeUndefined()
    world.files.set(`${records}/s/sid.json`, mirror)
    delete start.readFailurePrefix
    await world.clock.advance(tickMs)
    expect(world.sessions.get('sid')?.blocked.edits).toBe(4)
  })
}

// contract: a startup mirror whose cached issue info no longer validates seeds the rest of the record, and that info is read again from GitHub and stored valid
test('a startup mirror with invalid cached sub-issue rows seeds, and the rows are read again from GitHub', async ($, on) => {
  const identity = { branch: 'feat', issues: [1] }
  const world = createWorld(on, { branch: 'feat' }, { isStateAbsent: true, issueLabels: { 1: ['ready-for-agent'] },
    subIssues: { 1: [{ number: 9, state: 'open', labels: ['ready-for-agent'] }] } })
  await world.ready
  const stale = { title: 'feat', labels: ['ready-for-agent'], subIssues: [{ state: 'open', labels: ['ready-for-agent'] }] }
  world.files.set(`${records}/s/sid.json`, JSON.stringify({ ...buildSavedSession(), gh: 'connected', blocked: { edits: 4 }, unit: identity,
    units: [{ identity, skills: ['to-spec'], verifyRuns: [], runs: [] }], info: { 1: stale } }))
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  await world.clock.advance(tickMs)
  expect(await readCurrentStep($)).toBe('Code')
  expect(world.sessions.get('sid')?.blocked.edits).toBe(4)
  expect(world.sessions.get('sid')?.info[1]).toEqual(expect.objectContaining({ subIssues: [expect.objectContaining({ number: 9, state: 'open', labels: ['ready-for-agent'] })] }))
})

test('a config approval whose read rejects is unreadable, never a wait for the approval', async ($, on) => {
  const options = verified()
  createWorld(on, { ...checkout }, options)
  expect(await readCurrentStep($)).toBe('Commit')
  options.readFailurePrefix = `${records}/ok/`
  const context = await readPromptContext($)
  expect(context).toContain(unreadable)
  expect(context).not.toContain('approve-verify.sh')
})
