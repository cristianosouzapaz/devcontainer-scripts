import './world'
import { common, createTestPort } from './world'
import type { World } from './world'
import type { Engine } from 'claude-code/testing'
import { enterOwnPrompt, peerPrompt, runFlowCommand } from '../../.claude-plugin/types/working-agreement/tests/support/helpers'
import { coreToolPrefix, toolPrefix } from '../../hooks/domain/plugin'
import { coreToolNames } from './builders'
export * from '../../.claude-plugin/types/working-agreement/tests/support/helpers'

/** The plan's head line while the core's tick has not run yet in the session. */
export const coreTickNone = 'core tick: not run yet in this session'

/**
 * Makes another session hold the repository's spawn lock, as a spawn, close or retirement does while it runs.
 * @param world - The test world.
 */
export function holdSpawnLock(world: World): void {
  world.hostLocks.seed(`${common}/working-agreement/locks/spawn`, 'holder')
}

/**
 * Waits until a holder the test started queues behind the held spawn lock, so a test drives the wait without settling across it.
 * @param world - The test world.
 * @returns Once the holder waits in the queue.
 */
export function awaitSpawnWaiter(world: World): Promise<void> {
  return world.hostLocks.queued(`${common}/working-agreement/locks/spawn`)
}

/**
 * Ends the other session's hold on the spawn lock that holdSpawnLock made, as its process ending would.
 * @param world - The test world.
 */
export function releaseSpawnLock(world: World): void {
  const lock = `${common}/working-agreement/locks/spawn`
  const holder = world.hostLocks.queues.get(lock)?.find(ticket => ticket.id === 'holder')
  if (holder) world.hostLocks.end(lock, holder)
}

/**
 * Reads the session's own delegation and the layer's faults as `/flow report` prints them.
 *
 * @param $ - The test's engine.
 * @returns The report text.
 */
export const readFlowReport = async ($: Engine): Promise<string | undefined> => (await runFlowCommand($, 'report')).text

/**
 * Enters the nudge of the world's latest send as the peer prompt it wakes its receiver with.
 *
 * @param $ - The test's engine.
 * @param world - The world, whose latest send is the nudge.
 * @returns The context it entered with, joined, or '' when there is none.
 */
export const enterNudge = async ($: Engine, world: Pick<World, 'sends'>): Promise<string> => {
  const sent = world.sends.at(-1)
  if (!sent) throw new Error('no nudge was sent')
  return enterOwnPrompt($, peerPrompt(sent.text))
}

/**
 * Resolves a revision in the world's repository.
 * @param world - The world.
 * @param revision - The revision.
 * @returns The commit, empty when it does not resolve.
 */
export async function readRevision(world: World, revision: string): Promise<string> {
  return (await createTestPort(world).processes.run(['git', 'rev-parse', '--verify', '--quiet', revision], { timeoutMs: 5000 })).stdout
}

/**
 * Names a tool as the engine does, under the prefix of the plugin that registers it.
 * @param tool - The tool's bare name.
 * @returns The core's name of a core tool, the layer's of any other.
 */
export const nameModTool = (tool: string): string => `${(coreToolNames as readonly string[]).includes(tool) ? coreToolPrefix : toolPrefix}${tool}`
