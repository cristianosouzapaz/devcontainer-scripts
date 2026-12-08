import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { createEmptySession } from '../../hooks/domain/records'
import { callModTool, endTurn, enterOwnPrompt, inside, runFlowCommand, startSession } from '../support/helpers'
import { test } from '../support/kit'
import { become, mailBox, mailNudge, readBox, unitAt } from '../support/mail'
import { childCheckout, parChild } from '../support/parallel-worktrees'
import { coordinatorHost, createWorld, markSpawned, records, scopeFile } from '../support/world'
import type { World } from '../support/world'

const unitBox = mailBox(1)
const coordinatorBox = mailBox('coordinator-coord')
const userBox = mailBox('user')

/**
 * Builds child `a`, at Integrate, as the unit session sid of issue 1 that coordinator `coord` delegates; its session record is mirrored, so the
 * coordinator reads its flow.
 * @param $ - The engine.
 * @param on - The test's hook registration.
 * @returns The world, in the unit's session.
 */
async function arrange($: Engine, on: Parameters<typeof createWorld>[0]): Promise<World> {
  const world = createWorld(on, childCheckout(), { ...parChild(), herdrEnv: inside })
  world.files.set(scopeFile('coord'), JSON.stringify({ v: 1, sessionId: 'coord', issues: [1], coversCreated: false, host: coordinatorHost }))
  markSpawned(world, [1])
  // why: the coordinator judges expects only against a unit session that runs, which its host record shows.
  world.files.set(`${records}/host/sid.json`, JSON.stringify(coordinatorHost))
  world.seedChat('coord', { ...createEmptySession('coord'), role: 'coordinator' })
  await startSession($)
  await endTurn($)
  return world
}

/**
 * Has the coordinator send the unit a message with unit_prompt.
 * @param $ - The engine.
 * @param world - The world, back in the unit's session after.
 * @param args - The call's arguments beside the issue.
 * @returns The tool's answer.
 */
async function prompt($: Engine, world: World, args: Record<string, unknown>): ReturnType<typeof callModTool> {
  become(world, 'coord')
  const answer = await callModTool($, 'unit_prompt', { number: 1, ...args })
  become(world, 'sid')
  return answer
}

// contract: expects is refused at send for a cancel, for an inform, for any form but step:<id>, and for a step the unit's flow does not have; nothing is sent
test('unit_prompt refuses an expects on a cancel or an inform, in another form, or naming an unknown step, and sends nothing', async ($, on) => {
  const world = await arrange($, on)
  expect((await prompt($, world, { text: 'Stop.', kind: 'cancel', expects: 'step:integrate' })).text).toContain('a cancel stops the unit whatever its step')
  expect((await prompt($, world, { text: 'FYI.', expects: 'step:integrate' })).text).toContain('an inform asks for nothing and is never dead-lettered, so it carries no expects')
  expect((await prompt($, world, { text: 'x', kind: 'assign', expects: 'tree:abc' })).text).toContain('expects must be step:<id>')
  expect((await prompt($, world, { text: 'x', kind: 'assign', expects: 'step:cod' })).text).toContain('cod is not a step of #1\'s flow')
  expect(readBox(world, unitBox, 'new')).toEqual([])
})

// contract: a message whose expects holds at injection is delivered with it; one whose step no longer holds is never injected: it is dead-lettered as "stale" with its sender and the user told
test('expects is checked at injection: a held step delivers, a stale assign is dead-lettered', async ($, on) => {
  const world = await arrange($, on)
  expect((await prompt($, world, { text: 'Merge the parent.', kind: 'assign', expects: 'step:integrate' })).isError).toBe(false)
  expect(readBox(world, unitBox, 'new')).toMatchObject([{ kind: 'assign', expects: 'step:integrate' }])
  expect(await enterOwnPrompt($, mailNudge)).toContain('Merge the parent.')
  expect((await prompt($, world, { text: 'Write the code.', kind: 'assign', expects: 'step:code' })).isError).toBe(false)
  const [stale] = readBox(world, unitBox, 'new')
  expect(await enterOwnPrompt($, mailNudge)).not.toContain('Write the code.')
  expect(readBox(world, unitBox, 'new')).toEqual([])
  expect(readBox(world, unitBox, 'cur').map(mail => mail.body)).toEqual(['Merge the parent.'])
  expect(readBox(world, userBox, 'new')).toMatchObject([{ kind: 'inform', from: unitAt(1), author: 'mod' }])
  expect(readBox(world, userBox, 'new')[0]!.body).toContain(`Dead letter: an assign ${stale!.id} from coordinator-coord to ${unitAt(1)} about #1, stale: written for step:code, the unit was at step:integrate`)
  expect(readBox(world, coordinatorBox, 'new').filter(mail => mail.body.includes('was dead-lettered'))).toMatchObject([{ from: unitAt(1), author: 'mod' }])
  become(world, 'coord')
  await runFlowCommand($, '')
  expect(world.views.at(-1)?.meta.find(row => row.key === 'Inbox')?.value).toContain('1 dead letter')
})

// contract: a mailbox holding only stale mail delivers nothing at the nudge's prompt: the mail is set aside there, and the mod submits no prompt for it
test('stale-only mail delivers nothing at the nudge\'s prompt and is set aside', async ($, on) => {
  const world = await arrange($, on)
  expect((await prompt($, world, { text: 'Write the code.', kind: 'assign', expects: 'step:code' })).isError).toBe(false)
  expect(await enterOwnPrompt($, mailNudge)).not.toContain('Write the code.')
  await world.clock.settle()
  expect(world.prompts).toEqual([])
  expect(readBox(world, unitBox, 'new')).toEqual([])
})
