import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { noFlow } from '../support/builders'
import { callModTool, declareFlow, readFlowStatus, readPromptContext, runFlowCommand, startSkill } from '../support/helpers'
import type { ToolOutcome } from '../support/helpers'
import { createIssueGithub, values } from '../support/issue-github'
import type { IssueGithub } from '../support/issue-github'
import { answerHierarchy } from '../support/hierarchy'
import { test } from '../support/kit'
import { raceFlowWrite } from '../support/concurrent-write'
import { createModuleHarness, reloadModule } from '../support/reload'
import { createWorld } from '../support/world'
import type { Options, World } from '../support/world'

/** A GitHub whose issue creates time out before they land while it holds them, keeping their arguments to land them later. */
interface LateGithub { github: IssueGithub; held: string[][]; land: () => void; state: { isHolding: boolean } }

/** The issue_create fields of a producing spec. */
const spec = {
  title: 'feat(mod): produced spec', kind: 'spec', triage: 'ready-for-agent', type: 'feat', priority: 'medium',
  sections: { 'Problem': 'It breaks.', 'Solution': 'Fix it.', 'Acceptance criteria': '- [ ] works' },
}
/** The issue_create fields of a producing ticket. */
const ticket = {
  title: 'feat(mod): a ticket', kind: 'ticket', triage: 'needs-triage', type: 'feat', priority: 'medium',
  sections: { 'Parent': 'none', 'What to build': 'It.', 'Acceptance criteria': '- [ ] works', 'Blocked by': 'none' },
}
/** A gh attempt whose request went out and whose answer never came back, so it may have landed. */
const readTimeout = { exitCode: 1, stderr: 'Post "https://api.github.com/graphql": read tcp 10.0.0.2:51234->140.82.121.6:443: i/o timeout' }
/** The command that releases a claim, as the refusals name it. */
const release = '/flow claim release <reason>'

/**
 * Builds a GitHub whose issue creates time out without landing until the test lands them.
 * @param github - The fake GitHub beneath.
 * @returns The stub, the held creates, and the call that lands them.
 */
function createLateGithub(github = createIssueGithub()): LateGithub {
  const held: string[][] = []
  const land = (): void => {
    for (const args of held.splice(0)) {
      github.gh(args)
      github.calls.pop()
    }
  }
  return { github, held, land, state: { isHolding: true } }
}

/**
 * Starts a Small feature with no issue, past Grill, inside a started to-spec.
 * @param $ - The test's engine.
 * @param on - The test's hook registration.
 * @param options - The world's options, gh included.
 * @returns The world.
 */
async function startSpec($: Engine, on: Parameters<typeof createWorld>[0], options: Options): Promise<World> {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, isSleepInstant: true, ...options })
  await declareFlow($, 'small-feature')
  await startSkill($, 'grilling')
  await startSkill($, 'to-spec')
  return world
}

/**
 * Starts a session whose producing create timed out before it landed, so its claim is uncertain.
 * @param $ - The test's engine.
 * @param on - The test's hook registration.
 * @returns The world, the late GitHub and the write id the create's body carried.
 */
async function startUncertain($: Engine, on: Parameters<typeof createWorld>[0]): Promise<{ world: World; late: LateGithub; writeId: string }> {
  const late = createLateGithub()
  const world = await startSpec($, on, { gh: args => {
    if (args[0] !== 'issue' || args[1] !== 'create' || !late.state.isHolding) return late.github.gh(args)
    late.github.calls.push(args)
    late.held.push(args)
    return readTimeout
  } })
  expect((await callModTool($, 'issue_create', spec)).text).toContain('may have been written')
  const body = values(late.held[0] ?? [], '--body')[0] ?? ''
  return { world, late, writeId: /wa-write:([0-9a-f-]{36})/.exec(body)?.[1] ?? 'none' }
}

/**
 * Reads the refusal or error of an outcome.
 * @param outcome - The tool outcome.
 * @returns The refusal text, or undefined for a success.
 */
const refusal = (outcome: ToolOutcome): string | undefined => outcome.deny ?? (outcome.isError ? outcome.text : undefined)

// group: Stops
// contract: a stop after the GitHub create and before its number is recorded is recovered on reload by the marker readback, which records and binds it; with the readback uncertain, the pane says the create may have landed, names its write id, and a new producing create is refused
test('a stop before the number is recorded is recovered by the readback, or held uncertain', async ($, on) => {
  const github = createIssueGithub()
  const fault = { isArmed: false, isListFailing: false }
  const world = await startSpec($, on, {
    gh: args => {
      if (fault.isListFailing && args.join(' ').includes('issues?state=all')) return { exitCode: 1, stderr: 'HTTP 502' }
      const answer = github.gh(args)
      if (args[0] === 'issue' && args[1] === 'create') fault.isArmed = true
      return answer
    },
    // why: every record write after the create misses until the call gives up, as a stop before the number is recorded leaves it.
    missSessionWrite: () => fault.isArmed,
  })
  await callModTool($, 'issue_create', spec)
  fault.isArmed = false
  // why: the reload's own session start rereads the issues, so the readback fails from before it.
  fault.isListFailing = true
  await reloadModule(createModuleHarness(world))
  const uncertain = await readFlowStatus($)
  expect(uncertain).toContain('may have landed')
  expect(uncertain).toContain('write id')
  expect(refusal(await callModTool($, 'issue_create', spec))).toContain('may have landed')
  fault.isListFailing = false
  await readPromptContext($)
  const status = await readFlowStatus($)
  expect(status).toContain('#101')
  expect(status).not.toContain('may have landed')
  expect(status).not.toContain('issue not yet created')
})

// contract: a stop between recording the number and binding names declare_flow <flow> issues [n] on reload, never issue not yet created
test('a stop between recording and binding names the declaration to make', async ($, on) => {
  const github = createIssueGithub()
  const fault = { isArmed: false }
  const world = await startSpec($, on, {
    gh: args => {
      const answer = github.gh(args)
      if (args[0] === 'issue' && args[1] === 'create') fault.isArmed = true
      return answer
    },
    writeFails: path => fault.isArmed && path.includes('/working-agreement/u/') ? 'EIO: i/o error' : undefined,
  })
  await callModTool($, 'issue_create', spec).catch(() => undefined)
  fault.isArmed = false
  await reloadModule(createModuleHarness(world))
  const status = await readFlowStatus($)
  expect(status).toContain('declare_flow small-feature issues [101]')
  expect(status).not.toContain('issue not yet created')
})

// contract: a bind whose session write fails after the new declaration is written keeps the claim through a reload: the pane names declare_flow small-feature issues [n], and that declaration binds the issue as this session's produced issue
test('a bind interrupted at its session write keeps the claim through a reload', async ($, on) => {
  const github = createIssueGithub()
  const fault = { isArmed: false }
  const world = await startSpec($, on, { gh: github.gh, missSessionWrite: value => fault.isArmed && (value.unit?.issues.length ?? 0) > 0 })
  fault.isArmed = true
  await callModTool($, 'issue_create', spec).catch(() => undefined)
  fault.isArmed = false
  await reloadModule(createModuleHarness(world))
  expect(await readFlowStatus($)).toContain('declare_flow small-feature issues [101]')
  expect((await declareFlow($, 'small-feature', [101])).deny).toBeUndefined()
  expect(refusal(await callModTool($, 'issue_create', spec))).toContain('this session produced #101')
})

// contract: a claim whose bind was refused stays open across a flow change: declare_flow close-out on the same branch is refused, naming the declaration to make, and the pane still names it
test('a claim left unbound refuses a declaration of another flow on the same branch', async ($, on) => {
  const github = createIssueGithub()
  const fault = { isArmed: false }
  const world = await startSpec($, on, {
    gh: args => {
      const answer = github.gh(args)
      if (args[0] === 'issue' && args[1] === 'create') fault.isArmed = true
      return answer
    },
    writeFails: path => fault.isArmed && path.includes('/working-agreement/u/') ? 'EIO: i/o error' : undefined,
  })
  await callModTool($, 'issue_create', spec).catch(() => undefined)
  fault.isArmed = false
  await reloadModule(createModuleHarness(world))
  expect((await declareFlow($, 'close-out')).deny).toContain('declare_flow small-feature issues [101]')
  expect(await readFlowStatus($)).toContain('declare_flow small-feature issues [101]')
})

// contract: a bind whose cleanup of the issue-less declaration fails still reports the issue bound, never created and not bound
test('a failed cleanup after the bind still reports the issue bound', async ($, on) => {
  const github = createIssueGithub()
  const options: Options = { session: noFlow, isSleepInstant: true, gh: args => {
    const answer = github.gh(args)
    if (args[0] === 'issue' && args[1] === 'create') options.failing = 'rm -f --'
    return answer
  } }
  const world = createWorld(on, { branch: 'feat' }, options)
  await declareFlow($, 'small-feature')
  await startSkill($, 'grilling')
  await startSkill($, 'to-spec')
  const outcome = await callModTool($, 'issue_create', spec)
  delete options.failing
  expect(world.sessions.get('sid')?.unit?.issues).toEqual([101])
  expect(outcome.text).toContain('Flow declared: Small feature for #101')
  expect(outcome.text).not.toContain('not bound')
})

// group: Uncertain creates
// contract: a delayed landing keeps the claim uncertain and refuses a second producing create, then the next reread after the issue is listed records and binds it exactly once; the pending line names the write id, the issues page, declare_flow and /flow claim release
test('a delayed landing is held uncertain, then bound once it is listed', async ($, on) => {
  const { world, late, writeId } = await startUncertain($, on)
  const pending = await readFlowStatus($)
  expect(pending).toContain(`write id ${writeId}`)
  expect(pending).toContain('the repository\'s issues')
  expect(pending).toContain('declare_flow small-feature issues [n]')
  expect(pending).toContain(release)
  expect(refusal(await callModTool($, 'issue_create', spec))).toContain('may have landed')
  late.land()
  await readPromptContext($)
  await readPromptContext($)
  expect(world.sessions.get('sid')?.unit?.issues).toEqual([101])
  expect(await readFlowStatus($)).not.toContain('may have landed')
})

// contract: a delayed landing is recovered by an issue reread alone, with no prompt submitted: /flow status binds the listed issue
test('a delayed landing is bound by /flow status without a prompt', async ($, on) => {
  const { world, late } = await startUncertain($, on)
  late.land()
  const status = await readFlowStatus($)
  expect(world.sessions.get('sid')?.unit?.issues).toEqual([101])
  expect(status).toContain('#101')
  expect(status).not.toContain('may have landed')
})

// contract: a non-producing create that timed out and landed past the readback's first page is matched by its marker when declared, so with no to-spec recorded Spec stays undone
test('a timed-out ticket matched by its marker leaves Spec undone without to-spec', async ($, on) => {
  const late = createLateGithub()
  createWorld(on, { branch: 'feat' }, { session: noFlow, isSleepInstant: true, gh: args => {
    if (args[0] !== 'issue' || args[1] !== 'create' || !late.state.isHolding) return late.github.gh(args)
    late.github.calls.push(args)
    late.held.push(args)
    return readTimeout
  } })
  await declareFlow($, 'small-feature')
  await startSkill($, 'grilling')
  expect((await callModTool($, 'issue_create', ticket)).text).toContain('may have been written')
  late.land()
  late.github.issues.get(101)!.labels.push('ready-for-agent')
  for (const number of Array.from({ length: 31 }, (_, index) => 200 + index)) {
    late.github.issues.set(number, { labels: [], assignees: ['me'], parent: null, blockedBy: [], state: 'OPEN', stateReason: null })
  }
  expect((await declareFlow($, 'small-feature', [101])).deny).toBeUndefined()
  expect(await readFlowStatus($)).not.toContain('✓ Spec')
})

// contract: a marker past the readback's first page leaves the claim uncertain; declare_flow on the marked issue binds it as created by this session and resolves the claim, while the same call on an unmarked issue is refused, naming /flow claim release, and leaves the claim
test('a marker past the first page is resolved by declaring the marked issue', async ($, on) => {
  const { late } = await startUncertain($, on)
  late.land()
  for (const number of Array.from({ length: 31 }, (_, index) => 200 + index)) {
    late.github.issues.set(number, { labels: [], assignees: ['me'], parent: null, blockedBy: [], state: 'OPEN', stateReason: null })
  }
  await readPromptContext($)
  expect(await readFlowStatus($)).toContain('may have landed')
  const mismatch = (await declareFlow($, 'small-feature', [7])).deny ?? ''
  expect(mismatch).toContain('#7 does not carry this session\'s write id')
  expect(mismatch).toContain(release)
  expect(await readFlowStatus($)).toContain('may have landed')
  expect((await declareFlow($, 'small-feature', [101])).deny).toBeUndefined()
  expect(await readFlowStatus($)).not.toContain('may have landed')
  expect(refusal(await callModTool($, 'issue_create', spec))).toContain('this session produced #101')
})

// contract: a ticket whose create timed out and that landed under the declared issue carries this session's write id, so it never completes Tickets without to-tickets; the same child with no marker is credited as made elsewhere
test('a timed-out ticket that lands under the declared issue needs to-tickets', async ($, on) => {
  const writeId = '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f'
  const github = createIssueGithub({ issues: { 1: { labels: ['ready-for-agent'] } } })
  const child = { body: `It.\n<!-- wa-write:${writeId} -->` }
  createWorld(on, { branch: 'feat' }, {
    session: { flow: 'small-feature', issues: [1], info: { 1: { title: 'feat', labels: ['ready-for-agent'] } } }, unit: { skills: ['grilling'], created: [{ writeId }] },
    issueLabels: { 1: ['ready-for-agent'] }, isSleepInstant: true,
    gh: args => answerHierarchy({ 1: {}, 9: { parent: 1, labels: ['ready-for-agent'], body: child.body } })(args) ?? github.gh(args),
  })
  expect(await readFlowStatus($)).not.toContain('✓ Tickets')
  child.body = 'It.'
  expect(await readFlowStatus($)).toContain('✓ Tickets')
})

// group: Release
// contract: /flow claim release typed by the user releases an uncertain claim and logs its reason, after which a producing create is accepted; the agent cannot run it
test('the user\'s /flow claim release lifts an uncertain claim, and the agent cannot run it', async ($, on) => {
  const { world, late } = await startUncertain($, on)
  expect((await $.tool.call({ tool: 'Bash', command: 'herdr agent prompt w1:p1 \'/flow claim release none was created\'' })).deny).toBeDefined()
  expect((await runFlowCommand($, 'claim release none was created')).text).toContain('none was created')
  await world.clock.settle()
  expect([...world.files.values()].some(text => text.includes('none was created'))).toBe(true)
  late.state.isHolding = false
  expect(refusal(await callModTool($, 'issue_create', spec))).toBeUndefined()
})

// contract: a released claim whose issue later turns up carrying its write id is matched by declare_flow as created by this session
test('a released claim\'s issue that turns up is matched as created by this session', async ($, on) => {
  const { late } = await startUncertain($, on)
  await runFlowCommand($, 'claim release none was created')
  late.land()
  expect((await declareFlow($, 'small-feature', [101])).deny).toBeUndefined()
  expect(refusal(await callModTool($, 'issue_create', spec))).toContain('this session produced #101')
})

// contract: a released claim whose issue turns up, in a unit with no to-spec recorded, is matched by declare_flow as this session's, so Spec stays undone
test('a released claim\'s issue that turns up leaves Spec undone without to-spec', async ($, on) => {
  const github = createIssueGithub()
  const writeId = '0b5c6d7e-1f20-4a3b-8c4d-5e6f7a8b9c0d'
  const claim = { flow: 'small-feature', step: 'spec', kind: 'spec', writeId, call: 'gone', at: 0, page: 'https://github.com/o/r/issues' }
  createWorld(on, { branch: 'feat' }, { session: { flow: 'small-feature', issues: [], info: {} }, unit: { skills: ['grilling'], claim }, gh: github.gh, isSleepInstant: true })
  expect((await runFlowCommand($, 'claim release none was created')).text).toContain('none was created')
  github.gh(['issue', 'create', '--title', 'feat(mod): spec', '--body', `It.\n<!-- wa-write:${writeId} -->`, '--label', 'ready-for-agent'])
  github.calls.pop()
  expect((await declareFlow($, 'small-feature', [101])).deny).toBeUndefined()
  expect(await readFlowStatus($)).not.toContain('✓ Spec')
})

// contract: a release in one chat holds across the mirrors: another chat's copy of the same claim never brings it back, so a producing create is accepted
test('a claim released in a second chat stays released', async ($, on) => {
  const { world, late } = await startUncertain($, on)
  world.chat.id = 'second'
  expect((await declareFlow($, 'small-feature')).deny).toBeUndefined()
  expect(await readFlowStatus($)).toContain('may have landed')
  expect((await runFlowCommand($, 'claim release none was created')).text).toContain('none was created')
  expect(await readFlowStatus($)).not.toContain('may have landed')
  late.state.isHolding = false
  expect(refusal(await callModTool($, 'issue_create', spec))).toBeUndefined()
})

// contract: a release in one chat followed there by a new create holds in the chat that still keeps the released claim: its pane names the new create's write id and its producing create is refused
test('a chat keeping a claim released elsewhere sees the claim that replaced it', async ($, on) => {
  const { world, late } = await startUncertain($, on)
  world.chat.id = 'second'
  expect((await declareFlow($, 'small-feature')).deny).toBeUndefined()
  expect((await runFlowCommand($, 'claim release none was created')).text).toContain('none was created')
  expect((await callModTool($, 'issue_create', spec)).text).toContain('may have been written')
  const replaced = /wa-write:([0-9a-f-]{36})/.exec(values(late.held[1] ?? [], '--body')[0] ?? '')?.[1] ?? 'none'
  world.chat.id = 'sid'
  expect(await readFlowStatus($)).toContain(`write id ${replaced}`)
  expect(refusal(await callModTool($, 'issue_create', spec))).toContain('may have landed')
})

// group: Calls in flight
// contract: a reread during an in-flight create, with the issue not yet listed, leaves the claim and the call's own result intact
test('a reread never clears the claim of a create still in flight', async ($, on) => {
  const github = createIssueGithub()
  const world = await startSpec($, on, { gh: github.gh, isSleepInstant: false, ghDelayMs: args => args[0] === 'issue' && args[1] === 'create' ? 5000 : 0 })
  const pending = callModTool($, 'issue_create', spec)
  await world.clock.advance(1000)
  await readPromptContext($)
  await world.clock.advance(5000)
  const outcome = await pending
  expect(refusal(outcome)).toBeUndefined()
  expect(outcome.text).toContain('Flow declared: Small feature for #101')
})

// why: a regression guard: it passed on the tree before /flow ran at once, whose record lock already ordered the two writes.
// contract: /flow claim release run at its refusal boundary beside a concurrent tool write under the record lock releases the claim, and neither write is lost or torn
test('/flow claim release at the turn end releases the claim and keeps a concurrent tool write', async ($, on) => {
  const { world } = await startUncertain($, on)
  expect((await raceFlowWrite($, world, 'claim release none was created', 'turn-end')).text).toContain('none was created')
  expect([...world.files.values()].some(text => text.includes('none was created'))).toBe(true)
})
