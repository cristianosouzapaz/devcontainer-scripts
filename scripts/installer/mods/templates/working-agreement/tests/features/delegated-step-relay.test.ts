import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { replyStepDone } from '../../hooks/core/owed-done'
import { readOwedMailStrictly } from '../../hooks/core/mailbox'
import { retryOwnMail } from '../../hooks/core/mail-retry'
import { replyDeadlineMs, tickMs } from '../../hooks/core/timing'
import { bodyLimit } from '../../hooks/domain/mail'
import type { Envelope } from '../../hooks/domain/mail'
import { coordinator, unitBox, coordinatorBox, diagnosis, reason, approveArgs, arrange, readDone, reviewNotApplied, expectClaimed, relaySkip, countSkips, countDones, beginMarker, restart, inject, corrupt,
  failCommonDir } from '../support/delegated-step'
import type { Arranged } from '../support/delegated-step'
import { callModTool, enterOwnPrompt, runFlowCommand } from '../support/helpers'
import { composedBody } from '../support/issue-github'
import { test } from '../support/kit'
import { become, mailBox, mailNudge, readBox, startNewLifetime, unitAt } from '../support/mail'
import type { Mail } from '../support/mail'
import { common, createTestPort, createWorld, records } from '../support/world'

/**
 * Builds a step message from the coordinator to the unit of issue 3, as it reached the unit.
 * @param id - The message's id.
 * @returns The envelope.
 */
const buildStep = (id: string): Envelope => ({ v: 2, id, kind: 'step', from: `coordinator-${coordinator}`, to: unitAt(3), issue: 3, in_reply_to: '', seq: 1,
  created_at: '2026-01-01T00:00:00.000Z', expects: '', attempt: 1, body: '/flow skip diagnose x', refs: [], author: 'agent', options: [] })

// contract: skip_unit sends the unit a step message carrying the command and the decision, and the unit's mod applies the skip itself, replies done with the outcome, and marks the decision used
test('skip_unit relays a checked skip that the unit\'s mod applies, replies done to and marks used', async ($, on) => {
  const { world } = await arrange(on)
  const step = await relaySkip($, world)
  const decision = step.refs[0]!
  expect(step.body).toBe(`/flow skip diagnose ${reason}`)
  expect(step.refs).toEqual([decision])
  expect(world.herdrCalls).toEqual([])
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  expect(context).toContain('applied: Skipped Diagnose')
  expect(readDone(world, step.id)).toMatchObject({ author: 'mod', from: unitAt(3) })
  expect(readDone(world, step.id)?.body).toContain('applied')
  await expectClaimed($, world, decision, 'sid')
})

/**
 * Builds a unit world whose host throws on the next link into the coordinator's mailbox once the fault is armed.
 * @param on - The test's hook registration.
 * @param fault - Whether the next link throws; it disarms itself once it has.
 * @returns The world, in the unit's session, and the fake GitHub.
 */
const arrangeFailingDone = (on: Parameters<typeof createWorld>[0], fault: { isArmed: boolean }): Promise<Arranged> => arrange(on, 'fix', { beforeRun: argv => {
  if (!fault.isArmed || argv[0] !== 'ln' || !(argv.at(-1) ?? '').startsWith(`${coordinatorBox}/new/`)) return
  fault.isArmed = false
  throw new Error('disk full')
} })

// contract: a step's done the mod fails to send is owed on disk and the reply says so with the error; the mod sends it with its own outcome at the next prompt and clears it, and the agent still cannot close the step
test('a step whose done the mod fails to send is owed, and the mod sends it at the next prompt', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrangeFailingDone(on, fault)
  const step = await relaySkip($, world)
  fault.isArmed = true
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  expect(context).toContain('applied: Skipped Diagnose')
  expect(context).not.toContain('already replied done')
  expect(context).toMatch(/the done was not sent \([^)]+\); this session's mod resends it at its next prompt; nothing to do/)
  expect(readDone(world, step.id)).toBeUndefined()
  expect(world.files.has(`${records}/owed/${step.id}.json`)).toBe(true)
  const refused = await callModTool($, 'send', { kind: 'done', in_reply_to: step.id, body: 'Skipped Diagnose.' })
  expect(refused.isError).toBe(true)
  expect(refused.text).toContain('closed by this session\'s mod')
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  expect(readDone(world, step.id)).toMatchObject({ author: 'mod', from: unitAt(3) })
  expect(readDone(world, step.id)?.body).toContain('applied: Skipped Diagnose')
  expect(world.files.has(`${records}/owed/${step.id}.json`)).toBe(false)
})

// contract: a done the mod can neither send nor keep tells the agent to tell the user the outcome, and the still-claimed step's done is replayed at the next prompt with the same reply id
test('a step whose done can be neither sent nor kept tells the agent to tell the user, and its done is replayed at the next prompt', async ($, on) => {
  const fault = { isArmed: false, isOwedFailing: false }
  const { world } = await arrange(on, 'fix', { beforeRun: argv => {
    const target = argv.at(-1) ?? ''
    if (fault.isArmed && argv[0] === 'ln' && target.startsWith(`${coordinatorBox}/new/`)) {
      fault.isArmed = false
      throw new Error('disk full')
    }
    if (fault.isOwedFailing && argv[0] === 'mv' && target.startsWith(`${records}/owed/`)) throw new Error('disk full')
  } })
  const step = await relaySkip($, world)
  Object.assign(fault, { isArmed: true, isOwedFailing: true })
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  expect(context).toContain('the step stays claimed, so this session\'s mod tries its done again at the next prompt')
  expect(context).not.toContain('resends it')
  expect(world.files.has(`${records}/owed/${step.id}.json`)).toBe(false)
  expect(context).toContain(`Stop and tell the user: the coordinator was not told step ${step.id}'s outcome`)
  expect(context).not.toContain('kind blocked')
  fault.isOwedFailing = false
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).toContain('applied earlier (done ')
  expect(readDone(world, step.id)?.body).toContain('applied: Skipped Diagnose')
  expect(countSkips(world)).toBe(1)
  expect(countDones(world, step.id)).toBe(1)
})

// contract: outside a repository a done can be neither sent nor kept, and the reply tells the agent to tell the user, never to send mail
test('a done outside a repository tells the agent to tell the user, never to send mail', async (_$, on) => {
  const world = createWorld(on, { branch: 'fix/3-bug' }, { isOutsideRepo: true })
  const text = await replyStepDone(createTestPort(world), buildStep('step-1'), 'Step step-1 (/flow skip diagnose x) applied: Skipped Diagnose.')
  expect(text).toContain('will not retry it')
  expect(text).toContain('Stop and tell the user: the coordinator was not told step step-1\'s outcome')
  expect(text).not.toContain('blocked')
})

// contract: regression: a done neither sent nor kept with an unreadable git common directory was taken as outside a repository and never retried
test('a done that cannot be sent with an unreadable common directory says it was not kept, naming the read, and leaves the step claimed', async (_$, on) => {
  const fault = { isArmed: false }
  const { world } = await arrange(on, 'fix', { failRun: failCommonDir(fault) })
  fault.isArmed = true
  const text = await replyStepDone(createTestPort(world), buildStep('step-1'), 'Step step-1 (/flow skip diagnose x) applied: Skipped Diagnose.')
  expect(text).toContain(`the git common directory is unreadable: ${corrupt}`)
  expect(text).toContain('so the done was not kept')
  expect(text).toContain('the step stays claimed')
  expect(text).not.toContain('will not retry it')
  expect(world.files.has(`${records}/owed/step-1.json`)).toBe(false)
})

// contract: a done whose outcome is longer than a message carries is cut to fit and sent, never left unsendable
test('a done with an outcome longer than a message carries is cut to fit and sent', async (_$, on) => {
  const { world } = await arrange(on)
  const text = await replyStepDone(createTestPort(world), buildStep('step-long'), `Step step-long (/flow skip diagnose ${'x'.repeat(bodyLimit)}) applied.`)
  expect(text).toContain('already replied done')
  expect(readDone(world, 'step-long')?.body.length).toBeLessThanOrEqual(bodyLimit)
})

// contract: a long skip reason is cut with a named marker in the done, and the mod's own warning after it always survives
test('a long skip reason is cut in the done, keeping the warning that its outcome was not recorded', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrange(on, 'fix', { beforeRun: argv => {
    if (fault.isArmed && argv[0] === 'mv' && (argv.at(-1) ?? '').startsWith(`${records}/dd/`) && (world.files.get(argv.at(-2) ?? '') ?? '').includes('"outcome"')) throw new Error('disk full')
  } })
  const long = 'r'.repeat(7800)
  const step = await relaySkip($, world, long)
  fault.isArmed = true
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  const body = readDone(world, step.id)?.body ?? ''
  expect(body).toMatch(/… \[cut: \d+ more characters\]/)
  expect(body).toContain('its outcome was not recorded')
})

// contract: a step whose run throws still gets its done, saying it did not finish and what to check
test('a step whose run throws still sends its done, saying it did not finish', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrange(on, 'fix', { missSessionWrite: () => fault.isArmed && world.chat.id === 'sid' })
  const step = await relaySkip($, world)
  fault.isArmed = true
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  fault.isArmed = false
  expect(context).toContain('did not finish (')
  expect(readDone(world, step.id)?.body).toContain('did not finish (')
  expect((await reviewNotApplied($, world, step.refs[0]!)).text).toContain('is not recorded not applied')
})

// contract: a step applied whose outcome cannot be recorded still sends its done, naming the unrecorded outcome
test('a step whose outcome cannot be recorded still sends its done, naming it', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrange(on, 'fix', { beforeRun: argv => {
    if (fault.isArmed && argv[0] === 'mv' && (argv.at(-1) ?? '').startsWith(`${records}/dd/`) && (world.files.get(argv.at(-2) ?? '') ?? '').includes('"outcome"')) throw new Error('disk full')
  } })
  const step = await relaySkip($, world)
  fault.isArmed = true
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  expect(context).toContain('applied: Skipped Diagnose')
  expect(context).toContain('; its outcome was not recorded (')
  expect(readDone(world, step.id)?.body).toContain('its outcome was not recorded')
})

// contract: a done that keeps failing is named to the agent at the prompt and on /flow status after three failed resends, with what to check
test('a done that keeps failing is named at the prompt and on /flow status after three resends', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrangeFailingDone(on, fault)
  const step = await relaySkip($, world)
  const failedRing = async (): Promise<string> => {
    fault.isArmed = true
    become(world, 'sid')
    return enterOwnPrompt($, mailNudge)
  }
  await failedRing()
  const rings = [await failedRing(), await failedRing(), await failedRing()]
  expect(rings[1]).not.toContain('The mod still owes a done')
  expect(rings[2]).toContain(`The mod still owes a done: step ${step.id}'s done not sent after 3 resends`)
  expect(rings[2]).toContain('Stop and tell the user')
  expect(await failedRing()).not.toContain('The mod still owes a done')
  become(world, 'sid')
  expect((await runFlowCommand($, 'status')).text).toContain(`step ${step.id}'s done not sent after 4 resends`)
})

// contract: a done that keeps failing never enters a Stop's block: with its done still failing, neither the turn's first Stop nor the one continuing from it blocks
test('a done that keeps failing never holds the turn at its Stop', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrangeFailingDone(on, fault)
  await relaySkip($, world)
  const failedRing = async (): Promise<string> => {
    fault.isArmed = true
    become(world, 'sid')
    return enterOwnPrompt($, mailNudge)
  }
  await failedRing()
  await failedRing()
  await failedRing()
  expect(await failedRing()).toContain('The mod still owes a done')
  // why: the done keeps failing through both Stops, as a stuck one does.
  fault.isArmed = true
  const first = await stop($, false)
  fault.isArmed = true
  const second = await stop($, true)
  fault.isArmed = false
  expect({ first, second }).toEqual({ first: '', second: '' })
})

// contract: a resend whose failure cannot be counted names the owed outcome and the error to the agent at once
test('a resend whose failure cannot be counted is named to the agent at once', async ($, on) => {
  const fault = { isArmed: false, isOwedFailing: false }
  const { world } = await arrange(on, 'fix', { beforeRun: argv => {
    const target = argv.at(-1) ?? ''
    if (fault.isArmed && argv[0] === 'ln' && target.startsWith(`${coordinatorBox}/new/`)) {
      fault.isArmed = false
      throw new Error('disk full')
    }
    if (fault.isOwedFailing && argv[0] === 'mv' && target.startsWith(`${records}/owed/`)) throw new Error('disk full')
  } })
  const step = await relaySkip($, world)
  fault.isArmed = true
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  Object.assign(fault, { isArmed: true, isOwedFailing: true })
  become(world, 'sid')
  const first = await enterOwnPrompt($, mailNudge)
  expect(first).toContain(`The mod could not count a failed resend of step ${step.id}'s done (`)
  expect(first).toContain(`it keeps resending the done at each prompt and tick. Check ${records}/owed/${step.id}.json.`)
  expect(first).not.toContain('/flow status')
  expect(first).not.toContain('Stop and tell the user')
  expect(world.files.has(`${records}/owed/${step.id}.json`)).toBe(true)
  fault.isArmed = true
  become(world, 'sid')
  const second = await enterOwnPrompt($, mailNudge)
  expect(second).toContain('That write failed at 2 prompts in a row. Stop and tell the user')
  expect(second).toContain('applied: Skipped Diagnose')
})

/**
 * Builds a unit world whose done to the coordinator fails once per arming, and whose owed-record writes and reads fail while told to.
 * @param on - The test's hook registration.
 * @param fault - What fails: the next done, the owed writes, the owed reads.
 * @returns The world, in the unit's session, and the fake GitHub.
 */
const arrangeOwedFaults = (on: Parameters<typeof createWorld>[0], fault: { isArmed: boolean; isOwedFailing: boolean; isReadFailing: boolean }): Promise<Arranged> =>
  arrange(on, 'fix', {
    beforeRun: argv => {
      const target = argv.at(-1) ?? ''
      if (fault.isArmed && argv[0] === 'ln' && target.startsWith(`${coordinatorBox}/new/`)) {
        fault.isArmed = false
        throw new Error('disk full')
      }
      if (fault.isOwedFailing && argv[0] === 'mv' && target.startsWith(`${records}/owed/`)) throw new Error('disk full')
    },
    failRead: path => fault.isReadFailing && path.startsWith(`${records}/owed/`),
  })

// contract: the user is told only when the count write failed at prompts in a row; a prompt that finds the record unreadable ends the streak
test('a prompt that finds the owed record unreadable ends the streak of failed count writes', async ($, on) => {
  const fault = { isArmed: false, isOwedFailing: false, isReadFailing: false }
  const { world } = await arrangeOwedFaults(on, fault)
  await relaySkip($, world)
  fault.isArmed = true
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  Object.assign(fault, { isArmed: true, isOwedFailing: true })
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).toContain('The mod could not count a failed resend')
  Object.assign(fault, { isOwedFailing: false, isReadFailing: true })
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).toContain('cannot be read (')
  Object.assign(fault, { isArmed: true, isOwedFailing: true, isReadFailing: false })
  become(world, 'sid')
  const third = await enterOwnPrompt($, mailNudge)
  expect(third).toContain('The mod could not count a failed resend')
  expect(third).not.toContain('prompts in a row')
})

// contract: a prompt whose count write succeeds ends the streak, so a later failed write starts it again
test('a prompt whose count write succeeds ends the streak of failed count writes', async ($, on) => {
  const fault = { isArmed: false, isOwedFailing: false, isReadFailing: false }
  const { world } = await arrangeOwedFaults(on, fault)
  await relaySkip($, world)
  fault.isArmed = true
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  Object.assign(fault, { isArmed: true, isOwedFailing: true })
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  Object.assign(fault, { isArmed: true, isOwedFailing: false })
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  Object.assign(fault, { isArmed: true, isOwedFailing: true })
  become(world, 'sid')
  const third = await enterOwnPrompt($, mailNudge)
  expect(third).toContain('The mod could not count a failed resend')
  expect(third).not.toContain('prompts in a row')
})

// contract: a resend counts its failure on the record as it is now, so a count written meanwhile by another resend is kept, and a done already named is not named again
test('a failed resend counts on the record as it is now, keeping what another resend wrote meanwhile', async ($, on) => {
  const fault = { isArmed: false, isRacing: false }
  const owedPath = (id: string): string => `${records}/owed/${id}.json`
  const state = { id: '' }
  const { world } = await arrange(on, 'fix', { beforeRun: argv => {
    if (!fault.isArmed || argv[0] !== 'ln' || !(argv.at(-1) ?? '').startsWith(`${coordinatorBox}/new/`)) return
    fault.isArmed = false
    if (fault.isRacing) {
      // why: a tick resending the same done meanwhile has counted its own failures and named it.
      const record = JSON.parse(world.files.get(owedPath(state.id)) ?? '{}') as Record<string, unknown>
      world.files.set(owedPath(state.id), JSON.stringify({ ...record, attempts: 5, isTold: true }))
    }
    throw new Error('disk full')
  } })
  const step = await relaySkip($, world)
  state.id = step.id
  fault.isArmed = true
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  Object.assign(fault, { isArmed: true, isRacing: true })
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  expect(context).not.toContain('The mod still owes a done')
  expect(JSON.parse(world.files.get(owedPath(step.id)) ?? '{}')).toMatchObject({ attempts: 6, isTold: true })
})

// contract: a resent done whose owed record cannot be removed is named as sent at the prompt, and the record is removed at a later resend
test('a resent done whose record cannot be removed is named as sent, and removed later', async ($, on) => {
  const fault = { isArmed: false, isRemoveFailing: false }
  const { world } = await arrange(on, 'fix', {
    beforeRun: argv => {
      if (!fault.isArmed || argv[0] !== 'ln' || !(argv.at(-1) ?? '').startsWith(`${coordinatorBox}/new/`)) return
      fault.isArmed = false
      throw new Error('disk full')
    },
    failRun: argv => fault.isRemoveFailing && argv[0] === 'rm' && argv.some(arg => arg.startsWith(`${records}/owed/`)) ? { exitCode: 1, stderr: 'rm: read-only file system' } : undefined,
  })
  const step = await relaySkip($, world)
  fault.isArmed = true
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  fault.isRemoveFailing = true
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  expect(readDone(world, step.id)?.body).toContain('applied: Skipped Diagnose')
  expect(context).toContain(`Step ${step.id}'s done is now sent, but its owed record ${records}/owed/${step.id}.json could not be removed (rm: read-only file system); the mod tries again at its next prompt or tick. Check ${records}/owed/${step.id}.json.`)
  expect(context).not.toContain('Nothing to do')
  fault.isRemoveFailing = false
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  expect(world.files.has(`${records}/owed/${step.id}.json`)).toBe(false)
})

// contract: an owed record that cannot be read is named at the prompt with its path and listed by /flow status, never dropped silently
test('an owed record that cannot be read is named at the prompt and by /flow status', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrange(on, 'fix', { readFailurePrefix: `${records}/owed/`, beforeRun: argv => {
    if (!fault.isArmed || argv[0] !== 'ln' || !(argv.at(-1) ?? '').startsWith(`${coordinatorBox}/new/`)) return
    fault.isArmed = false
    throw new Error('disk full')
  } })
  const step = await relaySkip($, world)
  fault.isArmed = true
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  expect(context).toContain(`The mod cannot resend a done: owed record ${records}/owed/${step.id}.json cannot be read (`)
  become(world, 'sid')
  expect((await runFlowCommand($, 'status')).text).toContain(`owed record ${records}/owed/${step.id}.json cannot be read (`)
})

// contract: an owed done whose reply is already in the coordinator's mailbox counts as sent: the record is cleared and no second done is written
test('an owed done whose reply is already present counts as sent', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrangeFailingDone(on, fault)
  const step = await relaySkip($, world)
  fault.isArmed = true
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  expect(world.files.has(`${records}/owed/${step.id}.json`)).toBe(true)
  const present = `${coordinatorBox}/cur/${step.id}-re-${unitAt(3)}.1.json`
  world.files.set(present, JSON.stringify({ id: `${step.id}-re-${unitAt(3)}`, kind: 'done', from: unitAt(3), in_reply_to: step.id, body: 'sent before', author: 'mod', refs: [] }))
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  expect(world.files.has(`${records}/owed/${step.id}.json`)).toBe(false)
  expect(readDone(world, step.id)).toBeUndefined()
  expect(world.files.get(present)).toContain('sent before')
})

// contract: approve_unit relays the diagnosis URL and says the approval is sent, not applied, naming unit_read and /flow inbox for a done that never arrives; the unit's mod approves it, pinning the red recorded before the diagnosis
test('approve_unit relays a checked approval of the diagnosis that the unit\'s mod applies', async ($, on) => {
  const { world } = await arrange(on)
  become(world, coordinator)
  const relayed = await callModTool($, 'approve_unit', approveArgs)
  expect(relayed.isError).toBe(false)
  for (const words of ['decision posted, step relayed; the outcome comes in the done', 'sent, not applied', 'send the unit nothing about the step', 'unit_read', '/flow inbox']) {
    expect(relayed.text).toContain(words)
  }
  const step = readBox(world, unitBox, 'new').find(mail => mail.kind === 'step')!
  const decision = step.refs[0]!
  expect(step.body).toBe(`/flow approve ${diagnosis.url} ["./check"]`)
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).toContain(`applied: Diagnosis approved: ${diagnosis.url}`)
  await expectClaimed($, world, decision, 'sid')
  expect((await reviewNotApplied($, world, decision)).text).toContain('is not recorded not applied')
})

// contract: a step approve_unit relays settles the unit's newest open blocked to that coordinator as its reply, with the derived reply id: past the reply deadline the coordinator gets no repeat and no dead letter is written, and a relay called again sends no second reply
test('a relayed step answers the unit\'s open blocked, so no repeat or dead letter follows, and a second relay sends no second reply', async ($, on) => {
  const { world } = await arrange(on)
  become(world, 'sid')
  expect((await callModTool($, 'send', { kind: 'blocked', body: 'Diagnose waits on /flow approve of the diagnosis.' })).isError).toBe(false)
  const blocked = readBox(world, coordinatorBox, 'new').find(mail => mail.kind === 'blocked')!
  become(world, coordinator)
  // why: the coordinator's prompt takes its mail, which acks the blocked and starts its reply deadline.
  await $.classic.UserPromptSubmit({ prompt: 'go on', permission_mode: 'default' } as never)
  const relayed = await callModTool($, 'approve_unit', approveArgs)
  expect({ isError: relayed.isError, isNamed: relayed.text.includes(`It answers #3's open blocked ${blocked.id} ("Diagnose waits on /flow approve of the diagnosis.")`) })
    .toEqual({ isError: false, isNamed: true })
  await callModTool($, 'approve_unit', approveArgs)
  const replies = (): Mail[] => [...readBox(world, unitBox, 'new'), ...readBox(world, unitBox, 'cur')].filter(mail => mail.in_reply_to === blocked.id)
  expect(replies().map(mail => ({ kind: mail.kind, id: mail.id }))).toEqual([{ kind: 'step', id: `${blocked.id}-re-coordinator-${coordinator}` }])
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).toContain(`applied: Diagnosis approved: ${diagnosis.url}`)
  await world.clock.advance(replyDeadlineMs + tickMs)
  await retryOwnMail(createTestPort(world))
  expect({ repeats: readBox(world, coordinatorBox, 'new').filter(mail => mail.id === blocked.id).length, deadLetter: world.files.has(`${records}/deadletters/${blocked.id}.json`) })
    .toEqual({ repeats: 0, deadLetter: false })
})

// contract: a plain approve_unit (no amendments, cost low) posts its own decision, whose mod-written Choice names the step, the diagnosis and the red, marked routine in a sixth ### Review section, and adds no delegated-review label
test('a plain approve_unit posts its own routine decision and adds no label', async ($, on) => {
  const { world, github } = await arrange(on)
  become(world, coordinator)
  const relayed = await callModTool($, 'approve_unit', { number: 3, kind: 'approve', diagnosis: diagnosis.url, red: './check',
    alternatives: '- send it back', reason: 'The red ./check fails for the cause the diagnosis names.', cost: 'low' })
  expect(relayed.isError).toBe(false)
  const posted = github.comments.filter(comment => comment.body.startsWith('## Delegated decision'))
  expect(posted).toHaveLength(1)
  expect(posted[0]!.body).toContain(`/flow approve ${diagnosis.url}`)
  expect(posted[0]!.body).toContain('./check')
  expect(composedBody(posted[0]!.body).trim().endsWith('### Review\nroutine: approve_unit, no amendments, cost low')).toBe(true)
  expect(github.issues.get(3)!.labels).not.toContain('delegated-review')
})

/**
 * Raises the main agent's Stop and reads its block.
 * @param $ - The engine.
 * @param isActive - Whether the stop continues from an earlier block.
 * @returns The block, or an empty string.
 */
const stop = async ($: Engine, isActive: boolean): Promise<string> =>
  (await $.classic.Stop({ stop_hook_active: isActive, background_tasks: [] } as never)).block ?? ''

// group: One unit lifetime per mail address
// contract: within one unit lifetime an assign and a relayed step reach the unit at its epoch address, and the unit's done and the mod's step done reach the coordinator as valid mail that its intake takes, closing what the unit owed for both
test('a unit at its epoch address answers an assign and a relayed step, and both dones reach the coordinator as valid mail', async ($, on) => {
  const { world } = await arrange(on)
  become(world, coordinator)
  expect((await callModTool($, 'unit_prompt', { number: 3, kind: 'assign', text: 'Do part two.' })).isError).toBe(false)
  const assign = readBox(world, unitBox, 'new').find(mail => mail.kind === 'assign')!
  expect(assign.to).toBe(unitAt(3))
  const step = await relaySkip($, world)
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).toContain('applied: Skipped Diagnose')
  expect((await callModTool($, 'send', { kind: 'done', in_reply_to: assign.id, body: 'Part two done.' })).isError).toBe(false)
  expect(readDone(world, assign.id)).toMatchObject({ from: unitAt(3), author: 'agent' })
  expect(readDone(world, step.id)).toMatchObject({ from: unitAt(3), author: 'mod' })
  expect([...world.files.keys()].filter(path => path.startsWith(`${coordinatorBox}/bad/`))).toEqual([])
  become(world, coordinator)
  await enterOwnPrompt($, mailNudge)
  const taken = readBox(world, coordinatorBox, 'cur').filter(mail => mail.kind === 'done').map(mail => mail.in_reply_to).sort()
  expect({ taken, unread: readBox(world, coordinatorBox, 'new'), invalid: [...world.files.keys()].filter(path => path.startsWith(`${coordinatorBox}/bad/`)) })
    .toEqual({ taken: [assign.id, step.id].sort(), unread: [], invalid: [] })
  expect(await readOwedMailStrictly(createTestPort(world), common, unitAt(3))).toEqual([])
  expect(await callModTool($, 'unit_prompt', { number: 3, kind: 'cancel', text: 'Stop.' })).toEqual({ text: expect.stringContaining('#3 owes no assign'), isError: true })
})

// contract: a step relayed to a unit's next lifetime answers no blocked its ended lifetime sent and is delivered to the new address
test('a step relayed after a respawn answers no blocked of the ended lifetime and reaches the new address', async ($, on) => {
  const { world } = await arrange(on)
  become(world, 'sid')
  expect((await callModTool($, 'send', { kind: 'blocked', body: 'Diagnose waits on /flow approve of the diagnosis.' })).isError).toBe(false)
  const address = startNewLifetime(world, 3)
  become(world, coordinator)
  const relayed = await callModTool($, 'approve_unit', approveArgs)
  expect(relayed.isError).toBe(false)
  expect(relayed.text).not.toContain('open blocked')
  expect(readBox(world, unitBox, 'new').filter(mail => mail.kind === 'step').map(mail => ({ to: mail.to, inReplyTo: mail.in_reply_to }))).toEqual([{ to: address, inReplyTo: '' }])
  expect([...world.files.keys()].filter(path => path.startsWith(`${mailBox(3)}/new/`))).toEqual([])
})

// contract: an owed step done of an ended unit lifetime keeps its record with its sender, and the next lifetime's prompts and ticks never send it
test('an owed step done of an ended lifetime is never sent by the next one, and its record stays', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrangeFailingDone(on, fault)
  const step = await relaySkip($, world)
  fault.isArmed = true
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  const owed = `${records}/owed/${step.id}.json`
  const kept = world.files.get(owed)
  expect(JSON.parse(kept ?? '{}')).toMatchObject({ from: unitAt(3) })
  startNewLifetime(world, 3)
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  await world.clock.advance(tickMs * 2)
  await retryOwnMail(createTestPort(world))
  expect(readBox(world, coordinatorBox, 'new').filter(mail => mail.kind === 'done')).toEqual([])
  expect(world.files.get(owed)).toBe(kept)
})

// contract: a pending step outcome of an ended unit lifetime, left by a process that ended, never enters the session of the next lifetime, which reuses the session id
test('a pending step outcome of an ended lifetime is not shown to the next one after a process end', async ($, on) => {
  const { world } = await arrange(on)
  await relaySkip($, world)
  await inject(world)
  startNewLifetime(world, 3)
  await restart(world, 'process')
  const next = await inject(world)
  expect(next).not.toContain('shown again')
  expect(next).not.toContain(beginMarker)
  expect(countSkips(world)).toBe(1)
})
