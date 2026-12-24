import { expect } from 'claude-code/testing'

import { approveArgs, arrange, coordinator, diagnosis } from '../support/delegated-step'
import { callModTool, enterOwnPrompt } from '../support/helpers'
import { test } from '../support/kit'
import { become, mailNudge } from '../support/mail'
import { records } from '../support/world'
import type { World } from '../support/world'

/** The approval another session of the unit recorded, on a comment GitHub no longer has. */
const lost = 'https://github.com/o/r/issues/3#issuecomment-899'

/**
 * Records the lost approval in another session's entry of the unit's lifetime, as an approval recorded before a handoff is.
 * @param world - The world, whose unit session `sid` holds the unit's entry.
 */
function seedLostApproval(world: World): void {
  // why: approvals are merged across every session holding the lifetime's entry, so which session succeeds which does not matter here.
  const own = JSON.parse(world.files.get(`${records}/s/sid.json`)!) as { units: Record<string, unknown>[] }
  world.files.set(`${records}/s/other.json`, JSON.stringify({ ...own, sessionId: 'other', units: own.units.map(entry => ({ ...entry, approval: lost })) }))
}

// contract: with a fresh read that lacks the approved comment and a replacement diagnosis after the red, the unit's mod applies a relayed approval of the replacement
test('a replacement diagnosis after a lost approval is applied by the unit when relayed', async ($, on) => {
  const { world } = await arrange(on)
  become(world, coordinator)
  // why: the relay succeeds before the lost approval exists, so only the unit's own check of the step is judged below.
  const relayed = await callModTool($, 'approve_unit', approveArgs)
  seedLostApproval(world)
  become(world, 'sid')
  const applied = await enterOwnPrompt($, mailNudge)
  expect({ relayed, applied }).toEqual({ relayed: { text: expect.stringContaining('decision posted, step relayed'), isError: false },
    applied: expect.stringContaining(`applied: Diagnosis approved: ${diagnosis.url}`) })
})

// contract: approve_unit relays an approval of a replacement diagnosis after the red once a fresh read lacks the approved comment, naming the unit session it judged
test('approve_unit relays a replacement diagnosis once a fresh read lacks the approved comment', async ($, on) => {
  const { world } = await arrange(on)
  seedLostApproval(world)
  become(world, coordinator)
  const relayed = await callModTool($, 'approve_unit', approveArgs)
  expect({ relayed, namesSession: relayed.text.includes('unit session sid') })
    .toEqual({ relayed: { text: expect.stringContaining('decision posted, step relayed'), isError: false }, namesSession: true })
})

// contract: a relayed approval the unit applies once a fresh read holds no replacement after the red, the approved comment missing, is refused by the unit's mod, saying a fresh read lacks the approved comment and claiming no deletion; a delegated decision comment after the red is never a replacement
test('the unit refuses a relayed approval once a fresh read holds no replacement after the red', async ($, on) => {
  const { world, github } = await arrange(on)
  become(world, coordinator)
  // why: the relay succeeds before the lost approval exists, so only the unit's own check of the step is judged below.
  const relayed = await callModTool($, 'approve_unit', approveArgs)
  seedLostApproval(world)
  // why: only the diagnosis is removed; the decision comment the relay posted stays after the red, and a decision is no replacement.
  const kept = github.comments.filter(comment => comment.url !== diagnosis.url)
  github.comments.splice(0, github.comments.length, ...kept)
  become(world, 'sid')
  const applied = await enterOwnPrompt($, mailNudge)
  expect({ relayed: relayed.isError, applied, isDeletion: applied.includes('deleted'), keepsDecision: kept.length > 0 })
    .toEqual({ relayed: false, applied: expect.stringContaining(`a fresh read of #3's comments lacks the approved comment ${lost}`), isDeletion: false, keepsDecision: true })
})
