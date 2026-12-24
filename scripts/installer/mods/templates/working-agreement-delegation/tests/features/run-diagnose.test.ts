import { expect } from 'claude-code/testing'
import { test } from '../support/kit'
import { noFlow } from '../support/builders'
import { declareFlow } from '../support/helpers'
import { buildScope, createWorld, markSpawned, scopeFile } from '../support/world'

// contract: a run outside Diagnose reads no delegation, so a delegated unit whose native parents cannot be read still runs
test('a delegated unit\'s run outside Diagnose runs while a declared sub-issue\'s native parent cannot be read', async ($, on) => {
  const world = createWorld(on, { branch: 'feat', isDirty: true, tree: 'feat-tree' }, { session: noFlow,
    gh: args => args.some(arg => arg.includes('{number parent{')) ? { exitCode: 1, stderr: 'HTTP 502' } : undefined })
  markSpawned(world, [1])
  world.files.set(scopeFile('coord'), buildScope('coord', [1]))
  await declareFlow($, 'small-feature', [1, 11])
  const result = (await $.tool.call({ tool: 'mcp__working-agreement__run', argv: ['./check'] })).result
  expect(result).toContain('no Diagnose evidence recorded: the declared flow has no Diagnose step')
  expect(world.sessions.get('sid')?.units[0]?.runs ?? []).toEqual([])
})
