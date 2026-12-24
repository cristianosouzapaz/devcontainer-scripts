import { namesDangerousTool } from './closed-list'
import { coreToolPrefix, toolPrefix } from './plugin'
import { isUserStepSkill } from './step-guards'

/** What a call gets when its check failed or timed out: a dangerous call is refused, any other passes. */
export type DoubtVerdict = 'refuse' | 'pass'

/** The session's role as the loaded session memory holds it; unknown when it was never read. */
export type SessionRole = 'coordinator' | 'other' | 'unknown'

// why: a file write whose target branch could not be read may land on the default branch.
const fileWrites = new Set(['Write', 'Edit', 'NotebookEdit'])

/**
 * Classifies a call whose check could not answer, before any I/O, from the tool, its input and the session's role: a tool of this plugin's
 * or the core's that is not classed read, a call that may move a ref, write the default branch, act on another session or start a user step's skill is
 * refused; any other passes.
 * @param tool - The called tool.
 * @param input - The call's input.
 * @param role - The session's role from the loaded memory; an unknown role counts every call as dangerous.
 * @param isReadTool - Whether a mod tool, named without the mod's prefix, is classed read; by default none is.
 * @param isAllowedForCoordinator - Whether a coordinator may run a call the engine does not hold read-only; by default none.
 * @returns Whether the call is refused or passes.
 */
export function classifyDoubt(tool: string, input: Readonly<Record<string, unknown>>, role: SessionRole, isReadTool: (name: string) => boolean = () => false,
  isAllowedForCoordinator: (tool: string, input: unknown) => boolean = () => false): DoubtVerdict {
  if (role === 'unknown') return 'refuse'
  const prefix = [toolPrefix, coreToolPrefix].find(each => tool.startsWith(each))
  const modTool = prefix === undefined ? undefined : tool.slice(prefix.length)
  // why: the check in front of a mod tool is the only one that judges a copy that is not live, so on doubt a tool that may write, or one not classed at all, is refused.
  if (modTool !== undefined && !isReadTool(modTool)) return 'refuse'
  if (tool === 'Bash' && namesDangerousTool(typeof input.command === 'string' ? input.command : '')) return 'refuse'
  if (fileWrites.has(tool)) return 'refuse'
  // why: a user step's skill is the user's to start, so one whose check could not answer is never started on the user's behalf.
  if (tool === 'Skill' && typeof input.skill === 'string' && isUserStepSkill(input.skill)) return 'refuse'
  // why: the coordinator sits on the main checkout, so any of its calls that is not read-only lands on the default branch.
  if (role === 'coordinator' && modTool === undefined && !isAllowedForCoordinator(tool, input)) return 'refuse'
  // why: a teammate runs outside the coordinator's checks.
  if (role === 'coordinator' && tool === 'Agent' && input.team_name !== undefined) return 'refuse'
  return 'pass'
}
