import { expect } from 'claude-code/testing'

import { test } from '../support/kit'
import { describeReadFailure } from '../../hooks/domain/read-direction'
import { readJson, readJsonFile, readRecordFile, readText, readTextFile } from '../../hooks/lib/json'
import { matchJudgement, matchRead } from '../../hooks/lib/read'
import type { Judgement, Read } from '../../hooks/lib/read'
import { fail, succeed } from '../../hooks/lib/result'
import { parseProgress } from '../../hooks/core/spawn-record'
import { createTestPort, createWorld, records } from '../support/world'
import type { Options } from '../support/world'

const file = `${records}/x/a.json`
/** The names every started spawn record holds. */
const startedNames = { sessionId: 's1', mode: 'default', model: 'default' }

/**
 * Builds a world whose file reads take the given faults.
 * @param on - The test's hook registration.
 * @param options - The faults.
 * @returns The world's file port.
 */
const filesOf = (on: Parameters<typeof createWorld>[0], options: Options): ReturnType<typeof createTestPort>['files'] =>
  createTestPort(createWorld(on, { branch: 'feat' }, options)).files

test('readTextFile reads a present file as found', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat' }, {})
  world.files.set(file, 'text')
  expect(await readTextFile(createTestPort(world).files, file)).toEqual({ kind: 'found', value: 'text' })
})

test('readTextFile reads a file whose read rejects, exists says no and stat finds nothing as absent', async (_$, on) => {
  expect(await readTextFile(filesOf(on, {}), file)).toEqual({ kind: 'absent' })
})

for (const [name, options, isPresent] of [
  ['exists says it is there', { failRead: (path: string) => path === file }, true],
  ['exists rejects', { existsFault: (path: string) => path === file ? 'reject' as const : undefined }, false],
  ['exists says no while stat finds the file', { failRead: (path: string) => path === file, existsFault: (path: string) => path === file ? 'absent' as const : undefined }, true],
] as const) {
  test(`readTextFile reads a file whose read rejects while ${name} as unreadable, never absent`, async (_$, on) => {
    const world = createWorld(on, { branch: 'feat' }, options)
    if (isPresent) world.files.set(file, 'text')
    const read = await readTextFile(createTestPort(world).files, file)
    expect(read).toMatchObject({ kind: 'unreadable', failure: { what: file, check: file } })
    expect(JSON.stringify(read)).toContain('the read failed (')
  })
}

for (const text of ['{', '']) {
  test(`readJsonFile reads ${text ? 'text that is not JSON' : 'an empty file'} as unreadable, never absent`, async (_$, on) => {
    const world = createWorld(on, { branch: 'feat' }, {})
    world.files.set(file, text)
    const read = await readJsonFile(createTestPort(world).files, file)
    expect(read).toMatchObject({ kind: 'unreadable', failure: { what: file, check: file } })
    expect(JSON.stringify(read)).toContain('not JSON')
  })
}

test('readRecordFile reads a value its parser rejects as unreadable with the defect, never absent', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat' }, {})
  world.files.set(file, '{"v":2}')
  const read = await readRecordFile(createTestPort(world).files, file, 'thing record', value => value === 1 ? succeed(1) : fail('`v` is 2'))
  expect(read).toEqual({ kind: 'unreadable', failure: { what: `the thing record ${file}`, error: 'not a valid thing record: `v` is 2', check: file } })
  expect(matchRead(read, { found: () => '', absent: () => '', unreadable: describeReadFailure }))
    .toBe(`the thing record ${file} is unreadable: not a valid thing record: \`v\` is 2; check ${file}`)
})

test('readText and readJson keep their contract: text or value, undefined when proven missing, the read error or the not-JSON message thrown', async (_$, on) => {
  const options: Options = {}
  const world = createWorld(on, { branch: 'feat' }, options)
  const files = createTestPort(world).files
  const lines = `${records}/x/lines.jsonl`
  world.files.set(file, '{"v":1}\n')
  world.files.set(lines, '{"v":1}\n{"v":2}\n')
  world.files.set(`${records}/x/b.json`, '{')
  expect(await readText(files, lines)).toBe('{"v":1}\n{"v":2}\n')
  await expect(readJson(files, lines)).rejects.toThrow(`${lines}: not JSON`)
  expect(await readJson(files, file)).toEqual({ v: 1 })
  expect(await readText(files, `${records}/x/missing.json`)).toBeUndefined()
  await expect(readJson(files, `${records}/x/b.json`)).rejects.toThrow(`${records}/x/b.json: not JSON`)
  options.failRead = path => path === file
  await expect(readText(files, file)).rejects.toThrow(`EIO: i/o error, read '${file}'`)
  options.existsFault = path => path === file ? 'reject' : undefined
  await expect(readText(files, file)).rejects.toThrow(`EIO: i/o error, access '${file}'`)
})

test('matchRead and matchJudgement hand each kind to its own case, the failure to the unreadable one', () => {
  const failure = { what: 'w', error: 'e', check: 'c' }
  const reads: Read<number>[] = [{ kind: 'found', value: 1 }, { kind: 'absent' }, { kind: 'unreadable', failure }]
  expect(reads.map(read => matchRead(read, { found: value => `found ${value}`, absent: () => 'absent', unreadable: each => `unreadable ${each.check}` })))
    .toEqual(['found 1', 'absent', 'unreadable c'])
  const judgements: Judgement[] = [{ kind: 'yes' }, { kind: 'no' }, { kind: 'unreadable', failure }]
  expect(judgements.map(judgement => matchJudgement(judgement, { yes: () => 'yes', no: () => 'no', unreadable: each => `unreadable ${each.what}` })))
    .toEqual(['yes', 'no', 'unreadable w'])
})

test('describeReadFailure gives every failed read one form: what is unreadable, why, and what to check', () => {
  expect(describeReadFailure({ what: 'the spawn record /r/spawn/1.json', error: 'the read failed (EIO)', check: '/r/spawn/1.json' }))
    .toBe('the spawn record /r/spawn/1.json is unreadable: the read failed (EIO); check /r/spawn/1.json')
})

for (const [key, valid, missing, invalid] of [
  ['isStarted', true, undefined, 'yes'],
  ['isPrompted', false, undefined, 1],
  ['isClosing', true, undefined, 'true'],
  ...['assignId', 'assignClosed', 'mode', 'model', 'reason', 'escalation', 'escalationFailure', 'escalationUndelivered', 'sessionId', 'startedAt', 'base']
    .map(each => [each, 'x', '', 7] as const),
  ['effort', 'high', undefined, 'xhigh'],
  ['predecessors', ['s1'], [], ['']],
] as const) {
  test(`parseProgress keeps a valid \`${key}\`, reads a missing one as missing, and rejects a wrong one naming the key`, () => {
    expect(parseProgress({ ...key === 'isStarted' ? startedNames : {}, [key]: valid })).toMatchObject({ isOk: true, value: { [key]: valid } })
    const read = parseProgress(missing === undefined ? {} : { [key]: missing })
    expect(read.isOk).toBe(true)
    if (read.isOk && !['isStarted', 'isPrompted'].includes(key)) expect(key in read.value).toBe(false)
    const wrong = parseProgress({ [key]: invalid })
    expect(wrong.isOk).toBe(false)
    expect(wrong.isOk ? '' : wrong.error).toContain(`\`${key}\``)
  })
}

// contract: a spawn record whose dispatched close lacks an ISO since, has an empty workspace id or names an unknown origin is unreadable, naming the field
test('parseProgress keeps a valid closeDispatched and rejects a malformed one', () => {
  const valid = { since: '2026-01-01T00:00:00.000Z', workspaceId: 'w2', origin: 'merge' }
  expect(parseProgress({ closeDispatched: valid })).toMatchObject({ isOk: true, value: { closeDispatched: valid } })
  for (const malformed of [{ workspaceId: 'w2', origin: 'merge' }, { ...valid, since: 'yesterday' }, { ...valid, workspaceId: '' }, { ...valid, origin: 'tick' }, 'w2', null]) {
    const read = parseProgress({ closeDispatched: malformed })
    expect(read.isOk).toBe(false)
    expect(read.isOk ? '' : read.error).toContain('`closeDispatched`')
  }
})

test('parseProgress rejects a value that is no object and null for a key, and ignores an unknown key', () => {
  for (const value of [[], 'x', 3, null]) expect(parseProgress(value).isOk).toBe(false)
  expect(parseProgress({ base: null })).toMatchObject({ isOk: false, error: '`base` is null' })
  expect(parseProgress({ ...startedNames, isStarted: true, future: { any: 1 } })).toEqual({ isOk: true, value: { ...startedNames, isStarted: true, isPrompted: false } })
})

// contract: a started spawn record that names no session id, permission mode or model is unreadable, naming the missing key; a record never started needs none
test('parseProgress rejects a started record without its session id, mode or model, and takes a record never started without them', () => {
  for (const key of ['sessionId', 'mode', 'model'] as const) {
    const rest = Object.fromEntries(Object.entries(startedNames).filter(([name]) => name !== key))
    expect(parseProgress({ ...rest, isStarted: true })).toMatchObject({ isOk: false, error: `it is started but names no \`${key}\`` })
    expect(parseProgress({ ...startedNames, [key]: '', isStarted: true })).toMatchObject({ isOk: false, error: `it is started but names no \`${key}\`` })
  }
  expect(parseProgress({ isStarted: false, isPrompted: false })).toEqual({ isOk: true, value: { isStarted: false, isPrompted: false } })
})
