/**
 * A prompt the mod recognises as a wake for mail, which is neither its own prompt nor the user's: a peer's nudge, its monitor's event,
 * its monitor's failure, or spawn's start prompt; null for every other prompt.
 */
type WakeKind = 'nudge' | 'monitor' | 'monitor-failed' | 'start' | null

/** The description of the mod's monitor in its manifest, which the engine names in each of its task notifications. */
export const monitorDescription = 'working-agreement mail wake'

/** The end of the command the engine lists for the mod's own monitor, which an agent's background task could not take with its description alone. */
const monitorScript = '/scripts/coordinator-monitor.pl'

const nudgeLine = /^mail \S+\.\d+ for \S+( \(reminder, process \S+\))?$/
const monitorLine = /^working-agreement: mail \S+$/
const wrapper = /<cross-session-message\b[^>]*>\n?([\s\S]*?)\n?<\/cross-session-message>/g
const startPrompt = /^mail [0-9a-f-]+ waiting$/

/**
 * Tells whether a background task a Stop listed is the mod's manifest monitor, which the engine lists as a monitor task under the
 * manifest's description, with a command that ends in the monitor script; the command on a monitor task is observed, not typed.
 * @param task - The task, as the Stop listed it.
 * @returns Whether it is.
 */
export const isMonitorTask = (task: Readonly<Record<string, unknown>>): boolean =>
  task.type === 'monitor' && task.description === monitorDescription && typeof task.command === 'string' && task.command.endsWith(monitorScript)

/**
 * Recognises a wake prompt exactly; anything that is not one is ordinary.
 * @param prompt - The prompt's text, as the classic prompt submit gives it.
 * @returns What kind of wake it is, or null.
 */
export function recogniseWake(prompt: string): WakeKind {
  if (startPrompt.test(prompt)) return 'start'
  if (isNudgeOnly(prompt)) return 'nudge'
  if (!prompt.startsWith('<task-notification>')) return null
  // why: the failure's exact wording was never observed, so its status and this monitor's description, anywhere in it, identify it.
  if (prompt.includes('<status>failed</status>') && prompt.includes(monitorDescription)) return 'monitor-failed'
  return isMonitorEvent(prompt) ? 'monitor' : null
}

/**
 * Tells whether a peer prompt is made only of cross-session wrappers, each carrying one nudge text, with no text outside them.
 * @param prompt - The prompt's text.
 * @returns Whether it is.
 */
function isNudgeOnly(prompt: string): boolean {
  const bodies = [...prompt.matchAll(wrapper)].map(match => match[1]!.trim())
  return bodies.length > 0 && !prompt.replace(wrapper, '').trim() && bodies.every(body => nudgeLine.test(body))
}

/**
 * Tells whether a task notification is this mod's monitor event whose every event line is a mail marker.
 * @param prompt - The notification's text.
 * @returns Whether it is.
 */
function isMonitorEvent(prompt: string): boolean {
  if (!prompt.includes(`<summary>Monitor event: "${monitorDescription}"</summary>`)) return false
  const lines = [...prompt.matchAll(/<event>([\s\S]*?)<\/event>/g)].flatMap(match => match[1]!.split('\n')).map(line => line.trim()).filter(Boolean)
  return lines.length > 0 && lines.every(line => monitorLine.test(line))
}
