import { expect } from 'claude-code/testing'

import { noFlow } from '../support/builders'
import { startSession } from '../support/helpers'
import { test } from '../support/kit'
import { createWorld } from '../support/world'

/** Every tool the delegation layer registers. */
const layerToolNames = ['merge_child', 'commit', 'merge_parent', 'send', 'plan', 'spawn', 'unit_prompt', 'unit_read', 'approve_unit', 'skip_unit', 'follow_up_unit', 'retire_unit', 'escalate_unit']

// contract: the delegation layer registers exactly its merge, commit, mail, plan and unit tools at the session start, each in front of ToolSearch, never deferred behind it
test('the merge tools, commit, send, plan and the unit tools register in front of ToolSearch', async ($, on) => {
  const { registeredTools } = createWorld(on, { branch: 'feat' }, { session: noFlow })
  await startSession($)
  const byName = (a: { name: string }, b: { name: string }): number => a.name.localeCompare(b.name)
  expect([...registeredTools].sort(byName)).toEqual(layerToolNames.map(name => ({ name, isDeferred: false })).sort(byName))
})
