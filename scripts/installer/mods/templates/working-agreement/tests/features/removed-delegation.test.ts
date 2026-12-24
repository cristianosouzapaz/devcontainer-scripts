import { expect } from 'claude-code/testing'
import { coordinator } from '../support/builders'
import { runFlowCommand } from '../support/helpers'
import { test } from '../support/kit'
import { createWorld } from '../support/world'

for (const command of ['lift', 'inbox']) {
  // contract: /flow lift and /flow inbox are not subcommands
  test(`/flow ${command} answers that it is not a subcommand`, async ($, on) => {
    createWorld(on, { branch: 'feat' }, { session: coordinator })
    expect((await runFlowCommand($, command)).text).toMatch(/not a .*subcommand/)
  })
}
