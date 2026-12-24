import { expect } from 'claude-code/testing'
import type { Next } from 'claude-code'

import { readHandoffHold } from '../../hooks/core/mail-delivery'
import { handleLayerPromptSubmit } from '../../hooks/handlers/delegation-prompt'
import { underTest } from '../../.claude-plugin/types/working-agreement/tests/support/under-test'
import { arrangeUnit, spawnFile } from '../support/auto-handoff'
import { runHandoffTurnDirect, startDirectHandoff } from '../support/auto-handoff-run'
import { test } from '../support/kit'
import { readSpawnRecord } from '../support/spawn'

/** How the layer opens each of the two standing lines of a delegated unit. */
const delegatedLead = '[working-agreement-delegation] This unit is delegated: '

// contract: the first prompt of a handed-off unit's new session, whose spawn record still names the session before it, carries the unit's delegation lines, each once, and leaves the record naming the new session
test('a handed-off unit\'s first prompt carries its delegation lines once', async (_$, on) => {
  const { world } = arrangeUnit(on)
  const spawned = world.files.get(spawnFile)!
  // why: the turn end rebinds the record too, so it cannot read it here, and the prompt's own rebind is the one tested.
  const direct = await startDirectHandoff(world, async () => { world.files.set(spawnFile, '{') })
  await runHandoffTurnDirect(direct)
  world.files.set(spawnFile, spawned)
  const before = readSpawnRecord(world, 1).sessionId
  const entered = await handleLayerPromptSubmit(direct.harness.port, { text: 'go on', wait: false, origin: { kind: 'composer' } } as never,
    async event => ({ text: event.text, context: event.context }))
  const lines = entered.context ?? []
  const count = (text: string): number => lines.filter(line => line.startsWith(`${delegatedLead}${text}`)).length
  expect({ before, steps: count('the user\'s steps'), decisions: count('never stop for a user decision'), repeated: lines.length - new Set(lines).size, after: readSpawnRecord(world, 1).sessionId })
    .toEqual({ before: 'sid', steps: 1, decisions: 1, repeated: 0, after: 'next' })
})

// contract: the continuation of a unit that is being retired is blocked, naming the retirement, only after the core noted that it entered, so the session's mail is no longer held for it
test('a retiring unit\'s blocked continuation leaves its session\'s mail free', async (_$, on) => {
  const { world } = arrangeUnit(on)
  const direct = await startDirectHandoff(world, async () => {
    world.files.set(spawnFile, JSON.stringify({ ...readSpawnRecord(world, 1), retiring: 'r1' }))
  })
  await runHandoffTurnDirect(direct)
  const { port } = direct.harness
  const held = (await readHandoffHold(port)).isMailFrozen
  const continuation = world.prompts.at(-1) ?? ''
  const answered = await underTest.load.enterPrompt(port, { prompt: continuation, permission_mode: 'default' } as never, (async () => ({})) as unknown as Next<'classic.UserPromptSubmit'>)
  expect({ held, block: answered.block, after: (await readHandoffHold(port)).isMailFrozen })
    .toEqual({ held: true, block: expect.stringContaining('retirement r1 is unfinished'), after: false })
})
