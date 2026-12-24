import { expect } from 'claude-code/testing'

import { inside, readFlowStatus, settleWhileClockRuns } from '../support/helpers'
import { test } from '../support/kit'
import { createWorld } from '../support/world'
import type { Options } from '../support/world'

/**
 * Tells a herdr `report-metadata` run.
 * @param argv - A command.
 * @returns Whether it reports the sidebar's metadata.
 */
const isReport = (argv: string[]): boolean => argv[0] === 'herdr' && argv.includes('report-metadata')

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
