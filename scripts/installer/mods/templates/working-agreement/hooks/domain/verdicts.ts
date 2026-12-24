import { markForAgent } from './messages'

/**
 * A call that goes through; `isRepositoryWrite` marks a path inside a checkout of the session's repository that is neither ignored nor its
 * records, and `path` is then that path resolved, relative to its own checkout's top level.
 */
interface Allow { decision: 'allow'; isRepositoryWrite?: true; path?: string }
interface Objection { decision: 'deny'; reason: string }
/** Names whether a file-tool call goes through or is refused, and why. */
export type Verdict = Allow | Objection

/**
 * Refuses a call.
 *
 * @param rule - The rule the call breaks.
 * @param todo - What to do instead.
 * @returns A deny verdict.
 */
export const deny = (rule: string, todo: string): Verdict => ({ decision: 'deny', reason: markForAgent(`${rule} — ${todo}`) })
