import { expect } from 'claude-code/testing'
import type { WorkingAgreementBeat } from '../../types'
import { advanceTicks, startSession } from '../support/helpers'
import { test } from '../support/kit'
import { callNoun, nounCaller } from '../support/noun-caller'
import { createWorld } from '../support/world'

// contract: op 7, called from another plugin's hook as the delegation layer calls it, answers none before the core's first tick, then a beat whose time advances with each core tick
test('op 7 answers no beat before the core\'s first tick, then one whose time advances with each tick', { plugins: [nounCaller] }, async ($, on) => {
  const world = createWorld(on, { branch: 'feature' })
  await startSession($)
  expect(await callNoun($, 'beat')).toEqual({ kind: 'none' })
  const beat = async (): Promise<number> => {
    await advanceTicks(world, 1)
    const answer = await callNoun($, 'beat') as WorkingAgreementBeat
    if (answer.kind !== 'beat') throw new Error('the core\'s tick left no beat')
    return answer.at
  }
  const first = await beat()
  expect(await beat()).toBeGreaterThan(first)
})
