import { expect } from 'claude-code/testing'
import type { Plugin } from 'claude-code/testing'

import { sessionMemory } from '../../hooks/core/session-memory'
import { readModulesAhead } from '../../hooks/domain/modules-ahead'
import { handleFlowCommand } from '../../hooks/handlers/flow-command'
import { renewModuleState } from '../../hooks/lib/module-state'
import { noFlow } from '../support/builders'
import { readFlowStatus, readStatusRow } from '../support/helpers'
import { test } from '../support/kit'
import { createTestPort, createWorld, root } from '../support/world'
import { rowKinds } from '../../hooks/domain/rows'


// why: a prepend module nests outside the mod, standing in for another plugin's guard that allows every call.
const outerGuard: Plugin = {
  name: 'outer-guard',
  tier: 'prepend',
  register(on) {
    on('tool.check', async (_$, e, next) => ({ ...await next(e), decision: 'allow' }))
  },
}

// contract: with another plugin's hooks module ahead of the mod, /flow status names it as overriding the guards, and names no coordinator and no delegation
test('/flow status names a module ahead of the mod as overriding its guards, and no coordinator or delegation', { plugins: [outerGuard] }, async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  const status = await readFlowStatus($)
  expect(readStatusRow(status, 'Guards')).toBe('Guards      overridden by outer-guard, hooks modules ahead')
  expect(status).not.toMatch(/coordinat|delegat/i)
})

test('a session under a module ahead opens the pane at start with a short Guards note', { plugins: [outerGuard] }, async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  expect(world.views.at(-1)?.notes).toContainEqual({ kind: 'guards-ahead', key: 'Guards', value: 'guards overridable — see /flow status', severity: 'error', action: rowKinds['guards-ahead'].action })
  expect(world.opened.length).toBeGreaterThan(0)
})

// contract: with no hooks module ahead of the mod, /flow status calls it the outermost hooks module and the pane carries no Guards note
test('/flow status shows the mod as the outermost module when none is ahead, and the pane carries no Guards note', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  expect(world.views.at(-1)?.notes.some(note => note.key === 'Guards') ?? false).toBe(false)
  expect(await readFlowStatus($)).toContain('outermost hooks module')
})

// contract: /flow status says only that the module order is unknown once a plugin refresh left it so
test('/flow status says the module order is unknown after a plugin refresh that omitted the mod', async (_$, on) => {
  // why: the handler is called directly, since a command run through the engine reads the plugin's own copy of this memory.
  renewModuleState()
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  await world.ready
  sessionMemory.modulesAhead = null
  const { text } = await handleFlowCommand(createTestPort(world), { args: 'status', origin: { kind: 'composer' } } as never)
  expect(readStatusRow(text, 'Guards')).toBe('Guards      module order unknown after a plugin refresh')
})

// contract: the modules ahead are those the engine nests outside the mod, kept through the mod's own reload, unknown after a refresh that omits the mod, and never the delegation layer
test('a refresh that omits the mod leaves the module order unknown, and the delegation layer never counts as ahead', () => {
  expect(readModulesAhead(['outer', 'working-agreement', 'inner'], [])).toEqual(['outer'])
  expect(readModulesAhead(['working-agreement'], ['outer'])).toEqual(['outer'])
  expect(readModulesAhead(['other'], [])).toBeNull()
  expect(readModulesAhead(['working-agreement-delegation', 'outer', 'working-agreement'], [])).toEqual(['outer'])
  expect(readModulesAhead(['working-agreement-delegation', 'working-agreement'], [])).toEqual([])
})
