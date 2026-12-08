import { expect } from 'claude-code/testing'

import { recordWrites, recordsDeny } from '../support/bash-guards'
import { noFlow } from '../support/builders'
import { test } from '../support/kit'
import { createWorld } from '../support/world'

for (const [command, token] of recordWrites.slice(12)) {
  // contract: a write under the records is refused, naming exactly the token that writes and no other cause
  test(`the records guard refuses ${JSON.stringify(command)}, naming \`${token}\``, async ($, on) => {
    createWorld(on, { branch: 'feat' }, { session: noFlow })
    const deny = (await $.tool.call({ tool: 'Bash', command })).deny ?? ''
    expect(deny).toContain(recordsDeny)
    expect(deny).toContain(`This command writes there through \`${token}\`.`)
    for (const [, other] of recordWrites) {
      if (other !== token) expect(deny).not.toContain(`through \`${other}\``)
    }
    expect(deny).not.toContain('cannot be ruled out')
  })
}
