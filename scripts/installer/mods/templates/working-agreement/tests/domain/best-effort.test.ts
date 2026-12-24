import { expect } from 'claude-code/testing'

import { logStep } from '../../hooks/core/best-effort'
import { test } from '../support/kit'
import { createTestPort, createWorld } from '../support/world'

// contract: logStep answers nothing, whatever its step returns, and logs each failed step once to the debug log, naming its operation and the error
test('a logged step answers nothing and logs its failure with its operation', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat' }, {})
  const port = createTestPort(world)
  expect(await logStep(port, 'kept step', async () => 'value')).toBeUndefined()
  expect(await logStep(port, 'broken step', async () => { throw new Error('disk full') })).toBeUndefined()
  expect(world.logs.filter(log => log.to === 'debug' && log.text.includes(' step failed: ')).map(log => log.text))
    .toEqual(['working-agreement: broken step failed: disk full'])
})
