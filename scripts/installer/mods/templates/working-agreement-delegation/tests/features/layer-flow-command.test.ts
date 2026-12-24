import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'
import { coordinator, guarded, noFlow } from '../support/builders'
import { inside, readFlowReport, readFlowStatus, readPromptContext, readStatusRow, runFlowCommand, startSession } from '../support/helpers'
import { test } from '../support/kit'
import { coordinatorFile, createWorld, scopeFile } from '../support/world'
import type { World } from '../support/world'

// contract: a bare /flow in a coordinator whose role reads carries the layer's coordinator lines after the core's answer, what it is and the scope it delegates, and opens the pane once
test('a bare /flow in a coordinator carries the layer\'s coordinator lines after the core\'s answer and opens the pane once', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, ...guarded() })
  await startSession($)
  await runFlowCommand($, 'delegate #4')
  const opened = world.opened.length
  const answer = (await runFlowCommand($, '')).text ?? ''
  const core = answer.indexOf('No flow declared (talk).')
  expect({ core, coordinator: answer.indexOf('Coordinator: this session never writes in the repository') > core, delegating: answer.indexOf('Delegating') > core })
    .toEqual({ core: 0, coordinator: true, delegating: true })
  expect(world.opened).toHaveLength(opened + 1)
})

// contract: a coordinator session's prompt context carries the layer's coordinator line, which says that the declaration reminder does not apply
test('a coordinator prompt carries the layer\'s coordinator line', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: coordinator })
  expect(await readPromptContext($)).toContain('This session is the coordinator, so the declaration reminder does not apply')
})

// contract: a session record that still carries the old role key is no coordinator: its prompt gets no coordinator line and its status no coordinator answer
test('a session record written with role is not read as a coordinator', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: coordinator, isRoleLegacy: true })
  expect(await readPromptContext($)).not.toContain('This session is the coordinator')
  expect(await readFlowStatus($)).not.toContain('Coordinator:')
})

// contract: a role record that cannot be read leaves the role unknown, so the coordinator guard denies a call it judges, naming the record
test('an unreadable role record denies a call the coordinator guard judges, naming the record', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  world.files.set(coordinatorFile(world.chat.id), 'not json')
  on('tool.check', () => ({ decision: 'allow' }))
  expect(await $.tool.check({ tool: 'Bash', input: { command: 'python -c "print(1)" > out' } }))
    .toMatchObject({ decision: 'deny', reason: expect.stringContaining(coordinatorFile(world.chat.id)) })
})

for (const [held, session, isCarried] of [['a coordinator', coordinator, true], ['a session without a role record', noFlow, false]] as const) {
  // group: A session change carries the role
  // contract: at a session change a coordinator keeps its role under the new id, and a session that held no role record gains none
  test(`a session change after ${held} leaves the new id ${isCarried ? 'a coordinator' : 'no coordinator'}`, async ($, on) => {
    const world = createWorld(on, { branch: 'feat' }, { session })
    on('tool.check', () => ({ decision: 'allow' }))
    const state = world.sessions.get(world.chat.id)
    if (state) world.seedChat('next', structuredClone(state))
    world.chat.id = 'next'
    const checked = await $.tool.check({ tool: 'Bash', input: { command: 'touch out' } })
    const isGuarded = 'reason' in checked && String(checked.reason).includes('the coordinator\'s read allowlist')
    expect({ isGuarded, role: world.files.has(coordinatorFile('next')) }).toEqual({ isGuarded: isCarried, role: isCarried })
  })
}

// why: one row per display, so each assertion gets a red of its own.
/**
 * Seeds a session with no flow whose role record cannot be read, inside herdr.
 * @param on - The test's handler registrar.
 * @returns The world and the role record's path.
 */
function seedUnreadableRole(on: On): { world: World; file: string } {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, herdrEnv: inside })
  const file = coordinatorFile(world.chat.id)
  world.files.set(file, 'not json')
  return { world, file }
}

// group: An unreadable role is shown as unknown
// contract: a bare /flow in a session whose role cannot be read says after the core's answer that the role is unknown, naming the record
test('a bare /flow with an unreadable role answers that the role is unknown', async ($, on) => {
  const { file } = seedUnreadableRole(on)
  expect((await runFlowCommand($, '')).text).toContain(`role unknown: the coordinator role ${file}`)
})

// contract: a prompt in a session whose role cannot be read says the role is unknown, naming the record, and that /flow report shows it
test('a prompt says the role is unknown, naming the unreadable record', async ($, on) => {
  const { file } = seedUnreadableRole(on)
  expect(await readPromptContext($)).toMatch(new RegExp(`role unknown: the coordinator role ${file}.*; the coordinator guards deny every call they judge until it reads\\. Say so in your next report unless you already did, to your coordinator in a delegated unit and to the user otherwise; /flow report shows it until it clears\\.`))
})

// contract: /flow report of a session whose role cannot be read says the role is unknown, naming the record, then its own rows, and never the delegated issues' report
test('/flow report says the role is unknown and gives no report of issues', async ($, on) => {
  const { file } = seedUnreadableRole(on)
  const report = await readFlowReport($)
  expect(readStatusRow(report, 'Flow')).toContain(`role unknown: the coordinator role ${file}`)
  expect(readStatusRow(report, 'Delegation')).toBe('Delegation  not delegated')
  expect(report).not.toContain('This coordinator delegates')
})

// contract: a coordinator's prompt whose own scope cannot be read says so beside the coordinator line, naming the scope record
test('a coordinator\'s prompt says its own scope cannot be read', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator })
  world.files.set(scopeFile('sid'), '{')
  const context = await readPromptContext($)
  expect(context).toContain('This session is the coordinator, so the declaration reminder does not apply')
  expect(context).toContain(`Delegating: unreadable · the delegation scope ${scopeFile('sid')} is unreadable: `)
  expect(context).toMatch(/Delegating: unreadable .*\. Say so in your next report unless you already did/)
})

// contract: /flow status of a session whose role cannot be read says the role is unknown, naming the record
test('/flow status says the role is unknown, naming the unreadable record', async ($, on) => {
  const { file } = seedUnreadableRole(on)
  expect(await readFlowStatus($)).toContain(`role unknown: the coordinator role ${file}`)
})

// contract: the description the engine renders of each core tool the layer has a rule on is the text it was given, then the layer's rule
test('the issue tools and milestone are described by the text given, then the layer\'s rule on it', async ($, on) => {
  createWorld(on, { branch: 'main' }, { session: coordinator })
  // why: the engine renders the description beneath the plugins, so the test answers with the text the layer's hooks pass down.
  on('tool.describe', (_$, e) => ({ description: e.description }))
  const describe = async (tool: string): Promise<string> =>
    (await $.tool.describe({ tool: `mcp__working-agreement__${tool}`, description: 'The write.', provider: { plugin: 'working-agreement', tier: 'user' } })).description
  expect(await describe('issue_create')).toMatch(/^The write\. .*create the issue as needs-triage, post the decision on it with issue_comment/s)
  expect(await describe('issue_edit')).toMatch(/^The write\. .*rests on a required delegated decision posted on the issue first with issue_comment/s)
  expect(await describe('issue_edit')).toContain('Removing the delegated-review label is refused')
  expect(await describe('issue_close')).toBe('The write. The closing comment may not start with "## Delegated".')
  expect(await describe('issue_comment')).toMatch(/^The write\. A coordinator's GitHub write channel\./)
  expect(await describe('milestone')).toBe('The write. Not available to the coordinator.')
})
