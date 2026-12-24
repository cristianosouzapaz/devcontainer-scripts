import type { EngineInterface, ToolSpec } from 'claude-code'
import { expect } from 'claude-code/testing'

import { startSession } from '../support/helpers'
import { test } from '../support/kit'
import { createWorld } from '../support/world'
import { registerSurface, registerTool, toolClasses } from '../../hooks/tool-catalog'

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
 * Builds an engine that only records the tools registered through it.
 * @param names - Where each registered name lands.
 * @returns The engine's tool surface.
 */
const recordRegistrations = (names: string[]): EngineInterface =>
  ({ tool: { register: async (spec: ToolSpec) => { names.push(spec.name) } }, command: { register: async () => {} } }) as unknown as EngineInterface

// contract: every tool the core registers declares exactly one class, read or write, at its registration, and the core's catalog map holds exactly the registered tools
test('every tool the core registers declares one class, read or write', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: { flow: null, issues: [], info: {} } })
  await startSession($)
  const registered: string[] = []
  // why: the kit loads its own copy of the mod, so the catalog map this test reads is filled by registering the same surface here.
  await registerSurface(recordRegistrations(registered))
  expect(registered.length).toBeGreaterThan(0)
  expect([...registered].sort()).toEqual(world.registeredTools.map(tool => tool.name).sort())
  expect(listUnclassed(registered, toolClasses)).toEqual([])
  expect([...toolClasses.keys()].sort()).toEqual([...registered].sort())
})

// contract: a fixture tool registered with no class, or with a class other than read or write, fails the convention: the helper refuses an unknown class before it registers anything
test('a fixture tool with no class, or another class, fails the convention', async () => {
  const names: string[] = []
  const engine = recordRegistrations(names)
  await engine.tool.register(fixture)
  expect(listUnclassed(names, toolClasses)).toEqual(['fixture_tool'])
  await expect(registerTool(engine, 'admin' as never, { ...fixture, name: 'fixture_admin' })).rejects.toThrow(/read or write/)
  expect(names).toEqual(['fixture_tool'])
  expect(listUnclassed(['fixture_admin'], new Map([['fixture_admin', 'admin']]))).toEqual(['fixture_admin'])
})
