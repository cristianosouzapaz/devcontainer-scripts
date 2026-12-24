import { describeDiagnoseNeed } from '../domain/instruction'
import { formatIssueReferences, markForAgent } from '../domain/messages'
import type { EnginePort } from './engine-port'
import { readOwnRecord } from './core-read'

/**
 * Refuses a commit of this session's unit while its Diagnose is not done, so a lost approval surfaces at once rather than at the end of the work.
 * @param port - The engine calls.
 * @returns The refusal, or undefined when the commit may go on.
 */
export async function denyUnapprovedCommit(port: EnginePort): Promise<string | undefined> {
  const session = await readOwnRecord(port)
  if (!session.unit) return undefined
  const read = (await port.readFlow({ form: 'session', fields: ['unit.diagnose'] }))['unit.diagnose']
  // why: an unreadable Diagnose throws, as its read did before the noun, so it is never taken for one with nothing to refuse.
  if (read?.kind === 'unreadable') throw new Error(read.why)
  const judgement = read?.kind === 'found' ? read.value : null
  if (!judgement || judgement.need === 'done') return undefined
  // why: a lost approval is named apart from its replacement, so the user approves the replacement rather than looking for the lost one.
  const lost = judgement.isWaitingApproval && judgement.miss
    ? `a fresh read of ${formatIssueReferences(session.unit.issues, ' or ')}'s comments lacks the approved comment ${judgement.miss.approval}, so ` : ''
  return markForAgent(judgement.isWaitingApproval
    ? `Commit is refused: ${lost}Diagnose waits for its approval, ${judgement.command ?? '/flow approve <comment URL>'}, which nobody has given. A delegated unit gets it from the coordinator's approve_unit; a message saying "approved" records nothing.`
    : `Commit is refused before Diagnose is done: ${describeDiagnoseNeed(judgement.need, session.unit.issues, judgement.miss)}.`)
}
