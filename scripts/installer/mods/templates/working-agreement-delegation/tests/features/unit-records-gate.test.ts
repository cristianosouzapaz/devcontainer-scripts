import { expect } from 'claude-code/testing'

import { createEmptySession } from '../../hooks/domain/records'
import { arrange, failCommonDir, unitBox } from '../support/delegated-step'
import { enterOwnPrompt } from '../support/helpers'
import { test } from '../support/kit'
import { become } from '../support/mail'
import { markSpawned, records } from '../support/world'

/** A fault a test arms once its world is set up, so the world's own setup reads pass. */
interface Fault { isArmed: boolean }

/** The spawn record of the unit session arrange builds. */
const spawnFile = `${records}/spawn/3.json`
/** The words every records-gate deny ends with. */
const denied = 'Every tool but send is denied until they read again.'

// group: Records gate inside a repository
// contract: a unit session whose own spawn record cannot be read is denied every tool but send, naming the record
test('a unit session whose spawn record cannot be read is denied, naming the record', async ($, on) => {
  const fault: Fault = { isArmed: false }
  await arrange(on, 'fix', { failRead: path => fault.isArmed && path === spawnFile })
  fault.isArmed = true
  const deny = (await $.tool.call({ tool: 'Bash', command: 'ls' })).deny ?? ''
  expect(deny).toContain(`this unit's records cannot be read: #3's spawn record ${spawnFile} could not be read (`)
  expect(deny).toContain(denied)
})

// contract: a unit session whose spawn record is marked retiring is denied every tool but send, naming the unfinished retirement
test('a unit session whose unit is being retired is denied, naming the retirement', async ($, on) => {
  const { world } = await arrange(on)
  world.files.set(spawnFile, JSON.stringify({ ...JSON.parse(world.files.get(spawnFile) ?? '{}'), retiring: '20261215T100000Z' }))
  const deny = (await $.tool.call({ tool: 'Bash', command: 'ls' })).deny ?? ''
  expect(deny).toContain("this unit's records cannot be read: #3's unit is being retired (retirement 20261215T100000Z is unfinished)")
  expect(deny).toContain(denied)
})

// contract: a unit session whose own mailbox cannot be read is denied every tool but send, naming the mailbox fault and its check
test('a unit session whose mailbox cannot be read is denied, naming the mailbox', async ($, on) => {
  const fault: Fault = { isArmed: false }
  await arrange(on, 'fix', { listFails: directory => fault.isArmed && directory === `${unitBox}/new` })
  fault.isArmed = true
  const deny = (await $.tool.call({ tool: 'Bash', command: 'ls' })).deny ?? ''
  expect(deny).toContain(`this unit's records cannot be read: its mailbox could not be read: could not list ${unitBox}/new; check with ls ${unitBox}/new.`)
  expect(deny).toContain(denied)
})

// contract: a unit whose engine state is unseeded and cannot be seeded is unknown: the gate denies every tool but send, naming the failed seed
test('an unseeded unit whose seed fails is denied, naming the seed', async ($, on) => {
  const fault: Fault = { isArmed: false }
  const { world } = await arrange(on, 'fix', { failRun: failCommonDir(fault) })
  markSpawned(world, [5], 'fresh')
  world.files.set(`${records}/s/fresh.json`, JSON.stringify({ ...createEmptySession('fresh'), unit: { branch: 'fix/5-bug', issues: [5] }, flow: undefined, issues: undefined }))
  become(world, 'fresh')
  fault.isArmed = true
  const deny = (await $.tool.call({ tool: 'Bash', command: 'ls' })).deny ?? ''
  expect(deny).toContain("this unit's records cannot be read: this session's engine state is unreadable: it is unseeded, and its seed")
  expect(deny).toContain(denied)
})

// contract: a unit whose engine state cannot be read when its carry is judged is denied on that read, even when the state seeds again later in the same call
test('an unseeded unit whose seed fails only until the records gate reads is denied, never passed', async ($, on) => {
  const fault: Fault = { isArmed: false }
  const failSeed = failCommonDir(fault)
  const seeds = { failed: 0 }
  // why: the load's first host stamp, then, in the guard's one op-1 call, the common-directory read of its sharing port and the seeds of its session and its carry reads fail; the one after them would seed.
  const { world } = await arrange(on, 'fix', { failRun: argv => {
    const failed = seeds.failed < 4 ? failSeed(argv) : undefined
    if (failed) seeds.failed += 1
    return failed
  } })
  // why: the spawn record names the session the unit was carried from, so a records gate that seeds finds nothing of this session's to judge.
  markSpawned(world, [5], 'old')
  world.files.set(`${records}/s/fresh.json`, JSON.stringify({ ...createEmptySession('fresh'), unit: { branch: 'fix/5-bug', issues: [5] }, flow: undefined, issues: undefined }))
  become(world, 'fresh')
  fault.isArmed = true
  const deny = (await $.tool.call({ tool: 'Bash', command: 'ls' })).deny ?? ''
  expect(deny).toContain("this unit's records cannot be read: this session's engine state is unreadable: it is unseeded, and its seed")
  expect(deny).toContain(denied)
})

// contract: a unit whose engine state cannot be read enters a prompt with the records gate's words, never the rebind's line
test('an unseeded unit whose seed fails enters a prompt with the records cause, not the rebind line', async ($, on) => {
  const fault: Fault = { isArmed: false }
  const { world } = await arrange(on, 'fix', { failRun: failCommonDir(fault) })
  markSpawned(world, [5], 'fresh')
  world.files.set(`${records}/s/fresh.json`, JSON.stringify({ ...createEmptySession('fresh'), unit: { branch: 'fix/5-bug', issues: [5] }, flow: undefined, issues: undefined }))
  become(world, 'fresh')
  fault.isArmed = true
  const context = await enterOwnPrompt($, 'go on')
  expect(context).toContain("this unit's records cannot be read: this session's engine state is unreadable: it is unseeded, and its seed")
  expect(context).not.toContain('carried unit')
})

// contract: a unit session whose own mailbox holds a file quarantined in bad/ is denied every tool but send, naming the quarantined file
test('a unit session whose mailbox holds a quarantined file is denied, naming the file', async ($, on) => {
  const { world } = await arrange(on)
  world.files.set(`${unitBox}/bad/x.1.json`, '{}')
  const deny = (await $.tool.call({ tool: 'Bash', command: 'ls' })).deny ?? ''
  expect(deny).toContain("this unit's records cannot be read: its mailbox")
  expect(deny).toContain(`found x.1.json quarantined in ${unitBox}/bad`)
  expect(deny).toContain(denied)
})
