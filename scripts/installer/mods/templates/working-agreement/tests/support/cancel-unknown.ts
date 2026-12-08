import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { coordinator, unitBox } from './delegated-step'
import { callModTool } from './helpers'
import { become, readBox } from './mail'
import type { Options, World } from './world'

/** The file-boundary faults a test arms once its world is set up, since a world copies the options it is built with. */
export type Faults = Pick<Options, 'failRead' | 'listFails' | 'beforeList' | 'afterList' | 'existsFault'>

/** The words every unknown-cancel deny and line carries. */
export const unknownCancel = 'whether this unit owes a cancel is unknown'

/** A cancel envelope's text that fails validation. */
export const corruptText = '{"v":2,"id":'

/**
 * Has issue 3's coordinator assign then cancel its unit's work; the world ends in the unit's session with both messages unread.
 * @param $ - The engine.
 * @param world - The world.
 * @returns The cancel's id.
 */
export async function assignThenCancel($: Engine, world: World): Promise<string> {
  become(world, coordinator)
  expect((await callModTool($, 'unit_prompt', { number: 3, text: 'Fix it.', kind: 'assign' })).isError).toBe(false)
  expect((await callModTool($, 'unit_prompt', { number: 3, text: 'Stop: moved to #4.', kind: 'cancel' })).isError).toBe(false)
  become(world, 'sid')
  return readBox(world, unitBox, 'new').find(mail => mail.kind === 'cancel')!.id
}

/**
 * Builds world options that ask a holder for each file-boundary fault, so a test arms them after its setup.
 * @param faults - The holder, empty until the test arms a fault.
 * @returns The options.
 */
export const armable = (faults: Faults): Options => ({
  failRead: path => faults.failRead?.(path) ?? false,
  listFails: directory => faults.listFails?.(directory) ?? false,
  beforeList: directory => faults.beforeList?.(directory),
  afterList: directory => { faults.afterList?.(directory) },
  existsFault: path => faults.existsFault?.(path),
})
