import { expect } from 'claude-code/testing'
import { callModTool, settleWhileClockRuns } from '../support/helpers'
import { test } from '../support/kit'
import type { Options } from '../support/world'
import { branch, createScene, delegate, stamp } from '../support/retire'

for (const end of ['signal', 'timeout'] as const) {
  // why: a write that ended with no exit status is judged only by reading its ref back, so each write fakes its own read-back.
  for (const step of [
    { name: 'the tip ref', write: (argv: string[]) => argv.includes('update-ref') && argv.includes(`refs/retired/12/${stamp}`),
      read: (argv: string[]) => argv.includes('rev-parse') && argv.includes(`refs/retired/12/${stamp}`), landed: 'u1\n', unapplied: '' },
    { name: 'the detach', write: (argv: string[]) => argv.includes('update-ref') && argv.includes('--no-deref'),
      read: (argv: string[]) => argv.includes('rev-parse') && argv.includes('--symbolic-full-name'), landed: 'u1\nHEAD\n', unapplied: `u1\nrefs/heads/${branch}\n` },
    { name: 'the branch deletion', write: (argv: string[]) => argv.includes('update-ref') && argv.includes('-d'),
      read: (argv: string[]) => argv.includes('rev-parse') && argv.includes(`refs/heads/${branch}`), landed: '', unapplied: 'u1\n' },
  ]) {
    for (const readback of ['landed', 'unapplied', 'unreadable'] as const) {
      // contract: a retirement write a signal or a timeout ended states only what its read-back shows now: landed, the retirement goes on; unapplied or unreadable, it is unknown and never says the branch was kept
      test(`${step.name} a ${end} ended, read back ${readback}, states only the current fact`, async ($, on) => {
        const state = { isEnded: false }
        const failRun: Options['failRun'] = argv => {
          if (!state.isEnded && step.write(argv)) {
            state.isEnded = true
            return end === 'signal' ? { signal: 'SIGKILL' } : { isHung: true }
          }
          if (!state.isEnded || !step.read(argv)) return undefined
          if (readback === 'unreadable') return { exitCode: 128, stderr: 'fatal: unreadable' }
          const stdout = readback === 'landed' ? step.landed : step.unapplied
          return stdout ? { exitCode: 0, stdout } : { exitCode: 1 }
        }
        const scene = await createScene(on, { failRun })
        delegate(scene.world, [12])
        const outcome = await settleWhileClockRuns(scene.world, callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' }))
        expect(state.isEnded).toBe(true)
        if (readback === 'landed') {
          expect(outcome.text).toContain('Retired #12\'s unit')
          if (step.name === 'the branch deletion') expect(outcome.text).toContain(`branch ${branch} is gone`)
        } else {
          expect(outcome.isError).toBe(true)
          expect(outcome.text).toContain('did not finish (')
          expect(outcome.text).toContain('so whether it took effect is unknown')
          expect(outcome.text).not.toContain(`branch ${branch} kept`)
          if (step.name === 'the tip ref') expect(outcome.text).not.toContain('its tip is kept as')
        }
      })
    }
  }
}
