import { expect } from 'claude-code/testing'

import { handleUnitCall } from '../../hooks/handlers/units'
import { callModTool, runFlowCommand } from '../support/helpers'
import { test } from '../support/kit'
import { createScene, delegate, isIntact, listDeletions, listMail } from '../support/retire'
import { createTestPort } from '../support/world'

/** A fault a test arms once its scene is ready, so the scene's own setup reads pass. */
interface Fault { isArmed: boolean }

/** Each unit tool with arguments past its own field checks, so only the gate's reads can refuse it. */
const calls: [string, object][] = [['spawn', { number: 12 }], ['retire_unit', { number: 12, reason: 'redo', cost: 'low' }],
  ['dismiss_dialog', { number: 12, dialog: 'trust' }], ['unit_prompt', { number: 12, text: 'hello' }],
  ['skip_unit', { number: 12, step: 'diagnose', reason: 'r', alternatives: 'a', cost: 'low' }],
  ['follow_up_unit', { number: 12, issue: 12, reason: 'r', alternatives: 'a', cost: 'low' }],
  ['approve_unit', { number: 12, kind: 'approve', diagnosis: 'https://github.com/o/r/issues/12#issuecomment-1', red: 'x', alternatives: 'a', reason: 'r', cost: 'low' }],
  ['escalate_unit', { number: 12, reason: 'r' }], ['unit_read', { number: 12 }]]

/**
 * Builds the retirement scene with the engine's session-id read throwing once the fault is armed.
 * @param on - The hook registrar.
 * @param fault - The fault.
 * @returns The scene.
 */
const arrange = (on: Parameters<typeof createScene>[0], fault: Fault): ReturnType<typeof createScene> =>
  createScene(on, { beforeSessionId: () => { if (fault.isArmed) throw new Error('session id lost') } })

// contract: a unit tool whose read-only gate throws is refused, naming the read and that nothing was changed, and makes no herdr, git-write or mail request
test('a unit tool whose session-id read throws is refused with nothing changed', async ($, on) => {
  const fault = { isArmed: false }
  const scene = await arrange(on, fault)
  delegate(scene.world, [12])
  const before = scene.world.runs.length
  const mail = listMail(scene.world)
  fault.isArmed = true
  const outcome = await callModTool($, 'unit_prompt', { number: 12, text: 'hello' })
  fault.isArmed = false
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('unit_prompt refused: the session id read failed (')
  expect(outcome.text).toContain('nothing was changed')
  expect(scene.world.runs.slice(before).filter(run => run.startsWith('herdr') || run.startsWith('git update-ref'))).toEqual([])
  expect(listMail(scene.world)).toEqual(mail)
  expect(await isIntact(scene)).toBe(true)
})

/**
 * Calls each unit tool and checks it is refused at the gate, naming the read, with no herdr, git-write, gh or mail request.
 * @param scene - The retirement scene.
 * @param call - Calls one unit tool, answering its text and whether it errored.
 * @param named - The text naming the failed read.
 * @returns Once every tool was checked.
 */
const expectAllRefused = async (scene: Awaited<ReturnType<typeof createScene>>, call: (tool: string, args: object) => Promise<{ text: string; isError: boolean }>,
  named: string): Promise<void> => {
  const before = scene.world.runs.length
  const mail = listMail(scene.world)
  for (const [tool, args] of calls) {
    const outcome = await call(tool, args)
    expect({ tool, isError: outcome.isError, refused: outcome.text.includes(`${tool} refused: `), changed: outcome.text.includes('nothing was changed') })
      .toEqual({ tool, isError: true, refused: true, changed: true })
    expect(outcome.text).toContain(named)
  }
  expect(scene.world.runs.slice(before).filter(run => run.startsWith('herdr') || run.startsWith('git update-ref') || run.startsWith('gh issue'))).toEqual([])
  expect(listMail(scene.world)).toEqual(mail)
}

// contract: every unit tool whose session-id read throws from the start is refused, naming the read and that nothing was changed, and makes no herdr, git-write or mail request
test('every unit tool is refused while the session id read throws', async ($, on) => {
  const fault = { isArmed: false }
  const scene = await arrange(on, fault)
  delegate(scene.world, [12])
  fault.isArmed = true
  await expectAllRefused(scene, (tool, args) => callModTool($, tool, args), 'the session id read failed')
  fault.isArmed = false
  expect(await isIntact(scene)).toBe(true)
})

// contract: every unit tool whose session-state read throws from the start is refused at its gate, naming the read and that nothing was changed, and makes no herdr, git-write or mail request
test('every unit tool is refused while the session state read throws', async (_$, on) => {
  const scene = await createScene(on)
  delegate(scene.world, [12])
  // why: engine dispatch runs the cancel gate first, which denies every tool on an unreadable state, so only a direct call reaches the unit gate's own read.
  const port = { ...createTestPort(scene.world), readSessionState: () => Promise.reject(new Error('session state lost')) }
  await expectAllRefused(scene, async (tool, args) => {
    const result = await handleUnitCall(port, tool as never, { tool: `mcp__working-agreement__${tool}`, ...args } as never)
    return { text: String(result.result ?? ''), isError: result.isError === true }
  }, 'this session\'s record read failed')
  expect(await isIntact(scene)).toBe(true)
})

// contract: escalate_unit and unit_read whose herdr environment read throws are refused, naming the read and that nothing was changed
test('escalate_unit and unit_read are refused while the herdr environment read throws', async ($, on) => {
  const fault = { isArmed: false }
  const scene = await createScene(on, { envFails: name => fault.isArmed && name === 'HERDR_ENV' })
  delegate(scene.world, [12])
  fault.isArmed = true
  for (const [tool, args] of calls.filter(([name]) => name === 'escalate_unit' || name === 'unit_read')) {
    const outcome = await callModTool($, tool, args)
    expect(outcome.text).toContain(`${tool} refused: the herdr environment read failed (`)
    expect(outcome.text).toContain('nothing was changed')
  }
  fault.isArmed = false
  expect(await isIntact(scene)).toBe(true)
})

// contract: a unit_read whose herdr read throws an error that is no herdr error is refused, never answered as a tool that may have done part of its work
test('a unit_read whose herdr read throws a non-herdr error is refused', async ($, on) => {
  const fault = { isArmed: false }
  const scene = await createScene(on, { beforeRun: argv => { if (fault.isArmed && argv[0] === 'herdr' && argv.includes('read')) throw new Error('socket gone') } })
  delegate(scene.world, [12])
  fault.isArmed = true
  const outcome = await callModTool($, 'unit_read', { number: 12 })
  fault.isArmed = false
  expect(outcome.text).toContain('unit_read refused: ')
  expect(outcome.text).toContain('unit terminal read failed (')
  expect(outcome.text).not.toContain('may have done part of its work')
})

// contract: /flow retire whose session-id read throws answers refused with nothing changed, never throwing to the engine
test('/flow retire whose session-id read throws is refused, never thrown', async ($, on) => {
  const fault = { isArmed: false }
  const scene = await arrange(on, fault)
  fault.isArmed = true
  const reply = await runFlowCommand($, 'retire 12 u1')
  fault.isArmed = false
  expect(reply.text).toContain('/flow retire refused: ')
  expect(reply.text).toContain('nothing was removed')
  expect(await isIntact(scene)).toBe(true)
  expect(listDeletions(scene.world)).toEqual([])
})
