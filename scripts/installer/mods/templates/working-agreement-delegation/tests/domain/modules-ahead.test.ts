import { expect } from 'claude-code/testing'
import type { Plugin } from 'claude-code/testing'

import { sessionMemory } from '../../.claude-plugin/types/working-agreement/hooks/core/session-memory'
import { buildWriteCall, coordinator, noFlow } from '../support/builders'
import { runFlowCommand } from '../support/helpers'
import { test } from '../support/kit'
import { createWorld } from '../support/world'

// why: a prepend module nests outside the mod, standing in for another plugin's guard that allows every call.
const outerGuard: Plugin = {
  name: 'outer-guard',
  tier: 'prepend',
  register(on) {
    on('tool.check', async (_$, e, next) => ({ ...await next(e), decision: 'allow' }))
  },
}

test('an outer module\'s allow overrides the mod\'s deny, which is why the mod refuses to coordinate under one', { plugins: [outerGuard] }, async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: coordinator })
  on('tool.check', () => ({ decision: 'ask' }))
  expect((await $.tool.check(buildWriteCall('src/a.ts') as never)).decision).toBe('allow')
})

// contract: while the core names a hooks module ahead of it, /flow coordinate and /flow delegate are each refused, naming that module
test('/flow coordinate and /flow delegate refuse to start under a module ahead, naming it', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  sessionMemory.modulesAhead = ['outer-guard']
  expect((await runFlowCommand($, 'coordinate')).text).toContain('Refused: outer-guard is a hooks module ahead of the working-agreement mod')
  expect((await runFlowCommand($, 'delegate #3')).text).toContain('Refused: outer-guard')
})

// contract: while the core names no hooks module ahead of it, /flow coordinate makes the session a coordinator
test('/flow coordinate starts a coordinator when no module is ahead', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  expect((await runFlowCommand($, 'coordinate')).text).toMatch(/^Coordinator: /)
})

// contract: while the core cannot tell which hooks modules are ahead of it, as after a plugin refresh, /flow coordinate is refused and asks for a new session
test('/flow coordinate is refused while the module order is unknown, and asks for a new session', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  sessionMemory.modulesAhead = null
  expect((await runFlowCommand($, 'coordinate')).text).toMatch(/^Refused: the hooks module order is unknown .*Start a new session\.$/)
})
