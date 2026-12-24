import { expect } from 'claude-code/testing'

import { callModTool } from '../support/helpers'
import { test } from '../support/kit'
import { changed } from '../support/verify-step'
import { createWorld, seedDelegation } from '../support/world'

// contract: the layer answers its own tools above the core, which holds a Stop for a stale Verify only after a call it saw: a delegated unit's turn whose only calls are send and commit hands the core none and ends without a block, while any other tool's call passes down
test('a delegated unit\'s turn whose only calls are the layer\'s tools hands the core none of them and ends without a block', async ($, on) => {
  const passed: string[] = []
  on('tool.call', { tool: /^(?:mcp__working-agreement-delegation__(?:send|commit)|Read)$/ }, (_$, e, next) => {
    passed.push(e.tool)
    return next(e)
  })
  const world = createWorld(on, { ...changed })
  seedDelegation(world, 'coord', [1])
  await $.turn.start({ text: 'report', turnId: 't' })
  expect((await callModTool($, 'send', { kind: 'inform', body: 'Working on it.' })).isError).toBe(false)
  await callModTool($, 'commit', { message: 'feat: x' })
  expect(passed).toEqual([])
  expect((await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never)).block).toBeUndefined()
  await $.tool.call({ tool: 'Read', file_path: '/repo/src/a.ts' } as never)
  expect(passed).toEqual(['Read'])
})
