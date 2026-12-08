import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { tickMs } from '../../hooks/core/timing'
import { coordinator, unitBox, coordinatorBox, diagnosis, reason, skipChoice, approveChoice, amendment, shownLine, beginMarker, arrange, recordSkipDecision, readDone, expectClaimed, deliverStep, relaySkip, countSkips, countDones, termsSection, notShownEnd, countSections, restart, inject, stopTurn, relayArgs } from '../support/delegated-step'
import type { Arranged } from '../support/delegated-step'
import { callModTool, enterOwnPrompt, readPromptContext, runFlowCommand, startSession } from '../support/helpers'
import { test } from '../support/kit'
import { become, mailNudge, readBox, unitAt } from '../support/mail'
import type { Mail } from '../support/mail'
import { records } from '../support/world'
import type { createWorld, World } from '../support/world'

/**
 * Has the coordinator assign work to the unit, then cancel it; the world ends in the unit's session, both messages unread.
 * @param $ - The engine.
 * @param world - The world.
 * @returns The cancel's id.
 */
async function assignThenCancel($: Engine, world: World): Promise<string> {
  become(world, coordinator)
  expect((await callModTool($, 'unit_prompt', { number: 3, text: 'Fix it.', kind: 'assign' })).isError).toBe(false)
  expect((await callModTool($, 'unit_prompt', { number: 3, text: 'Stop: moved to #4.', kind: 'cancel' })).isError).toBe(false)
  become(world, 'sid')
  return readBox(world, unitBox, 'new').find(mail => mail.kind === 'cancel')!.id
}

for (const [tool, unit, applied] of [
  ['approve_unit', 'fix', `applied: Diagnosis approved: ${diagnosis.url}`],
  ['skip_unit', 'fix', 'applied: Skipped Diagnose'],
  ['follow_up_unit', 'none', 'applied: Flow declared: Follow-up'],
] as const) {
  // group: Start of a relayed step
  // contract: a step a coordinator relays, whatever its kind, offers no start, neither submitted nor pre-filled: the prompt that takes its mail, the turn's start and end and a settled clock submit and pre-fill nothing
  test(`a relayed ${tool} step offers no start prompt, submitted or pre-filled, through its turn's end`, async ($, on) => {
    const { world } = await arrange(on, unit)
    await startSession($)
    become(world, coordinator)
    expect((await callModTool($, tool, relayArgs(tool))).isError).toBe(false)
    become(world, 'sid')
    const result = await $.classic.UserPromptSubmit({ prompt: 'go on', permission_mode: 'default' } as never) as { additionalContext?: string[] }
    expect(result.additionalContext?.join('\n')).toContain(applied)
    await $.turn.start({ text: 'go on', turnId: 't' })
    await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 't' })
    await world.clock.settle()
    expect({ prompts: world.prompts, suggested: world.suggestions, shown: world.shownSuggestions, fills: world.fills, box: world.box.text })
      .toEqual({ prompts: [], suggested: [], shown: [], fills: [], box: '' })
  })

  // contract: a step a coordinator relays, whatever its kind, offers no start on its wake: the nudge prompt that takes its mail, the turn's end and a tick after it with no further prompt submit and pre-fill nothing
  test(`a relayed ${tool} step offers no start prompt on its wake, at the nudge or a tick after the turn's end`, async ($, on) => {
    const { world } = await arrange(on, unit)
    await startSession($)
    become(world, coordinator)
    expect((await callModTool($, tool, relayArgs(tool))).isError).toBe(false)
    become(world, 'sid')
    expect(await enterOwnPrompt($, mailNudge)).toContain(applied)
    await $.turn.start({ text: mailNudge, turnId: 't' })
    await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 't' })
    await world.clock.advance(tickMs)
    await world.clock.settle()
    expect({ prompts: world.prompts, suggested: world.suggestions, shown: world.shownSuggestions, fills: world.fills, box: world.box.text })
      .toEqual({ prompts: [], suggested: [], shown: [], fills: [], box: '' })
  })
}

// contract: while a cancel is owed, lifted or not, the per-prompt instruction names it and its done instead of the step's next action
test('the per-prompt instruction names an owed cancel, lifted or not, instead of the next action', async ($, on) => {
  const { world } = await arrange(on)
  const cancelId = await assignThenCancel($, world)
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  for (const isLifted of [false, true]) {
    if (isLifted) await runFlowCommand($, 'lift')
    const context = await readPromptContext($)
    expect(context).toContain(cancelId)
    expect(context).not.toContain('Next action:')
  }
})

/**
 * Moves the unit's step message to cur/ and edits its decision's record, as a process killed after the claim leaves them.
 * @param world - The world.
 * @param step - The step message.
 * @param decision - The decision's URL.
 * @param fields - What the record gains.
 */
function leaveClaimed(world: World, step: Mail, decision: string, fields: Record<string, unknown>): void {
  const name = `${step.id}.1.json`
  world.files.set(`${unitBox}/cur/${name}`, world.files.get(`${unitBox}/new/${name}`)!)
  world.files.delete(`${unitBox}/new/${name}`)
  const path = `${records}/dd/${/\d+$/.exec(decision)![0]}.json`
  world.files.set(path, JSON.stringify({ ...JSON.parse(world.files.get(path)!) as object, ...fields }))
}

/**
 * Builds a unit world whose session id read throws once an armed fault sees a write of a decision record, as a step's try counts
 * itself after its message was claimed, so the step's check fails as a host fault would.
 * @param on - The test's hook registration.
 * @param fault - Whether a decision record write arms the throw, and how many throws are left.
 * @returns The world, in the unit's session, and the fake GitHub.
 */
const arrangeThrowAfterAck = (on: Parameters<typeof createWorld>[0], fault: { isArmed: boolean; throws: number }): Promise<Arranged> => {
  const state = { isPending: false }
  return arrange(on, 'fix', {
    beforeRun: argv => {
      const target = argv.at(-1) ?? ''
      if (fault.isArmed && fault.throws > 0 && argv[0] === 'mv' && target.startsWith(`${records}/dd/`)) state.isPending = true
    },
    beforeSessionId: () => {
      if (!state.isPending) return
      state.isPending = false
      fault.throws -= 1
      throw new Error('host fault')
    } })
}

// contract: a step that throws after its claim stays claimed, the other messages of its batch are still delivered, and the next prompt applies it once
test('a step that throws after its claim keeps its batch delivered and is applied once at the next prompt', async ($, on) => {
  const fault = { isArmed: false, throws: 1 }
  const { world } = await arrangeThrowAfterAck(on, fault)
  const step = await relaySkip($, world)
  const decision = step.refs[0]!
  world.files.set(`${unitBox}/new/note-1.1.json`, JSON.stringify({ v: 2, id: 'note-1', kind: 'inform', from: `coordinator-${coordinator}`, to: unitAt(3), issue: 3,
    in_reply_to: '', seq: 2, created_at: '2026-01-01T00:00:01.000Z', expects: '', attempt: 1, body: 'Phase B note.', refs: [], author: 'agent', options: [] }))
  fault.isArmed = true
  become(world, 'sid')
  const first = await enterOwnPrompt($, mailNudge)
  expect(first).toContain('Phase B note.')
  expect(first).toContain(`Step ${step.id} did not finish at this point (`)
  expect(first).not.toContain('No mail is waiting')
  expect(countSkips(world)).toBe(0)
  expect(readDone(world, step.id)).toBeUndefined()
  become(world, 'sid')
  const second = await enterOwnPrompt($, mailNudge)
  expect(second).toContain('applied: Skipped Diagnose')
  expect(readDone(world, step.id)?.body).toContain('applied: Skipped Diagnose')
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).not.toContain('Skipped Diagnose')
  expect(countSkips(world)).toBe(1)
  expect(countDones(world, step.id)).toBe(1)
  await expectClaimed($, world, decision, 'sid')
})

// contract: a step claimed with no recorded outcome, as a kill after its effect leaves it, is reported as unknown and never applied again
test('a step claimed with no recorded outcome is reported as unknown and never run again', async ($, on) => {
  const { world } = await arrange(on)
  const step = await relaySkip($, world)
  const decision = step.refs[0]!
  leaveClaimed(world, step, decision, { consumedBy: 'sid', consumedAt: '2026-01-01T00:00:02.000Z', step: step.id, claim: 'killed' })
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  expect(context).toContain('did not finish (it was claimed at 2026-01-01T00:00:02.000Z and no outcome was recorded)')
  expect(context).not.toContain('a throw or a kill')
  expect(context).not.toContain('refused')
  expect(readDone(world, step.id)?.body).toContain('check /flow status before relaying it again')
  expect(countSkips(world)).toBe(0)
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  expect(countDones(world, step.id)).toBe(1)
})

// contract: a step whose outcome was recorded but whose done never left is replayed with that outcome and the same reply id, applied once, never refused
test('a step whose done was lost after its outcome was recorded is replayed with the recorded outcome, once', async ($, on) => {
  const { world } = await arrange(on)
  const step = await relaySkip($, world)
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  const done = readDone(world, step.id)!
  world.files.delete(`${coordinatorBox}/new/${done.id}.1.json`)
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  expect(context).toContain(`applied earlier (done ${done.id}): applied: Skipped Diagnose`)
  expect(context).not.toContain('refused')
  expect(readDone(world, step.id)).toMatchObject({ id: done.id, author: 'mod' })
  expect(readDone(world, step.id)?.body).toContain('check the coordinator\'s mailbox or /flow status')
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).not.toContain('Skipped Diagnose')
  expect(countSkips(world)).toBe(1)
  expect(countDones(world, step.id)).toBe(1)
})

// contract: two injection points that meet the same claimed step at once apply it exactly once and send one done
test('two injection points meeting one claimed step apply it once', async ($, on) => {
  const { world } = await arrange(on)
  const step = await relaySkip($, world)
  const decision = step.refs[0]!
  leaveClaimed(world, step, decision, {})
  become(world, 'sid')
  await Promise.all([enterOwnPrompt($, mailNudge), enterOwnPrompt($, mailNudge)])
  expect(countSkips(world)).toBe(1)
  expect(countDones(world, step.id)).toBe(1)
  expect(readDone(world, step.id)?.body).toContain('applied: Skipped Diagnose')
})

// contract: a step that throws on every try is closed after three tries with a done saying it did not finish and may have done part of the step; its decision is never recorded not applied
test('a step that keeps throwing is closed after three tries, never applied', async ($, on) => {
  const fault = { isArmed: false, throws: 3 }
  const { world } = await arrangeThrowAfterAck(on, fault)
  const step = await relaySkip($, world)
  fault.isArmed = true
  become(world, 'sid')
  for (const attempt of [1, 2, 3]) expect(`${attempt}: ${await enterOwnPrompt($, mailNudge)}`).toContain(`Step ${step.id} did not finish at this point (`)
  become(world, 'sid')
  const closed = await enterOwnPrompt($, mailNudge)
  expect(closed).toContain('did not finish after 3 tries: it may have done part of the step')
  expect(closed).not.toContain('nothing changed')
  expect(readDone(world, step.id)?.body).toContain('it may have done part of the step')
  expect(countSkips(world)).toBe(0)
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).not.toContain(step.id)
  deliverStep(world, `/flow skip diagnose ${reason}`, [step.refs[0]!])
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).toContain(`refused: ${step.refs[0]!} is already recorded unknown`)
})

// contract: a step from another sender than the live coordinator that keeps throwing is closed at the cap without settling its decision, which a later step of the live coordinator still applies
test('a capped step from another sender leaves its decision pending', async ($, on) => {
  const fault = { isArmed: false, throws: 3 }
  const { world } = await arrangeThrowAfterAck(on, fault)
  const decision = await recordSkipDecision($, world)
  const forged = deliverStep(world, `/flow skip diagnose ${reason}`, [decision], 'coordinator-other')
  fault.isArmed = true
  become(world, 'sid')
  for (const attempt of [1, 2, 3]) expect(`${attempt}: ${await enterOwnPrompt($, mailNudge)}`).toContain(`Step ${forged} did not finish at this point (`)
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  fault.isArmed = false
  deliverStep(world, `/flow skip diagnose ${reason}`, [decision])
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).toContain('applied: Skipped Diagnose')
})

// contract: a mail read that throws tells the agent whether mail waits is unknown and how to check, never that no mail is waiting
test('a mail read that throws says unknown and how to check, never that no mail waits', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrange(on, 'fix', { beforeSessionId: () => { if (fault.isArmed) throw new Error('host fault') } })
  fault.isArmed = true
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  fault.isArmed = false
  expect(context).toContain('could not read this session\'s mail (')
  expect(context).toContain('git rev-parse --git-common-dir')
  expect(context).not.toContain('No mail is waiting')
})

// contract: a step whose decision record cannot be written blocks one Stop with its note, and the next Stop, failing again with another temp path in its error, is not blocked by it again
test('a step that throws at two Stops in a row blocks only the first with its note', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrange(on, 'fix', { failRun: argv => fault.isArmed && argv[0] === 'mv' && (argv.at(-1) ?? '').startsWith(`${records}/dd/`)
    ? { exitCode: 1, stderr: `mv: cannot move '${argv.at(-2) ?? ''}': No space left on device` } : undefined })
  const step = await relaySkip($, world)
  become(world, 'sid')
  fault.isArmed = true
  const first = await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never) as { block?: string }
  expect(first.block ?? '').toContain(`Step ${step.id} did not finish at this point (mv: cannot move '`)
  const second = await $.classic.Stop({ stop_hook_active: true, background_tasks: [] } as never) as { block?: string }
  fault.isArmed = false
  expect(second.block ?? '').not.toContain(`Step ${step.id}`)
  expect(countSkips(world)).toBe(0)
  expect(readDone(world, step.id)).toBeUndefined()
})

// contract: a unit mailbox directory that cannot be listed leaves its claimed steps unknown, and the prompt says so and how to check, never that no mail waits
test('a claimed step whose mailbox cannot be listed is reported as unknown, never as no mail', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrange(on, 'fix', { listFails: directory => fault.isArmed && directory === `${unitBox}/cur` })
  const step = await relaySkip($, world)
  const decision = step.refs[0]!
  leaveClaimed(world, step, decision, {})
  fault.isArmed = true
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  fault.isArmed = false
  expect(context).toContain('could not read this session\'s mail (')
  expect(context).not.toContain('No mail is waiting')
  expect(countSkips(world)).toBe(0)
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).toContain('applied: Skipped Diagnose')
  expect(countSkips(world)).toBe(1)
})

// contract: a step whose decision another session claimed, as a respawned unit finds a retired unit's step, is reported as unknown with how to check, never refused or run
test('a step claimed by another session is reported as unknown, never refused or run', async ($, on) => {
  const { world } = await arrange(on)
  const step = await relaySkip($, world)
  const decision = step.refs[0]!
  leaveClaimed(world, step, decision, { consumedBy: 'old-unit', consumedAt: '2026-01-01T00:00:02.000Z', step: step.id, claim: 'old' })
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  expect(context).toContain('did not finish here: its decision was claimed by old-unit for step ')
  expect(context).toContain('so whether the step ran is unknown; check /flow status')
  expect(context).not.toContain('refused')
  expect(countSkips(world)).toBe(0)
})

// contract: a recovery whose decision record cannot be read reports the step's effect as unknown with the record's path, never as a refusal of a decision that was not recorded
test('a recovery whose decision record cannot be read says unknown with its path, never refused', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrange(on, 'fix', { failRead: path => fault.isArmed && path.startsWith(`${records}/dd/`) })
  const step = await relaySkip($, world)
  const decision = step.refs[0]!
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  const done = readDone(world, step.id)!
  world.files.delete(`${coordinatorBox}/new/${done.id}.1.json`)
  fault.isArmed = true
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  fault.isArmed = false
  expect(context).toContain(`did not finish: its decision record ${records}/dd/${/\d+$/.exec(decision)![0]}.json could not be read (`)
  expect(context).toContain('so whether the step ran is unknown')
  expect(context).not.toContain('refused')
  expect(countSkips(world)).toBe(1)
})

// contract: a claim whose read-back fails leaves the step not run and says the decision's state is unknown, never that another try claimed it
test('a claim whose read-back fails runs nothing and says the decision state is unknown', async ($, on) => {
  const fault = { isArmed: false, isPending: false }
  const { world } = await arrange(on, 'fix', {
    beforeRun: argv => { if (fault.isArmed && argv[0] === 'mv' && (argv.at(-1) ?? '').startsWith(`${records}/dd/`) && (world.files.get(argv.at(-2) ?? '') ?? '').includes('"claim"')) fault.isPending = true },
    failRead: path => fault.isPending && path.startsWith(`${records}/dd/`) })
  const step = await relaySkip($, world)
  fault.isArmed = true
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  Object.assign(fault, { isArmed: false, isPending: false })
  expect(context).toContain('did not finish: the claim was written but its decision record ')
  expect(context).toContain('so the step did not run and whether its decision stays claimed is unknown')
  expect(context).not.toContain('claimed by another try')
  expect(readDone(world, step.id)?.body).toContain('the step did not run')
  expect(countSkips(world)).toBe(0)
})

// contract: a message whose move to cur/ fails while it is still unread says it is still unread, never taken for no mail, and the next prompt takes it
test('a message that could not be taken is named with its file, never as no mail', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrange(on, 'fix', { beforeRun: argv => {
    if (fault.isArmed && argv[0] === 'mv' && (argv.at(-2) ?? '').startsWith(`${unitBox}/new/`)) throw new Error('permission denied')
  } })
  const step = await relaySkip($, world)
  fault.isArmed = true
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  fault.isArmed = false
  expect(context).toContain(`the acknowledgement of ${step.id} did not finish (`)
  expect(context).toContain('it is still unread; the next prompt, Stop or denied call takes it again')
  expect(context).not.toContain('No mail is waiting')
  expect(countSkips(world)).toBe(0)
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).toContain('applied: Skipped Diagnose')
  expect(countSkips(world)).toBe(1)
})

for (const [tool, kind, choice] of [
  ['approve_unit', 'fix', `${approveChoice}\n\nAmendments:\n${amendment}`],
  ['skip_unit', 'fix', skipChoice],
  ['follow_up_unit', 'none', '/flow follow-up #3'],
] as const) {
  // contract: a relayed step shows the agent its decision's Choice verbatim in one section after the step's entry, and the done says it was shown without carrying the Choice
  test(`${tool} shows the unit its decision's Choice after the step's entry`, async ($, on) => {
    const { world } = await arrange(on, kind)
    become(world, coordinator)
    expect((await callModTool($, tool, relayArgs(tool))).isError).toBe(false)
    const step = readBox(world, unitBox, 'new').find(mail => mail.kind === 'step')!
    const decision = step.refs[0]!
    become(world, 'sid')
    const context = await enterOwnPrompt($, mailNudge)
    expect(context).toContain('applied: ')
    expect(context).toContain(termsSection(decision, choice))
    expect(countSections(context)).toBe(1)
    expect(context.indexOf('--- step about #3')).toBeLessThan(context.indexOf(beginMarker))
    const done = readDone(world, step.id)?.body ?? ''
    expect(done.endsWith(`; ${shownLine}.`)).toBe(true)
    expect(done).not.toContain(amendment)
  })
}

// contract: a step a Stop delivers shows its Choice in that Stop's block, and the next Stop is not blocked by it again
test('a step delivered at a Stop shows its Choice there, and the next Stop does not repeat it', async ($, on) => {
  const { world } = await arrange(on)
  const step = await relaySkip($, world)
  const decision = step.refs[0]!
  const first = await stopTurn($, world, false)
  expect(first).toContain('applied: Skipped Diagnose')
  expect(first).toContain(termsSection(decision, skipChoice))
  expect(countSections(first)).toBe(1)
  expect(readDone(world, step.id)?.body.endsWith(`; ${shownLine}.`)).toBe(true)
  expect(await stopTurn($, world, true)).not.toContain(beginMarker)
})

// contract: a step whose run throws after its claim still shows its decision's Choice, since the step may have done part of its work
test('a step whose run throws still shows its decision\'s Choice', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrange(on, 'fix', { missSessionWrite: () => fault.isArmed && world.chat.id === 'sid' })
  const step = await relaySkip($, world)
  const decision = step.refs[0]!
  fault.isArmed = true
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  fault.isArmed = false
  expect(context).toContain('did not finish (')
  expect(context).toContain(termsSection(decision, skipChoice))
  expect(countSections(context)).toBe(1)
  expect(readDone(world, step.id)?.body.endsWith(`; ${shownLine}.`)).toBe(true)
})

// contract: a claim whose read-back cannot be read applies nothing and shows no Choice, and the done says the step did not run
test('a claim whose read-back cannot be read applies nothing and shows no Choice', async ($, on) => {
  const fault = { isArmed: false, isPending: false }
  const { world } = await arrange(on, 'fix', {
    beforeRun: argv => { if (fault.isArmed && argv[0] === 'mv' && (argv.at(-1) ?? '').startsWith(`${records}/dd/`) && (world.files.get(argv.at(-2) ?? '') ?? '').includes('"claim"')) fault.isPending = true },
    failRead: path => fault.isPending && path.startsWith(`${records}/dd/`) })
  const step = await relaySkip($, world)
  fault.isArmed = true
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  Object.assign(fault, { isArmed: false, isPending: false })
  expect(context).not.toContain(beginMarker)
  expect(readDone(world, step.id)?.body.endsWith(notShownEnd('the step did not run'))).toBe(true)
  expect(countSkips(world)).toBe(0)
})

// contract: a step whose decision record cannot be read at its first count is closed without claiming a check that never ran, and shows no Choice
test('a step whose decision record cannot be read never says its decision was checked', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrange(on, 'fix', { failRead: path => fault.isArmed && path.startsWith(`${records}/dd/`) })
  const step = await relaySkip($, world)
  const decision = step.refs[0]!
  fault.isArmed = true
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  fault.isArmed = false
  expect(context).not.toContain('checked its delegated decision')
  expect(context).toContain(`could not read the decision record of ${decision}`)
  expect(context).not.toContain(beginMarker)
  expect(readDone(world, step.id)?.body.endsWith(notShownEnd('its decision record could not be read'))).toBe(true)
  expect(countSkips(world)).toBe(0)
})

/**
 * Applies a relayed skip, then loses its done, as a process killed before the done left would.
 * @param $ - The engine.
 * @param world - The world.
 * @param apply - The unit's injection point that applies it: the engine's prompt, or the harness's for a test that restarts the module.
 * @returns The decision's URL and the step message.
 */
async function applyThenLoseDone($: Engine, world: World, apply = (): Promise<string> => { become(world, 'sid'); return enterOwnPrompt($, mailNudge) }): Promise<{ decision: string; step: Mail }> {
  const step = await relaySkip($, world)
  const decision = step.refs[0]!
  await apply()
  world.files.delete(`${coordinatorBox}/new/${readDone(world, step.id)!.id}.1.json`)
  return { decision, step }
}

// contract: a step replayed by a new process shows its decision's Choice read again from the comment, applies nothing again and sends one done
test('a replayed step shows its decision\'s Choice read again, once', async ($, on) => {
  const { world } = await arrange(on)
  const { decision, step } = await applyThenLoseDone($, world, () => inject(world))
  await restart(world, 'process')
  const context = await inject(world)
  expect(context).toContain('applied earlier (done ')
  expect(context).toContain(termsSection(decision, skipChoice))
  expect(countSections(context)).toBe(1)
  expect(readDone(world, step.id)?.body.endsWith(`; ${shownLine}.`)).toBe(true)
  expect(countSkips(world)).toBe(1)
  expect(countDones(world, step.id)).toBe(1)
})

// contract: a replay whose decision comment cannot be read again shows no Choice and tells the agent to read it before acting, and the done names the read failure
test('a replay whose decision comment cannot be read again shows no Choice', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrange(on, 'fix', { failRun: argv => fault.isArmed && argv.includes('repos/{owner}/{repo}/issues/3/comments')
    ? { exitCode: 1, stderr: 'HTTP 502' } : undefined })
  const { decision, step } = await applyThenLoseDone($, world)
  fault.isArmed = true
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  fault.isArmed = false
  expect(context).toContain('Its decision\'s Choice could not be read again (')
  expect(context).toContain(`read the Choice of ${decision} before you act on this step`)
  expect(context).not.toContain(beginMarker)
  const done = readDone(world, step.id)?.body ?? ''
  expect(done).toMatch(/; its decision's Choice is not shown \(the decision comment could not be read again: [^\n]*HTTP 502[^\n]*\)\.$/)
})

// contract: a replay whose decision body no longer matches the hash recorded when the step was checked shows no Choice and tells the agent to ask the coordinator
test('a replay whose decision body changed shows no Choice', async ($, on) => {
  const { world, github } = await arrange(on)
  const { decision, step } = await applyThenLoseDone($, world)
  github.comments.find(comment => comment.url === decision)!.body += '\nChanged.'
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  expect(context).toContain('The decision body differs from the hash recorded when the step was checked')
  expect(context).toContain('ask the coordinator with send, kind question, before you act on this step')
  expect(context).not.toContain('edited')
  expect(context).not.toContain(beginMarker)
  expect(readDone(world, step.id)?.body.endsWith(notShownEnd('the decision body differs from its recorded hash'))).toBe(true)
})

// contract: a step another session claimed says what was found, never that this session checked its decision, and shows the Choice read again
test('a step another session claimed shows its Choice and never says it was checked here', async ($, on) => {
  const { world } = await arrange(on)
  const step = await relaySkip($, world)
  const decision = step.refs[0]!
  leaveClaimed(world, step, decision, { consumedBy: 'old-unit', consumedAt: '2026-01-01T00:00:02.000Z', step: step.id, claim: 'old' })
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  expect(context).not.toContain('checked its delegated decision')
  expect(context).toContain(`found ${decision} claimed by another session`)
  expect(context).toContain(termsSection(decision, skipChoice))
  expect(readDone(world, step.id)?.body.endsWith(`; ${shownLine}.`)).toBe(true)
  expect(countSkips(world)).toBe(0)
  await expectClaimed($, world, decision, 'old-unit')
})
