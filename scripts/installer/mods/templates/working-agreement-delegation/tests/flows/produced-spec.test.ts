import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { arrangeIdle, idleReportsOf, longBoundMs, tickAfter } from '../support/idle'
import { tickMs } from '../../hooks/core/timing'
import { inside } from '../support/helpers'
import { test } from '../support/kit'
import { coordinatorHost, createTestPort, createWorld, markSpawned, scopeFile } from '../support/world'
import type { Options } from '../support/world'

/**
 * Builds a Small feature on issue 1, which this session did not create, whose labels GitHub reports as given.
 * @param labels - The labels GitHub reports on issue 1.
 * @param skills - The skills already started.
 * @returns The world's options.
 */
const onIssue = (labels: string[], skills: string[]): Options => ({
  session: { flow: 'small-feature', issues: [1], info: { 1: { title: 'feat', labels } } }, unit: { skills }, issueLabels: { 1: labels },
})

/**
 * Ends a turn as the engine's Stop hook sees it.
 * @param $ - The test's engine.
 * @returns What the Stop hook answered.
 */
const stop = ($: Engine): Promise<{ block?: string }> => $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never) as Promise<{ block?: string }>

// group: Delegated units at Spec
// contract: a delegated Small feature unit at Spec after grilling gets no turn-end ask
test('a delegated unit at Spec after grilling gets no turn-end ask', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { ...onIssue([], ['grilling']), herdrEnv: inside })
  on('classic.Notification', () => ({}))
  world.files.set(scopeFile('coord'), JSON.stringify({ v: 1, sessionId: 'coord', issues: [1], coversCreated: false, paneId: 'w22:p8', host: coordinatorHost }))
  markSpawned(world, [1])
  expect(await createTestPort(world).readFlow({ form: 'session', fields: ['unit.position'] }))
    .toMatchObject({ 'unit.position': { kind: 'found', value: { current: { step: { id: 'spec', isHuman: true } } } } })
  await $.turn.start({ text: 'work', turnId: 't' })
  expect((await stop($)).block).toBeUndefined()
})

// contract: a delegated Small feature unit at Spec after grilling gets no idle stall report
test('a delegated unit at Spec after grilling gets no idle stall report', async (_$, on) => {
  const { world } = await arrangeIdle(on, [{ issue: 1, branch: 'par', path: '/par', entry: { skills: ['grilling'] } }], { verifyFile: undefined, approvedConfig: undefined })
  await Array.from({ length: Math.ceil(longBoundMs / tickMs) + 1 }).reduce<Promise<void>>(async (ticked) => { await ticked; await tickAfter(world, tickMs) }, Promise.resolve())
  expect(idleReportsOf(world)).toEqual([])
})
