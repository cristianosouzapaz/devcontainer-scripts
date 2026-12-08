import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { decisionPath, readDecisionState, setDecisionState, updateDecisionRecord } from '../../hooks/core/decision-record'
import { applyStepMail } from '../../hooks/core/delegated-step'
import { checkPendingMarks } from '../../hooks/core/pending-marks'
import { sessionMemory } from '../../hooks/core/session-memory'
import type { DecisionRecord } from '../../hooks/core/decision-record'
import type { Envelope } from '../../hooks/domain/mail'
import { diagnoseRuns, noFlow } from '../support/builders'
import { coordinator, unitBox, coordinatorBox, reason, skipChoice, approveChoice, decisionFields, approveArgs, shownLine, beginMarker, arrange, recordSkipDecision, readDone, reviewNotApplied, deliverStep, relaySkip, countSkips, countDones, termsSection, notShownEnd, countSections, restart, inject, stopTurn, relayArgs, corrupt, failCommonDir } from '../support/delegated-step'
import type { Arranged } from '../support/delegated-step'
import { callModTool, enterOwnPrompt } from '../support/helpers'
import { test } from '../support/kit'
import { become, mailBox, mailNudge, readBox } from '../support/mail'
import type { Mail } from '../support/mail'
import { buildScope, common, createTestPort, createWorld, markSpawned, records, scopeFile } from '../support/world'
import type { World } from '../support/world'

declare function setTimeout(handler: () => void, delayMs: number): unknown

/** A decision record of issue 3 whose comment is 901, as a coordinator wrote it. */
const seededUrl = 'https://github.com/o/r/issues/3#issuecomment-901'
const seededPath = `${records}/dd/901.json`
const seeded: DecisionRecord = { v: 1, url: seededUrl, issue: 3, coordinatorSessionId: coordinator, bodySha256: 'f00', at: new Date(1).toISOString() }
/** The event-loop turns a step whose Choice is shown gets to settle in: it needs a few hundred, so a stuck lock is told apart from a slow step. */
const sentinelTurns = 2000

/**
 * Passes event-loop turns of its own, each a macrotask, waiting on nothing else.
 * @param count - How many turns.
 * @returns Once they passed.
 */
async function passTurns(count: number): Promise<void> {
  if (count <= 0) return
  await new Promise<void>(resolve => { setTimeout(resolve, 0) })
  await passTurns(count - 1)
}

for (const kind of ['reload', 'process'] as const) {
  // contract: a step whose block was lost with its module, by a reload or a new process, is shown again with its Choice once, with no second done or application
  test(`a step whose block was lost with its module is shown again once after a ${kind}`, async ($, on) => {
    const { world } = await arrange(on)
    const step = await relaySkip($, world)
    const decision = step.refs[0]!
    await inject(world)
    await restart(world, kind)
    const again = await inject(world)
    expect(again).toContain('shown again: this session may not have received it')
    expect(again).toContain('applied: Skipped Diagnose')
    expect(again).toContain(termsSection(decision, skipChoice))
    expect(countSections(again)).toBe(1)
    expect(countDones(world, step.id)).toBe(1)
    expect(countSkips(world)).toBe(1)
    expect(await inject(world)).not.toContain(beginMarker)
    await restart(world, kind)
    expect(await inject(world)).not.toContain(beginMarker)
  })
}

for (const failing of [1, 2, 3, 4, 5, 6]) {
  // contract: a pending step outcome left by a process that ended is shown again exactly once by the next process, whichever single listing of the spawn records, its own addresses' read included, fails at its first injection point
  test(`a pending outcome is shown again exactly once after a process end, with spawn listing ${failing} failing once`, async ($, on) => {
    const fault = { isArmed: false, count: 0 }
    const { world } = await arrange(on, 'fix', { listFails: directory => {
      if (!fault.isArmed || directory !== `${records}/spawn`) return false
      fault.count += 1
      return fault.count === failing
    } })
    const step = await relaySkip($, world)
    await inject(world)
    await restart(world, 'process')
    fault.isArmed = true
    const blocks = [await inject(world)]
    fault.isArmed = false
    blocks.push(await inject(world), await inject(world, true))
    expect(blocks.filter(block => block.includes('shown again: this session may not have received it'))).toHaveLength(1)
    expect(countDones(world, step.id)).toBe(1)
    expect(countSkips(world)).toBe(1)
  })
}

// contract: a recovered block lost again with its process before a later injection point is shown again by the process after it
test('a recovered step whose block is lost again is shown again by the next process', async ($, on) => {
  const { world } = await arrange(on)
  const step = await relaySkip($, world)
  const decision = step.refs[0]!
  await inject(world)
  await restart(world, 'process')
  expect(await inject(world)).toContain('shown again')
  await restart(world, 'process')
  const third = await inject(world, true)
  expect(third).toContain('shown again: this session may not have received it')
  expect(third).toContain(termsSection(decision, skipChoice))
  expect(await inject(world, true)).not.toContain(beginMarker)
  await restart(world, 'process')
  expect(await inject(world)).not.toContain(beginMarker)
  expect(countDones(world, step.id)).toBe(1)
  expect(countSkips(world)).toBe(1)
})

// contract: a later injection point of the same module shows a step's outcome no second time
test('a step shown once is not shown again by the same module', async ($, on) => {
  const { world } = await arrange(on)
  await relaySkip($, world)
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).toContain(beginMarker)
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).not.toContain(beginMarker)
  expect(await stopTurn($, world, false)).not.toContain(beginMarker)
})

// contract: a pending mark that cannot be written leaves the done saying the Choice is not shown again after the process ends, naming the record
test('a pending mark that cannot be written is named in the done, never the unconditional shown line', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrange(on, 'fix', { beforeRun: argv => {
    if (fault.isArmed && argv[0] === 'mv' && (argv.at(-1) ?? '').startsWith(`${records}/dd/`) && (world.files.get(argv.at(-2) ?? '') ?? '').includes('"pending"')) throw new Error('disk full')
  } })
  const step = await relaySkip($, world)
  const decision = step.refs[0]!
  fault.isArmed = true
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  fault.isArmed = false
  expect(context).toContain(termsSection(decision, skipChoice))
  const done = readDone(world, step.id)?.body ?? ''
  expect(done).toContain(`${shownLine}, but its pending mark could not be written to ${records}/dd/`)
  expect(done).toContain('it is not shown again')
  expect(done.endsWith(`; ${shownLine}.`)).toBe(false)
})

/**
 * Applies a relayed skip at a prompt of the harness's module, so its outcome is shown with a pending mark that a restart then finds.
 * @param $ - The engine.
 * @param world - The world.
 * @returns The step message.
 */
async function applyShown($: Engine, world: World): Promise<Mail> {
  const step = await relaySkip($, world)
  await inject(world)
  return step
}

/**
 * Runs two prompts, then two Stops, under a persistent failure, and tells what each injection point showed of a note.
 * @param inject - Runs one injection point, blocking or not, and returns its block.
 * @param note - Words of the note.
 * @returns Whether each of the two prompts, then each of the two Stops, holds the note.
 */
async function injectFour(inject: (isOnce: boolean) => Promise<string>, note: string): Promise<boolean[]> {
  return [await inject(false), await inject(false), await inject(true), await inject(true)].map(text => text.includes(note))
}

// contract: a pending mark that cannot be cleared is named once while the failure lasts, at prompts and Stops alike, and cleared once it can be
test('a pending mark that cannot be cleared is named once, then cleared', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrange(on, 'fix', { beforeRun: argv => {
    if (fault.isArmed && argv[0] === 'mv' && (argv.at(-1) ?? '').startsWith(`${records}/dd/`)) throw new Error('disk full')
  } })
  const step = await applyShown($, world)
  fault.isArmed = true
  expect(await injectFour(isOnce => inject(world, isOnce), `could not clear the pending mark of step ${step.id}`)).toEqual([true, false, false, false])
  fault.isArmed = false
  expect(await inject(world)).not.toContain('could not clear')
  await restart(world, 'process')
  expect(await inject(world)).not.toContain(beginMarker)
})

// contract: a decision-record bucket that cannot be listed in a new process is named as unknown once while it lasts, and the outcome is shown again once it can be listed
test('a pending scan whose listing fails says unknown once, and recovers once it lists', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrange(on, 'fix', { listFails: directory => fault.isArmed && directory === `${records}/dd` })
  await applyShown($, world)
  await restart(world, 'process')
  fault.isArmed = true
  expect(await injectFour(isOnce => inject(world, isOnce), `could not list the decision records in ${records}/dd`)).toEqual([true, false, false, false])
  fault.isArmed = false
  const recovered = await inject(world)
  expect(recovered).toContain('shown again: this session may not have received it')
  expect(countSections(recovered)).toBe(1)
})

// contract: a decision record the scan cannot read is named with its path once while it lasts, never taken for no pending mark, and is read again until it can be
test('a pending scan that cannot read a record names it once, and recovers once it reads', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrange(on, 'fix', { failRead: path => fault.isArmed && path.startsWith(`${records}/dd/`) })
  await applyShown($, world)
  await restart(world, 'process')
  fault.isArmed = true
  expect(await injectFour(isOnce => inject(world, isOnce), `could not read the decision record ${records}/dd/`)).toEqual([true, false, false, false])
  fault.isArmed = false
  expect(await inject(world)).toContain('shown again: this session may not have received it')
})

// contract: approve_unit refuses amendments that would make its Choice over the 4000 characters a step carries whole, and posts and sends nothing
test('approve_unit refuses a Choice over 4000 characters and posts nothing', async ($, on) => {
  const { world, github } = await arrange(on)
  const head = `${approveChoice}\n\nAmendments:\n`
  become(world, coordinator)
  const result = await callModTool($, 'approve_unit', { ...approveArgs, amendments: 'x'.repeat(4001 - head.length) })
  expect(result.isError).toBe(true)
  expect(result.text).toContain('the decision\'s Choice would be 4001 characters, over the 4000 a step carries to the unit whole')
  expect(github.comments.filter(comment => comment.body.startsWith('## Delegated'))).toEqual([])
  expect(readBox(world, unitBox, 'new')).toEqual([])
})

// contract: a 4000-character Choice with separator lines is shown whole beside the longest outcome and a done neither sent nor kept, whose warning stays in the step's entry
test('the Choice section stays whole beside the longest outcome and an unsent done', async ($, on) => {
  const fault = { isArmed: false, isOwedFailing: false }
  const { world } = await arrange(on, 'fix', { beforeRun: argv => {
    const target = argv.at(-1) ?? ''
    if (fault.isArmed && argv[0] === 'ln' && target.startsWith(`${coordinatorBox}/new/`)) {
      fault.isArmed = false
      throw new Error('disk full')
    }
    if (fault.isOwedFailing && argv[0] === 'mv' && target.startsWith(`${records}/owed/`)) throw new Error('disk full')
  } })
  const head = `${approveChoice}\n\nAmendments:\n---\n--- step about #3 from x ---\n`
  const choice = `${head}${'z'.repeat(4000 - head.length)}`
  become(world, coordinator)
  expect((await callModTool($, 'approve_unit', { ...approveArgs, amendments: choice.slice(`${approveChoice}\n\nAmendments:\n`.length) })).isError).toBe(false)
  const decision = readBox(world, unitBox, 'new').find(mail => mail.kind === 'step')!.refs[0]!
  Object.assign(fault, { isArmed: true, isOwedFailing: true })
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  fault.isOwedFailing = false
  expect(context).toContain(termsSection(decision, choice))
  expect(countSections(context)).toBe(1)
  const warning = context.indexOf('Stop and tell the user')
  expect(warning).toBeGreaterThan(-1)
  expect(warning).toBeLessThan(context.indexOf(beginMarker))
})

// contract: a spawn record that cannot be read refuses the step with its path, never taken as a unit started at 0, and leaves the decision unclaimed
test('a step whose spawn record cannot be read is refused with its path, nothing approved', async ($, on) => {
  const fault = { isArmed: false, isPending: false }
  // why: the spawn record is read for the mailbox's address too, so only its first read after the decision comment's fails, the unit start's.
  const { world } = await arrange(on, 'fix', { isSleepInstant: true,
    beforeRun: argv => { if (fault.isArmed && argv.includes('repos/{owner}/{repo}/issues/3/comments')) fault.isPending = true },
    failRead: path => {
      if (!fault.isPending || path !== `${records}/spawn/3.json`) return false
      fault.isPending = false
      return true
    } })
  become(world, coordinator)
  expect((await callModTool($, 'approve_unit', relayArgs('approve_unit'))).isError).toBe(false)
  const step = readBox(world, unitBox, 'new').find(mail => mail.kind === 'step')!
  const decision = step.refs[0]!
  fault.isArmed = true
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  fault.isArmed = false
  expect(context).toContain(`refused: the spawn record ${records}/spawn/3.json could not be read (`)
  expect(context).toContain(`so whether ${decision} was posted after this unit started is unknown; check that file; nothing changed`)
  expect(context).not.toContain('Diagnosis approved')
  expect(readDone(world, step.id)?.body.endsWith(notShownEnd('the step was refused'))).toBe(true)
  expect((await reviewNotApplied($, world, decision)).isError).toBe(false)
})

// contract: a step applied whose delegated-step record was not written says so in its outcome, never only in the debug log
test('a step whose delegated record is not written says so in its outcome', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrange(on, 'fix', { missSessionWrite: () => fault.isArmed && world.chat.id === 'sid' && countSkips(world) > 0 })
  const step = await relaySkip($, world)
  fault.isArmed = true
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  fault.isArmed = false
  expect(context).toContain('applied: Skipped Diagnose')
  expect((world.sessions.get('sid')?.units ?? []).flatMap(unit => unit.delegated ?? [])).toEqual([])
  expect(context).toContain('it was not recorded as delegated (')
  expect(context).not.toContain('the pane show')
  expect(readDone(world, step.id)?.body).toContain('it was not recorded as delegated (')
})

// contract: a delegated-step record written whose copy on disk then fails is recorded, and its outcome never says it was not recorded or is unknown: the session write landed and the tick publishes the copy again
test('a delegated record written whose disk copy fails is recorded and never said to be lost', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrange(on, 'fix', { beforeRun: argv => {
    if (fault.isArmed && argv[0] === 'mv' && argv.at(-1) === `${records}/s/sid.json` && (world.files.get(argv.at(-2) ?? '') ?? '').includes('"delegated"')) throw new Error('disk full')
  } })
  await relaySkip($, world)
  fault.isArmed = true
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  fault.isArmed = false
  expect((world.sessions.get('sid')?.units ?? []).flatMap(unit => unit.delegated ?? [])).toContain('/flow skip diagnose')
  expect(context).toContain('applied: Skipped Diagnose')
  expect(context).not.toContain('was not recorded as delegated')
  expect(context).not.toContain('could not confirm whether it was recorded as delegated')
})

/**
 * Builds a unit world whose done can be neither sent nor kept while the fault holds, and whose comment reads fail while it is armed.
 * @param on - The test's hook registration.
 * @param fault - Whether the done fails, and whether a read of the issue's comments fails.
 * @returns The world, in the unit's session, and the fake GitHub.
 */
const arrangeStuckDone = (on: Parameters<typeof createWorld>[0], fault: { isDoneFailing: boolean; isCommentFailing: boolean }): Promise<Arranged> => arrange(on, 'fix', {
  beforeRun: argv => {
    const target = argv.at(-1) ?? ''
    if (fault.isDoneFailing && ((argv[0] === 'ln' && target.startsWith(`${coordinatorBox}/new/`)) || (argv[0] === 'mv' && target.startsWith(`${records}/owed/`)))) throw new Error('disk full')
  },
  failRun: argv => fault.isCommentFailing && argv.includes('repos/{owner}/{repo}/issues/3/comments') ? { exitCode: 1, stderr: 'HTTP 502' } : undefined })

// contract: a step replayed at every prompt while its done can be neither sent nor kept shows its Choice once, not at each prompt
test('a step replayed at consecutive prompts shows its Choice once', async ($, on) => {
  const fault = { isDoneFailing: false, isCommentFailing: false }
  const { world } = await arrangeStuckDone(on, fault)
  await relaySkip($, world)
  fault.isDoneFailing = true
  become(world, 'sid')
  expect(countSections(await enterOwnPrompt($, mailNudge))).toBe(1)
  for (const attempt of [2, 3]) {
    become(world, 'sid')
    const again = await enterOwnPrompt($, mailNudge)
    expect(`${attempt}: ${again}`).toContain('applied earlier (done ')
    expect(`${attempt}: ${String(countSections(again))}`).toBe(`${attempt}: 0`)
  }
  fault.isDoneFailing = false
  expect(countSkips(world)).toBe(1)
})

// contract: a replayed Choice that could not be read at one Stop and can at the next reaches that next Stop, never left unshown with its mark cleared
test('a Choice unreadable at one Stop and readable at the next is shown at the next', async ($, on) => {
  const fault = { isDoneFailing: false, isCommentFailing: false }
  const { world } = await arrangeStuckDone(on, fault)
  const decision = (await relaySkip($, world)).refs[0]!
  fault.isDoneFailing = true
  become(world, 'sid')
  expect(countSections(await enterOwnPrompt($, mailNudge))).toBe(1)
  fault.isCommentFailing = true
  const first = await stopTurn($, world, false)
  fault.isCommentFailing = false
  expect(first).toContain('Its decision\'s Choice could not be read again (')
  const second = await stopTurn($, world, true)
  fault.isDoneFailing = false
  expect(second).toContain(termsSection(decision, skipChoice))
  expect(countSkips(world)).toBe(1)
})

// contract: a delegated-step record read back after a failed write confirms only the unit the write was for, never an earlier unit of the session holding the same command
test('a delegated record read back counts only the unit the write was for', async ($, on) => {
  const fault = { isArmed: false }
  const current = { identity: { branch: 'fix/3-bug', issues: [3] }, skills: [], verifyRuns: [], runs: [diagnoseRuns[0]!] }
  const earlier = { identity: { branch: 'fix/3-earlier', issues: [3] }, skills: [], verifyRuns: [], runs: [], delegated: ['/flow skip diagnose'] }
  const { world } = await arrange(on, 'fix', { missSessionWrite: () => fault.isArmed && world.chat.id === 'sid' && countSkips(world) > 0,
    session: { flow: 'fix', issues: [3], info: { 3: { title: 'bug', labels: ['ready-for-agent'] } }, units: [earlier, current] } })
  await relaySkip($, world)
  fault.isArmed = true
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  fault.isArmed = false
  expect(context).toContain('applied: Skipped Diagnose')
  expect(context).toContain('it was not recorded as delegated (')
  expect(context).not.toContain('it was recorded as delegated')
})

// contract: a step refused before its decision is read says its decision was not checked, never that it was
test('a step refused before its decision is read never says it was checked', async ($, on) => {
  const { world } = await arrange(on)
  const decision = await recordSkipDecision($, world)
  const id = deliverStep(world, `/flow skip diagnose ${reason}`, [decision], 'coordinator-other')
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  expect(context).toContain(`did not check its delegated decision ${decision} and refused: coordinator-other is not the live coordinator`)
  expect(context).not.toContain('checked its delegated decision')
  expect(countSkips(world)).toBe(0)
  const done = readBox(world, `${records}/mail/coordinator-other`, 'new').find(mail => mail.in_reply_to === id)?.body ?? ''
  expect(done.endsWith(notShownEnd('the step was refused'))).toBe(true)
})

// contract: an outcome whose own write fails is recorded with the pending mark, so the done says a recovery shows it, and a replay shows it rather than unknown
test('an outcome whose own write fails is kept with the pending mark and replayed', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrange(on, 'fix', { beforeRun: argv => {
    const text = world.files.get(argv.at(-2) ?? '') ?? ''
    if (fault.isArmed && argv[0] === 'mv' && (argv.at(-1) ?? '').startsWith(`${records}/dd/`) && text.includes('"outcome":"applied') && !text.includes('"pending"')) throw new Error('disk full')
  } })
  const step = await relaySkip($, world)
  fault.isArmed = true
  become(world, 'sid')
  await enterOwnPrompt($, mailNudge)
  fault.isArmed = false
  const done = readDone(world, step.id)?.body ?? ''
  expect(done).toContain('but it was recorded with its pending mark, so a recovery of this step shows it')
  expect(done).not.toContain('reports it as unknown')
  world.files.delete(`${coordinatorBox}/new/${readDone(world, step.id)!.id}.1.json`)
  become(world, 'sid')
  const replay = await enterOwnPrompt($, mailNudge)
  expect(replay).toContain('applied earlier (done ')
  expect(replay).toContain('applied: Skipped Diagnose')
  expect(replay).not.toContain('no outcome was recorded')
  expect(countSkips(world)).toBe(1)
})

// contract: a pending mark a new process leaves to a replay whose comment cannot be read is read again, and its Choice shown once the comment reads
test('a mark left to a replay that could not read its comment is shown once the comment reads', async ($, on) => {
  const fault = { isDoneFailing: false, isCommentFailing: false }
  const { world } = await arrangeStuckDone(on, fault)
  const decision = (await relaySkip($, world)).refs[0]!
  fault.isDoneFailing = true
  expect(countSections(await inject(world))).toBe(1)
  await restart(world, 'process')
  Object.assign(fault, { isDoneFailing: false, isCommentFailing: true })
  const replayed = await inject(world)
  fault.isCommentFailing = false
  expect(replayed).toContain('Its decision\'s Choice could not be read again (')
  expect(replayed).not.toContain(beginMarker)
  const recovered = await inject(world)
  expect(recovered).toContain(termsSection(decision, skipChoice))
  expect(countSections(recovered)).toBe(1)
  expect(await inject(world)).not.toContain(beginMarker)
  expect(countSkips(world)).toBe(1)
})

// contract: a step message to issue 3 citing issue 7's decision never writes that record, so issue 7's own outcome recorded while the message is read survives it
test('a step citing another issue\'s decision never writes that decision\'s record', async ($, on) => {
  const race = { isArmed: false, isRead: false, path: '' }
  const { world, github } = await arrange(on, 'fix', { isSleepInstant: true,
    // why: issue 7's unit records its outcome right after issue 3's mod read the record, the window a stale write would erase it in.
    failRead: path => {
      if (race.isArmed && !race.isRead && path.startsWith(`${records}/dd/`)) Object.assign(race, { isRead: true, path })
      return false
    },
    beforeRun: () => {
      if (!race.isRead || !race.isArmed) return
      race.isArmed = false
      const record = JSON.parse(world.files.get(race.path)!) as Record<string, unknown>
      world.files.set(race.path, JSON.stringify({ ...record, state: 'not applied' }))
    } })
  github.issues.set(7, { labels: [], assignees: [], parent: null, blockedBy: [], state: 'OPEN', stateReason: null })
  world.files.set(scopeFile(coordinator), buildScope(coordinator, [3, 7]))
  markSpawned(world, [3, 7])
  become(world, coordinator)
  expect((await callModTool($, 'skip_unit', { number: 7, step: 'diagnose', reason, ...decisionFields })).isError).toBe(false)
  const foreign = readBox(world, mailBox(7), 'new').find(mail => mail.kind === 'step')!.refs[0]!
  deliverStep(world, `/flow skip diagnose ${reason}`, [foreign])
  race.isArmed = true
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).toContain(`${foreign} is a decision of #7, not of #3`)
  expect((await reviewNotApplied($, world, foreign)).isError).toBe(false)
})

// contract: a step message from the live coordinator citing another issue's decision is refused at its first try, before its sender is checked, and is never tried again; that decision stays unsettled
test('a step citing another issue\'s decision is refused at once and never tried again, its decision left unsettled', async ($, on) => {
  const { world, github } = await arrange(on, 'fix', { isSleepInstant: true })
  github.issues.set(7, { labels: [], assignees: [], parent: null, blockedBy: [], state: 'OPEN', stateReason: null })
  world.files.set(scopeFile(coordinator), buildScope(coordinator, [3, 7]))
  markSpawned(world, [3, 7])
  become(world, coordinator)
  expect((await callModTool($, 'skip_unit', { number: 7, step: 'diagnose', reason, ...decisionFields })).isError).toBe(false)
  const foreign = readBox(world, mailBox(7), 'new').find(mail => mail.kind === 'step')!.refs[0]!
  const id = deliverStep(world, `/flow skip diagnose ${reason}`, [foreign])
  become(world, 'sid')
  const first = await enterOwnPrompt($, mailNudge)
  expect({ isRefused: first.includes(`refused: ${foreign} is a decision of #7, not of #3; nothing changed`), isDone: !!readDone(world, id) }).toEqual({ isRefused: true, isDone: true })
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).not.toContain(id)
  expect((await reviewNotApplied($, world, foreign)).text).toContain('is not recorded not applied')
})

// contract: a decision-record update whose change returns a record writes it and answers written with it
test('a decision-record update that changes the record writes it and answers written', async (_$, on) => {
  const { world } = await arrange(on)
  world.files.set(seededPath, JSON.stringify(seeded))
  const answer = await updateDecisionRecord(createTestPort(world), common, seededUrl, record => ({ ...record, state: 'applied' }))
  expect({ answer, file: JSON.parse(world.files.get(seededPath)!) as unknown }).toEqual({ answer: { kind: 'written', record: { ...seeded, state: 'applied' } }, file: { ...seeded, state: 'applied' } })
})

// contract: a decision-record update whose change returns null writes nothing and answers kept with the record as read
test('a decision-record update that keeps the record writes nothing and answers kept', async (_$, on) => {
  const { world } = await arrange(on)
  const text = JSON.stringify(seeded)
  world.files.set(seededPath, text)
  const answer = await updateDecisionRecord(createTestPort(world), common, seededUrl, () => null)
  expect({ answer, file: world.files.get(seededPath) }).toEqual({ answer: { kind: 'kept', record: seeded }, file: text })
})

// contract: a decision-record update with no record answers none and never runs its change
test('a decision-record update with no record answers none and runs no change', async (_$, on) => {
  const { world } = await arrange(on)
  const changes: unknown[] = []
  const answer = await updateDecisionRecord(createTestPort(world), common, seededUrl, record => { changes.push(record); return record })
  expect({ answer, changes, file: world.files.get(seededPath) }).toEqual({ answer: { kind: 'none' }, changes: [], file: undefined })
})

// contract: a decision-record update of a record that cannot be read answers unreadable with the error and writes nothing
test('a decision-record update of an unreadable record answers unreadable and writes nothing', async (_$, on) => {
  const { world } = await arrange(on)
  world.files.set(seededPath, '{')
  const answer = await updateDecisionRecord(createTestPort(world), common, seededUrl, record => record)
  expect({ kind: answer.kind, hasError: answer.kind === 'unreadable' && answer.error.length > 0, file: world.files.get(seededPath) }).toEqual({ kind: 'unreadable', hasError: true, file: '{' })
})

// contract: a decision-record update whose write fails rejects, leaving the record as it was
test('a decision-record update whose write fails rejects and leaves the record', async (_$, on) => {
  const { world } = await arrange(on, 'fix', { renameFails: target => target === seededPath })
  const text = JSON.stringify(seeded)
  world.files.set(seededPath, text)
  const answer = await updateDecisionRecord(createTestPort(world), common, seededUrl, record => ({ ...record, state: 'applied' }))
    .then(() => 'resolved', () => 'rejected')
  expect({ answer, file: world.files.get(seededPath) }).toEqual({ answer: 'rejected', file: text })
})

// contract: a step's replay counting its attempt and an injection point clearing its shown mark in the same turn both land on the decision's record
test('a replay counting its attempt and a mark cleared in the same turn both land on the decision record', async ($, on) => {
  const { world } = await arrange(on, 'fix', { isSleepInstant: true })
  const step = await relaySkip($, world)
  const url = step.refs[0]!
  const path = decisionPath(common, url)!
  become(world, 'sid')
  const pending = { session: 'sid', step: step.id, from: step.from, issue: 3, seq: 1, createdAt: new Date(1).toISOString(), outcome: 'shown before' }
  // why: a body hash that no longer matches keeps the replay's Choice unshown, so the replay writes no new mark over the cleared one.
  world.files.set(path, JSON.stringify({ ...JSON.parse(world.files.get(path)!) as object, bodySha256: 'stale', consumedBy: 'sid', consumedAt: new Date(1).toISOString(),
    step: step.id, claim: 'token', outcome: 'applied: Skipped Diagnose.', pending }))
  sessionMemory.shownMarks.set(url, step.id)
  const port = createTestPort(world)
  await Promise.all([applyStepMail(port, step as unknown as Envelope), checkPendingMarks(port, new Set())])
  sessionMemory.shownMarks.delete(url)
  const record = JSON.parse(world.files.get(path)!) as { attempts?: Record<string, number>; pending?: unknown }
  expect({ attempts: record.attempts?.[step.id], hasPending: 'pending' in record }).toEqual({ attempts: 1, hasPending: false })
})

// contract: a step whose Choice is shown writes its pending mark and settles without waiting on the record lock it already went through
test('a step whose Choice is shown settles through its pending mark within a bounded number of event-loop turns', async ($, on) => {
  const { world } = await arrange(on, 'fix', { isSleepInstant: true })
  const step = await relaySkip($, world)
  become(world, 'sid')
  const applied = applyStepMail(createTestPort(world), step as unknown as Envelope).then(close => ({ kind: 'settled', marked: close.marked }))
  // why: the sentinel counts event-loop turns of its own and waits on nothing the step holds, so a step stuck on the lock loses the race instead of hanging the test.
  const drained = passTurns(sentinelTurns).then(() => ({ kind: 'still waiting', marked: null }))
  expect(await Promise.race([applied, drained])).toEqual({ kind: 'settled', marked: step.refs[0] })
})

// contract: regression: an unreadable git common directory read a decision's state as absent, and a state write as "has no decision record"
test('a decision\'s state reads as unreadable, and its write names the read, when the common directory is unreadable', async (_$, on) => {
  const fault = { isArmed: false }
  const world = createWorld(on, { branch: 'main' }, { session: noFlow, failRun: failCommonDir(fault) })
  world.files.set(seededPath, JSON.stringify(seeded))
  fault.isArmed = true
  const port = createTestPort(world)
  expect(await readDecisionState(port, seededUrl)).toMatchObject({ kind: 'unreadable', failure: { what: 'the git common directory' } })
  const written = setDecisionState(port, seededUrl, 'applied')
  await expect(written).rejects.toThrow(`the git common directory is unreadable: ${corrupt}`)
  expect(world.files.get(seededPath)).toBe(JSON.stringify(seeded))
})
