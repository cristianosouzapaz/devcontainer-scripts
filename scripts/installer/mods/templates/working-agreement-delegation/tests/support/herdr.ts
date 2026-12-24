import './world'
import type { HerdrHost } from '../../.claude-plugin/types/working-agreement/tests/support/herdr'
export * from '../../.claude-plugin/types/working-agreement/tests/support/herdr'

/** An agent herdr detected in a pane. */
export type HerdrAgent = NonNullable<HerdrHost['agent']>

/** A workspace the fake herdr holds. */
export type HerdrWorkspace = HerdrHost['workspaces'][number]

/** The state herdr reports for an agent. */
export type AgentStatus = HerdrAgent['status']
