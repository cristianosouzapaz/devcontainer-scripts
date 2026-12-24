import { expect } from 'claude-code/testing'
import { coordinator, noFlow } from '../support/builders'
import { endTurn, inside, mountPane, readPromptContext, runFlowCommand, startSession } from '../support/helpers'
import { test } from '../support/kit'
import { coordinatorFile, createWorld } from '../support/world'
import { issueToolSchemas } from '../../hooks/domain/issue-fields'

// contract: a /flow subcommand neither the core nor the delegation layer answers is named as one the core does not know, and nothing ran
test('/flow frobnicate answers that the core does not know it and that nothing ran', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  expect((await runFlowCommand($, 'frobnicate')).text).toBe('/flow frobnicate is not a subcommand the core knows: nothing ran.')
})

// contract: a bare /flow in a session with no flow answers that none is declared and names no coordinator, even beside the role record that makes the session one, and opens the pane once, on the no-flow view with its Progress button
test('a bare /flow with no flow names no coordinator and opens the pane once, with its Progress button', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator })
  await startSession($)
  const opened = world.opened.length
  const answer = (await runFlowCommand($, '')).text
  expect(answer).toMatch(/^No flow declared \(talk\)\./)
  expect(answer).not.toMatch(/coordinator/i)
  expect(world.opened).toHaveLength(opened + 1)
  const ui = await mountPane($)
  expect((await ui.findAll({ type: 'Button' })).map(button => button.props['hotkey'])).toEqual(['p'])
  await ui.unmount()
})

// contract: the prompt context of a session with no flow carries the core's no-flow line and names no coordinator, even beside the role record that makes the session one
test('a prompt with no flow carries the core\'s neutral no-flow line and names no coordinator', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: coordinator })
  const context = await readPromptContext($)
  expect(context).toContain('No flow is declared.')
  expect(context).not.toMatch(/coordinator/i)
})

// contract: the sidebar of a session whose role cannot be read names no role, which the core never reads
test('the herdr label names no role when the role cannot be read', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, herdrEnv: inside })
  world.files.set(coordinatorFile(world.chat.id), 'not json')
  await endTurn($)
  expect(world.herdrCalls.at(-1)?.argv).toContain('flow_unit=')
})

// contract: no field the core describes for an issue tool names a rule of the delegation layer, such as its delegated-review label
test('the fields of the issue tools name no delegation rule', () => {
  const fields = JSON.stringify(issueToolSchemas)
  expect(fields).toContain('triage, type, priority and wayfinder:* labels are refused')
  expect(fields).not.toMatch(/coordinator|delegat/i)
})

// contract: the description the core registers each issue tool and milestone with opens with the write only that tool makes, and carries no rule of the delegation layer
test('the issue tools and milestone describe the core\'s write, with no delegation rule', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: noFlow })
  await startSession($)
  for (const [tool, write] of [['issue_create', 'create a GitHub issue'], ['issue_edit', 'edit a GitHub issue'], ['issue_close', 'close a GitHub issue'],
    ['issue_comment', 'comment on a GitHub issue'], ['milestone', 'create or close a GitHub milestone']] as const) {
    const description = world.toolDescriptions.get(tool)
    expect(description).toMatch(new RegExp(`^The only way to ${write}`))
    expect(description).not.toMatch(/coordinator|delegat/i)
  }
})
