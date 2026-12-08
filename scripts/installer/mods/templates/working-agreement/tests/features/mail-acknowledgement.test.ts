import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { createEmptySession } from '../../hooks/domain/records'
import { coordinator } from '../support/builders'
import { callModTool, inside, settleWhileClockRuns } from '../support/helpers'
import { createHerdr } from '../support/herdr'
import { test } from '../support/kit'
import { mailBox, unitSession } from '../support/mail'
import { buildScope, createWorld, markSpawned, scopeFile } from '../support/world'
import type { Options, World } from '../support/world'

/** How the acknowledging `mv` ends: a non-zero exit, or a run that could not start. */
type DefiniteEnd = 'exit 1' | 'spawn'

/** How the acknowledging `mv` ends: definitely, by a signal, or at the mod's deadline. */
type End = DefiniteEnd | 'signal' | 'timeout'

/** The faults a test arms on the acknowledgement: how its `mv` ends, what happens to the file first, and which box cannot be listed after. */
interface Fault { end?: End; isTakenFirst?: boolean; unlistable?: 'new' | 'cur'; isArmed: boolean; hasMoved: boolean }

const box = mailBox(12)
const ends: DefiniteEnd[] = ['exit 1', 'spawn']

/**
 * Tells the acknowledging move of a message from the unit's new/ to its cur/.
 * @param argv - A command.
 * @returns Whether it is that move.
 */
const isAck = (argv: string[]): boolean => argv[0] === 'mv' && (argv[3] ?? '').startsWith(`${box}/new/`) && (argv[4] ?? '').startsWith(`${box}/cur/`)

/**
 * Builds a coordinator world whose issue 12 has a spawned unit, with the fault armed on the unit's acknowledgement.
 * @param on - The test's hook registration.
 * @param fault - The fault.
 * @returns The world.
 */
function arrange(on: Parameters<typeof createWorld>[0], fault: Fault): World {
  const holder: { world?: World } = {}
  const options: Options = {
    session: coordinator, herdrEnv: inside, herdrReply: createHerdr({ workspaces: [] }),
    beforeRun: argv => {
      if (!fault.isArmed || !isAck(argv)) return
      fault.hasMoved = true
      const files = holder.world?.files
      // why: another injection of the session took the file first, as the rename it made lands before this one runs.
      if (fault.isTakenFirst && files) {
        files.set(argv[4] ?? '', files.get(argv[3] ?? '') ?? '')
        files.delete(argv[3] ?? '')
      }
      if (fault.end === 'spawn') throw new Error('fork failed: resource temporarily unavailable')
    },
    failRun: argv => {
      if (!fault.isArmed || !isAck(argv)) return undefined
      if (fault.end === 'exit 1') return { exitCode: 1, stderr: 'mv: cannot move: Permission denied' }
      if (fault.end === 'signal') return { signal: 'SIGKILL' }
      return fault.end === 'timeout' ? { isHung: true } : undefined
    },
    listFails: directory => fault.isArmed && fault.hasMoved && fault.unlistable !== undefined && directory === `${box}/${fault.unlistable}`,
  }
  const world = createWorld(on, { branch: 'main' }, options)
  holder.world = world
  world.files.set(scopeFile('sid'), buildScope('sid', [12]))
  markSpawned(world, [12], unitSession)
  return world
}

/**
 * Sends the unit an inform as the coordinator, then becomes the unit.
 * @param $ - The engine.
 * @param world - The world.
 * @returns The message's id.
 */
async function sendInform($: Engine, world: World): Promise<string> {
  await callModTool($, 'unit_prompt', { number: 12, text: 'Busy news.' })
  world.seedChat(unitSession, createEmptySession(unitSession))
  world.chat.id = unitSession
  const name = [...world.files.keys()].find(path => path.startsWith(`${box}/new/`))?.slice(`${box}/new/`.length) ?? ''
  return name.replace(/\.\d+\.json$/, '')
}

/**
 * Submits a prompt the user typed and reads the context it entered with.
 * @param $ - The engine.
 * @returns The context, joined.
 */
const typed = async ($: Engine): Promise<string> =>
  ((await $.classic.UserPromptSubmit({ prompt: 'go', permission_mode: 'default' } as never)).additionalContext ?? []).join('\n')

for (const end of ends) {
  // contract: row 1 — a definite end with the source proven absent is another injection's claim: no body and no note
  test(`row 1: a definite ${end} with the source gone shows no body and no note`, async ($, on) => {
    const fault: Fault = { end, isTakenFirst: true, isArmed: false, hasMoved: false }
    const world = arrange(on, fault)
    const id = await sendInform($, world)
    fault.isArmed = true
    const context = await typed($)
    expect(context).not.toContain('Busy news.')
    expect(context).not.toContain(id)
  })

  // contract: row 1 over row 2 — a definite end with the source proven absent wins over an unlistable cur/: no body and no note
  test(`row 1 over row 2: a definite ${end} with the source gone and cur/ unlistable shows nothing`, async ($, on) => {
    const fault: Fault = { end, isTakenFirst: true, unlistable: 'cur', isArmed: false, hasMoved: false }
    const world = arrange(on, fault)
    const id = await sendInform($, world)
    fault.isArmed = true
    const context = await typed($)
    expect(context).not.toContain('Busy news.')
    expect(context).not.toContain(`acknowledgement of ${id}`)
  })

  // contract: row 2 — an unlistable cur/ after a failed move shows no body and says whether the message is unread or acknowledged is unknown, naming both paths
  test(`row 2: a ${end} with cur/ unlistable says the state is unknown, never still unread`, async ($, on) => {
    const fault: Fault = { end, unlistable: 'cur', isArmed: false, hasMoved: false }
    const world = arrange(on, fault)
    const id = await sendInform($, world)
    fault.isArmed = true
    const context = await typed($)
    expect(context).not.toContain('Busy news.')
    expect(context).toContain(`the acknowledgement of ${id} did not finish`)
    expect(context).toContain('new/ or cur/ cannot be read: whether it is unread or acknowledged is unknown')
    expect(context).toContain(`${box}/new/`)
    expect(context).toContain(`${box}/cur/`)
    expect(context).not.toContain('still unread')
  })

  // contract: row 3 — an unlistable new/ after a failed move reads as row 2
  test(`row 3: a ${end} with new/ unlistable says the state is unknown`, async ($, on) => {
    const fault: Fault = { end, unlistable: 'new', isArmed: false, hasMoved: false }
    const world = arrange(on, fault)
    const id = await sendInform($, world)
    fault.isArmed = true
    const context = await typed($)
    expect(context).not.toContain('Busy news.')
    expect(context).toContain(`the acknowledgement of ${id} did not finish`)
    expect(context).toContain('whether it is unread or acknowledged is unknown')
  })

  // contract: row 4 — a definite end with the source present and both boxes readable leaves the message unread, says so without "its move failed", and the next injection delivers it once
  test(`row 4: a definite ${end} with the source present is still unread and delivered once next`, async ($, on) => {
    const fault: Fault = { end, isArmed: false, hasMoved: false }
    const world = arrange(on, fault)
    const id = await sendInform($, world)
    fault.isArmed = true
    const first = await typed($)
    expect(first).not.toContain('Busy news.')
    expect(first).toContain(`the acknowledgement of ${id} did not finish`)
    expect(first).toContain('it is still unread; the next prompt, Stop or denied call takes it again')
    expect(first).not.toContain('its move')
    fault.isArmed = false
    expect(await typed($)).toContain('Busy news.')
    expect(await typed($)).not.toContain('Busy news.')
  })
}

// contract: row 2 over row 4 — the source present with cur/ unlistable reads as unknown, never still unread
test('row 2 over row 4: the source present with cur/ unlistable is unknown, never still unread', async ($, on) => {
  const fault: Fault = { end: 'exit 1', unlistable: 'cur', isArmed: false, hasMoved: false }
  const world = arrange(on, fault)
  await sendInform($, world)
  fault.isArmed = true
  const context = await typed($)
  expect(context).toContain('whether it is unread or acknowledged is unknown')
  expect(context).not.toContain('still unread')
})

// contract: row 4u, exit unprovable — a timeout with the source still in new/ delivers the body at once, asking to act on it once, never claiming it is in cur/
test('row 4u: a timed-out move delivers an inform at once with the act-once note', async ($, on) => {
  const fault: Fault = { end: 'timeout', isArmed: false, hasMoved: false }
  const world = arrange(on, fault)
  const id = await sendInform($, world)
  fault.isArmed = true
  const context = await settleWhileClockRuns(world, typed($), 30)
  expect(context).toContain('Busy news.')
  expect(context).toContain(`act on ${id} once`)
  expect(context).not.toContain('it is now in cur/')
})

// contract: an uncertain move while another injection of the session moved the file first delivers the body with the duplicate note naming the id
test('an uncertain move after another injection took the file delivers it with the duplicate note', async ($, on) => {
  const fault: Fault = { end: 'signal', isTakenFirst: true, isArmed: false, hasMoved: false }
  const world = arrange(on, fault)
  const id = await sendInform($, world)
  fault.isArmed = true
  const context = await typed($)
  expect(context).toContain('Busy news.')
  expect(context).toContain(`it is now in cur/, and another injection of this session may also have shown it: act on ${id} once`)
})
