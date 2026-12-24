import { expect } from 'claude-code/testing'

import { arrange, beginMarker, countSkips, relaySkip, skipChoice } from '../support/delegated-step'
import { enterOwnPrompt } from '../support/helpers'
import { test } from '../support/kit'
import { become, mailNudge } from '../support/mail'

/** The hidden marker a write appends, as GitHub stores it. */
const markerPattern = /\n<!-- wa-write:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12} -->$/

// group: the marker is invisible
// contract: a delegated decision posted with the marker as its last line on GitHub is checked and applied by the unit's mod through its injection exactly as composed: its kind, reasoning, Choice and hash read through the marker
test('a decision posted with the marker is applied by the unit as composed', async ($, on) => {
  const { world, github } = await arrange(on, 'fix')
  const step = await relaySkip($, world)
  expect(github.comments.at(-1)?.body).toMatch(markerPattern)
  become(world, 'sid')
  const context = await enterOwnPrompt($, mailNudge)
  expect(context).toContain(beginMarker)
  expect(context).toContain(skipChoice)
  expect(context).not.toContain(step.body)
  expect(countSkips(world)).toBe(1)
})
