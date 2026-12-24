import { expect } from 'claude-code/testing'

import { test } from '../support/kit'
import { buildWriteCall, noFlow } from '../support/builders'
import { callModel, endTurn, readPaneCurrentStep } from '../support/helpers'
import { createTestPort, createWorld, root } from '../support/world'
import type { Options } from '../support/world'
import { judgeToolCall } from '../../hooks/core/call-judgement'

/**
 * Fails the session's common-directory read as a corrupt HEAD does.
 * @param argv - The process argv.
 * @returns git's answer for the common-directory read, else nothing.
 */
const failCommonDir: NonNullable<Options['failRun']> = argv => argv.filter(arg => arg !== '--no-optional-locks').join(' ') === 'git rev-parse --path-format=absolute --git-common-dir'
  ? { exitCode: 128, stderr: 'fatal: not a git repository (or any of the parent directories): .git' } : undefined

for (const tool of ['Write', 'Edit'] as const) {
  test(`${tool} catches the pane up with its worktree edit once the call ends, before the turn ends`, async ($, on) => {
    const checkout = { branch: 'feature', isDirty: false }
    const world = createWorld(on, checkout, { afterTool: () => { checkout.isDirty = true } })
    const { views, clock } = world
    // why: a typed /ponytail starts the skill without a tool call, so afterTool sees only the write.
    await $.command.run({ command: 'ponytail', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
    await endTurn($)
    expect(views.at(-1)?.steps.find(step => step.label === 'Code')?.state).toBe('current')
    const input = tool === 'Write' ? buildWriteCall('src/a.ts')
      : { tool: 'Edit' as const, file_path: '/repo/src/a.ts', old_string: 'before', new_string: 'after' }
    expect((await callModel($, world, [input]))[0]?.deny).toBeUndefined()
    await clock.settle()
    expect(views.at(-1)?.steps.find(step => step.label === 'Code')?.state).toBe('done')
    expect(readPaneCurrentStep(views)).toBe('Verify')
  })
}

for (const [name, input, output, appears] of [
  ['a worktree subagent', { isolation: 'worktree' }, { status: 'started' }, true],
  ['a teammate without isolation', {}, { status: 'teammate_spawned' }, true],
  ['a plain Agent call', {}, { status: 'started' }, false],
] as const) {
  test(`Agent call notes worktree visibility for ${name}`, async ($, on) => {
    on('tool.call', { tool: 'Agent' }, () => ({ result: output }))
    createWorld(on, { branch: 'feature' })
    const context = (await $.tool.call({ tool: 'Agent', description: 'help', prompt: 'help', ...input } as never)).context?.join('') ?? ''
    if (appears) expect(context).toContain("does not see the unit's uncommitted changes")
    else expect(context).not.toContain("does not see the unit's uncommitted changes")
  })
}

// contract: a Write whose judgement fails because git cannot run is denied by the doubt rule, naming the read and the error that failed it
test('a tool call whose check fails is denied with the error that failed it', async ($, on) => {
  createWorld(on, { branch: 'feature' }, { failing: 'git rev-parse --path-format=absolute --git-common-dir' })
  const deny = (await $.tool.call(buildWriteCall('src/a.ts'))).deny ?? ''
  expect(deny).toContain('the git common directory is unreadable')
  expect(deny).toContain('process.spawn')
})

// contract: regression: a Write on the default branch with the git common directory unreadable was taken for outside a repository and allowed; it is denied, naming the common-directory read
test('a Write on the default branch is denied, naming the common-directory read, when the git common directory is unreadable', async ($, on) => {
  createWorld(on, { branch: 'main' }, { failRun: failCommonDir })
  const deny = (await $.tool.call(buildWriteCall('src/a.ts'))).deny ?? ''
  expect(deny).toContain('the git common directory is unreadable: fatal: not a git repository')
})

// contract: the file-write guard rejects into the doubt rule, never allows, when the git common directory is unreadable
test('the file-write guard rejects a Write on the default branch into the doubt rule when the git common directory is unreadable', async (_$, on) => {
  const world = createWorld(on, { branch: 'main' }, { failRun: failCommonDir })
  // why: through the engine the doubt rule answers for the guard, so the guard is judged on its own.
  await expect(judgeToolCall(createTestPort(world), { file_path: `${root}/src/a.ts` })).rejects
    .toThrow('cannot judge the file write: the git common directory is unreadable: fatal: not a git repository (or any of the parent directories): .git')
})

// contract: preservation: in an inert session, outside every repository with no unit, the file-write guard allows the write
test('a Write outside a repository is allowed', async ($, on) => {
  createWorld(on, { branch: 'main' }, { session: noFlow, isOutsideRepo: true, isStateAbsent: true })
  expect((await $.tool.call(buildWriteCall('src/a.ts'))).deny).toBeUndefined()
})
