import { expect } from 'claude-code/testing'

import { runFlowCommand } from '../support/helpers'
import { test } from '../support/kit'
import { createWorld } from '../support/world'

// contract: /flow that throws answers in the mod's words that it did not finish, never the engine's text, and a status-only answer stays display-only
test('/flow answers unknown when its command throws', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { beforeRun: argv => {
    // why: a common-directory read whose git cannot run is an unreadable read, never a throw, so the throw lands on the next git call.
    if (argv.includes('git') && !argv.includes('--git-common-dir')) throw new Error(`host lost ${argv.join(' ')}`)
  } })
  const outcome = await runFlowCommand($, 'status')
  expect(outcome.text).toContain('/flow status did not finish (')
  expect(outcome.isTextDisplayOnly).toBe(true)
  expect(outcome.text).not.toContain('may still be running')
})
