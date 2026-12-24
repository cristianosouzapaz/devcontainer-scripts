import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { callModTool, settleWhileClockRuns } from '../support/helpers'
import { test } from '../support/kit'
import type { Options } from '../support/world'
import { coordinatorHost, records, seedHostRecord } from '../support/world'
import { branch, createScene, delegate, isIntact, repository, spawnLock, stamp } from '../support/retire'
import type { Host, Scene } from '../support/retire'

/** A fault a test arms once the effect under test has run: from then on, the engine's session-id read throws. */
interface Fault { isArmed: boolean }

/** The tip ref a retirement keeps. */
const tipRef = `refs/retired/12/${stamp}`

/**
 * Tells whether an argv is the retirement's write of its tip ref.
 * @param argv - The process call.
 * @returns Whether it writes the tip ref.
 */
const isTipWrite = (argv: string[]): boolean => argv.includes('update-ref') && argv.includes(tipRef) && !argv.includes('rev-parse')

/**
 * Tells whether an argv reads the tip ref back.
 * @param argv - The process call.
 * @returns Whether it reads the tip ref.
 */
const isTipRead = (argv: string[]): boolean => argv.includes('rev-parse') && argv.includes(tipRef)

/**
 * Builds the retirement scene, delegated to this coordinator, whose engine session-id read throws once the fault is armed.
 * @param on - The hook registrar.
 * @param fault - The fault.
 * @param options - The world's other options.
 * @param host - The herdr host's options.
 * @returns The scene.
 */
async function arrange(on: Parameters<typeof createScene>[0], fault: Fault, options: Options = {}, host: Host = {}): Promise<Scene> {
  const scene = await createScene(on, { ...options, beforeSessionId: () => { if (fault.isArmed) throw new Error('session id lost') } }, undefined, host)
  delegate(scene.world, [12])
  return scene
}

/**
 * Retires issue 12's unit through retire_unit while the world's clock runs, so a hung call meets its timeout.
 * @param $ - The test engine.
 * @param scene - The scene.
 * @returns The tool's outcome.
 */
const retire = ($: Engine, scene: Scene): ReturnType<typeof callModTool> =>
  settleWhileClockRuns(scene.world, callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' }))

// contract: a retirement whose tip ref write timed out and read back as kept, then hit a throw, stopped, naming its close, its mark and the kept tip, never refused
test('a throw after a tip ref read back as kept stops, naming the close, the mark and the tip', async ($, on) => {
  const fault = { isArmed: false }
  const failRun: Options['failRun'] = argv => {
    if (isTipWrite(argv)) return { isHung: true }
    if (!isTipRead(argv)) return undefined
    fault.isArmed = true
    return { exitCode: 0, stdout: 'u1\n' }
  }
  const scene = await arrange(on, fault, { failRun })
  const outcome = await retire($, scene)
  fault.isArmed = false
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('retire_unit stopped: ')
  expect(outcome.text).toContain(`tip of ${branch} kept as ${tipRef}`)
  expect(outcome.text).toContain('closed #12\'s workspace with `herdr workspace close w1`')
  expect(outcome.text).toContain(`its retiring mark ${stamp}`)
  expect(outcome.text).not.toContain(`no tip ref ${tipRef} was written`)
})

// contract: a retirement whose tip ref write rejected did not finish, naming its close and listing what is left, never stopped or refused, as a rejected process call does not prove git never ran
test('a tip ref write whose process call rejects did not finish, naming the close', async ($, on) => {
  const fault = { isArmed: false }
  const scene = await arrange(on, fault, { failRun: argv => isTipWrite(argv) ? { isUnstartable: true } : undefined })
  const outcome = await retire($, scene)
  expect(outcome.text).toContain('retire_unit did not finish')
  expect(outcome.text).toContain('session stopped')
  expect(outcome.text).toContain('keep the tip of')
  expect(outcome.text).not.toContain('retire_unit stopped')
  expect(outcome.text).not.toContain('retire_unit refused')
})

// contract: a tip ref read back after the spawn lock was lost and a competing writer set it proves nothing, so the retirement did not finish and never names the tip kept
test('a tip ref read back after the lock was lost and another writer set it did not finish', async ($, on) => {
  const fault = { isArmed: false }
  const holder: { scene?: Scene } = {}
  const failRun: Options['failRun'] = argv => {
    if (isTipWrite(argv)) {
      holder.scene?.world.hostLocks.kill(spawnLock, 'sid')
      return { isHung: true }
    }
    return isTipRead(argv) ? { exitCode: 0, stdout: 'u1\n' } : undefined
  }
  const scene = await arrange(on, fault, { failRun })
  holder.scene = scene
  const outcome = await retire($, scene)
  expect(outcome.text).toContain('retire_unit did not finish')
  expect(outcome.text).not.toContain(`tip of ${branch} kept as`)
})

// contract: a retirement whose herdr close timed out while its workspace stays listed stopped with the close unconfirmed, naming the close, never refused
test('a herdr close that timed out while its workspace stays listed stops unconfirmed, naming the close', async ($, on) => {
  const fault = { isArmed: false }
  const scene = await arrange(on, fault, { failRun: argv => argv[0] === 'herdr' && argv.includes('close') ? { isHung: true } : undefined })
  const outcome = await retire($, scene)
  expect(outcome.text).toContain('retire_unit stopped: ')
  expect(outcome.text).toContain('close is unconfirmed since')
  expect(outcome.text).toContain('herdr workspace close w1')
})

// contract: a retirement whose plan re-read throws after the close stopped, naming the close, never refused
test('a plan re-read that throws after the close stops, naming the close', async ($, on) => {
  const fault = { isArmed: false }
  const closed = { isOn: false }
  // why: the close clears its dispatched close before the plan is read again, so the fault is armed once that clear's rename lands.
  const renameFails: Options['renameFails'] = target => { if (closed.isOn && target === `${records}/spawn/12.json`) fault.isArmed = true; return false }
  const scene = await arrange(on, fault, { renameFails }, { onClose: () => { closed.isOn = true } })
  const outcome = await retire($, scene)
  fault.isArmed = false
  expect(outcome.text).toContain('retire_unit stopped: ')
  expect(outcome.text).toContain('closed #12\'s workspace with `herdr workspace close w1`')
})

// contract: a retirement whose scope update after it throws answers that the retirement was done, never that retire_unit refused
test('a scope update that throws after a retirement keeps the retirement done', async ($, on) => {
  const fault = { isArmed: false }
  const scene = await arrange(on, fault, { beforeRun: argv => { if (argv.includes('comment') && argv.includes('issue')) fault.isArmed = true } })
  const outcome = await retire($, scene)
  fault.isArmed = false
  expect(outcome.text).not.toContain('retire_unit refused')
  expect(outcome.text).toContain('Retired #12\'s unit')
  expect(outcome.text).toContain('admitted')
})

// contract: a retirement of a unit with no session whose locked plan read throws before the mark is refused with nothing changed, as its hold did nothing
test('a locked plan read that throws before the mark on a unit with no session is refused, nothing changed', async ($, on) => {
  const fault = { isArmed: false }
  const scene = await createScene(on, { beforeSessionId: () => { if (fault.isArmed) throw new Error('session id lost') },
    beforeRun: argv => { if (argv.includes(`refs/heads/${branch}`) && argv.includes('--verify')) fault.isArmed = true } }, repository(), { isAbsent: true })
  delegate(scene.world, [12])
  seedHostRecord(scene.world, scene.session, JSON.stringify({ ...coordinatorHost, pid: 301, pidStart: '8001' }))
  const outcome = await retire($, scene)
  fault.isArmed = false
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('retire_unit refused: ')
  expect(outcome.text).toContain('session.id')
  expect(outcome.text).toContain('; nothing was removed')
  expect(await isIntact(scene)).toBe(true)
})
