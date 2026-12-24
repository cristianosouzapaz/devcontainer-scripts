import { expect } from 'claude-code/testing'

import { test } from '../support/kit'
import { approvalCommand, noFlow, verifyFile } from '../support/builders'
import { createWorld } from '../support/world'
import type { Options } from '../support/world'

const sessions: [string, Options][] = [
  ['a session with no flow', { session: noFlow }],
  ['a declared unit', { verifyFile }],
]

const commands = [
  ['the script run directly', approvalCommand()],
  ['the script run by its bare name', 'approve-verify.sh 0123456789ab'],
  ['herdr typing into a pane', `herdr pane send-text w1:p2 '${approvalCommand()}'`],
  ['herdr sending keys to a pane', 'herdr pane send-keys w1:p2 approve-verify.sh Enter'],
  ['herdr running it in a pane', `herdr pane run w1:p2 "${approvalCommand()}"`],
  ['herdr prompting an agent with it', `herdr agent prompt unit-1 '! ${approvalCommand()}'`],
] as const

for (const [session, options] of sessions) {
  for (const [name, command] of commands) {
    // contract: no agent command runs the approval script or types it into another terminal or session through herdr, with a declared unit or none
    test(`in ${session}, the Bash guard refuses ${name}`, async ($, on) => {
      createWorld(on, { branch: 'feat' }, { ...options })
      const result = await $.tool.call({ tool: 'Bash', command })
      expect(result.deny).toContain('The Verify config approval is the user\'s alone')
    })
  }
}

test('a subagent\'s Bash call naming the approval script is refused too', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { verifyFile })
  expect((await $.tool.call({ tool: 'Bash', command: approvalCommand(), agentId: 'helper' })).deny).toContain('The Verify config approval is the user\'s alone')
})

test('herdr typing that does not name the approval script is left to the other guards', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { verifyFile })
  for (const command of ['herdr pane send-text w1:p2 hello', 'herdr agent prompt unit-1 \'/flow approve verify 0123456789ab\'']) {
    expect((await $.tool.call({ tool: 'Bash', command })).deny ?? '').not.toContain('The Verify config approval is the user\'s alone')
  }
})
