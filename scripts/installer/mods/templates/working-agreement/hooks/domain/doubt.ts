import { namesDangerousTool } from './closed-list'
import { isAllowedForCoordinator } from './coordinator'
import { modToolPrefix } from './messages'
import { isUserStepSkill } from './step-guards'

/** What a call gets when its check failed or timed out: a dangerous call is refused, any other passes. */
export type DoubtVerdict = 'refuse' | 'pass'

/** The session's role as the loaded session memory holds it; unknown when it was never read. */
export type SessionRole = 'coordinator' | 'other' | 'unknown'

// why: each of these moves a ref, writes the tracker, applies a human-only step by proxy or acts on another session.
const dangerousModTools = new Set(['commit', 'merge_parent', 'merge_child', 'retire_unit', 'spawn', 'issue_create', 'issue_edit', 'issue_close', 'issue_comment',
  'milestone', 'approve_unit', 'skip_unit', 'follow_up_unit', 'dismiss_dialog', 'escalate_unit'])
// why: a file write whose target branch could not be read may land on the default branch.
const fileWrites = new Set(['Write', 'Edit', 'NotebookEdit'])

/**
 * Classifies a call whose check could not answer, before any I/O, from the tool, its input and the session's role: a call that may
 * move a ref, write the tracker, write the default branch, act on another session or start a user step's skill is refused; any other passes.
 * @param tool - The called tool.
 * @param input - The call's input.
 * @param role - The session's role from the loaded memory; an unknown role counts every call as dangerous.
 * @returns Whether the call is refused or passes.
 */
export function classifyDoubt(tool: string, input: Readonly<Record<string, unknown>>, role: SessionRole): DoubtVerdict {
  if (role === 'unknown') return 'refuse'
  const modTool = tool.startsWith(modToolPrefix) ? tool.slice(modToolPrefix.length) : undefined
  if (modTool !== undefined && dangerousModTools.has(modTool)) return 'refuse'
  if (modTool === 'run') {
    const head = Array.isArray(input.argv) && typeof input.argv[0] === 'string' ? input.argv[0].split('/').pop() : undefined
    return head === 'git' || head === 'gh' ? 'refuse' : 'pass'
  }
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
