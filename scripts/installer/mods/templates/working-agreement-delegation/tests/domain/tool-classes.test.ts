import type { ToolSpec } from 'claude-code'
import { expect } from 'claude-code/testing'

import { noFlow } from '../support/builders'
import { startSession } from '../support/helpers'
import { test } from '../support/kit'
import { createWorld } from '../support/world'
import { registerDelegationTool, toolClasses } from '../../hooks/core/delegation-tools'
import type { ToolClass } from '../../hooks/core/engine-port'
import { registerDelegationSurface } from '../../hooks/delegation-catalog'

/** The two classes a tool may declare. */
const classes: readonly unknown[] = ['read', 'write']

/** A fixture tool's spec, which no session ever registers. */
const fixture: ToolSpec = { name: 'fixture_tool', isDeferred: false, description: 'A fixture.', inputSchema: { type: 'object', properties: {} } }

/**
 * Names every registered tool that declares no class, or one other than read or write: the convention every registration keeps.
 * @param registered - The names the engine received.
 * @param declared - The class each name declared at its registration.
 * @returns The names that break the convention.
 */
const listUnclassed = (registered: readonly string[], declared: ReadonlyMap<string, unknown>): string[] =>
  registered.filter(name => !declared.has(name) || !classes.includes(declared.get(name)))

/**
 * Builds an engine registration that only records the tools' names.
 * @param names - Where each registered name lands.
 * @returns The registration, as the layer's port takes it.
 */
const recordRegistrations = (names: string[]) => async (_toolClass: ToolClass, spec: ToolSpec): Promise<void> => { names.push(spec.name) }

// contract: every tool the delegation layer registers declares exactly one class, read or write, at its registration, and the layer's class map holds exactly the registered tools
test('every tool the delegation layer registers declares one class, read or write', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
  await startSession($)
  const registered: string[] = []
  // why: the kit loads its own copy of the layer, so the class map this test reads is filled by registering the same surface here.
  await registerDelegationSurface((toolClass, spec) => registerDelegationTool(recordRegistrations(registered), toolClass, spec))
  expect(registered.length).toBeGreaterThan(0)
  expect([...registered].sort()).toEqual(world.registeredTools.map(tool => tool.name).sort())
  expect(listUnclassed(registered, toolClasses)).toEqual([])
  expect([...toolClasses.keys()].sort()).toEqual([...registered].sort())
})

// contract: a fixture tool registered with no class in the layer's map, or with a class other than read or write, fails the convention: the layer's helper refuses an unknown class before it registers anything
test('a fixture tool with no class, or another class, fails the convention of the layer\'s tools', async () => {
  const names: string[] = []
  const register = recordRegistrations(names)
  // why: a registration around the layer's helper leaves its class out of the layer's map.
  await register('read', fixture)
  expect(listUnclassed(names, toolClasses)).toEqual(['fixture_tool'])
  await expect(registerDelegationTool(register, 'admin' as never, { ...fixture, name: 'fixture_admin' })).rejects.toThrow(/read or write/)
  expect(names).toEqual(['fixture_tool'])
  expect(listUnclassed(['fixture_admin'], new Map([['fixture_admin', 'admin']]))).toEqual(['fixture_admin'])
})
