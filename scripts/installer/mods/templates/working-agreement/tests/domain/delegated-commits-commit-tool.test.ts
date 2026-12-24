import { expect } from 'claude-code/testing'

import { verifyFile } from '../support/builders'
import { readFlowStatus } from '../support/helpers'
import { test } from '../support/kit'
import { createWorld, linearGraph } from '../support/world'
import type { Checkout } from '../support/world'

// contract: an unsigned commit put on the unit's branch after a passing Verify sends the unit back to Code as changed after Verify, and so does a re-signed copy of it in its place
test('a commit after a passing Verify reads changed after Verify on Code, and so does its re-signed copy', async ($, on) => {
  const graph = linearGraph({ feat: 1 }, verifyFile, 1)
  const checkout: Checkout = { branch: 'feat', graph }
  createWorld(on, checkout, { verifyFile, approvedConfig: verifyFile })
  expect((await $.tool.call({ tool: 'mcp__working-agreement__verify' })).result).toContain('Verify passed')
  const made = { parents: ['c1'], files: { ...graph.commits.c1!.files, 'src/a.ts': 'two' } }
  for (const tip of ['made', 'resigned']) {
    checkout.graph = { ...graph, commits: { ...graph.commits, made, resigned: { ...made, isSigned: true } }, refs: { ...graph.refs, feat: tip } }
    expect(await readFlowStatus($), tip).toContain('▸ Code · changed after Verify')
  }
})
