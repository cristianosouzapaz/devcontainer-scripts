import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { humanOnlyFlowCommands } from '../../hooks/domain/coordinator'
import type { RunRecord } from '../../types'
import { diagnoseRuns } from '../support/builders'
import { coordinator, unitBox, diagnosis, reason, skipChoice, decisionFields, approveArgs, arrange, decisionBody, recordSkipDecision, approveAsCoordinator, readDone, reviewNotApplied, deliverStep, relaySkip, countSkips } from '../support/delegated-step'
import { callModTool, enterOwnPrompt, runFlowCommand } from '../support/helpers'
import { test } from '../support/kit'
import { become, mailNudge, readBox } from '../support/mail'
import { seedUnit } from '../support/parallel-worktrees'
import { buildScope, coordinatorHost, createWorld, markSpawned, records, scopeFile, testEpoch, makeUnitBoxes } from '../support/world'
import type { World } from '../support/world'

const mainSocket = '/h/herdr.sock'
const probeSocket = '/h/sessions/probe-7/herdr.sock'
const setupCommands = ['/flow coordinate', '/flow delegate 9', '/flow delegate triage 9']

/**
 * Expects a skip decision to be neither claimed nor settled, as the live coordinator's step about it still applies.
 * @param $ - The engine.
 * @param world - The world, left in the unit's session.
 * @param decision - The decision's URL.
 */
async function expectPending($: Engine, world: World, decision: string): Promise<void> {
  deliverStep(world, `/flow skip diagnose ${reason}`, [decision])
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).toContain('applied: Skipped Diagnose')
}

// contract: approve_unit judges the unit spawn started for the issue, never a stale mirror of an earlier session that named it and sorts first
test('approve_unit relays to the spawned unit past a stale mirror naming the issue', async ($, on) => {
  const { world } = await arrange(on)
  await seedUnit(world, 'a-stale-triage', { branch: 'main', issues: [3] }, {}, 'fix')
  become(world, coordinator)
  const relayed = await callModTool($, 'approve_unit', approveArgs)
  expect(relayed.text).not.toContain('needs a failing red run')
  expect(relayed.isError).toBe(false)
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).toContain(`applied: Diagnosis approved: ${diagnosis.url}`)
})

// contract: approve_unit refuses a spawned unit whose session ended, naming that state and spawn, never a Diagnose need, and sends nothing
test('approve_unit refuses a spawned unit whose session is gone, naming spawn, never a Diagnose need', async ($, on) => {
  const { world } = await arrange(on)
  world.files.set(`${records}/host/sid.json`, JSON.stringify({ ...coordinatorHost, pid: 404 }))
  const refused = await approveAsCoordinator($, world)
  expect(refused).toEqual({ text: expect.stringContaining('#3\'s spawned unit session sid is not live: resume it with spawn'), isError: true })
  expect(refused.text).not.toContain('Diagnose')
  expect(readBox(world, unitBox, 'new').filter(mail => mail.kind === 'step')).toEqual([])
})

// contract: approve_unit refuses a spawned unit whose liveness cannot be judged, with why, never calling it not live
test('approve_unit refuses a spawned unit whose liveness is unknown, saying why', async ($, on) => {
  const { world } = await arrange(on)
  world.files.delete(`${records}/host/sid.json`)
  const refused = await approveAsCoordinator($, world)
  expect(refused).toEqual({ text: expect.stringContaining('#3\'s spawned unit session sid cannot be judged live: no process is recorded for it'), isError: true })
  expect(refused.text).not.toContain('not live')
})

// contract: approve_unit refuses an issue spawn never started, and a spawned session that has written no unit record yet, each by name
test('approve_unit names an issue with no spawned unit and a spawned session with no unit record yet', async ($, on) => {
  const { world } = await arrange(on)
  world.files.delete(`${records}/spawn/3.json`)
  expect(await approveAsCoordinator($, world)).toEqual({ text: expect.stringContaining('#3 has no spawned unit: spawn it first'), isError: true })
  markSpawned(world, [3], 'fresh')
  expect(await approveAsCoordinator($, world)).toEqual({ text: expect.stringContaining('#3\'s spawned unit session fresh has no unit record yet'), isError: true })
})

// contract: an unreadable spawn record is never taken for no spawned unit: approve_unit names the record, and /flow report shows the unit's facts as unknown
test('an unreadable spawn record is named by approve_unit and shown as unknown by /flow report, never as no unit', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrange(on, 'fix', { failRead: path => fault.isArmed && path === `${records}/spawn/3.json` })
  fault.isArmed = true
  const refused = await approveAsCoordinator($, world)
  expect(refused.isError).toBe(true)
  expect(refused.text).toContain(`${records}/spawn/3.json`)
  expect(refused.text).not.toContain('no spawned unit')
  expect(refused.text).toContain('nothing was changed')
  expect(refused.text).not.toContain('did not finish')
  const text = (await runFlowCommand($, 'report')).text ?? ''
  for (const key of ['Step', 'Commits', 'Merge', 'Notice']) expect(text).toMatch(new RegExp(`${key}\\s+unknown`))
  expect(text).toMatch(new RegExp(`Level\\s+unknown \\(${records}/spawn/3\\.json\\)`))
  expect(text).not.toContain('no unit')
})

// contract: another session's mirror that is not JSON stops approve_unit, naming the file, since a skipped mirror may hold the unit it judges
test('approve_unit refuses past another session\'s mirror that is not JSON, naming the file', async ($, on) => {
  const { world } = await arrange(on)
  const path = `${records}/s/a-broken.json`
  world.files.set(path, '{ not json')
  become(world, coordinator)
  const refused = await callModTool($, 'approve_unit', approveArgs)
  expect(refused.isError).toBe(true)
  expect(refused.text).toContain(`the session mirror ${path} is unreadable: not JSON`)
})

// contract: approve_unit refuses a spawned unit whose session mirror holds a removed violation shape, naming the mirror, and changes nothing
test('approve_unit refuses a spawned unit whose mirror holds a removed commit violation, changing nothing', async ($, on) => {
  const { world, github } = await arrange(on)
  const path = `${records}/s/sid.json`
  const commit = { kind: 'commit', fact: { shas: ['c1'] }, factId: 'a'.repeat(40), toolUseIds: ['turn t1'], start: 1, end: 2, sessionId: 'sid' }
  world.files.set(path, JSON.stringify({ ...JSON.parse(world.files.get(path)!), violations: [commit] }))
  const mirror = world.files.get(path)
  const comments = github.comments.length
  const refused = await approveAsCoordinator($, world)
  expect(refused.isError).toBe(true)
  expect(refused.text).toContain(`${path} is not a valid session record`)
  expect(refused.text).toContain('nothing was changed')
  expect(github.comments).toHaveLength(comments)
  expect([...world.files.keys()].filter(file => file.startsWith(`${records}/dd/`))).toEqual([])
  expect(readBox(world, unitBox, 'new').filter(mail => mail.kind === 'step')).toEqual([])
  expect(world.files.get(path)).toBe(mirror)
})

// contract: once spawn records a new session for the issue, as a respawn after a retirement does, the coordinator reads that session, not the old one
test('/flow report follows the session a respawn recorded, not the retired one', async ($, on) => {
  const { world } = await arrange(on)
  await seedUnit(world, 'respawned', { branch: 'fix/3-bug-again', issues: [3] }, {}, 'fix')
  markSpawned(world, [3], 'respawned')
  become(world, coordinator)
  const text = (await runFlowCommand($, 'report')).text ?? ''
  expect(text).toContain('#3 · fix/3-bug-again\nStep')
  expect(text).not.toContain('#3 · fix/3-bug\n')
})

// contract: unit_prompt judges expects against the spawned unit's flow, never a stale mirror of an earlier session that named the issue and sorts first
test('unit_prompt accepts a step of the spawned unit\'s flow past a stale mirror naming the issue', async ($, on) => {
  const { world } = await arrange(on)
  await seedUnit(world, 'a-stale-triage', { branch: 'main', issues: [3] })
  become(world, coordinator)
  const sent = await callModTool($, 'unit_prompt', { number: 3, kind: 'assign', text: 'Write the diagnosis.', expects: 'step:diagnose' })
  expect(sent.text).not.toContain('is not a step')
  expect(sent.isError).toBe(false)
})

// contract: /flow report reads the spawned unit's records, never a stale mirror of an earlier session that named the issue and sorts first
test('/flow report shows the spawned unit past a stale mirror naming the issue', async ($, on) => {
  const { world } = await arrange(on)
  await seedUnit(world, 'a-stale-triage', { branch: 'main', issues: [3] })
  become(world, coordinator)
  const text = (await runFlowCommand($, 'report')).text
  expect(text).toContain('#3 · fix/3-bug\nStep')
  expect(text).not.toContain('#3 · main')
})

// contract: approve_unit pins the red the decision cites, not a later failing probe, on both sides, and the unit persists that red as approved
test('approve_unit citing the real red approves it over a later failing probe', async ($, on) => {
  const probe: RunRecord = { argv: ['./probe'], tree: 'red', outcome: { kind: 'fail', code: 1, signal: null }, runId: 'probe', at: 2 }
  const { world } = await arrange(on, 'fix', {}, [diagnoseRuns[0]!, probe])
  become(world, coordinator)
  const relayed = await callModTool($, 'approve_unit', approveArgs)
  expect(relayed.text).not.toContain('is not the red command')
  expect(relayed.isError).toBe(false)
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).toContain(`applied: Diagnosis approved: ${diagnosis.url}`)
  const unit = (JSON.parse(world.files.get(`${records}/s/sid.json`) ?? '{}') as { units?: { approvedRed?: { argv: string[] } }[] }).units?.[0]
  expect(unit?.approvedRed?.argv).toEqual(['./check'])
})

// contract: approve_unit refuses a cited text that joins more than one distinct red argv, lists them as argv JSON, and sends nothing
test('approve_unit refuses a red whose text matches two distinct red argvs', async ($, on) => {
  const red = (argv: string[], at: number): RunRecord => ({ argv, tree: 'red', outcome: { kind: 'fail', code: 1, signal: null }, runId: `r${at}`, at })
  const { world } = await arrange(on, 'fix', {}, [red(['a', 'b c'], 1), red(['a b', 'c'], 2)])
  become(world, coordinator)
  const result = await callModTool($, 'approve_unit', { ...approveArgs, red: 'a b c' })
  expect(result.isError).toBe(true)
  expect(result.text).toContain('`a b c` matches several red commands before the diagnosis: ["a b","c"], ["a","b c"]')
  expect(readBox(world, unitBox, 'new')).toEqual([])
})

// contract: approve_unit refuses a red the unit's records hold no run of before the diagnosis, listing the reds they hold, and sends nothing
test('approve_unit refuses a red with no run before the diagnosis, listing the reds', async ($, on) => {
  const { world } = await arrange(on)
  become(world, coordinator)
  const result = await callModTool($, 'approve_unit', { ...approveArgs, red: './other' })
  expect(result.isError).toBe(true)
  expect(result.text).toContain('the unit\'s records hold no red run of `./other` before the diagnosis; the reds they hold before it are: ["./check"]')
  expect(readBox(world, unitBox, 'new')).toEqual([])
})

// contract: follow_up_unit relays a follow-up that the unit's mod declares
test('follow_up_unit relays a checked follow-up that the unit\'s mod declares', async ($, on) => {
  const { world } = await arrange(on, 'none')
  become(world, coordinator)
  expect((await callModTool($, 'follow_up_unit', { number: 3, issue: 3, ...decisionFields, reason: 'The PR is open.' })).isError).toBe(false)
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).toContain('applied: Flow declared: Follow-up')
})

// contract: a relayed follow-up whose declaration was written but whose session update then failed did not finish: never "nothing changed", and its decision is never recorded not applied
test('a follow-up whose declaration lands but whose session write fails did not finish', async ($, on) => {
  // why: the unit starts with no unit entry, so the first write holding one is the follow-up's own, after its declaration was written.
  const { world } = await arrange(on, 'none', { isSleepInstant: true, missSessionWrite: value => value.units.length > 0 })
  become(world, coordinator)
  expect((await callModTool($, 'follow_up_unit', { number: 3, issue: 3, ...decisionFields, reason: 'The PR is open.' })).isError).toBe(false)
  const step = readBox(world, unitBox, 'new').find(mail => mail.kind === 'step')!
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  expect(context).toContain('did not finish (')
  expect(context).not.toContain('nothing changed')
  expect(readDone(world, step.id)?.body).toContain('did not finish (')
  expect(readDone(world, step.id)?.body).not.toContain('not applied; nothing changed')
  expect((await reviewNotApplied($, world, step.refs[0]!)).text).toContain('is not recorded not applied')
})

// contract: a unit's refused approval names why its Diagnose is not waiting, as the coordinator's tool does
test('the unit refuses an approval while its Diagnose is not waiting, naming what it needs', async ($, on) => {
  const { world, github } = await arrange(on)
  // why: with no comment after the red, Diagnose needs a diagnosis comment; the step is refused before its decision is read.
  github.comments.length = 0
  const id = deliverStep(world, `/flow approve ${diagnosis.url} ["./check"]`, ['https://github.com/o/r/issues/3#issuecomment-901'])
  become(world, 'sid')
  expectRefused(await enterOwnPrompt($, mailNudge), world, id, 'Diagnose next needs a diagnosis comment on #3')
})

// contract: the unit's mod refuses a relayed approval that cites no red, since approve_unit always cites one, and approves nothing
test('the unit refuses an approval that cites no red, and approves nothing', async ($, on) => {
  const { world } = await arrange(on)
  const id = deliverStep(world, `/flow approve ${diagnosis.url}`, ['https://github.com/o/r/issues/3#issuecomment-901'])
  become(world, 'sid')
  expectRefused(await enterOwnPrompt($, mailNudge), world, id, 'the approval cites no red')
  expect(world.sessions.get('sid')?.units[0]?.approval).toBeUndefined()
})

for (const side of ['unit', 'coordinator'] as const) {
  // contract: an approval refused because the issue's comments could not be read names that read failure, never a Diagnose state
  test(`the ${side} side names a failed comment read when it refuses an approval`, async ($, on) => {
    const { world, github } = await arrange(on)
      become(world, coordinator)
    if (side === 'coordinator') github.faults.isCommentReadFailing = true
    const relayed = await callModTool($, 'approve_unit', approveArgs)
    if (side === 'coordinator') {
      expect(relayed.text).toContain('could not read #3: ')
      expect(relayed.text).not.toContain('not waiting for approval')
      return
    }
    github.faults.isCommentReadFailing = true
    const step = readBox(world, unitBox, 'new').find(mail => mail.kind === 'step')!
    become(world, 'sid')
    const context = await enterOwnPrompt($, mailNudge)
    expectRefused(context, world, step.id, 'could not read #3: ')
    expect(context).not.toContain('not waiting for approval')
  })
}

/**
 * Tells whether the unit refused a step: the model is shown the refusal, the coordinator gets a done saying so, and the decision stays unused.
 * @param context - The prompt's context.
 * @param world - The world.
 * @param id - The step's id.
 * @param refusal - Words of the reason.
 */
function expectRefused(context: string, world: World, id: string, refusal: string): void {
  expect(context).toContain('refused')
  expect(context).toContain(refusal)
  expect(readDone(world, id)?.body).toContain('refused: ')
  expect(readDone(world, id)?.body).toContain(refusal)
  expect(context).not.toContain('Skipped Diagnose')
}

// contract: a step message alone, about a decision the coordinator's mod never recorded, is refused by the unit's mod and changes nothing
test('the unit refuses a step envelope alone', async ($, on) => {
  const { world, github } = await arrange(on)
  github.comments.push({ issue: 3, url: 'https://github.com/o/r/issues/3#issuecomment-901', body: decisionBody(skipChoice, 'Decided.'), createdAt: new Date(2000).toISOString() })
  const id = deliverStep(world, `/flow skip diagnose ${reason}`, ['https://github.com/o/r/issues/3#issuecomment-901'])
  become(world, 'sid')
  expectRefused(await enterOwnPrompt($, mailNudge), world, id, 'not a delegated decision this coordinator\'s mod recorded')
})

// contract: the unit's mod checks again: a decision edited after the coordinator relayed it is refused
test('the unit refuses a step whose decision was edited after it was relayed', async ($, on) => {
  const { world, github } = await arrange(on, 'fix', { isSleepInstant: true })
  const step = await relaySkip($, world)
  const decision = step.refs[0]!
  github.comments.find(comment => comment.url === decision)!.body += '\nEdited.'
  become(world, 'sid')
  expectRefused(await enterOwnPrompt($, mailNudge), world, step.id, 'was edited after the coordinator posted it')
  deliverStep(world, `/flow skip diagnose ${reason}`, [decision])
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).toContain(`refused: ${decision} is already recorded not applied`)
})

for (const [name, body, refusal] of [
  ['another step than its decision names', '/flow skip code because', `does not authorise /flow skip code: its record authorises \`/flow skip diagnose ${reason}\``],
  ['another reason than its decision records', '/flow skip diagnose another reason', `does not authorise /flow skip diagnose: its record authorises \`/flow skip diagnose ${reason}\``],
] as const) {
  // contract: the unit's mod refuses a step whose command differs from the one its decision's record authorises, and records the decision not applied
  test(`the unit refuses ${name}`, async ($, on) => {
    const { world } = await arrange(on, 'fix', { isSleepInstant: true })
    const decision = await recordSkipDecision($, world)
    const id = deliverStep(world, body, [decision])
    become(world, 'sid')
    expectRefused(await enterOwnPrompt($, mailNudge), world, id, refusal)
    expect((await reviewNotApplied($, world, decision)).isError).toBe(false)
  })
}

// contract: a decision authorises one step, once: a second step message about a used decision is refused, naming who claimed it and the recorded outcome
test('the unit refuses a second step about a used decision', async ($, on) => {
  const { world } = await arrange(on)
  const first = await relaySkip($, world)
  const decision = first.refs[0]!
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).toContain('applied')
  const id = deliverStep(world, `/flow skip diagnose ${reason}`, [decision])
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  expect(context).toContain(`refused: ${decision} was already claimed by sid for step ${first.id} at `)
  expect(context).not.toContain('applied by')
  expect(readDone(world, id)?.body).toContain('a decision authorises one step, once')
  expect(countSkips(world)).toBe(1)
})

// contract: a decision posted before the unit started belongs to an earlier unit of the issue and is refused
test('the unit refuses a decision posted before it started', async ($, on) => {
  const { world } = await arrange(on)
  world.files.set(`${records}/spawn/3.json`, JSON.stringify({ mailEpoch: testEpoch(3), isStarted: true, isPrompted: true, mode: 'default', model: 'default', sessionId: 'sid', startedAt: new Date(10 ** 12).toISOString() }))
  makeUnitBoxes(world, 3)
  const step = await relaySkip($, world)
  become(world, 'sid')
  expectRefused(await enterOwnPrompt($, mailNudge), world, step.id, 'was posted before this unit started')
})

// contract: a decision whose comment another GitHub account wrote is refused, even with a provenance record and an unchanged body
test('the unit refuses a decision a third party wrote', async ($, on) => {
  const { world, github } = await arrange(on)
  const step = await relaySkip($, world)
  const decision = step.refs[0]!
  github.comments.find(comment => comment.url === decision)!.author = 'stranger'
  become(world, 'sid')
  expectRefused(await enterOwnPrompt($, mailNudge), world, step.id, 'was written by stranger, not by me')
})

// contract: a step message from any address but the live coordinator that delegates the unit is refused
test('the unit refuses a step from another sender than its live coordinator', async ($, on) => {
  const { world } = await arrange(on)
  const decision = await recordSkipDecision($, world)
  const id = deliverStep(world, `/flow skip diagnose ${reason}`, [decision], 'coordinator-other')
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  expect(context).toContain('coordinator-other is not the live coordinator that delegates #3')
  expect(readBox(world, `${records}/mail/coordinator-other`, 'new').find(mail => mail.in_reply_to === id)?.body).toContain('refused')
  await expectPending($, world, decision)
})

for (const [name, text, read] of [
  ['the coordinator\'s scope', '{', `the delegation scope ${scopeFile(coordinator)} is unreadable: not JSON`],
  ['whether the coordinator runs', buildScope(coordinator, [3], null), `the process of coordinator-${coordinator} is unreadable: `],
] as const) {
  // contract: a step whose delegation check cannot read a record or the coordinator's liveness is refused naming the read and that nothing changed, never as a step from a sender that is not the live coordinator
  test(`the unit refuses a relayed step whose check cannot read ${name}, naming the read`, async ($, on) => {
    const { world } = await arrange(on)
    const step = await relaySkip($, world)
    world.files.set(scopeFile(coordinator), text)
    become(world, 'sid')
    const context = await enterOwnPrompt($, mailNudge)
    expect(context).toContain(`whether a live coordinator delegates #3 could not be read: ${read}`)
    expect(context).toContain('nothing changed')
    expect(context).not.toContain('is not the live coordinator')
    world.files.set(scopeFile(coordinator), buildScope(coordinator, [3]))
    await expectPending($, world, step.refs[0]!)
  })
}

// contract: a step from the coordinator once no scope covers the unit is refused as from a sender that is not the live coordinator
test('the unit refuses a relayed step once no scope covers it', async ($, on) => {
  const { world } = await arrange(on)
  const step = await relaySkip($, world)
  world.files.delete(scopeFile(coordinator))
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  expect(context).toContain(`coordinator-${coordinator} is not the live coordinator that delegates #3`)
  world.files.set(scopeFile(coordinator), buildScope(coordinator, [3]))
  await expectPending($, world, step.refs[0]!)
})

// contract: a step's done is the mod's: the unit's agent cannot reply to a step with send
test('the unit\'s agent cannot close a step with send', async ($, on) => {
  const { world } = await arrange(on)
  const step = await relaySkip($, world)
  become(world, 'sid')
  const result = await callModTool($, 'send', { kind: 'done', body: 'Done.', in_reply_to: step.id })
  expect(result.isError).toBe(true)
  expect(result.text).toContain('closed by this session\'s mod')
})

// contract: the user's own typed /flow skip in the unit's prompt keeps its composer path
test('the user\'s typed /flow skip still applies from the unit\'s prompt', async ($, on) => {
  const { world } = await arrange(on)
  become(world, 'sid')
  expect((await runFlowCommand($, `skip diagnose ${reason}`)).text).toContain('Skipped Diagnose')
})

// contract: no agent types any of the user's /flow subcommands into a pane or a prompt through herdr
test('herdr typing of every human-only /flow subcommand is denied', async ($, on) => {
  const { world } = await arrange(on)
  for (const session of ['unit', 'coordinator'] as const) {
    become(world, session)
    for (const subcommand of humanOnlyFlowCommands) {
      for (const command of [`herdr agent prompt issue-3 "/flow ${subcommand} x"`, `herdr pane send-text w1:p2 '/flow ${subcommand} x'`]) {
        expect((await $.tool.call({ tool: 'Bash', command })).deny).toContain(`/flow ${subcommand} is the user's alone`)
      }
    }
  }
})

/**
 * Builds a delegated unit's session inside herdr, on a socket.
 * @param on - The test's hook registration.
 * @param socket - The caller's own HERDR_SOCKET_PATH.
 */
function arrangeInHerdr(on: Parameters<typeof createWorld>[0], socket: string): void {
  const world = createWorld(on, { branch: 'fix/3-bug' }, { herdrEnv: { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1', HERDR_SOCKET_PATH: socket } })
  world.files.set(scopeFile(coordinator), buildScope(coordinator, [3]))
  markSpawned(world, [3])
}

// contract: an agent may type /flow coordinate or /flow delegate into a pane's agent prompt of an explicit probe-* herdr session that is not its own
test('herdr agent prompt of /flow coordinate or delegate into another probe-* session is allowed', async ($, on) => {
  arrangeInHerdr(on, mainSocket)
  for (const text of setupCommands) {
    for (const command of [`herdr --session probe-7 agent prompt w1:p1 "${text}"`, `herdr --session=probe-7 agent prompt w1:p1 '${text}'`,
      `HERDR_SOCKET_PATH=${probeSocket} herdr agent prompt w1:p1 "${text}"`]) {
      expect((await $.tool.call({ tool: 'Bash', command })).deny ?? '').not.toContain('is the user\'s alone')
    }
  }
})

// contract: the probe setup commands stay denied into the default session, the caller's own socket, or a target named only inside the typed text
test('herdr agent prompt of /flow coordinate or delegate stays denied outside another probe-* session', async ($, on) => {
  arrangeInHerdr(on, probeSocket)
  for (const text of setupCommands) {
    for (const command of [`herdr agent prompt w1:p1 "${text}"`, `herdr --session default agent prompt w1:p1 "${text}"`,
      `herdr --session probe-7 agent prompt w1:p1 "${text}"`, `HERDR_SOCKET_PATH=${probeSocket} herdr agent prompt w1:p1 "${text}"`,
      `HERDR_SOCKET_PATH=/h/sessions/probe-8/../../herdr.sock herdr agent prompt w1:p1 "${text}"`,
      `herdr agent prompt w1:p1 "${text} --session probe-8"`, `herdr --session probe-8 pane list; herdr agent prompt w1:p1 "${text}"`,
      `herdr --session probe-8 pane send-text w1:p1 "${text}"`]) {
      expect((await $.tool.call({ tool: 'Bash', command })).deny).toContain('is the user\'s alone')
    }
  }
})

// contract: every human-only /flow subcommand but coordinate and delegate stays denied into a probe-* session, alone or beside a setup command
test('herdr typing of a step /flow subcommand into a probe-* session is denied', async ($, on) => {
  arrangeInHerdr(on, mainSocket)
  for (const subcommand of humanOnlyFlowCommands.filter(name => name !== 'coordinate' && name !== 'delegate')) {
    for (const command of [`herdr --session probe-7 agent prompt w1:p1 "/flow ${subcommand} x"`,
      `herdr --session probe-7 agent prompt w1:p1 "/flow coordinate /flow ${subcommand} x"`]) {
      expect((await $.tool.call({ tool: 'Bash', command })).deny).toContain(`/flow ${subcommand} is the user's alone`)
    }
  }
})

// contract: herdr api calls and a herdr workspace started with a command are denied when they carry a human-only /flow subcommand, probes included
test('herdr api and herdr workspace create forms carrying a /flow subcommand are denied', async ($, on) => {
  arrangeInHerdr(on, mainSocket)
  for (const command of ['herdr api snapshot "/flow approve x"', 'herdr workspace create --cwd /w -- claude "/flow approve x"',
    'herdr --session probe-7 workspace create --cwd /w -- claude "/flow coordinate"', 'herdr --session probe-7 api snapshot \'/flow delegate 9\'']) {
    expect((await $.tool.call({ tool: 'Bash', command })).deny).toContain('is the user\'s alone')
  }
})

// contract: a Bash command that writes anywhere under the records directory is denied, not only under the mailbox
test('Bash writes under the records directory are denied', async ($, on) => {
  const { world } = await arrange(on)
  become(world, 'sid')
  for (const command of [`rm ${records}/dd/1.json`, `echo x > ${records}/spawn/3.json`]) {
    expect((await $.tool.call({ tool: 'Bash', command })).deny).toContain('are written only by the mod')
  }
  expect((await $.tool.call({ tool: 'Bash', command: `cat ${records}/spawn/3.json` })).deny ?? '').not.toContain('written only by the mod')
})
