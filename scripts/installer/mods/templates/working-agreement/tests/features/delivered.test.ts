import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { arrangeUnit, continuation, handoffTurn, spawnFile, turn } from '../support/auto-handoff'
import { buildPullRequest, coordinator, pushedCloseOut } from '../support/builders'
import { arrange as arrangeDelegated, coordinator as coordinatorId, relayArgs, unitBox as delegatedBox } from '../support/delegated-step'
import { callModTool, inside, readPromptContext, readRevision, startSession, startSkill } from '../support/helpers'
import type { HerdrWorkspace } from '../support/herdr'
import { issueStartFields } from '../support/hierarchy'
import type { ProgressCase } from '../support/progress-fixtures'
import { buildGithub, createProgressWorld, observeIn, projectModel } from '../support/progress-world'
import type { LabelsFault, TreeOptions } from '../support/hierarchy'
import { test } from '../support/kit'
import { become, readBox } from '../support/mail'
import { seedUnit } from '../support/parallel-worktrees'
import { createSpawnWorld, flagValue, github, herdrRuns, namedAgent, readMail, repository, seedFinishedUnit, serveUnit, spawnCheap, unitArgvs } from '../support/spawn'
import { coordinatorHost, createTestPort, createWorld, records, root } from '../support/world'
import type { Checkout, Options, World } from '../support/world'

/** The issues a spawn world's GitHub knows. */
type Issues = Parameters<typeof createSpawnWorld>[2]

/** Issue 12's labels once it is delivered. */
const delivered = ['ready-for-agent', 'delivered']
/** The branch spawn cuts for issue 12. */
const unitBranch = 'feat/12-spawn-a-unit'
/** Issue 12's own refusal once it is delivered with no work of its own. */
const deliveredText = '#12 is delivered (label delivered): no unit to start'

/**
 * Lists the repository's local branches.
 * @param world - The world.
 * @returns Each refs/heads ref with its object.
 */
async function listBranches(world: World): Promise<string[]> {
  const refs = (await createTestPort(world).processes.run(['git', 'for-each-ref', '--format=%(refname) %(objectname)'], { timeoutMs: 5000 })).stdout
  return refs.split('\n').filter(line => line.startsWith('refs/heads/'))
}

/**
 * Builds the spawn repository with extra refs.
 * @param refs - Refs beside the defaults.
 * @returns The checkout.
 */
function withRefs(refs: Record<string, string>): Checkout {
  const checkout = repository()
  checkout.graph = { ...checkout.graph!, refs: { ...checkout.graph!.refs, ...refs } }
  return checkout
}

/**
 * Creates a ready coordinator world for these issues, every one of them in its scope.
 * @param on - The test's hook registration.
 * @param issues - The issues GitHub knows.
 * @param tree - The open PRs and the hierarchy's faults.
 * @param checkout - The repository.
 * @param workspaces - The herdr workspaces already open.
 * @returns The world.
 */
async function arrange(on: On, issues: Issues, tree: TreeOptions = {}, checkout = repository(), workspaces: HerdrWorkspace[] = []): Promise<World> {
  const world = createSpawnWorld(on, workspaces, issues, { gh: github(issues, tree) }, checkout)
  await world.ready
  return world
}

/**
 * Calls spawn for issue 12 and checks that it refused with this text and changed nothing: no branch, no spawn record, no session.
 * @param $ - The test's engine.
 * @param world - The world.
 * @param text - The refusal's text.
 */
async function expectRefused($: Engine, world: World, text: string): Promise<void> {
  const branches = await listBranches(world)
  const record = world.files.get(`${records}/spawn/12.json`)
  const starts = herdrRuns(world, 'agent start').length
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining(text), isError: true })
  expect(await listBranches(world)).toEqual(branches)
  expect(world.files.get(`${records}/spawn/12.json`)).toBe(record)
  expect(herdrRuns(world, 'agent start')).toHaveLength(starts)
  expect(herdrRuns(world, 'worktree')).toEqual([])
}

// contract: an open ready-for-agent issue labelled delivered, with no unit, no unit branch and no open PR, is never started: plan names it delivered outside the can-start group, and spawn refuses with the same text, leaving the local branches unchanged and no spawn record
test('a delivered issue with no work of its own reads and refuses as delivered, and nothing is cut or recorded', async ($, on) => {
  const world = await arrange(on, { 12: { labels: delivered } })
  const plan = (await callModTool($, 'plan')).text
  expect(plan).toContain(deliveredText)
  expect(plan).not.toContain('can start now')
  await expectRefused($, world, deliveredText)
  expect(world.files.has(`${records}/spawn/12.json`)).toBe(false)
})

for (const [name, tree, checkout, part] of [
  ['a found unit branch', {}, withRefs({ [unitBranch]: 'p1' }), `branch ${unitBranch}`],
  ['an open PR whose head is named for it', { openPulls: [{ number: 40, head: 'fix/12-elsewhere' }] }, repository(), 'open PR #40'],
] satisfies [string, TreeOptions, Checkout, string][]) {
  // contract: a delivered issue that also has its own work is a conflict naming that part, in plan and in spawn's refusal, and nothing changes
  test(`a delivered issue with ${name} is a conflict naming it`, async ($, on) => {
    const world = await arrange(on, { 12: { labels: delivered } }, tree, checkout)
    const conflict = `#12: conflict: label delivered, but ${part}`
    expect((await callModTool($, 'plan')).text).toContain(conflict)
    await expectRefused($, world, conflict)
  })
}

// contract: a delivered issue whose unit's agent runs, whose unit branch is found and which has an open PR named for it is a conflict naming all three, in that order, and spawn refuses before reusing the session
test('a delivered issue with a live unit, a branch and an open PR names all three in order, and spawn reuses no session', async ($, on) => {
  const workspaces: HerdrWorkspace[] = [{ id: 'w5', label: 'wa-spawn:12', path: '/wt/12-spawn-a-unit', agent: namedAgent(12) }]
  const world = await arrange(on, { 12: { labels: delivered } }, { openPulls: [{ number: 40, head: unitBranch }] }, withRefs({ [unitBranch]: 'p1' }), workspaces)
  const conflict = `#12: conflict: label delivered, but live unit /wt/12-spawn-a-unit, branch ${unitBranch}, open PR #40`
  expect((await callModTool($, 'plan')).text).toContain(conflict)
  await expectRefused($, world, conflict)
})

// contract: a delivered issue whose unit's agent runs, with no unit branch and no open PR, is a conflict naming only the live unit, in plan and in spawn's refusal
test('a delivered issue with only a live unit is a conflict naming it', async ($, on) => {
  const workspaces: HerdrWorkspace[] = [{ id: 'w5', label: 'wa-spawn:12', path: '/wt/12-spawn-a-unit', agent: namedAgent(12) }]
  const world = await arrange(on, { 12: { labels: delivered } }, {}, repository(), workspaces)
  const conflict = '#12: conflict: label delivered, but live unit /wt/12-spawn-a-unit'
  const plan = (await callModTool($, 'plan')).text
  expect(plan).toContain(conflict)
  expect(plan).not.toContain(`${conflict},`)
  await expectRefused($, world, conflict)
})

/**
 * Observes the Flow pane over these issues under roadmap issue 1, wording each row as `#n text`, from a session inside herdr by default.
 * @param on - The test's hook registration.
 * @param issues - The issues under the roadmap.
 * @param tree - The open PRs.
 * @param options - The world's herdr and faults, beside an empty herdr host.
 * @returns The rows.
 */
async function observePane(on: On, issues: ProgressCase['issues'], tree: TreeOptions = {}, options: Options = {}): Promise<string[]> {
  const trunk = 'chore/1-integrate'
  const progressCase: ProgressCase = { name: 'delivered', issues: { 1: { labels: ['roadmap'], milestone: '4.4.3' }, ...issues }, expected: { roadmap: { kind: 'none' },
    milestone: null, trunk: null, done: 0, total: 0, decisionsOpen: false, rows: [] }, graph: { commits: { m0: { parents: [], subject: 'root' }, T0: { parents: ['m0'], subject: 'trunk start' } },
    refs: { main: 'm0', [trunk]: 'T0' }, created: { [trunk]: 'main' }, moved: [trunk], cuts: { [trunk]: 'm0' } } }
  const model = await observeIn(await createProgressWorld(on, progressCase, { gh: buildGithub(progressCase, tree), herdrEnv: inside, herdrReply: serveUnit([]), ...options }))
  return model ? projectModel(model).rows.map(row => `#${row.number} ${row.text}`) : []
}

for (const [name, tree, pane] of [
  ['delivered with no work of its own', {}, '#12 delivered'],
  ['in conflict with an open PR named for it', { openPulls: [{ number: 40, head: 'fix/12-elsewhere' }] }, '#12 ? conflict: label delivered, but open PR #40'],
] satisfies [string, TreeOptions, string][]) {
  // contract: the Flow pane judges an issue's delivered label by the rule plan shares, so it gives plan's verdict and conflict text for the same facts
  test(`the pane judges an issue ${name} as plan does`, async (_$, on) => {
    expect(await observePane(on, { 12: { parent: 1, labels: ['delivered'] } }, tree)).toEqual([pane])
  })
}

// contract: inside herdr, the Flow pane names a delivered issue's live unit as a conflict part, from the same running-units read plan uses
test('the pane names a delivered issue\'s live unit as a conflict', async (_$, on) => {
  const workspaces: HerdrWorkspace[] = [{ id: 'w5', label: 'wa-spawn:12', path: '/wt/12-spawn-a-unit', agent: namedAgent(12) }]
  expect(await observePane(on, { 12: { parent: 1, labels: ['delivered'] } }, {}, { herdrReply: serveUnit(workspaces) }))
    .toEqual(['#12 ? conflict: label delivered, but live unit /wt/12-spawn-a-unit'])
})

for (const [name, options, reason] of [
  ['the herdr workspace list fails', { failRun: argv => argv.join(' ').startsWith('herdr workspace list') ? { exitCode: 1, stderr: 'workspace list failed' } : undefined },
    'the running units are unknown: herdr workspace list: exit 1: workspace list failed'],
  ['the session runs outside herdr', { herdrEnv: {} }, 'the running units are unknown: this session does not run inside herdr'],
] satisfies [string, Options, string][]) {
  // contract: when the running units cannot be read, the Flow pane reads a delivered issue as unknown, naming the read, never as delivered, as plan does
  test(`the pane reads a delivered issue as unknown when ${name}`, async (_$, on) => {
    const rows = await observePane(on, { 12: { parent: 1, labels: ['delivered'] } }, {}, options)
    expect(rows).toEqual([expect.stringContaining(`#12 ? ${reason}`)])
  })
}

// contract: when the open PRs cannot be read, the Flow pane marks only the delivered-labelled rows unknown, and an unlabelled row still renders its own verdict
test('a failed open-PR read marks only labelled rows unknown in the pane', async (_$, on) => {
  const corrupt: TreeOptions['corrupt'] = (kind, answer) => kind === 'pulls' ? { ...answer, pullRequests: { nodes: [] } } : answer
  const rows = await observePane(on, { 12: { parent: 1, labels: ['delivered'] }, 13: { parent: 1, labels: ['ready-for-agent'] } }, { corrupt })
  expect(rows).toEqual([expect.stringContaining('#12 ? the open PRs are unreadable'), expect.stringMatching(/^#13 /)])
  expect(rows[1]).not.toContain('?')
})

// contract: a closed issue labelled delivered reads and refuses as closed, never as delivered
test('a closed delivered issue reads and refuses as closed', async ($, on) => {
  const world = await arrange(on, { 12: { state: 'CLOSED', labels: delivered } })
  const plan = (await callModTool($, 'plan')).text
  expect(plan).toContain('#12 is closed')
  expect(plan).not.toContain('delivered (label delivered)')
  await expectRefused($, world, '#12 is closed')
})

// contract: a delivered issue another running session declares is refused as delivered, by plan and spawn alike, since the judgement comes before the declaring check
test('a delivered issue declared by another session reads and refuses as delivered', async ($, on) => {
  const world = await arrange(on, { 12: { labels: delivered } })
  await seedUnit(world, 'manual', { branch: 'main', issues: [12] }, {})
  world.files.set(`${records}/host/manual.json`, JSON.stringify(coordinatorHost))
  expect((await callModTool($, 'plan')).text).toContain(deliveredText)
  await expectRefused($, world, deliveredText)
})

// contract: plan keeps an ancestor blocker in the blocked-by list beside a delivered one it leaves out, and the issue still starts
test('plan lists an ancestor blocker and leaves out a delivered one', async ($, on) => {
  await arrange(on, { 5: { labels: [] }, 30: { parent: 5, labels: [] }, 9: { labels: delivered },
    12: { parent: 30, blockedBy: [{ number: 30, state: 'OPEN' }, { number: 9, state: 'OPEN' }] } })
  const line = (await callModTool($, 'plan')).text.split('\n').find(row => row.startsWith('#12 ')) ?? ''
  expect(line).toContain('blocked by #30 (')
  expect(line).not.toContain('#9 (')
  expect(line).toContain('can start now')
})

for (const fault of ['missing', 'truncated', 'nameless'] satisfies LabelsFault[]) {
  // contract: an issue whose own labels list is missing, truncated or holds a nameless label is never started: plan and spawn name the read
  test(`an issue whose own labels list is ${fault} is refused, naming the read`, async ($, on) => {
    const world = await arrange(on, { 12: { labels: delivered, labelsFault: fault } })
    expect((await callModTool($, 'plan')).text).toContain('cannot read #12\'s labels')
    await expectRefused($, world, 'cannot read #12\'s labels')
  })
}

// contract: a delivered issue whose open PRs cannot be read completely is never started: plan and spawn name the PR read
test('a delivered issue whose PR read is malformed is refused, naming the read', async ($, on) => {
  const corrupt: TreeOptions['corrupt'] = (kind, answer) => kind === 'pulls' ? { ...answer, pullRequests: { nodes: [] } } : answer
  const world = await arrange(on, { 12: { labels: delivered } }, { corrupt })
  expect((await callModTool($, 'plan')).text).toContain('the open PRs are unreadable')
  await expectRefused($, world, 'the open PRs are unreadable')
})

// contract: an explicit spawn of an existing unit whose issue is unlabelled and readable resumes it as before
test('an unlabelled issue with a unit branch is resumed as before', async ($, on) => {
  const world = await arrange(on, { 12: {} }, {}, withRefs({ [unitBranch]: 'p1' }))
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(herdrRuns(world, 'agent start')).toHaveLength(1)
})

// contract: an explicit spawn of an existing unit whose delivered-judgement read fails refuses, naming the read, and starts or reuses no session
test('a resume whose own labels read fails refuses, naming the read', async ($, on) => {
  const world = await arrange(on, { 12: { labelsFault: 'truncated' } }, {}, withRefs({ [unitBranch]: 'p1' }))
  await expectRefused($, world, 'cannot read #12\'s labels: the list is truncated')
})

// contract: an issue whose only open blocker is delivered, with no parent unit branch, starts from the default branch
test('a dependent of a delivered blocker starts from the default branch', async ($, on) => {
  const world = await arrange(on, { 12: { blockedBy: [{ number: 9, state: 'OPEN', labels: ['delivered'] }] } })
  expect((await callModTool($, 'plan')).text).toContain('can start now from main')
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(await readRevision(world, unitBranch)).toBe('m0')
})

// contract: a sub-issue of an issue with a unit branch, blocked by a delivered sibling, starts from the parent's branch without waiting
test('a sub-issue blocked by a delivered sibling starts from its parent\'s branch', async ($, on) => {
  const world = await arrange(on, { 5: { labels: [] }, 9: { parent: 5, labels: ['ready-for-agent', 'delivered'] },
    12: { parent: 5, blockedBy: [{ number: 9, state: 'OPEN' }] } }, {}, withRefs({ 'chore/5-integrate': 'p1' }))
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(await readRevision(world, unitBranch)).toBe('p1')
})

// contract: a delivered blocker with its own work makes the dependent wait, naming the conflict, in plan and in spawn's refusal
test('a conflicting blocker makes its dependent wait, naming the conflict', async ($, on) => {
  const checkout = repository()
  const world = await arrange(on, { 12: { blockedBy: [{ number: 7, state: 'OPEN', labels: ['delivered'] }] } }, {}, checkout)
  await seedFinishedUnit(world, checkout, 'feat/7-parent-work', 7)
  const wait = 'its dependency #7: conflict: label delivered, but branch feat/7-parent-work'
  const plan = (await callModTool($, 'plan')).text
  expect(plan).toContain(wait)
  expect(plan).toContain('#7 (conflict: label delivered, but branch feat/7-parent-work)')
  await expectRefused($, world, wait)
})

// contract: a delivered blocker whose PR facts cannot be read fails the dependent's judgement, naming the read, and is never satisfied
test('a delivered blocker whose PR read fails refuses its dependent, naming the read', async ($, on) => {
  const corrupt: TreeOptions['corrupt'] = (kind, answer) => kind === 'pulls' ? { ...answer, pullRequests: null } : answer
  const world = await arrange(on, { 12: { blockedBy: [{ number: 9, state: 'OPEN', labels: ['delivered'] }] } }, { corrupt })
  expect((await callModTool($, 'plan')).text).toContain('whether its dependency #9 is delivered is unknown: the open PRs are unreadable')
  await expectRefused($, world, 'whether its dependency #9 is delivered is unknown: the open PRs are unreadable')
})

// contract: a delivered blocker whose unit branch cannot be read fails the dependent's judgement, naming the read, and is never satisfied
test('a delivered blocker whose unit branch is unreadable refuses its dependent, naming the read', async ($, on) => {
  const world = await arrange(on, { 12: { blockedBy: [{ number: 9, state: 'OPEN', labels: ['delivered'] }] } })
  world.files.set(`${records}/spawn/9.json`, '{not json')
  const unknown = `whether its dependency #9 is delivered is unknown: the spawn record ${records}/spawn/9.json is unreadable`
  expect((await callModTool($, 'plan')).text).toContain(unknown)
  await expectRefused($, world, unknown)
})

// contract: a delivered blocker that is a branchless container is judged as a container, through its descendants, never dropped
test('a delivered branchless container blocker is judged as a container', async ($, on) => {
  const world = await arrange(on, { 9: { labels: ['delivered'] }, 10: { parent: 9 }, 12: { blockedBy: [{ number: 9, state: 'OPEN' }] } })
  await expectRefused($, world, 'its dependency #9 is a container with no unit branch and open descendants: #10')
})

// contract: an open delivered descendant of a container blocker stays unsettled, so the dependent still waits for it
test('an open delivered descendant keeps its container blocker unsettled', async ($, on) => {
  const world = await arrange(on, { 9: { labels: [] }, 10: { parent: 9, labels: delivered }, 12: { blockedBy: [{ number: 9, state: 'OPEN' }] } })
  await expectRefused($, world, 'its dependency #9 is a container with no unit branch and open descendants: #10')
})

/**
 * Fails the delivered judgement's own reads, the issue read and the open PRs, while armed.
 * @param fault - Whether the reads fail yet.
 * @param fault.isOn - True once they fail.
 * @returns The world's failRun.
 */
function failDeliveredReads(fault: { isOn: boolean }): NonNullable<Options['failRun']> {
  return argv => fault.isOn && argv[0] === 'gh' && argv.some(arg => arg.includes(issueStartFields) || arg.includes('pullRequests(states:OPEN'))
    ? { exitCode: 1, stderr: 'HTTP 502: Bad Gateway' } : undefined
}

/**
 * Spawns issue 12, then labels it delivered and fails the delivered judgement's reads, as a label added while the unit runs.
 * @param $ - The test's engine.
 * @param on - The test's hook registration.
 * @returns The world.
 */
async function spawnThenDeliver($: Engine, on: On): Promise<World> {
  const fault = { isOn: false }
  const issues: Issues = { 12: {} }
  const { world } = await spawnCheap($, on, undefined, { gh: github(issues), failRun: failDeliveredReads(fault) })
  issues[12] = { labels: delivered }
  fault.isOn = true
  // why: an explicit spawn reads the judgement, so its refusal proves the fault holds for the bypass that follows.
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('cannot read #12'), isError: true })
  return world
}

// contract: a spawn of an existing unit whose issue has since been labelled delivered refuses as a conflict before any session is started or reused
test('a conflict on an issue whose unit exists refuses the spawn before any session is started or reused', async ($, on) => {
  const issues: Issues = { 12: {} }
  const { world } = await spawnCheap($, on, undefined, { gh: github(issues) })
  issues[12] = { labels: delivered }
  const starts = herdrRuns(world, 'agent start').length
  const record = world.files.get(`${records}/spawn/12.json`)
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining(`#12: conflict: label delivered, but live unit`), isError: true })
  expect(herdrRuns(world, 'agent start')).toHaveLength(starts)
  expect(world.files.get(`${records}/spawn/12.json`)).toBe(record)
})

// contract: an escalation's resume bypasses the delivered judgement: a live unit whose issue gains delivered while those reads fail is resumed at the raised level
test('escalate_unit resumes a unit whose issue gained delivered while the judgement\'s reads fail', async ($, on) => {
  const world = await spawnThenDeliver($, on)
  expect(await callModTool($, 'escalate_unit', { number: 12, reason: 'an unexpected design decision' })).toMatchObject({ isError: false })
  expect(herdrRuns(world, 'agent start')).toHaveLength(2)
  expect(flagValue(unitArgvs(world)[1], '--effort')).toBe('high')
})

// contract: a unit_prompt assign bypasses the delivered judgement: it is sent to a unit whose issue gained delivered while those reads fail
test('a unit_prompt assign reaches a unit whose issue gained delivered while the judgement\'s reads fail', async ($, on) => {
  const world = await spawnThenDeliver($, on)
  expect(await callModTool($, 'unit_prompt', { number: 12, text: 'Build the store.', kind: 'assign' })).toMatchObject({ isError: false })
  expect(readMail(world, 12).some(mail => mail.kind === 'assign' && mail.body === 'Build the store.')).toBe(true)
})

// contract: follow_up_unit bypasses the delivered judgement: on a unit whose issue gained delivered while those reads fail, it posts its decision and relays its step
test('follow_up_unit relays its step to a unit whose issue gained delivered while the judgement\'s reads fail', async ($, on) => {
  const { world, github: tracker } = await arrangeDelegated(on, 'fix', { failRun: failDeliveredReads({ isOn: true }) })
  tracker.issues.get(3)?.labels.push('delivered')
  become(world, coordinatorId)
  expect(await callModTool($, 'follow_up_unit', relayArgs('follow_up_unit'))).toEqual({ text: expect.stringContaining('decision posted, step relayed'), isError: false })
  expect(readBox(world, delegatedBox, 'new')).toHaveLength(1)
})

// contract: the auto-handoff continuation bypasses the delivered judgement: a unit whose issue carries delivered while those reads fail is rebound and continued
test('the auto-handoff continuation rebinds a unit whose issue is delivered while the judgement\'s reads fail', async ($, on) => {
  const { world } = arrangeUnit(on, ['next'], { issueLabels: { 1: delivered }, failRun: failDeliveredReads({ isOn: true }) })
  await startSession($)
  await turn($, world, 'w')
  await handoffTurn($, world)
  expect(world.chat.id).toBe('next')
  expect(world.prompts).toEqual([continuation])
  expect(world.sessions.get('next')?.handoff).toBeUndefined()
  expect(JSON.parse(world.files.get(spawnFile) ?? '{}')).toMatchObject({ sessionId: 'next' })
})

// contract: merge_child's registered description states that the coordinator applies delivered by hand, and retire_unit's that a retirement never marks an issue delivered
test('merge_child and retire_unit describe the hand-applied delivered label', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator })
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  expect(world.toolDescriptions.get('merge_child')).toContain('after integrating a branch that also delivered another issue\'s work, add delivered to that issue with issue_edit')
  expect(world.toolDescriptions.get('retire_unit')).toContain('A retirement never marks an issue delivered')
})

// contract: the Close-out PR step's text says the PR body also carries a Closes line for each open issue labelled delivered whose work was delivered elsewhere or without code
test('the Close-out PR step names the Closes line of delivered issues', async ($, on) => {
  createWorld(on, { branch: 'feat', ahead: 1 }, { ...pushedCloseOut, prs: [buildPullRequest({ closingIssuesReferences: [{ number: 1 }] })] })
  await startSkill($, 'create-pr')
  expect(await readPromptContext($)).toContain('Closes #<n> for each open issue labelled delivered whose work was delivered elsewhere or without code')
})
