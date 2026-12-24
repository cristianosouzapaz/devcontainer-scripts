import { fail, formatErrorLine, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'
import type { UnitHost, UnitWorkspace } from './unit-host'

/**
 * Keeps the workspaces whose agent runs, strictly: a failed or malformed host answer leaves the whole set unknown.
 * @param port - The engine calls.
 * @param host - The session host.
 * @param workspaces - The spawned workspaces.
 * @returns The live ones, or why the host could not tell.
 */
export async function filterLiveUnits(port: EnginePort, host: UnitHost, workspaces: UnitWorkspace[]): Promise<Result<UnitWorkspace[]>> {
  const states = await Promise.all(workspaces.map(workspace => host.state(port, workspace?.handle)))
    .then(succeed, (error: unknown) => fail(`${formatErrorLine(error)}; check with \`${host.describeList}\``))
  return states.isOk ? succeed(workspaces.filter((_, index) => states.value[index] !== 'none')) : states
}
