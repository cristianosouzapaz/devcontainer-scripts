import { expect } from 'claude-code/testing'
import { coordinator, decisionFields, arrange } from '../support/delegated-step'
import { callModTool } from '../support/helpers'
import { test } from '../support/kit'
import { become } from '../support/mail'
import { createTestPort, records } from '../support/world'
import { coordinatorAddress } from '../../hooks/domain/mail'
import { sendMail, sendNudgedHeld } from '../../hooks/core/mailbox'
import { gateReopen } from '../../hooks/core/unit-capacity'
import { resolveUnitAddress, withSpawnLock } from '../../hooks/core/spawn-record'
import { describeOutcome } from '../../hooks/domain/outcome'
import type { World } from '../support/world'
import { spawnCheap, spawnLockFile } from '../support/spawn'

/** A fault a test arms once the effect under test landed: from then on, the engine's session-id read throws. */
interface Fault { isArmed: boolean }

/**
 * Raises the session-id fault while it is armed.
 * @param fault - The fault.
 */
const raise = (fault: Fault): void => { if (fault.isArmed) throw new Error('session id lost') }

// contract: an assign whose message landed in the unit's mailbox under gateReopen, then met a session-id fault, is never refused: the nudge takes the fault, and the message stays sent
test('an assign that landed and then met a session-id fault is never refused', async ($, on) => {
  const fault = { isArmed: false }
  const watch = { isOn: false }
  await spawnCheap($, on, undefined, { beforeSessionId: () => raise(fault),
    afterWrite: path => { if (watch.isOn && /\/mail\/12_[0-9a-f]+\/new\//.test(path)) fault.isArmed = true } })
  watch.isOn = true
  const outcome = await callModTool($, 'unit_prompt', { number: 12, text: 'Then B.', kind: 'assign' })
  watch.isOn = false
  fault.isArmed = false
  expect(outcome.text).not.toContain('unit_prompt refused')
  expect(outcome.text).toMatch(/Sent to #12's mailbox as message [0-9a-f-]+/)
})

// contract: an assign whose message landed in the unit's mailbox under gateReopen, then hit a throw in the hold's work, stops or did not finish naming the message and the mailbox, never refused
test('an assign that landed and then hit a throw names the message and the mailbox', async ($, on) => {
  const { world } = await spawnCheap($, on)
  const port = createTestPort(world)
  const address = await resolveUnitAddress(port, 12)
  if (address.kind !== 'found') throw new Error('the scene has no unit address')
  const outcome = await gateReopen<string>(port, 12, async held => {
    const sent = await sendNudgedHeld(held, port, { kind: 'assign', to: address.value, issue: 12, body: 'Then B.' })
    expect(sent.isOk).toBe(true)
    throw new Error('session id lost')
  })
  expect(outcome.isOk).toBe(false)
  const text = outcome.isOk ? '' : describeOutcome('unit_prompt', outcome)
  expect(text).toMatch(/unit_prompt (stopped|did not finish)/)
  expect(text).toMatch(/message [0-9a-f-]+ in 12_[0-9a-f]+'s mailbox /)
})

// contract: an assign whose spawn lock was lost before its message's link was never sent, and answers refused
test('an assign whose lock was lost before its link is refused', async ($, on) => {
  const watch = { isOn: false }
  const box: { world?: World } = {}
  const { world } = await spawnCheap($, on, undefined, { afterWrite: path => {
    if (!watch.isOn || !/\/mail\/12_[0-9a-f]+\/tmp\//.test(path)) return
    watch.isOn = false
    box.world?.hostLocks.kill(spawnLockFile, 'sid')
  } })
  box.world = world
  const unitMail = (): string[] => [...world.files.keys()].filter(path => /\/mail\/12_[0-9a-f]+\/(new|cur)\//.test(path)).sort()
  const before = unitMail()
  watch.isOn = true
  const outcome = await callModTool($, 'unit_prompt', { number: 12, text: 'Then B.', kind: 'assign' })
  expect(outcome.text).toContain('unit_prompt refused: ')
  expect(unitMail()).toEqual(before)
})

// contract: mail sent outside the hold while a work holds the spawn lock stays out of the hold's ledger, so a work that then throws before any effect of its own is refused without naming that mail
test('mail sent outside a hold is never counted by the hold, whose throw is then refused', async ($, on) => {
  const { world } = await spawnCheap($, on)
  const port = createTestPort(world)
  const held = await withSpawnLock(port, async () => {
    const sent = await sendMail(port, { kind: 'inform', author: 'mod', to: coordinatorAddress('sid'), issue: 12, body: 'tick notice' })
    expect(sent.isOk).toBe(true)
    throw new Error('locked read failed')
  }, '; nothing was changed')
  expect(held).toEqual({ isOk: false, error: 'locked read failed; nothing was changed' })
})

// contract: a follow-up whose decision was posted and recorded under gateReopen, then hit a throw, stops naming the decision's URL, never refused
test('a follow-up that posted its decision and then hit a throw stops, naming the decision', async ($, on) => {
  const fault = { isArmed: false }
  const watch = { isOn: false }
  const { world } = await arrange(on, 'none', { beforeSessionId: () => raise(fault),
    afterWrite: path => { if (watch.isOn && path.startsWith(`${records}/dd/`) && !path.includes('/.tmp-')) fault.isArmed = true } })
  become(world, coordinator)
  watch.isOn = true
  const outcome = await callModTool($, 'follow_up_unit', { number: 3, issue: 3, ...decisionFields, reason: 'The PR is open.' })
  watch.isOn = false
  fault.isArmed = false
  expect(outcome.text).toContain('follow_up_unit stopped: ')
  expect(outcome.text).toMatch(/posted the delegated decision https:\/\/github\.com\/\S+#issuecomment-\d+/)
})
