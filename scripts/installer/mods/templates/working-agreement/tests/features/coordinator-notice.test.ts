import { expect } from 'claude-code/testing'
import { handoffResumeLead } from '../../hooks/features/handoff'
import { approvalCommand, buildChanged, verifyFile } from '../support/builders'
import { advanceTicks, callModTool, endTurn, inside, peerPrompt, startSession } from '../support/helpers'
import { test } from '../support/kit'
import { childCheckout, parChild } from '../support/parallel-worktrees'
import { createWorld } from '../support/world'
import type { World } from '../support/world'

/** A peer's prompt that carries one nudge, as it wakes a session for its mail. */
const nudge = peerPrompt('mail 0e1.1 for 1')

/**
 * Builds child `a`, a unit at Code cut from `par`, inside herdr.
 * @param on - The test's engine hooks.
 * @returns The world.
 */
const createChild = (on: Parameters<typeof createWorld>[0]): World =>
  createWorld(on, childCheckout(), { ...parChild(), herdrEnv: inside, unit: { base: 'p1', baseBranch: 'par' } })

// contract: R2 — none of the ordinary prompts counts as the mod's own prompt: each enters without the flow line the mod adds to its own, which the handoff continuation gets
test('ordinary prompts enter without the flow line the mod\'s own prompt gets', async ($, on) => {
  createChild(on)
  const enter = async (prompt: string): Promise<string> =>
    ((await $.classic.UserPromptSubmit({ prompt, permission_mode: 'default' } as never)) as { additionalContext?: string[] }).additionalContext?.join('\n') ?? ''
  expect(await enter(`${handoffResumeLead}/tmp/handoff.md. Read it first, then follow its suggested skills.`)).toContain('current step:')
  for (const prompt of [`${nudge}\nAnd do this too.`, '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n<summary>Background command "make" completed</summary>\n</task-notification>',
    '<task-notification>\n<task-id>m1</task-id>\n<status>failed</status>\n<summary>Monitor "other feed" script failed (exit 3)</summary>\n</task-notification>',
    '[Cross-session delivery notice] Do not resend now: one of your messages to another session was dropped at that session\'s inbox.']) {
    expect({ prompt, hasFlowLine: (await enter(prompt)).includes('current step:') }).toEqual({ prompt, hasFlowLine: false })
  }
})

// contract: a peer prompt entering inside a running turn leaves the session's own state sound: three ticks later the view the pane shows has no Process row
test('a peer prompt entering inside a running turn leaves no Process row on the pane', async ($, on) => {
  const world = createChild(on)
  await startSession($)
  await $.turn.start({ text: 'work', turnId: 't' })
  await $.classic.UserPromptSubmit({ prompt: nudge, permission_mode: 'default' } as never)
  await advanceTicks(world, 3)
  // why: a session that published no view reads undefined, never an empty list.
  expect(world.views.at(-1)?.notes.filter(note => note.key === 'Process')).toEqual([])
})

// contract: Verify on a config the user has not approved names the command that approves it, and the approval wakes nothing by itself: two ticks later the session was submitted no prompt, and the verify tool, called again, passes
test('an approval of the Verify config submits no prompt, and Verify called again passes', async ($, on) => {
  const world = createWorld(on, buildChanged(), { verifyFile })
  await startSession($)
  await $.turn.start({ text: 'work', turnId: 't' })
  expect((await callModTool($, 'verify')).text).toContain(approvalCommand())
  await endTurn($)
  world.approveConfig(verifyFile)
  await advanceTicks(world, 2)
  expect(world.prompts).toEqual([])
  expect((await callModTool($, 'verify')).text).toContain('Verify passed')
})
