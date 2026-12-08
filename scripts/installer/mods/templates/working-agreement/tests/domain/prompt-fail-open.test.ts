import { expect } from 'claude-code/testing'

import { test } from '../support/kit'
import { readPromptContext } from '../support/helpers'
import { createWorld } from '../support/world'

// why: the declared session's cancel state is read from engine state first, so the failed common-directory read leaves it unknown and the prompt carries that line instead of the flow-state notice.
const notice = 'whether this unit owes a cancel is unknown'
const atCode = { unit: { skills: ['grilling', 'to-spec'] }, failing: 'git rev-parse --path-format=absolute --git-common-dir' }

test('a prompt goes through with the notice when the state cannot be read', async ($, on) => {
  createWorld(on, { branch: 'feat' }, atCode)
  const context = await readPromptContext($)
  expect(context).toContain(notice)
  expect(context).not.toContain('current step:')
})

test('the notice names why the flow state could not be read', async ($, on) => {
  createWorld(on, { branch: 'feat' }, atCode)
  expect(await readPromptContext($)).toContain('process.spawn')
})

test('the notice is a single line in the prompt context', async ($, on) => {
  createWorld(on, { branch: 'feat' }, atCode)
  const context = await readPromptContext($)
  expect(context).toContain(notice)
  expect(context.split('\n')).toHaveLength(1)
})
