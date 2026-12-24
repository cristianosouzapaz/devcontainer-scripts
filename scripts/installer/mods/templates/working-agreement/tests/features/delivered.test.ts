import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'
import { continuation, handoffTurn } from '../support/auto-handoff'
import { buildPullRequest, pushedCloseOut } from '../support/builders'
import { inside, readPromptContext, startSkill } from '../support/helpers'
import { createHerdr } from '../support/herdr'
import type { TreeOptions } from '../support/hierarchy'
import { test } from '../support/kit'
import { nounCaller } from '../support/noun-caller'
import type { ProgressCase } from '../support/progress-fixtures'
import { buildGithub, createProgressWorld, observeIn, projectModel } from '../support/progress-world'
import { queueHandoff } from '../support/transient-handoff'
import { createWorld, markSpawned } from '../support/world'
import type { Options, World } from '../support/world'

/** Issue 12's labels once it is delivered. */
const delivered = ['ready-for-agent', 'delivered']
/**
 * Observes the Flow pane over these issues under roadmap issue 1, wording each row as `#n text`, from a session inside herdr by default.
 * @param on - The test's hook registration.
 * @param issues - The issues under the roadmap.
 * @param tree - The open PRs.
 * @param options - The world's herdr and faults, beside an empty herdr host.
 * @param seed - Seeds the world's records before the pane observes it.
 * @returns The rows.
 */
async function observePane(on: On, issues: ProgressCase['issues'], tree: TreeOptions = {}, options: Options = {}, seed?: (world: World) => void): Promise<string[]> {
  const trunk = 'chore/1-integrate'
  const progressCase: ProgressCase = { name: 'delivered', issues: { 1: { labels: ['roadmap'], milestone: '4.4.3' }, ...issues }, expected: { roadmap: { kind: 'none' },
    milestone: null, trunk: null, done: 0, total: 0, decisionsOpen: false, rows: [] }, graph: { commits: { m0: { parents: [], subject: 'root' }, T0: { parents: ['m0'], subject: 'trunk start' } },
    refs: { main: 'm0', [trunk]: 'T0' }, created: { [trunk]: 'main' }, moved: [trunk], cuts: { [trunk]: 'm0' } } }
  const world = await createProgressWorld(on, progressCase, { gh: buildGithub(progressCase, tree), herdrEnv: inside, herdrReply: createHerdr({ workspaces: [] }), ...options })
  seed?.(world)
  const model = await observeIn(world)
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

for (const [name, options] of [
  ['a unit of it runs with no branch', { herdrReply: createHerdr({ workspaces: [{ id: 'w5', label: 'wa-spawn:12', path: '/wt/12-spawn-a-unit', agent: { status: 'idle', name: 'issue-12' } }] }) }],
  ['the session runs in no unit host', { herdrEnv: {} }],
] satisfies [string, Options][]) {
  // contract: the Progress view judges the delivered label by the unit branch and the open PRs alone and asks no unit host, so a unit that runs with no branch, which plan still names, and a session in no host both read delivered
  test(`the pane reads a delivered issue as delivered while ${name}, asking no host`, async (_$, on) => {
    const hosted = { calls: 0 }
    const reply = options.herdrReply
    const rows = await observePane(on, { 12: { parent: 1, labels: ['delivered'] } }, {}, { ...options, herdrReply: args => { hosted.calls += 1; return reply?.(args) ?? '' } },
      world => { markSpawned(world, [12], 'sid', () => '/wt/12-spawn-a-unit') })
    expect({ rows, calls: hosted.calls }).toEqual({ rows: ['#12 delivered'], calls: 0 })
  })
}

// contract: when the open PRs cannot be read, the Flow pane marks only the delivered-labelled rows unknown, and an unlabelled row still renders its own verdict
test('a failed open-PR read marks only labelled rows unknown in the pane', async (_$, on) => {
  const corrupt: TreeOptions['corrupt'] = (kind, answer) => kind === 'pulls' ? { ...answer, pullRequests: { nodes: [] } } : answer
  const rows = await observePane(on, { 12: { parent: 1, labels: ['delivered'] }, 13: { parent: 1, labels: ['ready-for-agent'] } }, { corrupt })
  expect(rows).toEqual([expect.stringContaining('#12 ? the open PRs are unreadable'), expect.stringMatching(/^#13 /)])
  expect(rows[1]).not.toContain('?')
})

/**
 * Fails the delivered judgement's own read, the open PRs.
 * @param argv - The command.
 * @returns GitHub's failure, or undefined for any other command.
 */
const failOpenPulls: NonNullable<Options['failRun']> = argv => argv[0] === 'gh' && argv.some(arg => arg.includes('pullRequests(states:OPEN'))
  ? { exitCode: 1, stderr: 'HTTP 502: Bad Gateway' } : undefined

// contract: an automatic handoff bypasses the delivered judgement: a unit whose issue carries delivered while that judgement's read fails is carried to the next session and continued
test('an automatic handoff continues a unit whose issue is delivered while the judgement\'s read fails', { plugins: [nounCaller] }, async ($, on) => {
  const world = await queueHandoff($, on, { issueLabels: { 1: delivered }, failRun: failOpenPulls })
  await handoffTurn($, world)
  expect(world.chat.id).toBe('next')
  expect(world.prompts).toEqual([continuation])
  expect(world.sessions.get('next')?.unit).toEqual({ branch: 'feature', issues: [1] })
  expect(world.sessions.get('next')?.handoff).toBeUndefined()
})

// contract: the Close-out PR step's text says the PR body also carries a Closes line for each open issue labelled delivered whose work was delivered elsewhere or without code
test('the Close-out PR step names the Closes line of delivered issues', async ($, on) => {
  createWorld(on, { branch: 'feat', ahead: 1 }, { ...pushedCloseOut, prs: [buildPullRequest({ closingIssuesReferences: [{ number: 1 }] })] })
  await startSkill($, 'create-pr')
  expect(await readPromptContext($)).toContain('Closes #<n> for each open issue labelled delivered whose work was delivered elsewhere or without code')
})
