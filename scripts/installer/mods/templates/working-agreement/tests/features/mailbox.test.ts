import { expect } from 'claude-code/testing'

import { noFlow } from '../support/builders'
import { readFlowStatus, startSession } from '../support/helpers'
import { test } from '../support/kit'
import { createGate, createWorld, records, testEpoch } from '../support/world'

/** Issue 12's unit mailbox, which only the delegation layer writes. */
const box = `${records}/mail/12_${testEpoch(12)}`

test('direct writes into the mailbox are refused, reads are not', async ($, on) => {
  createWorld(on, { branch: 'main' }, { session: noFlow })
  const path = `${box}/new/x.1.json`
  expect((await $.tool.call({ tool: 'Bash', command: `cp /tmp/x ${path}` } as never)).deny).toContain('are written only by the mod')
  expect((await $.tool.call({ tool: 'Bash', command: `echo x > ${path}` } as never)).deny).toContain('are written only by the mod')
  expect((await $.tool.call({ tool: 'Write', file_path: path, content: 'x' } as never)).deny).toContain('are written only by the mod')
  expect((await $.tool.call({ tool: 'Bash', command: `ls ${box}/new` } as never)).deny ?? '').not.toContain('mailbox')
})

// contract: a session start whose registration of the core's tools fails names its cause in the pane's Tools error row, in a toast and in /flow status, and opens the pane
test('a failed registration of the core\'s tools names its cause on the pane, in a toast and in /flow status', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: noFlow, beforeToolRegister: () => { throw new Error('registry closed') } })
  await startSession($)
  await world.clock.settle()
  const note = world.views.at(-1)?.notes.find(row => row.key === 'Tools')
  expect(note?.value).toMatch(/^the mod's core tools did not register: .+; the agent cannot run Verify$/)
  expect(note?.severity).toBe('error')
  expect(world.toasts).toContain(note?.value)
  expect(world.opened.length).toBeGreaterThan(0)
  expect(await readFlowStatus($)).toContain(note?.value ?? 'no Tools note')
})

// contract: a later session start, as a plugin reload or a restart raises, registers the core's tools again and clears the failure from /flow status
test('a start after a failed registration registers the core\'s tools and clears the failure', async ($, on) => {
  const failure = { isArmed: true }
  const world = createWorld(on, { branch: 'main' }, { session: noFlow, beforeToolRegister: () => { if (failure.isArmed) throw new Error('registry closed') } })
  await startSession($)
  expect(await readFlowStatus($)).toContain('did not register')
  failure.isArmed = false
  await startSession($)
  expect(world.registeredTools.map(tool => tool.name)).toContain('verify')
  expect(await readFlowStatus($)).not.toContain('did not register')
})

// contract: a registration of the core's tools that does not answer within its bound holds back neither the start nor the tick, shows on the pane as not registered, and is applied once it answers, which clears it from /flow status
test('a registration of the core\'s tools that hangs past its bound is shown as not registered, and is applied once it answers', async ($, on) => {
  const gate = createGate()
  const world = createWorld(on, { branch: 'main' }, { session: noFlow, beforeToolRegister: () => gate.promise })
  const starting = startSession($)
  await world.clock.advance(30000)
  await starting
  const host = `${records}/host/sid.json`
  world.files.delete(host)
  await world.clock.advance(61000)
  await world.clock.settle()
  // why: only the core's tick writes the record again, so its return shows that the tick ran while the registration hung.
  expect(world.files.has(host)).toBe(true)
  expect(world.views.at(-1)?.notes.find(row => row.key === 'Tools')?.value).toContain('no answer within 30 s')
  gate.open()
  await world.clock.settle()
  expect(await readFlowStatus($)).not.toContain('did not register')
})
