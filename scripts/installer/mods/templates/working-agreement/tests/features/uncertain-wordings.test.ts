import { expect } from 'claude-code/testing'

import { callModTool, inside, readFlowStatus, settleWhileClockRuns } from '../support/helpers'
import type { HerdrWorkspace } from '../support/herdr'
import { test } from '../support/kit'
import { mailBox, readBox } from '../support/mail'
import { createSpawnWorld, readSpawnRecord } from '../support/spawn'
import { createWorld } from '../support/world'
import type { Options } from '../support/world'

/**
 * Tells a herdr `report-metadata` run.
 * @param argv - A command.
 * @returns Whether it reports the sidebar's metadata.
 */
const isReport = (argv: string[]): boolean => argv[0] === 'herdr' && argv.includes('report-metadata')

// contract: a spawn whose worktree open timed out with no workspace listed says none is listed now, never that its host opened none, and puts its spawn record back
test('a spawn whose worktree open timed out says no workspace is listed for it now', async ($, on) => {
  const workspaces: HerdrWorkspace[] = []
  const world = createSpawnWorld(on, workspaces, { 7: { title: 'feat(mod): parent work' } },
    { failRun: argv => argv[0] === 'herdr' && argv[1] === 'worktree' ? { isHung: true } : undefined })
  const outcome = await settleWhileClockRuns(world, callModTool($, 'spawn', { number: 7 }))
  expect(outcome.text).toContain('no workspace is listed for it now')
  expect(outcome.text).not.toContain('opened no workspace')
  expect(readSpawnRecord(world, 7).isStarted).toBeFalsy()
  expect(readBox(world, mailBox(7), 'new').map(mail => mail.id)).toEqual([readSpawnRecord(world, 7).assignId])
})

for (const [name, failRun] of [['timeout', () => ({ isHung: true as const })], ['signal', () => ({ signal: 'SIGKILL' })]] as const) {
  // contract: a sidebar report a refresh made that may have run before it ended shows in /flow status as did not finish, never could not run
  test(`a report-metadata ${name} shows as did not finish`, async ($, on) => {
    const options: Options = { herdrEnv: inside, failRun: argv => isReport(argv) ? failRun() : undefined }
    const world = createWorld(on, { branch: 'feat' }, options)
    await settleWhileClockRuns(world, readFlowStatus($))
    const status = await settleWhileClockRuns(world, readFlowStatus($)) ?? ''
    expect(status).toContain('report-metadata · ')
    expect(status).toContain('did not finish')
    expect(status).not.toContain('could not run')
  })
}

// contract: a sidebar report that could not start still shows in /flow status as could not run
test('a report-metadata that cannot start shows as could not run', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { herdrEnv: inside, failing: 'herdr pane report-metadata' })
  await readFlowStatus($)
  const status = await readFlowStatus($) ?? ''
  expect(status).toContain('could not run')
  expect(status).not.toContain('did not finish')
})
