import type { ToolCallArgs } from 'claude-code'
import { expect } from 'claude-code/testing'

import { test } from '../support/kit'
import { buildWriteCall, noFlow } from '../support/builders'
import { callModel } from '../support/helpers'
import { createWorld, records, root } from '../support/world'

const path = `${root}/src/a.ts`
const edit = { tool: 'Edit', file_path: path, old_string: 'old', new_string: 'new' } as ToolCallArgs

// contract: a session with no flow writes a tracked file with no ponytail
test('a session with no flow writes with no ponytail', async ($, on) => {
  const world = createWorld(on, { branch: 'feat-a' }, { session: noFlow })
  world.files.set(path, 'old')
  expect((await callModel($, world, [edit]))[0]?.deny).toBeUndefined()
})

// contract: in a declared flow, a write outside the repository, to an ignored path or into another repository needs no ponytail
test('writes outside the repository, to ignored paths or into another repository run with no ponytail', async ($, on) => {
  const world = createWorld(on, { branch: 'feat-a' }, { ignored: [`${root}/cache/a.ts`], repositories: { '/other': { common: '/other/.git', branch: 'feat' } } })
  for (const target of ['/tmp/notes.md', 'cache/a.ts', '/other/src/a.ts']) expect((await callModel($, world, [buildWriteCall(target)]))[0]?.deny).toBeUndefined()
  expect((await callModel($, world, [buildWriteCall(`${records}/x`)]))[0]?.deny).toContain("cannot write the mod's records")
})

// contract: on the default branch the branch rule refuses first, not the ponytail rule
test('the default branch refusal is the branch rule\'s', async ($, on) => {
  const world = createWorld(on, { branch: 'main' })
  const [answer] = await callModel($, world, [buildWriteCall('src/a.ts')])
  // why: the branch rule's advice names a worktree cut from the landing branch, no longer `git switch -c`.
  expect(answer?.deny).toContain('worktree add -b')
  expect(answer?.deny).not.toContain('ponytail')
})
