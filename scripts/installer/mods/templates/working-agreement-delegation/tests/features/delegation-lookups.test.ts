import { expect } from 'claude-code/testing'
import type { On } from 'claude-code'

import { freshParents, readCoveringScope, readDelegation, readLiveDelegation, readLiveScope } from '../../hooks/core/delegation-coverage'
import { commonDirFailure } from '../../hooks/core/record-paths-pure'
import type { DelegationScope } from '../../hooks/domain/delegation'
import type { Read } from '../../hooks/lib/read'
import { buildChangedCheckout, coordinator, noFlow, verifyFile } from '../support/builders'
import { callModTool, declareFlow, enterOwnPrompt, inside, readFlowReport, readPromptContext, readStatusRow, runFlowCommand } from '../support/helpers'
import { test } from '../support/kit'
import { createScene } from '../support/retire'
import { buildScope, coordinatorHost, createTestPort, createWorld, markSpawned, records, root, scopeFile, seedDelegation } from '../support/world'
import type { World } from '../support/world'

const unknown = 'whether this unit is delegated is unknown'

// why: a unit already declared, since a bad scope file refuses a declaration until it reads: no holder can be ruled out.
const declared = { session: { flow: 'fix', issues: [3], info: { 3: { title: 't', labels: [] } } }, herdrEnv: inside }

// contract: a covering scope whose coordinator is live decides the delegation, even when a gone coordinator's scope that sorts first covers the unit too: /flow report's Delegation row reads on, and the prompt says that the unit is delegated, never that this is unknown
test('two covering scopes, one gone and one live: the report and the prompt follow the live coordinator', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, declared)
  world.files.set(scopeFile('a-gone'), buildScope('a-gone', [3], { ...coordinatorHost, pid: 404 }))
  seedDelegation(world, 'coord', [3])
  expect(readStatusRow(await readFlowReport($), 'Delegation')).toBe('Delegation  on')
  const context = await readPromptContext($)
  expect(context).toContain('This unit is delegated')
  expect(context).not.toContain(unknown)
})

// contract: a scope file that cannot be parsed leaves a unit that a live scope covers delegated, in /flow report and in its prompt: one bad file never stops every unit
test('a bad scope file beside a covering live scope leaves the unit delegated', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, declared)
  world.files.set(scopeFile('aaa'), '{')
  seedDelegation(world, 'coord', [3])
  expect(readStatusRow(await readFlowReport($), 'Delegation')).toBe('Delegation  on')
  const context = await readPromptContext($)
  expect(context).toContain('This unit is delegated')
  expect(context).not.toContain(unknown)
})

// contract: a scope file that cannot be parsed, with no scope covering the unit, leaves delegation unknown on the flow line, never not delegated
test('a bad scope file and no covering scope make the flow line say delegation is unknown', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, declared)
  world.files.set(scopeFile('aaa'), '{')
  markSpawned(world, [3])
  expect(await readPromptContext($)).toContain(unknown)
})

// contract: a covering scope whose coordinator's liveness is unknown makes the live lookup unreadable, and the declaration says delegation is unknown
test('the declaration says delegation is unknown when the covering scope\'s coordinator has unknown liveness', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, herdrEnv: inside })
  seedDelegation(world, 'coord', [3], { host: null })
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [3] })).text).toContain(unknown)
})

/**
 * Runs the four delegation lookups for a unit's issues from this world's session.
 * @param world - The world.
 * @param issues - The unit's issues.
 * @returns Each lookup's read, by name.
 */
async function lookUpAll(world: World, issues: number[]): Promise<Record<string, Read<DelegationScope>>> {
  const port = createTestPort(world)
  return {
    readDelegation: await readDelegation(port, issues, freshParents(true)),
    readLiveDelegation: await readLiveDelegation(port, issues, freshParents(true)),
    readCoveringScope: await readCoveringScope(port, issues, freshParents(true)),
    readLiveScope: await readLiveScope(port, issues, freshParents(true)),
  }
}

// contract: every delegation lookup is unreadable, naming the parent read, when whether a scope covers the unit through a native parent cannot be read
test('each lookup is unreadable when coversUnit is', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow,
    gh: args => args.some(arg => arg.includes('{number parent{')) ? { exitCode: 1, stderr: 'HTTP 502' } : undefined })
  world.files.set(scopeFile('coord'), buildScope('coord', [3]))
  markSpawned(world, [31])
  for (const read of Object.values(await lookUpAll(world, [31]))) {
    expect(read).toMatchObject({ kind: 'unreadable', failure: { what: 'the ancestor chain of #31 on GitHub', check: 'gh issue view 31' } })
  }
})

// contract: one scope file that cannot be read never hides a covering live scope, and with no covering scope it leaves every lookup unreadable, naming the file, never absent
test('a bad scope file beside a covering live scope gives found; a bad scope file alone gives unreadable', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  world.files.set(scopeFile('aaa'), '{')
  seedDelegation(world, 'coord', [3])
  for (const read of Object.values(await lookUpAll(world, [3]))) expect(read).toMatchObject({ kind: 'found', value: { sessionId: 'coord' } })
  world.files.delete(scopeFile('coord'))
  for (const read of Object.values(await lookUpAll(world, [3]))) {
    expect(read).toMatchObject({ kind: 'unreadable', failure: { what: `the delegation scope ${scopeFile('aaa')}`, check: scopeFile('aaa') } })
  }
})

// contract: a covering scope whose coordinator's liveness is unknown makes the live lookups unreadable with why, while the lookups that need no live coordinator find it
test('a covering scope whose coordinator\'s liveness is unknown makes the live lookups unreadable', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  seedDelegation(world, 'coord', [3], { host: null })
  const reads = await lookUpAll(world, [3])
  const unread = { kind: 'unreadable', failure: { what: 'the process of coordinator-coord', error: 'no process is recorded for it', check: 'that session coord still runs in its unit host' } }
  const found = { kind: 'found', value: expect.objectContaining({ sessionId: 'coord' }) }
  expect(reads).toEqual({ readDelegation: found, readLiveDelegation: unread, readCoveringScope: found, readLiveScope: unread })
})

// contract: a gone coordinator's scope is skipped by the live lookups, which are absent when no other scope covers the unit
test('a gone coordinator\'s scope is skipped by the live lookups', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  seedDelegation(world, 'coord', [3], { host: { ...coordinatorHost, pid: 404 } })
  const reads = await lookUpAll(world, [3])
  expect([reads.readLiveDelegation, reads.readLiveScope]).toEqual([{ kind: 'absent' }, { kind: 'absent' }])
})

// contract: the live lookups drop a gone coordinator's scope before reading the parents it lacks, so a failing parent read leaves them absent, while the lookups that take any coordinator stay unreadable
test('a gone coordinator\'s scope and a failing parent read leave the live lookups absent', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow,
    gh: args => args.some(arg => arg.includes('{number parent{')) ? { exitCode: 1, stderr: 'HTTP 502' } : undefined })
  world.files.set(scopeFile('gone'), buildScope('gone', [3], { ...coordinatorHost, pid: 404 }))
  markSpawned(world, [31])
  const reads = await lookUpAll(world, [31])
  expect([reads.readLiveDelegation, reads.readLiveScope]).toEqual([{ kind: 'absent' }, { kind: 'absent' }])
  expect(reads.readDelegation).toMatchObject({ kind: 'unreadable', failure: { what: 'the ancestor chain of #31 on GitHub' } })
})

// contract: a git common directory that cannot be named leaves every delegation lookup unreadable, never absent
test('an unreadable git common directory gives unreadable, naming git\'s error', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, failRun: argv => argv.includes('--git-common-dir') ? { exitCode: 128, stderr: 'fatal' } : undefined })
  seedDelegation(world, 'coord', [3])
  for (const read of Object.values(await lookUpAll(world, [3]))) expect(read).toEqual({ kind: 'unreadable', failure: commonDirFailure('fatal', `unreadable ${root}/.git`) })
})

// contract: /flow delegate stop removes the own scope and, when the other scopes cannot be listed, removes none of them and says so
test('/flow delegate stop with an unlistable scope directory removes only the own scope and names the listing', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, listFails: directory => directory === `${records}/delegation` })
  world.files.set(scopeFile('sid'), buildScope('sid', [5]))
  world.files.set(scopeFile('gone'), buildScope('gone', [3], { ...coordinatorHost, pid: 404 }))
  const reply = (await runFlowCommand($, 'delegate stop')).text ?? ''
  expect(reply).toContain('Delegation stopped')
  expect(reply).toContain(`Other scopes unreadable (the delegation scope directory ${records}/delegation is unreadable: the listing failed`)
  expect(world.files.has(scopeFile('sid'))).toBe(false)
  expect(world.files.has(scopeFile('gone'))).toBe(true)
})

// contract: /flow delegate stop never removes another scope file it cannot read, names it, and still ends an orphaned scope that reads
test('/flow delegate stop keeps an unreadable scope file, names it, and ends an orphaned one', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  world.files.set(scopeFile('aaa'), '{')
  world.files.set(scopeFile('gone'), buildScope('gone', [3], { ...coordinatorHost, pid: 404 }))
  const reply = (await runFlowCommand($, 'delegate stop')).text ?? ''
  expect(reply).toContain('Orphaned delegation of coordinator gone stopped')
  expect(reply).toContain(`Other scopes unreadable (the delegation scope ${scopeFile('aaa')} is unreadable: not JSON`)
  expect(world.files.get(scopeFile('aaa'))).toBe('{')
  expect(world.files.has(scopeFile('gone'))).toBe(false)
})

for (const [name, text, expected] of [
  ['no scope covers it', null, 'only a delegated unit commits through this tool'],
  ['a scope file cannot be read and none covers it', '{', `whether this unit is delegated could not be read (the delegation scope ${scopeFile('aaa')} is unreadable: not JSON`],
] as const) {
  // contract: the commit tool commits nothing unless a live coordinator delegates the unit; an unreadable delegation refuses naming the read, never as not delegated
  test(`the commit tool in a spawned unit where ${name} commits nothing`, async ($, on) => {
    const world = createWorld(on, { branch: 'feat' }, declared)
    if (text !== null) world.files.set(scopeFile('aaa'), text)
    markSpawned(world, [3])
    const result = await callModTool($, 'commit', { message: 'fix: x' })
    expect(result.text).toContain(expected)
    expect(world.runs.some(run => run.split(' ').includes('commit'))).toBe(false)
  })
}

// contract: a declaration is refused, naming the file, while a scope file cannot be read, since it may be a live scope listing the issue
test('declaring an issue while a scope file cannot be read is refused, naming the file', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  world.files.set(scopeFile('aaa'), '{')
  const result = await callModTool($, 'declare_flow', { flow: 'fix', issues: [3] })
  expect(JSON.stringify(result)).toContain(`Cannot tell whether #3 is held by a delegated unit: the delegation scope ${scopeFile('aaa')} is unreadable: not JSON`)
  expect(world.sessions.get('sid')?.unit ?? null).toBeNull()
})

// contract: Verify in a delegated unit whose own spawn record cannot be read is denied by the records gate, naming that record, and records no run
test('Verify with an unreadable own spawn record is denied, naming the record', async ($, on) => {
  const world = createWorld(on, buildChangedCheckout(), { verifyFile, approvedConfig: verifyFile })
  seedDelegation(world, 'coord', [1])
  world.files.set(`${records}/spawn/1.json`, '[]')
  const answer = await $.tool.call({ tool: 'mcp__working-agreement__verify' })
  expect(answer.deny ?? '').toContain(`this unit's records cannot be read: #1's spawn record ${records}/spawn/1.json could not be read (`)
  expect(world.sessions.get('sid')?.units[0]?.verifyRuns ?? []).toHaveLength(0)
})

// contract: Verify in a unit survives another unit's unreadable spawn record: it runs and records, and the Mail fault of the next mail read names that record at the prompt and in /flow report
test('Verify with another issue\'s unreadable spawn record runs, and the next mail read\'s Mail fault names the record', async ($, on) => {
  const world = createWorld(on, buildChangedCheckout(), { verifyFile, approvedConfig: verifyFile })
  seedDelegation(world, 'coord', [1])
  world.files.set(`${records}/spawn/2.json`, '{')
  const result = String((await $.tool.call({ tool: 'mcp__working-agreement__verify' })).result)
  expect(result).not.toContain('Verify could not run')
  // why: tool calls no longer read mail, so the next prompt's mail read meets the unreadable record.
  expect(await enterOwnPrompt($, 'go')).toMatch(new RegExp(`The delegation layer has a fault: Mail: .*${records}/spawn/2\\.json`))
  expect(readStatusRow(await readFlowReport($), 'Mail')).toContain(`${records}/spawn/2.json`)
  expect(world.sessions.get('sid')?.units[0]?.verifyRuns).toHaveLength(1)
})

// contract: a declaration that lands is answered as declared though another unit's spawn record cannot be read for its own addresses afterwards, never told it did not finish
test('declare_flow with another issue\'s unreadable spawn record answers the declaration', async ($, on) => {
  const world = createWorld(on, { branch: 'feature' }, { session: noFlow })
  world.files.set(`${records}/spawn/2.json`, '{')
  const answer = await declareFlow($, 'small-feature')
  expect({ deny: answer.deny, isError: answer.isError ?? false }).toEqual({ deny: undefined, isError: false })
  expect(String(answer.result ?? '')).toContain('Flow declared')
})

// contract: run in a delegated unit survives another unit's unreadable spawn record: the run is recorded, never answered "Run could not run"
test('run with another issue\'s unreadable spawn record runs', async ($, on) => {
  const world = createWorld(on, { branch: 'fix' }, { session: { flow: 'fix', issues: [1] }, spawnCode: 7, spawnOutput: 'tail' })
  seedDelegation(world, 'coord', [1])
  world.files.set(`${records}/spawn/2.json`, '{')
  const result = String((await $.tool.call({ tool: 'mcp__working-agreement__run', argv: ['./check'] })).result)
  expect(result).not.toContain('Run could not run')
  expect(result).toContain('Run fail')
})

for (const [name, outcome, build, expected] of [
  ['a delegated unit', 'is refused', (on: On) => {
    const world = createWorld(on, { branch: 'feat' }, declared)
    seedDelegation(world, 'coord', [3])
  }, 'Retiring a unit is the user\'s and is never taken in a delegated unit'],
  ['a unit whose scope file cannot be read', 'is refused', (on: On) => {
    const world = createWorld(on, { branch: 'feat' }, declared)
    world.files.set(scopeFile('aaa'), '{')
    markSpawned(world, [3])
  },
    `Retiring a unit is the user's and is never taken in a unit that may be delegated (the delegation scope ${scopeFile('aaa')} is unreadable: not JSON`],
  // why: the retired issue has its own unmerged unit branch, so the reply is the preview, never the refusal for a unit with no branch.
  ['a spawned unit no scope covers', 'previews the retirement', async (on: On) => {
    const { world } = await createScene(on, { session: declared.session })
    markSpawned(world, [3])
  }, 'Run /flow retire 12 u1 to retire it.'],
] as const) {
  // contract: /flow retire is refused in a unit a scope covers, and in one whose delegation cannot be read, naming the read: retiring is the user's step; in a spawned unit no scope covers it previews the retirement
  test(`/flow retire in ${name} ${outcome}`, async ($, on) => {
    await build(on)
    expect((await runFlowCommand($, 'retire 12')).text).toContain(expected)
  })
}

// contract: /flow retire in a unit that declares an issue the parents refresh holds no chain for is refused as a unit that may be delegated, naming the refresh not yet run, with no claim that GitHub was read
test('/flow retire in a unit whose declared sub-issue the parents refresh has not read is refused, naming the refresh', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { ...declared, session: { flow: 'fix', issues: [3, 31], info: { 3: { title: 't', labels: [] }, 31: { title: 'sub', labels: [] } } } })
  seedDelegation(world, 'coord', [3])
  const refused = (await runFlowCommand($, 'retire 12')).text
  expect(refused).toContain('Retiring a unit is the user\'s and is never taken in a unit that may be delegated (the ancestor chain of #31 is unreadable: not yet read by the parents refresh; check /flow report)')
  expect(refused).not.toContain('on GitHub')
})
