import type { ToolCallArgs } from 'claude-code'
import { expect } from 'claude-code/testing'

import { judgePonytail } from '../../.claude-plugin/types/working-agreement/hooks/core/ponytail-gate'
import { buildCorePort } from '../support/core-noun'
import { test } from '../support/kit'
import { createIssueGithub } from '../support/issue-github'
import { callModel, readPromptContext } from '../support/helpers'
import { createWorld, root, seedDelegation } from '../support/world'

const path = `${root}/src/a.ts`
const edit = { tool: 'Edit', file_path: path, old_string: 'old', new_string: 'new' } as ToolCallArgs

for (const [name, scope] of [['a delegated unit', [3]], ['a unit whose delegation cannot be read', [9]]] as const) {
  // contract: a delegated unit, or one whose delegation cannot be read, reads the core's refusal of a write without ponytail with no route through the user: it is told to start it with the Skill tool, never offered /ponytail; a delegated unit's own line overrides the flow line's /ponytail
  test(`the layer tells ${name} to use the Skill tool, never /ponytail`, async ($, on) => {
    // why: the core's guard does not run beneath the layer here, so its own judge answers the write; it precedes the world, whose hook ends the chain.
    on('tool.call', { tool: 'Edit' }, async (_$, e, next) => {
      const verdict = await judgePonytail(buildCorePort(world), e)
      return verdict.decision === 'deny' ? { deny: verdict.reason } : next(e)
    })
    const world = createWorld(on, { branch: 'feat' }, { session: { flow: 'small-feature', issues: [3], info: { 3: { title: 'a', labels: ['ready-for-agent'] } } },
      isSleepInstant: true, gh: createIssueGithub({ issues: { 3: {} } }).gh })
    // why: the unit's spawn record stands in both; a scope of another issue leaves issue 3's unrecorded parent unreadable.
    seedDelegation(world, 'coord', [...scope], { spawned: [1, 3, 7] })
    world.files.set(path, 'old')
    const [answer] = await callModel($, world, [edit])
    expect(answer?.deny).toContain('start ponytail with the Skill tool, then retry')
    expect(answer?.deny).not.toContain('/ponytail')
    if (scope[0] !== 3) return
    const context = await readPromptContext($)
    expect(context).toContain('the next action is instead: if the ponytail skill is not active in your context, start it first with the Skill tool, never by asking the user')
  })
}
