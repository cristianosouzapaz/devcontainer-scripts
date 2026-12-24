import { test as kitTest } from 'claude-code/testing'
import type { TestBody, TestOptions } from 'claude-code/testing'
import { checkedPrompts, promptFaults } from './prompt-invariant'
import { rowFaults } from './row-invariant'

/** The kit's options: the engine's, and a quarantine marker that holds the test back. */
type KitOptions = TestOptions & { quarantine?: string }

// why: the kit's 5 s default only detects hangs, yet a host that shares its CPU stretches a sound 1 s flow test past it; the slowness signal is the per-test budget warning of the runner that runs this suite.
const testTimeoutMs = 20_000
/** A quarantine marker: the issue that tracks the flaky test and the day it was held back. */
const quarantineForm = /^#(\d+) since \d{4}-\d{2}-\d{2}$/

/**
 * Fills in testTimeoutMs when the options give no timeout of their own.
 *
 * @param options - The kit options a test passes.
 * @returns The same options with a timeout.
 */
export function withTestTimeout(options: TestOptions): TestOptions {
  return { ...options, timeoutMs: options.timeoutMs ?? testTimeoutMs }
}

/**
 * Declares a kit test whose timeout defaults to testTimeoutMs, and which fails when a view it published holds a row the row catalog
 * does not declare as published, or when the mod submitted a prompt other than the handoff's continuation. A test with a quarantine
 * marker is registered as `<name> (quarantined #<n>)` with a body that returns at once, so it never runs yet its file never ends empty.
 *
 * @param name - The test's name.
 * @param rest - The body, or the kit's options then the body.
 * @throws {Error} When the quarantine marker is not of the form `#<n> since <YYYY-MM-DD>`.
 */
export function test(name: string, ...rest: readonly [body: TestBody] | readonly [options: KitOptions, body: TestBody]): void {
  const [{ quarantine, ...options }, body]: readonly [KitOptions, TestBody] = rest.length === 1 ? [{}, rest[0]] : rest
  if (quarantine !== undefined) {
    const issue = quarantineForm.exec(quarantine)?.[1]
    if (issue === undefined) throw new Error(`quarantine must be of the form '#<n> since <YYYY-MM-DD>', not: ${quarantine}`)
    kitTest(`${name} (quarantined #${issue})`, () => {})
    return
  }
  kitTest(name, withTestTimeout(options), async (...args: Parameters<TestBody>) => runChecked(async () => { await body(...args) }))
}

/**
 * Runs a test's body and fails it when a view it published holds a row the row catalog does not declare as published, or when the mod
 * submitted a prompt other than the handoff's continuation.
 *
 * @param run - The body.
 * @returns Once the body ran and passed both checks.
 */
export async function runChecked(run: () => Promise<void>): Promise<void> {
  rowFaults.length = 0
  promptFaults.length = 0
  checkedPrompts.length = 0
  await run()
  if (rowFaults.length) throw new Error(`published rows break the row catalog: ${[...new Set(rowFaults)].join('; ')}`)
  if (promptFaults.length) throw new Error(`the mod submitted prompts other than the handoff's continuation: ${promptFaults.join('; ')}`)
}
