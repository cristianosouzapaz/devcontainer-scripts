import { expect } from 'claude-code/testing'

import { coordinator, noFlow, smallFeatureOn1 } from '../support/builders'
import { declareFlow, readFlowReport, readFlowStatus, readPromptContext, readStatusRow } from '../support/helpers'
import { test } from '../support/kit'
import { createWorld, scopeFile, seedDelegation } from '../support/world'

const delegated = [410, 459, 463, 464, ...Array.from({ length: 494 - 467 + 1 }, (_, index) => 467 + index)]

/**
 * Reads a keyed row of `/flow report` with the lines its value wraps onto.
 * @param status - The report's text.
 * @param key - The row's label.
 * @returns The row's first line and every indented line under it.
 */
function readKeyedRow(status: string, key: string): string[] {
  const lines = status.split('\n')
  const first = lines.findIndex(line => line.startsWith(`${key} `))
  if (first < 0) return []
  const rest = lines.slice(first + 1)
  const end = rest.findIndex(line => !line.startsWith(' '))
  return [lines[first] ?? '', ...rest.slice(0, end < 0 ? rest.length : end)]
}

// contract: in a coordinator, /flow report shows the issues its scope delegates with each run of three or more as a range, and the triage it hands over on a row of its own, while the layer's line after /flow status names every issue and the triage
test('a coordinator\'s report collapses consecutive issues into a range and gives triage its own row, and its /flow status line names each issue', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator })
  world.files.set(scopeFile('sid'), JSON.stringify({ v: 1, sessionId: 'sid', issues: delegated, coversCreated: false, triage: [410, 464] }))
  const report = (await readFlowReport($)) ?? ''
  expect(readKeyedRow(report, 'Delegating')).toEqual(['Delegating  #410 #459 #463 #464 #467–#494'])
  expect(readKeyedRow(report, 'Triage')).toEqual(['Triage      #410 #464'])
  expect(readStatusRow(await readFlowStatus($), 'Delegating')).toBe(`Delegating  ${delegated.map(issue => `#${issue}`).join(' ')} · triage #410 #464`)
})

// contract: the Delegation row of /flow report says a delegated unit's coordinator is live and, once no scope covers the unit, why it is not delegated and how to check, each followed by the steps the unit took
test('a delegated unit\'s Delegation row names only the delegation\'s state and the steps it took', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { ...smallFeatureOn1(['ready-for-agent']), unit: { steps: ['/to-spec'] } })
  seedDelegation(world, 'coord', [1])
  expect(readKeyedRow((await readFlowReport($)) ?? '', 'Delegation')).toEqual(['Delegation  on · took /to-spec'])
  world.files.delete(scopeFile('coord'))
  expect(readKeyedRow((await readFlowReport($)) ?? '', 'Delegation'))
    .toEqual(['Delegation  not delegated · no coordinator\'s scope covers #1; check delegation/ under working-agreement in git rev-parse --git-common-dir · took /to-spec'])
})

// contract: a declared unit no spawn record names is reported not delegated with nothing after it, and the layer adds no line to its prompt
test('an undelegated unit\'s report says not delegated and nothing more, and its prompt gets no line of the layer', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  await declareFlow($, 'fix', [3])
  expect(readKeyedRow((await readFlowReport($)) ?? '', 'Delegation')).toEqual(['Delegation  not delegated'])
  expect(await readPromptContext($)).toBe('')
})
