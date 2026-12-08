import { expect } from 'claude-code/testing'

import { test } from '../../support/kit'
import { buildWriteCall } from '../../support/builders'
import { declareFlow } from '../../support/helpers'
import { createWorld } from '../../support/world'

// why: with git answering, these feature-branch writes are allowed, so a deny below comes from the failing read alone.
const atCode = { unit: { skills: ['grilling', 'to-spec'] } }
const write = buildWriteCall('src/a.ts')

test('a repository write is denied when git cannot be run', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { ...atCode, failing: 'git' })
  expect((await $.tool.call(write)).deny).toContain('the git common directory is unreadable')
})

test('declare_flow is denied when the session cannot be read', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { ...atCode, failing: 'git rev-parse --path-format=absolute --git-common-dir' })
  expect((await declareFlow($, 'fix', [3])).deny).toContain('the git common directory is unreadable')
})

test('a scratch write is also denied when git cannot be run', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { failing: 'git' })
  expect((await $.tool.call(buildWriteCall('/tmp/notes.md'))).deny).toContain('the git common directory is unreadable')
})
