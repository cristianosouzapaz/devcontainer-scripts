import './world'
import type { Next } from 'claude-code'
import type { ModuleHarness } from '../../.claude-plugin/types/working-agreement/tests/support/reload'
import { underTest } from '../../.claude-plugin/types/working-agreement/tests/support/under-test'
import type { SessionRecord } from '../../hooks/domain/records'
import { quiet } from './auto-handoff'
export * from '../../.claude-plugin/types/working-agreement/tests/support/auto-handoff-run'

/**
 * Builds the session fields a handoff leaves when it failed and its coordinator notice is still owed, as a failed send leaves them.
 * @param reason - The failure's reason.
 * @returns The failed handoff and its owed notice.
 */
export function buildOwedFailure(reason: string): Pick<SessionRecord, 'handoff' | 'handoffNotice'> {
  return { handoff: { state: 'failed', reason }, handoffNotice: { kind: 'failed', key: 'sid:0', reason } }
}

/**
 * Raises a quiet main-loop Stop through the plugin's Stop.
 * @param harness - The harness.
 * @returns The Stop's answer, as text.
 */
export async function stopDirect(harness: ModuleHarness): Promise<string> {
  const event = { stop_hook_active: false, background_tasks: quiet.tasks, session_crons: quiet.crons }
  return JSON.stringify(await underTest.load.stop(harness.port, event as never, (async () => ({})) as unknown as Next<'classic.Stop'>))
}

/**
 * Raises a compaction's session start through the plugin's classic session start.
 * @param harness - The harness.
 * @returns Its answer, as text.
 */
export async function compactDirect(harness: ModuleHarness): Promise<string> {
  return JSON.stringify(await underTest.load.classicStart(harness.port, { source: 'compact' } as never, (async () => ({})) as unknown as Next<'classic.SessionStart'>))
}
