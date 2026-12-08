import { fail, formatErrorLine, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'
import { outsideHerdr } from './herdr-worktrees'
import { readUnitHost } from './unit-host'
import type { UnitHost, UnitWorkspace } from './unit-host'

/** Where a failed host read sends the reader. */
const hostHint = '; check with `herdr workspace list`'

/**
 * Lists the spawned workspaces whose agent runs, from this session's host: plan, spawn and the Flow pane judge the `delivered` label
 * against this one read. Outside herdr the mod cannot tell, since units may run in herdr elsewhere, so it is unknown, never empty.
 * @param port - The engine calls.
 * @returns The live workspaces, or why the host could not tell.
 */
export async function readLiveUnits(port: EnginePort): Promise<Result<UnitWorkspace[]>> {
  const host = await readUnitHost(port)
  if (!host) return fail(outsideHerdr)
  const listed = await host.list(port).then(succeed, (error: unknown) => fail(`${formatErrorLine(error)}${hostHint}`))
  return listed.isOk ? filterLiveUnits(port, host, listed.value) : listed
}

/**
 * Keeps the workspaces whose agent runs, strictly: a failed or malformed host answer leaves the whole set unknown.
 * @param port - The engine calls.
 * @param host - The session host.
 * @param workspaces - The spawned workspaces.
 * @returns The live ones, or why the host could not tell.
 */
export async function filterLiveUnits(port: EnginePort, host: UnitHost, workspaces: UnitWorkspace[]): Promise<Result<UnitWorkspace[]>> {
  const states = await Promise.all(workspaces.map(workspace => host.state(port, workspace, 0)))
    .then(succeed, (error: unknown) => fail(`${formatErrorLine(error)}${hostHint}`))
  return states.isOk ? succeed(workspaces.filter((_, index) => states.value[index] !== 'none')) : states
}
