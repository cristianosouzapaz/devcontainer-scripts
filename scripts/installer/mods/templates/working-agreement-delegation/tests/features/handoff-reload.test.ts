import { expect } from 'claude-code/testing'

import { arrangeUnit, continuation, deliver, unitBox } from '../support/auto-handoff'
import { completeTurnDirect, enterDirect, startDirectHandoff, startTurnDirect, stopDirect, writeHandoffDocument } from '../support/auto-handoff-run'
import { test } from '../support/kit'
import { readBox } from '../support/mail'
import { reloadModule } from '../support/reload'
import { handoffTurnText } from '../support/world'

// contract: while op 1 names a /handoff turn and this load saw no turn start, as after a reload, a unit's Stop takes no mail and adds no block; nor does one after that turn's end, while op 1 still answers the mail frozen; the continuation's prompt delivers it
test('an adopted /handoff turn\'s Stop takes no mail, nor does a later one before the continuation, which delivers it', async (_$, on) => {
  const { world } = arrangeUnit(on)
  const { harness } = await startDirectHandoff(world)
  await startTurnDirect(harness, 'h', handoffTurnText(world))
  await reloadModule(harness)
  deliver(world, 'm1', 'Hello.')
  const adopted = await stopDirect(harness)
  await writeHandoffDocument(harness)
  await completeTurnDirect(harness, 'h')
  const ended = await stopDirect(harness)
  const unread = readBox(world, unitBox, 'new').length
  const entered = await enterDirect(harness, continuation)
  expect({ adopted, ended, unread, isDelivered: entered.includes('Hello.'), left: readBox(world, unitBox, 'new').length })
    .toEqual({ adopted: '{}', ended: '{}', unread: 1, isDelivered: true, left: 0 })
})
