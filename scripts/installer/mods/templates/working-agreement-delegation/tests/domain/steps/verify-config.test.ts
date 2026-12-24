import { expect } from 'claude-code/testing'

import { test } from '../../support/kit'
import { changed } from '../../support/verify-step'
import { createWorld } from '../../support/world'

/** What the core's Verify answers while the user has not approved its config. */
const unapproved = 'Config not approved. Stop: the user approves it from their own terminal, never from a session: bash approve. End your turn and ask the user to run it.'
/** What the layer adds to it: a delegated unit's way to the user. */
const unitRoute = 'In a delegated unit, send a question to the coordinator naming that command, then end your turn: its message after the approval wakes this session to call the verify tool again.'

for (const [name, answer, expected] of [
  ['starts with the unapproved config is followed by a delegated unit\'s way to the user', unapproved, `${unapproved}\n${unitRoute}`],
  ['only names the unapproved config further in is left as it is', `The gate says: ${unapproved}`, `The gate says: ${unapproved}`],
] as const) {
  // contract: the layer adds a delegated unit's way to the user, the coordinator, after a Verify answer only when that answer starts by saying the config is not approved
  test(`a Verify answer that ${name}`, async ($, on) => {
    on('tool.call', { tool: 'mcp__working-agreement__verify' }, () => ({ result: answer }))
    createWorld(on, { ...changed }, { core: 'noun' })
    expect((await $.tool.call({ tool: 'mcp__working-agreement__verify' })).result).toBe(expected)
  })
}
