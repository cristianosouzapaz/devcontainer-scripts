import { expect } from 'claude-code/testing'

import { createEmptySession } from '../../hooks/domain/records'
import { deliver } from '../support/auto-handoff'
import { buildPullRequest, noFlow, pushedCloseOut } from '../support/builders'
import { armable, assignThenCancel, corruptText, unknownCancel } from '../support/cancel-unknown'
import type { Faults } from '../support/cancel-unknown'
import { arrange, coordinator, coordinatorBox, corrupt, failCommonDir, unitBox } from '../support/delegated-step'
import { callModTool, declareFlow, enterOwnPrompt, readFlowStatus, readPromptContext, readStatusRow } from '../support/helpers'
import { conformanceGraph } from '../support/graph-fixture'
import { test } from '../support/kit'
import { become, mailBox, mailNudge, nextEpoch } from '../support/mail'
import { createWorld, declarationFile, markSpawned, records, seedDelegation } from '../support/world'
import type { World } from '../support/world'

for (const [label, fault, check] of [
  ['an unlisted new/', (): Faults => ({ listFails: directory => directory === `${unitBox}/new` }), (): string => `ls ${unitBox}/new`],
  ['an unlisted cur/', (): Faults => ({ listFails: directory => directory === `${unitBox}/cur` }), (): string => `ls ${unitBox}/cur`],
  ['an unlisted bad/', (): Faults => ({ listFails: directory => directory === `${unitBox}/bad` }), (): string => `ls ${unitBox}/bad`],
  ['an unreadable cancel file', (id: string): Faults => ({ failRead: path => path === `${unitBox}/new/${id}.1.json` }), (id: string): string => `cat ${unitBox}/new/${id}.1.json`],
] as const) {
  // group: Mailbox and gate
  // contract: an owed read that fails on the unit's own mailbox is unknown: a Bash call is denied naming the unknown, the exact path's check for the user's own shell and the stop, send is not denied, and the next prompt carries the unknown-cancel line with that check and no next action
  test(`${label} leaves the owed cancel unknown at the gate and the prompt`, async ($, on) => {
    const faults: Faults = {}
    const { world } = await arrange(on, 'fix', armable(faults))
    const cancelId = await assignThenCancel($, world)
    Object.assign(faults, fault(cancelId))
    const denied = (await $.tool.call({ tool: 'Bash', command: 'ls' })).deny ?? ''
    expect(denied).toContain(unknownCancel)
    expect(denied).toContain(`check ${check(cancelId)}`)
    expect(denied).toContain('stop now and tell the user, who runs that check in their own shell')
    expect((await callModTool($, 'send', { kind: 'done', body: 'Stopped.', in_reply_to: cancelId })).deny).toBeUndefined()
    const context = await readPromptContext($)
    expect(context).toContain(unknownCancel)
    expect(context).toContain(`check ${check(cancelId)}`)
    expect(context).not.toContain('Next action:')
  })
}

for (const [label, move, gated] of [
  ['set aside as stale', (world: World, name: string): boolean => { world.files.set(`${records}/deadletters/${name.slice(0, -'.json'.length)}.mail`, world.files.get(`${unitBox}/new/${name}`)!); return true }, false],
  ['found nowhere', (): boolean => true, true],
] as const) {
  // contract: a new/ cancel gone before its read is looked up in cur/, then in the stale set-aside archive: only a proven set-aside clears it, and one found nowhere stays unknown, naming its file
  test(`a cancel gone from new/ before its read and ${label} is ${gated ? 'unknown' : 'no longer owed'}`, async ($, on) => {
    const faults: Faults = {}
    const { world } = await arrange(on, 'fix', armable(faults))
    const cancelId = await assignThenCancel($, world)
    const name = `${cancelId}.1.json`
    const fired = { isDone: false }
    faults.failRead = path => {
      if (fired.isDone || path !== `${unitBox}/new/${name}`) return false
      fired.isDone = true
      move(world, name)
      world.files.delete(path)
      return true
    }
    const denied = (await $.tool.call({ tool: 'Bash', command: 'ls' })).deny ?? ''
    if (gated) expect(denied).toContain(`cat ${unitBox}/new/${name}`)
    else expect(denied).not.toContain('cancel')
  })
}

// contract: a new/ cancel gone before its read whose stale set-aside lookup fails is unknown, naming that set-aside path and its check, never the vanished new/ file
test('a cancel gone from new/ whose set-aside lookup fails is unknown, naming the set-aside path', async ($, on) => {
  const faults: Faults = {}
  const { world } = await arrange(on, 'fix', armable(faults))
  const cancelId = await assignThenCancel($, world)
  const name = `${cancelId}.1.json`
  const aside = `${records}/deadletters/${cancelId}.1.mail`
  faults.failRead = path => {
    if (path !== `${unitBox}/new/${name}`) return false
    world.files.delete(path)
    return true
  }
  faults.existsFault = path => path === aside ? 'reject' : undefined
  const denied = (await $.tool.call({ tool: 'Bash', command: 'ls' })).deny ?? ''
  expect(denied).toContain(unknownCancel)
  expect(denied).toContain(`could not tell whether ${aside} exists`)
  expect(denied).toContain(`ls -l ${aside}`)
  expect(denied).not.toContain(`cat ${unitBox}/new/${name}`)
})

// contract: a new/ cancel acknowledged before its read whose cur/ copy cannot be read is unknown, naming the cur/ file
test('a cancel gone to cur/ before its read whose cur/ file fails to read is unknown', async ($, on) => {
  const faults: Faults = {}
  const { world } = await arrange(on, 'fix', armable(faults))
  const cancelId = await assignThenCancel($, world)
  const name = `${cancelId}.1.json`
  faults.failRead = path => {
    if (path === `${unitBox}/new/${name}` && world.files.has(path)) {
      world.files.set(`${unitBox}/cur/${name}`, world.files.get(path)!)
      world.files.delete(path)
    }
    return path === `${unitBox}/new/${name}` || path === `${unitBox}/cur/${name}`
  }
  const denied = (await $.tool.call({ tool: 'Bash', command: 'ls' })).deny ?? ''
  expect(denied).toContain(unknownCancel)
  expect(denied).toContain(`cat ${unitBox}/cur/${name}`)
})

for (const box of ['new', 'cur'] as const) {
  // contract: a corrupt cancel envelope in the unit's new/ or cur/ leaves the owed cancel unknown: the gate denies naming its exact path, the shell check that repairs it and the stop, send is not denied, and the prompt carries the same unknown-cancel line with no next action
  test(`a corrupt cancel envelope in ${box}/ leaves the owed cancel unknown`, async ($, on) => {
    const { world } = await arrange(on)
    const cancelId = await assignThenCancel($, world)
    const path = `${unitBox}/${box}/${cancelId}.1.json`
    world.files.delete(`${unitBox}/new/${cancelId}.1.json`)
    world.files.set(path, corruptText)
    const check = `check cat ${path}, then remove it, or repair it and move it back to ${unitBox}/cur/`
    const stop = 'stop now and tell the user, who runs that check in their own shell'
    const denied = (await $.tool.call({ tool: 'Bash', command: 'ls' })).deny ?? ''
    expect(denied).toContain(unknownCancel)
    expect(denied).toContain(`could not parse the envelope of ${cancelId}.1.json in ${unitBox}/${box}`)
    expect(denied).toContain(check)
    expect(denied).toContain(stop)
    expect((await callModTool($, 'send', { kind: 'inform', body: 'Hi.' })).deny).toBeUndefined()
    const context = await readPromptContext($)
    expect(context).toContain(unknownCancel)
    expect(context).toContain(`could not parse the envelope of ${cancelId}.1.json in ${unitBox}/${box}`)
    expect(context).toContain(check)
    expect(context).toContain(stop)
    expect(context).not.toContain('Next action:')
  })
}

// contract: a corrupt attempt next to a valid attempt of the same cancel never hides or unknowns it: the gate denies by its id and the prompt names it
test('a valid cancel attempt wins over a corrupt later attempt of the same id', async ($, on) => {
  const { world } = await arrange(on)
  const cancelId = await assignThenCancel($, world)
  world.files.set(`${unitBox}/new/${cancelId}.2.json`, corruptText)
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toContain(`in_reply_to ${cancelId}`)
  const context = await readPromptContext($)
  expect(context).toContain(cancelId)
  expect(context).not.toContain(unknownCancel)
})

// contract: a corrupt cancel the injection quarantines to bad/ raises the Mail fault naming it and stays unknown at every gate check and prompt, repaired or not, while it is in bad/; restored to cur/, it gates by its id until the done
test('a quarantined cancel stays unknown until it is removed or put back in cur/', async ($, on) => {
  const { world } = await arrange(on)
  const cancelId = await assignThenCancel($, world)
  const name = `${cancelId}.1.json`
  const valid = world.files.get(`${unitBox}/new/${name}`)!
  world.files.set(`${unitBox}/new/${name}`, corruptText)
  await enterOwnPrompt($, mailNudge)
  expect(world.files.get(`${unitBox}/bad/${name}`)).toBe(corruptText)
  expect(readStatusRow(await readFlowStatus($), 'Mail')).toContain(`${unitBox}/bad/${name}`)
  for (const check of [1, 2]) {
    void check
    expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toContain(`${unitBox}/bad/${name}`)
    expect(await readPromptContext($)).toContain(unknownCancel)
  }
  // why: a reply finds its message in new/ and cur/ alone, so a repaired envelope left in bad/ stays a fault.
  world.files.set(`${unitBox}/bad/${name}`, valid)
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toContain(`${unitBox}/bad/${name}`)
  world.files.delete(`${unitBox}/bad/${name}`)
  world.files.set(`${unitBox}/cur/${name}`, valid)
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toContain(`in_reply_to ${cancelId}`)
  expect((await callModTool($, 'send', { kind: 'done', body: 'Stopped.', in_reply_to: cancelId })).isError).toBe(false)
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toBeUndefined()
})

// contract: a quarantined cancel the user removes from bad/ leaves a known state: the next call passes
test('removing a quarantined cancel makes the next call read a known state', async ($, on) => {
  const { world } = await arrange(on)
  const cancelId = await assignThenCancel($, world)
  world.files.set(`${unitBox}/new/${cancelId}.1.json`, corruptText)
  await enterOwnPrompt($, mailNudge)
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toContain(unknownCancel)
  world.files.delete(`${unitBox}/bad/${cancelId}.1.json`)
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toBeUndefined()
})

// contract: a cancel acknowledged between the owed read's listing of new/ and its read of the file is read in cur/, so it gates by its id
test('a cancel moved to cur/ between the listing and the read still gates by its id', async ($, on) => {
  const faults: Faults = {}
  const { world } = await arrange(on, 'fix', armable(faults))
  const cancelId = await assignThenCancel($, world)
  const name = `${cancelId}.1.json`
  const moved = { isDone: false }
  faults.failRead = path => {
    if (moved.isDone || path !== `${unitBox}/new/${name}`) return false
    moved.isDone = true
    world.files.set(`${unitBox}/cur/${name}`, world.files.get(path)!)
    world.files.delete(path)
    return true
  }
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toContain(`in_reply_to ${cancelId}`)
})

// contract: a cancel acknowledged between the owed read's listings of new/ and cur/ is still found, since new/ is listed before cur/
test('a cancel moved to cur/ between the two listings still gates by its id', async ($, on) => {
  const faults: Faults = {}
  const { world } = await arrange(on, 'fix', armable(faults))
  const cancelId = await assignThenCancel($, world)
  const name = `${cancelId}.1.json`
  const race = { isArmed: true }
  faults.beforeList = async directory => {
    // why: new/'s listing yields to every pending microtask first, so a concurrent cur/ listing runs, and the move lands, before it.
    if (race.isArmed && directory === `${unitBox}/new`) for (const tick of Array.from({ length: 20 }, (_, index) => index)) await Promise.resolve(tick)
  }
  faults.afterList = directory => {
    if (!race.isArmed || directory !== `${unitBox}/cur`) return
    race.isArmed = false
    world.files.set(`${unitBox}/cur/${name}`, world.files.get(`${unitBox}/new/${name}`)!)
    world.files.delete(`${unitBox}/new/${name}`)
  }
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toContain(`in_reply_to ${cancelId}`)
})

// contract: on an unknown cancel state a subagent's SubagentHandback still passes, so it can stop with its report
test('a subagent\'s SubagentHandback passes while the cancel state is unknown', async ($, on) => {
  const { world } = await arrange(on)
  const cancelId = await assignThenCancel($, world)
  world.files.set(`${unitBox}/new/${cancelId}.1.json`, corruptText)
  expect((await $.tool.call({ tool: 'SubagentHandback', message: 'Stopped.', agentId: 'helper' } as never)).deny).toBeUndefined()
})

// contract: on an unknown cancel state the main thread's SubagentHandback is denied with the unknown-cancel deny
test('the main thread\'s SubagentHandback is denied while the cancel state is unknown', async ($, on) => {
  const { world } = await arrange(on)
  const cancelId = await assignThenCancel($, world)
  world.files.set(`${unitBox}/new/${cancelId}.1.json`, corruptText)
  expect((await $.tool.call({ tool: 'SubagentHandback', message: 'Report.' } as never)).deny).toContain(unknownCancel)
})

for (const box of ['cur', 'bad'] as const) {
  // contract: a corrupt or quarantined file in a sender's mailbox raises the Mail fault naming it, and a unit's known owed cancel still gates by its id, never unknown
  test(`a ${box === 'bad' ? 'quarantined' : 'corrupt'} file in the coordinator's mailbox is surfaced, and a known cancel still gates`, async ($, on) => {
    const { world } = await arrange(on)
    const cancelId = await assignThenCancel($, world)
    world.files.set(`${coordinatorBox}/${box}/junk.1.json`, corruptText)
    const denied = (await $.tool.call({ tool: 'Bash', command: 'ls' })).deny ?? ''
    expect(denied).toContain(`in_reply_to ${cancelId}`)
    expect(denied).not.toContain(unknownCancel)
    expect(readStatusRow(await readFlowStatus($), 'Mail')).toContain(`${coordinatorBox}/${box}/junk.1.json`)
  })
}

/**
 * Records a session that declared an issue, as declare_flow leaves its engine state.
 * @param world - The world.
 * @param sessionId - The session.
 * @param issue - The declared issue.
 */
const seedDeclared = (world: World, sessionId: string, issue: number): void => {
  world.seedChat(sessionId, { ...createEmptySession(sessionId), unit: { branch: `fix/${issue}-bug`, issues: [issue] } })
}

/**
 * Records a session's mirror that holds the coordinator role or none, with its engine state left unseeded, as a new process finds it.
 * @param world - The world.
 * @param sessionId - The session.
 * @param isCoordinator - Whether the mirror holds the coordinator role.
 */
const mirrorUnseeded = (world: World, sessionId: string, isCoordinator: boolean): void => {
  world.files.set(`${records}/s/${sessionId}.json`, JSON.stringify({ ...createEmptySession(sessionId), ...isCoordinator ? { role: 'coordinator' } : {}, flow: undefined, issues: undefined }))
}

// group: Identity
// contract: a spawn record of an issue no session here declared never affects them: a plain session with a flow, the coordinator and another delegated unit pass the gate, and the owed unit still gates by its cancel
test('a bad spawn record of an issue nobody declared leaves every other session as it was', async ($, on) => {
  const { world } = await arrange(on)
  const cancelId = await assignThenCancel($, world)
  world.files.set(`${records}/spawn/99.json`, 'not json')
  markSpawned(world, [4], 'unit-4')
  seedDeclared(world, 'unit-4', 4)
  seedDeclared(world, 'plain', 7)
  const plain = { branch: 'fix/7-bug', issues: [7] }
  world.files.set(await declarationFile(plain), JSON.stringify({ v: 1, identity: plain, flow: 'fix' }))
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toContain(`in_reply_to ${cancelId}`)
  for (const session of ['plain', coordinator, 'unit-4']) {
    become(world, session)
    expect((await $.tool.call({ tool: 'mcp__working-agreement__verify' })).deny ?? '').not.toContain('cancel')
  }
})

// contract: a unit whose own spawn record cannot be read is denied, naming the record
test('a unit whose own spawn record is not JSON is denied, naming it', async ($, on) => {
  const { world } = await arrange(on)
  await assignThenCancel($, world)
  world.files.set(`${records}/spawn/3.json`, 'not json')
  const denied = (await $.tool.call({ tool: 'Bash', command: 'ls' })).deny ?? ''
  expect(denied).toContain(unknownCancel)
  expect(denied).toContain(`${records}/spawn/3.json`)
})

// contract: a unit session whose issue's spawn record now names another session passes the gate, while the session it names is gated by the cancel
test('after a rebind the old session passes and the session the record names is gated', async ($, on) => {
  const { world } = await arrange(on)
  const cancelId = await assignThenCancel($, world)
  const spawn = `${records}/spawn/3.json`
  world.files.set(spawn, JSON.stringify({ ...JSON.parse(world.files.get(spawn)!) as object, sessionId: 'next' }))
  seedDeclared(world, 'next', 3)
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny ?? '').not.toContain('cancel')
  become(world, 'next')
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toContain(`in_reply_to ${cancelId}`)
})

// contract: one gate check judges the unit from one snapshot of its spawn record: a record replaced right after its first read is never combined with it, and the next check reads the replacement
test('a spawn record replaced mid-check is judged from the snapshot the check first read', async ($, on) => {
  const faults: Faults = {}
  const { world } = await arrange(on, 'fix', armable(faults))
  const cancelId = await assignThenCancel($, world)
  const spawn = `${records}/spawn/3.json`
  const swap = { isArmed: true }
  faults.failRead = path => {
    if (swap.isArmed && path === spawn) {
      swap.isArmed = false
      world.files.set(spawn, JSON.stringify({ ...JSON.parse(world.files.get(spawn)!) as object, sessionId: 'next', mailEpoch: nextEpoch }))
    }
    return false
  }
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toContain(`in_reply_to ${cancelId}`)
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny ?? '').not.toContain('cancel')
})

// contract: regression: the coordinator pre-check threw on a persistent common-dir failure and the call passed on doubt; it reads the role from engine state, so the cancel gate gives its verdict
test('a third-party MCP call under an unreadable common directory gets the unknown-cancel deny', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrange(on, 'fix', { failRun: failCommonDir(fault) })
  await assignThenCancel($, world)
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  fault.isArmed = true
  expect((await $.tool.call({ tool: 'mcp__other__write', path: 'a' } as never)).deny).toContain(unknownCancel)
})

// contract: a unit whose own spawn record carries a retirement's mark is denied, naming the retirement
test('a unit under a retirement is denied, naming it', async ($, on) => {
  const { world } = await arrange(on)
  await assignThenCancel($, world)
  const spawn = `${records}/spawn/3.json`
  world.files.set(spawn, JSON.stringify({ ...JSON.parse(world.files.get(spawn)!) as object, retiring: '2026-11-26T00:00:00.000Z' }))
  const denied = (await $.tool.call({ tool: 'Bash', command: 'ls' })).deny ?? ''
  expect(denied).toContain(unknownCancel)
  expect(denied).toContain('retirement 2026-11-26T00:00:00.000Z')
})

// group: Prompt
// contract: a persistent common-dir failure in a seeded unit session is unknown: each entered prompt carries the unknown-cancel line naming the cause though the position lookup fails, and the gate denies naming it
test('an unreadable common directory leaves the cancel state unknown at the prompt and the gate', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrange(on, 'fix', { failRun: failCommonDir(fault) })
  await assignThenCancel($, world)
  fault.isArmed = true
  for (const prompt of [1, 2]) {
    void prompt
    const context = await readPromptContext($)
    expect(context).toContain(unknownCancel)
    expect(context).toContain(corrupt)
  }
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toContain(corrupt)
})

// contract: a start prompt entered while the cancel state is unknown carries the unknown-cancel line, never the step's next action
test('an entered start prompt carries the unknown-cancel line', async ($, on) => {
  const { world } = await arrange(on)
  const cancelId = await assignThenCancel($, world)
  world.files.set(`${unitBox}/new/${cancelId}.1.json`, corruptText)
  const context = ((await $.prompt.submit({ text: 'Diagnosis approved: x. Start the current step.', wait: false, origin: { kind: 'composer' } })).context ?? []).join('\n')
  expect(context).toContain(unknownCancel)
  expect(context).not.toContain('Next action:')
})

// contract: a unit whose engine state is unseeded and cannot be seeded is unknown: the gate denies naming the failed seed
test('an unseeded unit whose seed fails is denied, naming the seed', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrange(on, 'fix', { failRun: failCommonDir(fault) })
  markSpawned(world, [5], 'fresh')
  world.files.set(`${records}/s/fresh.json`, JSON.stringify({ ...createEmptySession('fresh'), unit: { branch: 'fix/5-bug', issues: [5] }, flow: undefined, issues: undefined }))
  become(world, 'fresh')
  fault.isArmed = true
  const denied = (await $.tool.call({ tool: 'Bash', command: 'ls' })).deny ?? ''
  expect(denied).toContain(unknownCancel)
  expect(denied).toContain('seed')
})

// contract: a coordinator whose engine state is unseeded and cannot be seeded has an unknown role, so a call the coordinator guard judges is denied, never thrown
test('an unseeded coordinator whose seed fails is denied a judged call', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrange(on, 'fix', { failRun: failCommonDir(fault) })
  mirrorUnseeded(world, 'c2', true)
  become(world, 'c2')
  fault.isArmed = true
  expect((await $.tool.call({ tool: 'mcp__other__write', path: 'a' } as never)).deny).toContain('seed')
})

// contract: an unseeded coordinator whose seed succeeds reads its role: a judged call is denied as a coordinator's and an allowed operation goes on
test('an unseeded coordinator whose seed succeeds reads its role', async ($, on) => {
  const { world } = await arrange(on)
  mirrorUnseeded(world, 'c2', true)
  become(world, 'c2')
  const judged = (await $.tool.call({ tool: 'mcp__other__write', path: 'a' } as never)).deny ?? ''
  expect(judged).not.toBe('')
  expect(judged).not.toContain('seed')
  expect((await $.tool.call({ tool: 'mcp__working-agreement__plan' })).deny).toBeUndefined()
})

// contract: an unseeded session that is no coordinator and whose seed succeeds is not judged by the coordinator guard
test('an unseeded session that is no coordinator passes a call the guard judges', async ($, on) => {
  const { world } = await arrange(on)
  mirrorUnseeded(world, 'p2', false)
  become(world, 'p2')
  expect((await $.tool.call({ tool: 'mcp__other__write', path: 'a' } as never)).deny).toBeUndefined()
})

// contract: an unknown role is never kept: once the seed's read is repaired, the next call seeds and judges the coordinator's call by its role
test('an unseeded coordinator whose seed is repaired is judged by its role at the next call', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrange(on, 'fix', { failRun: failCommonDir(fault) })
  mirrorUnseeded(world, 'c2', true)
  become(world, 'c2')
  fault.isArmed = true
  expect((await $.tool.call({ tool: 'mcp__other__write', path: 'a' } as never)).deny).toContain('seed')
  fault.isArmed = false
  const judged = (await $.tool.call({ tool: 'mcp__other__write', path: 'a' } as never)).deny ?? ''
  expect(judged).not.toBe('')
  expect(judged).not.toContain('seed')
  expect((await $.tool.call({ tool: 'mcp__working-agreement__plan' })).deny).toBeUndefined()
})

// contract: a plain session with declared issues whose identity cannot be read is denied with the named cause: cannot tell is not no
test('a plain declared session under an unreadable common directory is denied, naming it', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrange(on, 'fix', { failRun: failCommonDir(fault) })
  seedDeclared(world, 'plain', 7)
  become(world, 'plain')
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  fault.isArmed = true
  const denied = (await $.tool.call({ tool: 'Bash', command: 'ls' })).deny ?? ''
  expect(denied).toContain(unknownCancel)
  expect(denied).toContain(corrupt)
})

// contract: regression: a known owed cancel with an unreadable declaration file went to the doubt path; the gate denies by its id
test('a known cancel gates by its id though the declaration file cannot be read', async ($, on) => {
  const faults: Faults = {}
  const { world } = await arrange(on, 'fix', armable(faults))
  const cancelId = await assignThenCancel($, world)
  const declaration = await declarationFile({ branch: 'fix/3-bug', issues: [3] })
  faults.failRead = path => path === declaration
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toContain(`in_reply_to ${cancelId}`)
})

// contract: the cancel line comes before the prompt's early returns: a unit owing a cancel whose position is missing gets the cancel line, known or unknown, never the no-flow reminder
test('a unit with no matching declaration still gets the cancel line, known or unknown', async ($, on) => {
  const { world } = await arrange(on)
  const cancelId = await assignThenCancel($, world)
  world.files.delete(await declarationFile({ branch: 'fix/3-bug', issues: [3] }))
  const known = await readPromptContext($)
  expect(known).toContain(`in_reply_to ${cancelId}`)
  expect(known).not.toContain('No flow is declared')
  world.files.set(`${unitBox}/new/${cancelId}.1.json`, corruptText)
  const unknown = await readPromptContext($)
  expect(unknown).toContain(unknownCancel)
  expect(unknown).not.toContain('No flow is declared')
})

// contract: a known owed cancel survives a declaration file that fails to read at prompt entry: the prompt carries the cancel line
test('a known cancel reaches the prompt though the declaration file cannot be read', async ($, on) => {
  const faults: Faults = {}
  const { world } = await arrange(on, 'fix', armable(faults))
  const cancelId = await assignThenCancel($, world)
  const declaration = await declarationFile({ branch: 'fix/3-bug', issues: [3] })
  faults.failRead = path => path === declaration
  expect(await readPromptContext($)).toContain(`in_reply_to ${cancelId}`)
})

// contract: a finished unit, which the prompt returns early for, still gets the cancel line when it owes a cancel, known or unknown
test('a finished unit owing a cancel still gets the cancel line, known or unknown', async ($, on) => {
  const world = createWorld(on, { branch: 'feat', ahead: 1 }, pushedCloseOut)
  seedDelegation(world, 'coord', [1, 2])
  expect(await readPromptContext($)).not.toContain('current step')
  deliver(world, 'c1', 'Stop.', 'cancel')
  expect(await readPromptContext($)).toContain('in_reply_to c1')
  world.files.set(`${mailBox(1)}/new/c1.1.json`, corruptText)
  expect(await readPromptContext($)).toContain(unknownCancel)
})

// contract: a unit whose branch history was rewritten, whose prompt orders a re-declare, still gets the cancel sentence on that line, known or unknown
test('a rewritten unit owing a cancel gets the cancel sentence with its re-declare, known or unknown', async ($, on) => {
  const checkout = { branch: 'feat', graph: structuredClone(conformanceGraph) }
  checkout.graph.refs.feat = 'm2'
  const world = createWorld(on, checkout, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] } })
  expect((await declareFlow($, 'small-feature', [1])).deny).toBeUndefined()
  seedDelegation(world, 'coord', [1])
  checkout.graph.commits.rebased = { parents: ['m1'], files: { 'src/a.ts': 'a1' } }
  checkout.graph.refs.feat = 'rebased'
  deliver(world, 'c1', 'Stop.', 'cancel')
  const known = await readPromptContext($)
  expect(known).toContain('re-declare')
  expect(known).toContain('in_reply_to c1')
  world.files.set(`${mailBox(1)}/new/c1.1.json`, corruptText)
  const unknown = await readPromptContext($)
  expect(unknown).toContain('re-declare')
  expect(unknown).toContain(unknownCancel)
  expect(unknown).toContain(`${mailBox(1)}/new/c1.1.json`)
})

// contract: a concluded unit, whose merged PR the prompt returns early for, still gets the cancel line when it owes a cancel, known or unknown
test('a concluded unit owing a cancel still gets the cancel line, known or unknown', async ($, on) => {
  const checkout = { branch: 'feat', graph: structuredClone(conformanceGraph) }
  checkout.graph.refs.main = 'g1'
  checkout.graph.refs['origin/main'] = 'g1'
  const world = createWorld(on, checkout, { unit: { base: 'm1' }, prs: [buildPullRequest({ state: 'MERGED', headRefOid: 'f1', headRefName: 'feat' })] })
  seedDelegation(world, 'coord', [1])
  expect(await readFlowStatus($)).toContain('✓ PR #5 · merged')
  expect(await readPromptContext($)).not.toContain('in_reply_to')
  deliver(world, 'c1', 'Stop.', 'cancel')
  expect(await readPromptContext($)).toContain('in_reply_to c1')
  world.files.set(`${mailBox(1)}/new/c1.1.json`, corruptText)
  const unknown = await readPromptContext($)
  expect(unknown).toContain(unknownCancel)
  expect(unknown).toContain(`${mailBox(1)}/new/c1.1.json`)
})

// contract: declared limit: a unit that has not declared a flow is not gated by its cancel, and still gets it delivered by injection
test('an undeclared unit is not gated by its cancel, and still gets it delivered', async ($, on) => {
  const { world } = await arrange(on, 'none')
  await assignThenCancel($, world)
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny ?? '').not.toContain('cancel')
  expect(await enterOwnPrompt($, mailNudge)).toContain('Stop: moved to #4.')
})
