import type { EngineInterface, ToolSpec } from 'claude-code'
import { expect } from 'claude-code/testing'
import { registerSurface, registerTool } from '../../.claude-plugin/types/working-agreement/hooks/tool-catalog'
import { registerDelegationSurface } from '../../hooks/delegation-catalog'
import { coordinator, noFlow } from '../support/builders'
import { createDelegatedUnit } from '../support/delegation'
import { callModTool, readPromptContext, startSession } from '../support/helpers'
import { test } from '../support/kit'
import { createSpawnWorld } from '../support/spawn'
import { createWorld, markSpawned } from '../support/world'

/** The input schema of a registered tool, as far as these rows read it. */
interface KindSchema { properties?: Record<string, { enum?: string[] }> }

/** The six mail kinds that remain. */
const mailKinds = ['assign', 'done', 'question', 'answer', 'inform', 'step']

/**
 * Registers the mod's tools on an engine that only records their specs.
 * @returns Each registered tool's input schema, by name.
 */
async function readCatalog(): Promise<Map<string, KindSchema>> {
  const specs = new Map<string, KindSchema>()
  const engine = { tool: { register: async (spec: ToolSpec) => { specs.set(spec.name, spec.inputSchema as KindSchema) } }, command: { register: async () => {} } }
  await registerSurface(engine as unknown as EngineInterface)
  await registerDelegationSurface((toolClass, spec) => registerTool(engine as unknown as EngineInterface, toolClass, spec))
  return specs
}

// contract: the kind lists of send and unit_prompt hold only the six remaining mail kinds, and send has no to or forward field
test('send and unit_prompt offer only the six mail kinds, and send has no to or forward', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  await startSession($)
  const catalog = await readCatalog()
  const kinds = ['send', 'unit_prompt'].flatMap(name => catalog.get(name)?.properties?.kind?.enum ?? [])
  expect(kinds.length).toBeGreaterThan(0)
  expect(kinds.filter(kind => !mailKinds.includes(kind))).toEqual([])
  expect(catalog.get('send')?.properties).not.toHaveProperty('to')
  expect(catalog.get('send')?.properties).not.toHaveProperty('forward')
})

// contract: unit_prompt with kind cancel is refused as an unknown kind
test('unit_prompt refuses kind cancel as unknown', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: {} })
  await world.ready
  markSpawned(world, [12], 'unit-12')
  const outcome = await callModTool($, 'unit_prompt', { number: 12, text: 'stop', kind: 'cancel' })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('unknown kind')
})

// contract: a unit's send with kind blocked is refused as an unknown kind
test('send refuses kind blocked as unknown', async ($, on) => {
  createDelegatedUnit(on, [3], { session: { flow: 'fix', issues: [3], info: { 3: { title: 'fix(x): y', labels: ['ready-for-agent'] } } } })
  const outcome = await callModTool($, 'send', { kind: 'blocked', body: 'stuck', issue: 3 })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('unknown kind')
})

for (const args of [{ to: 'user', options: ['a', 'b'] }, { to: 'user', forward: 'some-id' }]) {
  // contract: send refuses to user and forward: there is no user mailbox
  test(`a coordinator's send with ${Object.keys(args).join(' and ')} is refused`, async ($, on) => {
    createWorld(on, { branch: 'feat' }, { session: coordinator })
    const outcome = await callModTool($, 'send', { kind: 'question', body: 'which?', issue: 3, ...args })
    expect(outcome).toEqual({ isError: true, text: expect.stringContaining('unknown field') })
  })
}

// contract: the coordinator's prompt context says a question only the user can decide is asked in its own conversation, then answered to the unit with send
test('the coordinator is told to ask the user in its own conversation, then answer the unit', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: coordinator })
  const context = await readPromptContext($)
  expect(context).toMatch(/only the user can decide/)
  expect(context).toMatch(/own conversation/)
})
