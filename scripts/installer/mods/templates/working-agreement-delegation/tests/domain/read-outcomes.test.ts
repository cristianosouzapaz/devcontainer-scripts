import { expect } from 'claude-code/testing'

import { test } from '../support/kit'
import { parseProgress } from '../../hooks/core/spawn-record'

/** The names every started spawn record holds. */
const startedNames = { sessionId: 's1', mode: 'default', model: 'default' }

for (const [key, valid, missing, invalid] of [
  ['isStarted', true, undefined, 'yes'],
  ['isPrompted', false, undefined, 1],
  ['isClosing', true, undefined, 'true'],
  ...['assignId', 'assignClosed', 'mode', 'model', 'reason', 'escalation', 'escalationFailure', 'escalationUndelivered', 'sessionId', 'startedAt', 'base', 'instructions']
    .map(each => [each, 'x', '', 7] as const),
  ['effort', 'high', undefined, 'extreme'],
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

// contract: a spawn record whose dispatched close lacks an ISO since, has an empty host handle or names an unknown origin is unreadable, naming the field
test('parseProgress keeps a valid closeDispatched and rejects a malformed one', () => {
  const valid = { since: '2026-01-01T00:00:00.000Z', handle: 'workspace:w2', origin: 'merge' }
  expect(parseProgress({ closeDispatched: valid })).toMatchObject({ isOk: true, value: { closeDispatched: valid } })
  for (const malformed of [{ handle: 'workspace:w2', origin: 'merge' }, { ...valid, since: 'yesterday' }, { ...valid, handle: '' }, { ...valid, origin: 'tick' }, 'w2', null]) {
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
