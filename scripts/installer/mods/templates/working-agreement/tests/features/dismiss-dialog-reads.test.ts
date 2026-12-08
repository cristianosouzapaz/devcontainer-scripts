import { expect } from 'claude-code/testing'

import { coordinator } from '../support/builders'
import { dialogScreens, dockScreen } from '../support/dialog-screens'
import { callModTool, inside, settleWhileClockRuns } from '../support/helpers'
import { createHerdr } from '../support/herdr'
import { test } from '../support/kit'
import { unitSession } from '../support/mail'
import { buildScope, createWorld, markSpawned, records, scopeFile } from '../support/world'
import type { Options, World } from '../support/world'

/** The stall record of issue 12. */
const stallFile = `${records}/stalls/12.json`

/** The dialog the unit's pane shows and its stall record names. */
const dialog = 'exit-background-work'

/** The stall record's removal faults after Esc was sent, each with the step it fails at and the cause its answer names. */
const removalFaults: Array<{ name: string; step: string; cause: string; options: Options }> = [
  { name: 'the rm exits non-zero', step: 'removing', cause: 'Permission denied',
    options: { failRun: argv => argv[0] === 'rm' && argv.includes(stallFile) ? { exitCode: 1, stderr: `rm: cannot remove '${stallFile}': Permission denied` } : undefined } },
  { name: 'a signal ends the rm', step: 'removing', cause: 'SIGKILL',
    options: { failRun: argv => argv[0] === 'rm' && argv.includes(stallFile) ? { signal: 'SIGKILL' } : undefined } },
  { name: 'the rm times out', step: 'removing', cause: 'time',
    options: { failRun: argv => argv[0] === 'rm' && argv.includes(stallFile) ? { isHung: true } : undefined } },
  { name: 'the existence check throws', step: 'checking', cause: 'no implementation for fs.exists',
    options: { existsFault: path => path === stallFile ? 'reject' : undefined } },
]

/**
 * Builds a coordinator world, session sid, delegating issue 12 to the unit spawn started, blocked on a catalogued dialog its stall
 * record names, as a stall report leaves it.
 * @param on - The test's hook registration.
 * @param options - A fault added to the world's options.
 * @returns The world.
 */
function arrange(on: Parameters<typeof createWorld>[0], options: Options = {}): World {
  const herdr = { workspaces: [{ id: 'w1', label: 'wa-spawn:12', path: '/wt/12', agent: { status: 'blocked' as const, name: 'issue-12' } }],
    screen: dockScreen(dialogScreens[dialog] ?? []) }
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, herdrEnv: inside, herdrReply: createHerdr(herdr), ...options })
  world.files.set(scopeFile('sid'), buildScope('sid', [12]))
  markSpawned(world, [12], unitSession)
  world.files.set(stallFile, JSON.stringify({ v: 1, session: unitSession, stall: 'turn', key: `${unitSession}:turn:1`, dialog }))
  return world
}

/**
 * Lists the keys the mod sent to a unit's pane.
 * @param world - The world.
 * @returns Each send-keys call's key.
 */
const sentKeys = (world: World): string[] =>
  world.herdrCalls.filter(call => call.argv[1] === 'agent' && call.argv[2] === 'send-keys').map(call => call.argv.at(-1) ?? '')

// contract: a stall record that cannot be read refuses dismiss_dialog naming that read, and sends no key
test('dismiss_dialog whose stall record cannot be read is refused naming the read, and sends no key', async ($, on) => {
  const world = arrange(on, { failRead: path => path === stallFile })
  const answer = await callModTool($, 'dismiss_dialog', { number: 12, dialog })
  expect(answer.isError).toBe(true)
  expect(answer.text).toContain('dismiss_dialog refused: ')
  expect(answer.text).toContain(`${stallFile}`)
  // why: the engine answers a read its fs hook failed as unimplemented, so that is the cause the mod is given to name.
  expect(answer.text).toContain(`${stallFile} is unreadable: the read failed (no implementation for fs.read)`)
  expect(answer.text).not.toContain('no stall report')
  expect(sentKeys(world)).toEqual([])
})

// contract: a stall record that is there but fails validation refuses dismiss_dialog naming its path and why, never no stall report, and sends no key
test('dismiss_dialog whose stall record fails validation is refused naming the file and why, and sends no key', async ($, on) => {
  const world = arrange(on)
  world.files.set(stallFile, '{}')
  const answer = await callModTool($, 'dismiss_dialog', { number: 12, dialog })
  expect(answer.isError).toBe(true)
  expect(answer.text).toContain(`dismiss_dialog refused: ${stallFile} is unreadable: its v is not 1; no key sent`)
  expect(answer.text).not.toContain('no stall report')
  expect(sentKeys(world)).toEqual([])
})

for (const { name, step, cause, options } of removalFaults) {
  // contract: after Esc was sent, a stall record whose removal or existence check fails stops dismiss_dialog naming the Esc, the failed step, its cause and the path, says whether the record remains is unknown, and asks to remove it if present
  test(`dismiss_dialog after Esc whose stall record clearing fails when ${name} stops, naming the unknown record`, async ($, on) => {
    const world = arrange(on, options)
    const answer = await settleWhileClockRuns(world, callModTool($, 'dismiss_dialog', { number: 12, dialog }))
    expect(sentKeys(world)).toEqual(['esc'])
    expect(answer.text).toContain('dismiss_dialog stopped: sent Esc to #12, which showed ')
    expect(answer.text).toContain(`; ${step} its stall record ${stallFile} failed (`)
    expect(answer.text).toContain(cause)
    expect(answer.text).toContain(`so whether it is still there is unknown; remove ${stallFile} if present, and read unit_read 12 to see it resume`)
    expect(answer.text).not.toContain('Sent Esc')
  })
}
