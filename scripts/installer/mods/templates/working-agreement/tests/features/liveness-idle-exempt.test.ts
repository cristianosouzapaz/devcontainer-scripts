import { expect } from 'claude-code/testing'

import { test } from '../support/kit'
import { createWorld, records } from '../support/world'

// group: The Stop record
// contract: the core keeps no Stop record: a main-loop turn start and its Stops, whatever lists they carry, write nothing under dstop/, the delegation layer's bucket, nor under turn-end/
test('a turn start and its Stops write no Stop record in the core', async ($, on) => {
  const world = createWorld(on, { branch: 'main' })
  await world.ready
  await $.turn.start({ text: 'work', turnId: 't1' })
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [{ id: 't1', type: 'shell', status: 'running', description: 'watch CI' }] } as never)
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [], session_crons: [{ id: 'c1', schedule: '0 9 * * *', recurring: true, prompt: 'check' }] } as never)
  expect([...world.files.keys()].filter(path => ['dstop', 'turn-end'].some(bucket => path.startsWith(`${records}/${bucket}/`)))).toEqual([])
})
