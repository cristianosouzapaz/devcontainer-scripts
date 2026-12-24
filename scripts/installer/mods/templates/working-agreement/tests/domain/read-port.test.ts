import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'
import { test } from '../support/kit'
import { buildSavedSession, noFlow } from '../support/builders'
import { become } from '../support/helpers'
import { createTestPort, createWorld, records } from '../support/world'
import type { World } from '../support/world'
import { createReadPort } from '../../hooks/core/read-port'
import { createSharingPort } from '../../hooks/core/sharing-port'
import { initializeSession } from '../../hooks/core/session-records'
import type { EnginePort } from '../../hooks/core/engine-port'
import type { Read } from '../../hooks/lib/read'

/** A world whose boundary counts each read of the record, and the ports over it. */
interface Arranged { world: World; reads: { count: number }; direct: EnginePort }

/** A port whose session id and working-directory reads are counted. */
interface Counted { inner: EnginePort; counts: { id: number; cwd: number } }

/** A port that may carry the decoded-read share: one decode per kind and path, shared until the next invalidation. */
type DecodingPort = EnginePort & { readDecoded?: <T>(path: string, what: string, decode: () => Promise<Read<T>>) => Promise<Read<T>> }

/** The record's decoded value. */
interface Decoded { v: number; nested: { tags: string[] } }

/** A record decode as a caller runs it, and how many decodes reached the decoder. */
interface Decoding { decode: (port: EnginePort) => Promise<Read<Decoded>>; decodes: { count: number } }

/** A record the sharing port reuses reads of. */
const record = `${records}/spawn/12.json`

/** The branch-tip listing as the world records it. */
const tipListing = 'git for-each-ref --format=%(refname) %(objectname)'

/**
 * Builds a world holding the record, counting each read of it that reaches the boundary.
 * @param on - The test's hook registration.
 * @returns The world, its read count and its direct port.
 */
async function arrange(on: On): Promise<Arranged> {
  const reads = { count: 0 }
  const world = createWorld(on, { branch: 'main' }, { beforeRead: path => { if (path === record) reads.count += 1 } })
  await world.ready
  world.files.set(record, '{"v":1}')
  return { world, reads, direct: createTestPort(world) }
}

// group: Invalidation
// contract: a write through the sharing port drops reused reads: a record rewritten by a temporary write and a move reads its new content from the boundary
test('a write and a move through the sharing port make the next record read reach the boundary', async (_$, on) => {
  const { world, reads, direct } = await arrange(on)
  const port = createSharingPort(direct, records)
  const temporary = `${records}/spawn/.tmp-12`
  expect(await port.files.read(record)).toBe('{"v":1}')
  await port.files.write(temporary, '{"v":2}')
  expect(await port.files.read(record)).toBe('{"v":1}')
  await port.processes.run(['mv', '-f', '--', temporary, record], { timeoutMs: 10000 })
  expect({ text: await port.files.read(record), reads: reads.count, isMoved: !world.files.has(temporary) }).toEqual({ text: '{"v":2}', reads: 3, isMoved: true })
})

// contract: a write-capable engine call through the sharing port drops reused reads, so the next record read reaches the boundary
test('a session write through the sharing port makes the next record read reach the boundary', async (_$, on) => {
  const { reads, direct } = await arrange(on)
  const port = createSharingPort(direct, records)
  await port.files.read(record)
  const held = await port.readSessionState()
  await port.writeSessionState(held.value!, held.version)
  await port.files.read(record)
  expect(reads.count).toBe(2)
})

// contract: an op-1 call that observes, alone or in a list, drops the sharing port's reused reads when it starts and when it settles, since the core then writes an observed end; one that does not observe keeps them
test('an observing op-1 call through the sharing port makes the next record read reach the boundary', async (_$, on) => {
  const { reads, direct } = await arrange(on)
  const port = createSharingPort({ ...direct, readFlow: async () => ({}) }, records)
  await port.files.read(record)
  await port.readFlow({ form: 'session' })
  await port.files.read(record)
  expect(reads.count).toBe(1)
  await port.readFlow({ form: 'session', fields: ['unit.position'], observe: true })
  await port.files.read(record)
  await port.readFlow({ form: 'list', calls: [{ form: 'session' }, { form: 'session', fields: ['unit.position'], observe: true }] })
  await port.files.read(record)
  expect(reads.count).toBe(3)
})

// contract: an op-1 call that observes nothing is answered from the first answer it got on the sharing port, alone or in a list, until a write; an unreadable field or an unknown branch is asked again
test('the sharing port reuses an op-1 answer until a write, and never a failed one', async (_$, on) => {
  const { direct } = await arrange(on)
  const asked: number[] = []
  const port = createSharingPort({ ...direct, readFlow: async args => {
    const answer = (call: typeof args): object => {
      if (call.form !== 'named') return {}
      asked.push(call.issue)
      return { named: { kind: 'found', value: call.issue === 2 ? { kind: 'unknown', reason: 'the refs cannot be listed' } : { kind: 'absent' } } }
    }
    return args.form === 'list' ? { list: args.calls.map(answer) } : answer(args)
  } }, records)
  await port.readFlow({ form: 'list', calls: [{ form: 'named', issue: 1 }, { form: 'named', issue: 2 }] })
  await port.readFlow({ form: 'named', issue: 1 })
  await port.readFlow({ form: 'named', issue: 2 })
  expect(asked).toEqual([1, 2, 2])
  await port.files.write(`${records}/x.json`, '{}')
  await port.readFlow({ form: 'named', issue: 1 })
  expect(asked).toEqual([1, 2, 2, 1])
})

// contract: a chat a /clear starts while a sharing port's call runs is seeded with a record of its own, never with the previous chat's, whose id the port read before the /clear
test('a sharing port that read the session id before a /clear seeds the cleared chat with its own record', async (_$, on) => {
  const { world, direct } = await arrange(on)
  world.files.set(`${records}/s/sid.json`, JSON.stringify((await direct.readSessionState()).value))
  const port = createSharingPort(direct, records)
  await port.readSessionId()
  become(world, 'next')
  await initializeSession(port)
  expect(world.sessions.get('next')?.sessionId).toBe('next')
})

// contract: a /clear while an unseeded chat's mirror is read leaves the new chat, unseeded too, a record of its own, never the previous chat's, on a port that shares nothing
test('a /clear during an unseeded chat\'s seed leaves the cleared chat its own record', async (_$, on) => {
  const path = `${records}/s/sid.json`
  const world: World = createWorld(on, { branch: 'main' }, { session: noFlow, isStateAbsent: true, beforeRead: read => { if (read === path) become(world, 'next') } })
  await world.ready
  world.files.set(path, JSON.stringify(buildSavedSession()))
  await initializeSession(createTestPort(world))
  expect(world.sessions.get('next')?.sessionId).toBe('next')
})

// contract: a process spawn through the sharing port drops reused reads, so the next record read reaches the boundary
test('a process spawn through the sharing port makes the next record read reach the boundary', async (_$, on) => {
  const { reads, direct } = await arrange(on)
  const port = createSharingPort(direct, records)
  await port.files.read(record)
  const stream = port.processes.spawn({ argv: ['true'] })
  await stream.return(undefined as never)
  await port.files.read(record)
  expect(reads.count).toBe(2)
})

// contract: a gh call outside the inventoried read shapes invalidates like a write, so the next record read reaches the boundary
test('a gh call outside the inventoried reads makes the next record read reach the boundary', async (_$, on) => {
  const { reads, direct } = await arrange(on)
  const port = createSharingPort(direct, records)
  await port.files.read(record)
  await port.processes.run(['gh', 'issue', 'view', '12', '--json', 'title'], { timeoutMs: 10000 }).catch(() => undefined)
  await port.files.read(record)
  expect(reads.count).toBe(2)
})

// contract: a file read outside the records directory reaches the boundary each time on the sharing port
test('a file read outside the records directory is never reused', async (_$, on) => {
  const outside = '/proc/self/stat'
  const reads = { count: 0 }
  const world = createWorld(on, { branch: 'main' }, { beforeRead: path => { if (path === outside) reads.count += 1 } })
  await world.ready
  world.files.set(outside, 'x')
  const port = createSharingPort(createTestPort(world), records)
  await port.files.read(outside)
  await port.files.read(outside)
  expect(reads.count).toBe(2)
})

// group: Without the option
// contract: without the option the read port reads records fresh each time, and shares the branch-tip listing and a gh read by their command within the port
test('without the option, records are read fresh and the branch-tip listing and gh reads are shared', async (_$, on) => {
  const { world, reads, direct } = await arrange(on)
  const port = createReadPort(direct)
  const before = world.runs.length
  const tips = ['git', '--no-optional-locks', 'for-each-ref', '--format=%(refname) %(objectname)']
  const readAll = async (): Promise<void> => {
    await port.files.read(record)
    await port.processes.run(tips, { timeoutMs: 10000 })
    await port.processes.run(['gh', 'api', 'user', '--jq', '.login'], { timeoutMs: 10000 })
  }
  await readAll()
  await readAll()
  const runs = world.runs.slice(before)
  expect({ reads: reads.count, tips: runs.filter(run => run === tipListing).length, gh: runs.filter(run => run.startsWith('gh api user')).length })
    .toEqual({ reads: 2, tips: 1, gh: 1 })
})

/**
 * Wraps a port so each session id and working-directory read reaching it is counted, the first of each failing when asked.
 * @param direct - The port to wrap.
 * @param isFirstFailing - Whether the first read of each rejects.
 * @returns The wrapped port and its read counts.
 */
function countSession(direct: EnginePort, isFirstFailing = false): Counted {
  const counts = { id: 0, cwd: 0 }
  const counted = (name: 'id' | 'cwd', read: () => Promise<string>) => async (): Promise<string> => {
    counts[name] += 1
    if (isFirstFailing && counts[name] === 1) throw new Error(`${name} unreadable`)
    return read()
  }
  return { inner: { ...direct, readSessionId: counted('id', direct.readSessionId), readCwd: counted('cwd', direct.readCwd) }, counts }
}

// group: Session reads
// contract: the sharing port reads the session id and the working directory once each per call, and a write does not make them read again
test('the sharing port reads the session id and working directory once each, across a write', async (_$, on) => {
  const { direct } = await arrange(on)
  const { inner, counts } = countSession(direct)
  const port = createSharingPort(inner, records)
  const first = [await port.readSessionId(), await port.readCwd()]
  const held = await port.readSessionState()
  await port.writeSessionState(held.value!, held.version)
  const second = [await port.readSessionId(), await port.readCwd(), await port.readSessionId(), await port.readCwd()]
  expect({ same: second.join() === [...first, ...first].join(), counts }).toEqual({ same: true, counts: { id: 1, cwd: 1 } })
})

// contract: a rejected session id or working-directory read is not kept, so the next read reaches the inner port again
test('a rejected session id or working directory read is read again', async (_$, on) => {
  const { direct } = await arrange(on)
  const { inner, counts } = countSession(direct, true)
  const port = createSharingPort(inner, records)
  const failed = await Promise.allSettled([port.readSessionId(), port.readCwd()])
  expect(failed.map(result => result.status)).toEqual(['rejected', 'rejected'])
  expect([await port.readSessionId(), await port.readCwd()]).toEqual([await direct.readSessionId(), await direct.readCwd()])
  await port.readSessionId()
  await port.readCwd()
  expect(counts).toEqual({ id: 2, cwd: 2 })
})

/**
 * Builds a counted decoder of the record that reads it through the port it is given, through the port's decoded-read share when it has one.
 * @param isFailing - Whether every decode answers unreadable.
 * @returns The decoding call and its count.
 */
function decoding(isFailing = false): Decoding {
  const decodes = { count: 0 }
  const decode = async (port: DecodingPort): Promise<Read<Decoded>> => {
    const run = async (): Promise<Read<Decoded>> => {
      decodes.count += 1
      const value = JSON.parse(await port.files.read(record)) as { v: number }
      return isFailing ? { kind: 'unreadable', failure: { what: record, error: 'bad', check: record } } : { kind: 'found', value: { v: value.v, nested: { tags: ['a'] } } }
    }
    return port.readDecoded ? port.readDecoded(record, 'spawn record', run) : run()
  }
  return { decode, decodes }
}

// group: Decoded reads
// contract: the sharing port decodes a record once per decoder and path, so a second caller gets the decoded value without decoding again
test('the sharing port decodes a record once for every caller', async (_$, on) => {
  const { direct } = await arrange(on)
  const port = createSharingPort(direct, records)
  const { decode, decodes } = decoding()
  const [first, second] = [await decode(port), await decode(port)]
  expect({ first, second, decodes: decodes.count })
    .toEqual({ first: { kind: 'found', value: { v: 1, nested: { tags: ['a'] } } }, second: { kind: 'found', value: { v: 1, nested: { tags: ['a'] } } }, decodes: 1 })
})

// contract: a write or a spawn through the sharing port drops a shared decode, so the next decode reads the record's new content
test('a write or a spawn through the sharing port makes the next decode run again', async (_$, on) => {
  const { world, direct } = await arrange(on)
  const port = createSharingPort(direct, records)
  const { decode, decodes } = decoding()
  await decode(port)
  await port.files.write(record, '{"v":2}')
  const written = await decode(port)
  world.files.set(record, '{"v":3}')
  const stream = port.processes.spawn({ argv: ['true'] })
  await stream.return(undefined as never)
  const spawned = await decode(port)
  await decode(port)
  expect({ written, spawned, decodes: decodes.count }).toEqual({
    written: { kind: 'found', value: { v: 2, nested: { tags: ['a'] } } }, spawned: { kind: 'found', value: { v: 3, nested: { tags: ['a'] } } }, decodes: 3 })
})

// contract: a decode started while a write through the sharing port is in flight is not kept, so the next decode after the write runs again
test('a decode started during a write is decoded again once the write settled', async (_$, on) => {
  const { direct } = await arrange(on)
  const port = createSharingPort(direct, records)
  const { decode, decodes } = decoding()
  const writing = port.files.write(record, '{"v":2}')
  await decode(port)
  await writing
  expect({ after: await decode(port), decodes: decodes.count }).toEqual({ after: { kind: 'found', value: { v: 2, nested: { tags: ['a'] } } }, decodes: 2 })
})

// contract: an unreadable decode is never shared, so the next caller decodes again
test('an unreadable decode is decoded again by the next caller', async (_$, on) => {
  const { direct } = await arrange(on)
  const port = createSharingPort(direct, records)
  const { decode, decodes } = decoding(true)
  const answers = [await decode(port), await decode(port)]
  expect({ kinds: answers.map(answer => answer.kind), decodes: decodes.count }).toEqual({ kinds: ['unreadable', 'unreadable'], decodes: 2 })
})

// contract: one caller's attempt to change a nested field of a shared decoded value cannot change what another caller sees
test('a mutation attempt on a shared decoded value leaves it unchanged for the next caller', async (_$, on) => {
  const { direct } = await arrange(on)
  const port = createSharingPort(direct, records)
  const { decode } = decoding()
  const first = await decode(port)
  const attempt = (change: () => void): void => {
    try { change() } catch (error) { if (!(error instanceof TypeError)) throw error }
  }
  if (first.kind === 'found') {
    attempt(() => { first.value.nested.tags.push('b') })
    attempt(() => { first.value.nested.tags[0] = 'z' })
    attempt(() => { first.value.nested = { tags: [] } })
  }
  expect(await decode(port)).toEqual({ kind: 'found', value: { v: 1, nested: { tags: ['a'] } } })
})

// group: Without the option
// contract: without the option the read port has no decoded-read share, so every decode runs as today
test('without the option, the read port decodes a record on every call', async (_$, on) => {
  const { direct } = await arrange(on)
  const port: DecodingPort = createReadPort(direct)
  const { decode, decodes } = decoding()
  await decode(port)
  await decode(port)
  expect({ hasShare: port.readDecoded !== undefined, decodes: decodes.count }).toEqual({ hasShare: false, decodes: 2 })
})
