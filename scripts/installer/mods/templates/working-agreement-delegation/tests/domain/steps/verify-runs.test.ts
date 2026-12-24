import { expect } from 'claude-code/testing'

import { enterOwnPrompt } from '../../support/helpers'
import { test } from '../../support/kit'
import { mailBox, mailNudge, unitAt } from '../../support/mail'
import { createWorld, markSpawned } from '../../support/world'

// contract: where nothing beneath blocks the Stop, a nudge turn that found no mail at its prompt is blocked at its Stop with the mail that arrived since, alone, and the next turn's Stop adds no mail block
test('an empty nudge turn whose Stop finds late mail blocks with that mail alone, and the next turn\'s Stop adds none', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' })
  markSpawned(world, [1])
  const stop = async (): Promise<string | undefined> => (await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never)).block
  expect(await enterOwnPrompt($, mailNudge)).toContain('No mail is waiting')
  await $.turn.start({ text: 'nudge', turnId: 't' })
  world.files.set(`${mailBox(1)}/new/late.1.json`, JSON.stringify({ v: 2, id: 'late', kind: 'inform', from: 'coordinator-coord', to: unitAt(1), issue: 1, in_reply_to: '',
    seq: 1, created_at: '2026-11-09T00:00:00.000Z', expects: '', attempt: 1, body: 'Late news.', refs: [], author: 'agent', options: [] }))
  expect(await stop()).toMatch(/^\[working-agreement-delegation\] Mail for this session \(1\)[\s\S]*\nLate news\.$/)
  await enterOwnPrompt($, 'go on')
  await $.turn.start({ text: 'go on', turnId: 't2' })
  expect(await stop()).toBeUndefined()
})
