import { expect } from 'claude-code/testing'
import { diagnoseRuns } from '../support/builders'
import { runFlowCommand } from '../support/helpers'
import { test } from '../support/kit'
import { createWorld, records } from '../support/world'

/** The unit of issue 3, a Fix waiting at Diagnose with its red run. */
const waiting = { identity: { branch: 'fix/3-bug', issues: [3] }, skills: [], verifyRuns: [], runs: [diagnoseRuns[0]!] }
/** The session record of that unit's session. */
const atDiagnose = { flow: 'fix', issues: [3], info: { 3: { title: 'bug', labels: ['ready-for-agent'] } }, units: [waiting] }

// contract: a typed /flow skip whose step record lands while its copy on disk fails keeps the step in the unit's steps, and its reply never says it was not recorded or is unknown: the session write landed and the tick publishes the copy again
test('a typed skip whose step record\'s disk copy fails is recorded and never said to be lost', async ($, on) => {
  const copy = `${records}/s/sid.json`
  const world = createWorld(on, { branch: 'fix/3-bug' }, { session: atDiagnose, renameFails: target => target === copy })
  const reply = (await runFlowCommand($, 'skip diagnose no command reproduces it')).text
  expect(reply).toContain('Skipped Diagnose: no command reproduces it')
  expect((world.sessions.get('sid')?.units ?? []).flatMap(unit => unit.steps ?? [])).toContain('/flow skip diagnose')
  expect(world.files.has(copy)).toBe(false)
  expect(reply).not.toContain('was not recorded in the unit\'s steps')
  expect(reply).not.toContain('could not confirm whether it was recorded in the unit\'s steps')
})

// contract: a typed /flow skip whose step record misses says it was not recorded, reading back only the unit the write was for, never an earlier unit of the session holding the same command
test('a typed skip whose step record misses counts only the unit the write was for', async ($, on) => {
  const step = '/flow skip diagnose'
  const earlier = { identity: { branch: 'fix/3-earlier', issues: [3] }, skills: [], verifyRuns: [], runs: [], steps: [step] }
  createWorld(on, { branch: 'fix/3-bug' }, { session: { ...atDiagnose, units: [earlier, waiting] },
    missSessionWrite: value => value.units.some(unit => unit.identity.branch === 'fix/3-bug' && unit.steps?.includes(step)) })
  const reply = (await runFlowCommand($, 'skip diagnose no command reproduces it')).text
  expect(reply).toContain('Skipped Diagnose: no command reproduces it')
  expect(reply).toContain('it was not recorded in the unit\'s steps (')
  expect(reply).not.toContain('it was recorded in the unit\'s steps')
})
