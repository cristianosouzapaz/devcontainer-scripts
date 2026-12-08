import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { arrange, countSkips, relaySkip, unitBox } from '../support/delegated-step'
import { enterOwnPrompt, settleWhileClockRuns } from '../support/helpers'
import { test } from '../support/kit'
import { become, mailNudge } from '../support/mail'
import type { Options, World } from '../support/world'

/** How the acknowledging `mv` ends: a signal, which proves the child's exit, or the mod's deadline, which does not. */
type UncertainEnd = 'signal' | 'timeout'

/** What happened to the file before the `mv` ended: still in new/, moved to cur/, or gone from both. */
type Effect = 'none' | 'moved' | 'gone'

/**
 * The fault armed on the unit's acknowledgement: a box left unlistable, for good or only for the acknowledgement's own pair of listings,
 * and a killed move's rename that lands right after that pair, before the same injection's recovery lists the boxes.
 */
interface Fault {
  end: UncertainEnd
  effect: Effect
  unlistable?: 'new' | 'cur'
  isTransient?: boolean
  isLateRename?: boolean
  isArmed: boolean
  hasMoved: boolean
  listings: number
}

/** The world, filled in once it exists. */
interface Holder { world?: World }

/**
 * Tells the acknowledging move of a message from the unit's new/ to its cur/.
 * @param argv - A command.
 * @returns Whether it is that move.
 */
const isAck = (argv: string[]): boolean => argv[0] === 'mv' && (argv[3] ?? '').startsWith(`${unitBox}/new/`) && (argv[4] ?? '').startsWith(`${unitBox}/cur/`)

/**
 * Builds the options that arm the fault on the unit's acknowledgement.
 * @param fault - The fault.
 * @param holder - The world, once built.
 * @returns The world options.
 */
function arm(fault: Fault, holder: Holder): Options {
  return {
    beforeRun: argv => {
      const files = holder.world?.files
      if (!fault.isArmed || !isAck(argv) || !files) return
      fault.hasMoved = true
      if (fault.effect === 'moved') files.set(argv[4] ?? '', files.get(argv[3] ?? '') ?? '')
      if (fault.effect !== 'none') files.delete(argv[3] ?? '')
    },
    failRun: argv => fault.isArmed && isAck(argv) ? fault.end === 'signal' ? { signal: 'SIGKILL' } : { isHung: true } : undefined,
    listFails: directory => {
      const world = holder.world
      if (!fault.isArmed || !fault.hasMoved || !world || (directory !== `${unitBox}/new` && directory !== `${unitBox}/cur`)) return false
      fault.listings += 1
      // why: the acknowledgement lists new/ then cur/ once each, so the third listing is the same injection's recovery.
      if (fault.isLateRename && fault.listings === 3) completeRename(world)
      return directory === `${unitBox}/${fault.unlistable}` && (!fault.isTransient || fault.listings <= 2)
    },
  }
}

/**
 * Enters the unit's own nudge prompt, running the clock past the mod's deadline for a timed-out move.
 * @param $ - The engine.
 * @param world - The world.
 * @returns The context the prompt entered with.
 */
async function enter($: Engine, world: World): Promise<string> {
  become(world, 'sid')
  return settleWhileClockRuns(world, enterOwnPrompt($, mailNudge), 30)
}

/**
 * Moves a step's file from the unit's new/ to its cur/, as a killed `mv` completing its rename later does.
 * @param world - The world.
 */
function completeRename(world: World): void {
  for (const [path, text] of [...world.files]) {
    if (!path.startsWith(`${unitBox}/new/`)) continue
    world.files.set(path.replace('/new/', '/cur/'), text)
    world.files.delete(path)
  }
}

for (const end of ['signal', 'timeout'] as const) {
  // contract: row 5 — an uncertain end with the file moved to cur/ delivers it once with the note naming its id and asking to act on it once; a step there is applied exactly once
  test(`row 5: a ${end} with the step moved to cur/ applies it once, with the act-once note`, async ($, on) => {
    const fault: Fault = { end, effect: 'moved', isArmed: false, hasMoved: false, listings: 0 }
    const holder: Holder = {}
    const { world } = await arrange(on, 'fix', arm(fault, holder))
    holder.world = world
    const step = await relaySkip($, world)
    fault.isArmed = true
    const context = await enter($, world)
    fault.isArmed = false
    expect(context).toContain(`the acknowledgement of ${step.id} did not finish`)
    expect(context).toContain(`it is now in cur/, and another injection of this session may also have shown it: act on ${step.id} once`)
    expect(countSkips(world)).toBe(1)
    await enter($, world)
    expect(countSkips(world)).toBe(1)
  })

  // contract: row 6 — an uncertain end with the file in neither box shows no body and says it may have been set aside or archived, naming both paths; a step is not applied, and the note says its claim is uncertain
  test(`row 6: a ${end} with the step in neither box is not applied, naming both paths`, async ($, on) => {
    const fault: Fault = { end, effect: 'gone', isArmed: false, hasMoved: false, listings: 0 }
    const holder: Holder = {}
    const { world } = await arrange(on, 'fix', arm(fault, holder))
    holder.world = world
    const step = await relaySkip($, world)
    fault.isArmed = true
    const context = await enter($, world)
    expect(context).toContain(`${step.id} is not in new/ or cur/: it may have been set aside as stale or archived; its claim is uncertain, so it was not applied`)
    expect(context).toContain(`${unitBox}/new/`)
    expect(context).toContain(`${unitBox}/cur/`)
    expect(context).not.toContain('delivered')
    expect(countSkips(world)).toBe(0)
  })

  for (const box of ['cur', 'new'] as const) {
    const row = box === 'cur' ? 2 : 3
    // contract: rows 2 and 3 — a step whose cur/ (row 2) or new/ (row 3) cannot be read after an uncertain move is not applied, its claim named uncertain; once the box reads again, the step is applied exactly once
    test(`row ${row}: a ${end} with ${box}/ unlistable leaves the step unapplied until it reads again`, async ($, on) => {
      const fault: Fault = { end, effect: 'moved', unlistable: box, isArmed: false, hasMoved: false, listings: 0 }
      const holder: Holder = {}
      const { world } = await arrange(on, 'fix', arm(fault, holder))
      holder.world = world
      const step = await relaySkip($, world)
      fault.isArmed = true
      const context = await enter($, world)
      fault.isArmed = false
      expect(context).toContain(`the acknowledgement of ${step.id} did not finish`)
      expect(context).toContain('its claim is uncertain, so it was not applied')
      expect(countSkips(world)).toBe(0)
      await enter($, world)
      expect(countSkips(world)).toBe(1)
      await enter($, world)
      expect(countSkips(world)).toBe(1)
    })

    // contract: rows 2 and 3, the listing recovering — a step the acknowledgement left unapplied for an unlistable box is not applied by the same injection's recovery once the box lists again; the next injection applies it exactly once
    test(`row ${row}: a ${end} with ${box}/ unlistable only for the acknowledgement applies nothing until the next injection`, async ($, on) => {
      const fault: Fault = { end, effect: 'moved', unlistable: box, isTransient: true, isArmed: false, hasMoved: false, listings: 0 }
      const holder: Holder = {}
      const { world } = await arrange(on, 'fix', arm(fault, holder))
      holder.world = world
      await relaySkip($, world)
      fault.isArmed = true
      const context = await enter($, world)
      fault.isArmed = false
      expect(context).toContain('its claim is uncertain, so it was not applied')
      expect(countSkips(world)).toBe(0)
      await enter($, world)
      expect(countSkips(world)).toBe(1)
      await enter($, world)
      expect(countSkips(world)).toBe(1)
    })
  }
}

// contract: row 4u, exit proven — a signal with the source still in new/ re-reads both boxes and leaves the step unread, which the next injection applies once
test('row 4u: a signal with the step still in new/ leaves it unread, applied once next', async ($, on) => {
  const fault: Fault = { end: 'signal', effect: 'none', isArmed: false, hasMoved: false, listings: 0 }
  const holder: Holder = {}
  const { world } = await arrange(on, 'fix', arm(fault, holder))
  holder.world = world
  const step = await relaySkip($, world)
  fault.isArmed = true
  const context = await enter($, world)
  fault.isArmed = false
  expect(context).toContain(`the acknowledgement of ${step.id} did not finish`)
  expect(context).toContain('it is still unread')
  expect(countSkips(world)).toBe(0)
  await enter($, world)
  expect(countSkips(world)).toBe(1)
})

// contract: row 4u, exit unprovable — a timeout with the step still in new/ applies nothing yet, and once the killed mv's rename lands in cur/ the step is applied exactly once, never left undelivered
test('row 4u: a timeout whose rename lands later applies the step once, never leaving it undelivered', async ($, on) => {
  const fault: Fault = { end: 'timeout', effect: 'none', isArmed: false, hasMoved: false, listings: 0 }
  const holder: Holder = {}
  const { world } = await arrange(on, 'fix', arm(fault, holder))
  holder.world = world
  const step = await relaySkip($, world)
  fault.isArmed = true
  const context = await enter($, world)
  fault.isArmed = false
  expect(context).toContain(`the acknowledgement of ${step.id} did not finish`)
  expect(context).toContain(`act on ${step.id} once`)
  expect(context).not.toContain('it is now in cur/')
  expect(countSkips(world)).toBe(0)
  completeRename(world)
  await enter($, world)
  expect(countSkips(world)).toBe(1)
  await enter($, world)
  expect(countSkips(world)).toBe(1)
})

// contract: row 4u, rename landing mid-injection — a timeout's rename landing in cur/ after the acknowledgement said "not applied now" is not applied by the same injection's recovery; the next injection applies it exactly once
test('row 4u: a timeout whose rename lands before the same injection\'s recovery applies nothing until the next injection', async ($, on) => {
  const fault: Fault = { end: 'timeout', effect: 'none', isLateRename: true, isArmed: false, hasMoved: false, listings: 0 }
  const holder: Holder = {}
  const { world } = await arrange(on, 'fix', arm(fault, holder))
  holder.world = world
  await relaySkip($, world)
  fault.isArmed = true
  const context = await enter($, world)
  fault.isArmed = false
  expect(context).toContain('its claim is uncertain, so it was not applied now')
  expect(fault.listings).toBeGreaterThanOrEqual(3)
  expect(countSkips(world)).toBe(0)
  await enter($, world)
  expect(countSkips(world)).toBe(1)
  await enter($, world)
  expect(countSkips(world)).toBe(1)
})
