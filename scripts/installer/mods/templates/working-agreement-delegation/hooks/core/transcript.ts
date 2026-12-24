import { isAbsent } from '../lib/files'
import { fail, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'

/** Where a session's main transcript was found, and when it last changed. */
interface Located { project: string; mtimeMs: number }

/**
 * Reads when a session's main transcript last changed: every tool call and turn event of its main loop appends to it. It is looked for
 * first under the project the unit's checkout names, then under every project.
 * @param port - The engine calls.
 * @param session - The session.
 * @param cwd - The unit's checkout.
 * @returns The time, or why it cannot be read, naming where it was looked for.
 */
export async function readTranscriptTime(port: EnginePort, session: string, cwd: string): Promise<Result<number>> {
  const located = await locateTranscript(port, session, cwd)
  return located.isOk ? succeed(located.value.mtimeMs) : located
}

/**
 * Reads when a working session last showed activity: the latest change of its main transcript or of any of its subagents' transcripts,
 * which Claude Code writes apart, under `<session>/subagents/`, so a turn whose subagent works is never silent.
 * @param port - The engine calls.
 * @param session - The session.
 * @param cwd - The unit's checkout.
 * @returns The time, or why it cannot be read.
 */
export async function readActivityTime(port: EnginePort, session: string, cwd: string): Promise<Result<number>> {
  const located = await locateTranscript(port, session, cwd)
  if (!located.isOk) return located
  const subagents = await readSubagentTimeAt(port, located.value.project, session)
  return subagents.isOk ? succeed(Math.max(located.value.mtimeMs, subagents.value ?? -Infinity)) : subagents
}

/**
 * Reads when a session's subagents last wrote their transcripts.
 * @param port - The engine calls.
 * @param session - The session.
 * @param cwd - The unit's checkout.
 * @returns The latest time, null when the session has no subagent transcript, or why it cannot be read.
 */
export async function readSubagentTime(port: EnginePort, session: string, cwd: string): Promise<Result<number | null>> {
  const located = await locateTranscript(port, session, cwd)
  return located.isOk ? readSubagentTimeAt(port, located.value.project, session) : located
}

/**
 * Finds a session's main transcript.
 * @param port - The engine calls.
 * @param session - The session.
 * @param cwd - The unit's checkout.
 * @returns Its project directory and time, or why it cannot be found.
 */
async function locateTranscript(port: EnginePort, session: string, cwd: string): Promise<Result<Located>> {
  const directory = await port.readClaudeDir()
  if (!directory) return fail('neither CLAUDE_CONFIG_DIR nor HOME is set, so no transcript can be found')
  const projects = `${directory}/projects`
  const name = `${session}.jsonl`
  const nearProject = `${projects}/${cwd.replace(/[^a-zA-Z0-9]/g, '-')}`
  const near = await settle(port.files.stat(`${nearProject}/${name}`))
  if (near.isOk) return succeed({ project: nearProject, mtimeMs: near.value.mtimeMs })
  const listed = await settle(port.files.list(projects))
  if (!listed.isOk) return fail(`${projects} cannot be listed: ${listed.error}`)
  const found = await Promise.all(listed.value.map(async entry => ({ project: `${projects}/${entry.name}`, stat: await settle(port.files.stat(`${projects}/${entry.name}/${name}`)) })))
  const latest = found.flatMap(({ project, stat }) => stat.isOk ? [{ project, mtimeMs: stat.value.mtimeMs }] : [])
    .reduce<Located | null>((best, each) => !best || each.mtimeMs > best.mtimeMs ? each : best, null)
  return latest ? succeed(latest) : fail(`no ${projects}/*/${name} can be read (${near.error})`)
}

/**
 * Reads when a session's subagents last wrote, from their directory's listing.
 * @param port - The engine calls.
 * @param project - The project directory holding the session's main transcript.
 * @param session - The session.
 * @returns The latest time, null when no subagent transcript exists, or why the directory cannot be listed.
 */
async function readSubagentTimeAt(port: EnginePort, project: string, session: string): Promise<Result<number | null>> {
  const directory = `${project}/${session}/subagents`
  const listed = await settle(port.files.list(directory))
  if (!listed.isOk) return await isAbsent(port.files, directory) ? succeed(null) : fail(`${directory} cannot be listed: ${listed.error}`)
  const times = listed.value.filter(entry => entry.name.endsWith('.jsonl')).map(entry => entry.mtimeMs)
  return succeed(times.length ? Math.max(...times) : null)
}
