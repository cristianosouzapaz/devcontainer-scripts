import type { FlowRow } from '../../types'
import type { KeyLabel } from '../ui/theme'

// why: only type imports, so the Bats convention test imports this catalog with Node, which strips them, with no module graph to resolve.

/** What every row kind declares: the key it shows under, when it appears and when it clears, and whether `d` records a review of it. */
interface KindFields { key: KeyLabel; appears: string; clears: string; isReviewable?: boolean }

/** A failure or broken guarantee that stays until a person acts: it names the act, and only its condition ends it. */
interface ErrorKind extends KindFields { severity: 'error'; lifecycle: 'condition'; action: string }

/** Off the normal path but resolving: it stays while its condition holds, and may say what is being waited on. */
interface WarnKind extends KindFields { severity: 'warn'; lifecycle: 'condition'; action?: string }

/** Normal state, kept while it holds. */
interface InfoKind extends KindFields { severity: 'info'; lifecycle: 'condition' }

/** A row kind of the catalog. */
export type RowKind = ErrorKind | WarnKind | InfoKind

/** The catalog's kinds. */
type Kinds = typeof rowKinds

/** A row kind's id. */
type RowId = keyof Kinds

/** Only a reviewable row may name what its recorded review removes. */
type ReviewField<K extends RowKind> = K extends { isReviewable: true } ? { review?: string } : { review?: never }

/** A row a producer emits: its kind, its words, and the fields its kind allows; its act is its kind's alone, so a producer never names one. */
export type Row = { [K in RowId]: { kind: K; value: string; suffix?: string; action?: never } & ReviewField<Kinds[K]> }[RowId]

/** How a session is restarted, the act of every row only a new process clears. */
const restart = 'restart the session (/exit, then claude --resume)'

/** Every kind of keyed row the Flow pane and `/flow status` show, each declared once. */
export const rowKinds = {
  'branch': { key: 'Branch', severity: 'info', lifecycle: 'condition', appears: 'the session has a unit or a checkout', clears: 'never while a unit or checkout exists' },
  'branch-frozen': { key: 'Branch', severity: 'info', lifecycle: 'condition', appears: 'the unit\'s slice is frozen', clears: 'the slice moves on' },
  'branch-rewritten': { key: 'Branch', severity: 'error', lifecycle: 'condition', action: 're-declare the flow on the branch', appears: 'the slice\'s base is no longer in the branch\'s history', clears: 'the flow is declared again' },
  'branch-history': { key: 'Branch', severity: 'warn', lifecycle: 'condition', appears: 'whether the slice\'s base is still in the branch\'s history could not be read', clears: 'git answers the read' },
  'branch-deleted': { key: 'Branch', severity: 'error', lifecycle: 'condition', action: 'restore the branch, or retire the unit', appears: 'the unit\'s branch was deleted unmerged, or where it ended is unknown', clears: 'the branch is back, or the unit is retired' },
  'repository': { key: 'Repository', severity: 'error', lifecycle: 'condition', action: 'check git rev-parse --git-common-dir', appears: 'git cannot name the common directory of the session\'s repository, so no record under it can be read', clears: 'git names it again' },
  'github': { key: 'GitHub', severity: 'warn', lifecycle: 'condition', appears: 'the last GitHub read failed', clears: 'a read succeeds' },
  'delegating': { key: 'Delegating', severity: 'info', lifecycle: 'condition', appears: 'the coordinator has a scope', clears: 'the scope ends' },
  'triage': { key: 'Triage', severity: 'info', lifecycle: 'condition', appears: 'the coordinator holds the triage of issues', clears: 'the scope hands no triage over' },
  'inbox': { key: 'Inbox', severity: 'info', lifecycle: 'condition', appears: 'the coordinator has a scope and nothing waits for the user', clears: 'the scope ends' },
  'inbox-waiting': { key: 'Inbox', severity: 'warn', lifecycle: 'condition', action: '/flow inbox', appears: 'questions are open for the user, answers are unrecorded, or messages were dead-lettered', clears: 'none is left' },
  'delegation': { key: 'Delegation', severity: 'info', lifecycle: 'condition', appears: 'the unit is delegated and its coordinator is live', clears: 'the delegation ends' },
  'delegation-unsure': { key: 'Delegation', severity: 'warn', lifecycle: 'condition', appears: 'the coordinator is gone or unknown, or the delegation cannot be read', clears: 'the coordinator is live again, or the delegation ends' },
  'checkout': { key: 'Checkout', severity: 'warn', lifecycle: 'condition', appears: 'the worktree is not on the unit\'s branch', clears: 'the unit\'s branch is checked out' },
  'blocked': { key: 'Blocked', severity: 'info', lifecycle: 'condition', appears: 'the mod blocked an edit in this session', clears: 'never in the session: it counts' },
  'merge': { key: 'Merge', severity: 'info', lifecycle: 'condition', appears: 'Integrate waits on a merge while the unit works', clears: 'the merge lands' },
  'merge-waiting': { key: 'Merge', severity: 'warn', lifecycle: 'condition', appears: 'the idle unit waits on the merge', clears: 'the merge lands, or the unit works' },
  'merge-coordinator': { key: 'Merge', severity: 'info', lifecycle: 'condition', appears: 'Integrate waits on the merge of a delegated unit, which its coordinator runs', clears: 'the merge lands' },
  'queue': { key: 'Queue', severity: 'info', lifecycle: 'condition', appears: 'a Verify call waits in the queue', clears: 'the call runs' },
  'queue-unreadable': { key: 'Queue', severity: 'warn', lifecycle: 'condition', action: 'check the read the row names', appears: 'the Verify queue list or its CI marker cannot be read', clears: 'the read succeeds' },
  'verify-unread': { key: 'Verify', severity: 'warn', lifecycle: 'condition', action: 'check the read the row names', appears: 'a commit after Verify cannot be judged made outside the tools, because the delegation, its change or a delegated-commit record cannot be read', clears: 'the read succeeds' },
  'approve': { key: 'Approve', severity: 'info', lifecycle: 'condition', appears: 'the Verify config waits for approval while the unit works', clears: 'the config is approved' },
  'approve-waiting': { key: 'Approve', severity: 'warn', lifecycle: 'condition', action: 'run the approval command from your own terminal', appears: 'the idle unit waits on the Verify config approval', clears: 'the config is approved' },
  'handoff': { key: 'Handoff', severity: 'error', lifecycle: 'condition', action: 'start the handoff again: /flow handoff', appears: 'the handoff failed', clears: 'a new handoff starts' },
  'config': { key: 'Config', severity: 'error', lifecycle: 'condition', action: 'fix the config field /flow status names, or update the mod', appears: 'the working tree\'s config is invalid', clears: 'the next refresh parses it' },
  'config-unreadable': { key: 'Config', severity: 'error', lifecycle: 'condition', action: 'check the read /flow status names', appears: 'the working tree\'s config cannot be read', clears: 'the next refresh reads it' },
  'guards-ahead': { key: 'Guards', severity: 'error', lifecycle: 'condition', action: restart, appears: 'another hooks module runs ahead of the mod', clears: 'a restart puts the mod outermost' },
  'guards-unknown': { key: 'Guards', severity: 'error', lifecycle: 'condition', action: restart, appears: 'the hooks module order is unknown after a plugin refresh', clears: 'the session restarts' },
  'tools-failed': { key: 'Tools', severity: 'error', lifecycle: 'condition', action: 'reload the plugins (/reload-plugins)', appears: 'the mod\'s tools failed to register', clears: 'a registration succeeds' },
  'tools-late': { key: 'Tools', severity: 'warn', lifecycle: 'condition', appears: 'the tool registration has not answered in time', clears: 'the registration answers; a failure becomes tools-failed' },
  'process-read': { key: 'Process', severity: 'warn', lifecycle: 'condition', appears: 'the process state cannot be read', clears: 'a read succeeds' },
  'process-write': { key: 'Process', severity: 'warn', lifecycle: 'condition', appears: 'a change to the process state was not written', clears: 'a write succeeds' },
  'process-unknown': { key: 'Process', severity: 'error', lifecycle: 'condition', action: restart, appears: 'the process state holds a shape this mod does not know', clears: 'a new process starts its state over' },
  'publish-fault': { key: 'Process', severity: 'warn', lifecycle: 'condition', appears: 'a publish of the session\'s state failed', clears: 'the next publish succeeds' },
  'mail-fault': { key: 'Mail', severity: 'warn', lifecycle: 'condition', appears: 'the session\'s mail cannot be read', clears: 'a read succeeds' },
  'wake-off': { key: 'Wake', severity: 'warn', lifecycle: 'condition', action: restart, appears: 'the coordinator\'s monitor, which wakes it for its own stall reports, failed or stopped writing its heartbeat', clears: 'a fresh heartbeat, or the scope ends' },
  'wake-unknown': { key: 'Wake', severity: 'warn', lifecycle: 'condition', appears: 'the coordinator\'s monitor heartbeat cannot be read', clears: 'a read succeeds' },
  'view-stale': { key: 'Flow', severity: 'warn', lifecycle: 'condition', appears: 'a pane refresh could not read the state, so the last good state stays on screen', clears: 'the next refresh reads' },
  'scope-fault': { key: 'Delegating', severity: 'warn', lifecycle: 'condition', appears: 'this coordinator\'s own scope file cannot be read or is no valid scope, so its sweeps stop', clears: 'the scope reads again' },
  'delegation-fault': { key: 'Delegation', severity: 'warn', lifecycle: 'condition', appears: 'whether a skill\'s step is delegated could not be read, so it was not recorded as delegated', clears: 'a later skill step is judged' },
  'name-fault': { key: 'herdr', severity: 'warn', lifecycle: 'condition', appears: 'the unit\'s herdr agent name could not be restored at three ticks in a row', clears: 'a tick names it, or finds no unit pane to name' },
  'host-fault': { key: 'Host', severity: 'warn', lifecycle: 'condition', appears: 'this session\'s own process identity cannot be read, so other sessions cannot judge it live', clears: 'a read finds it' },
  'violation': { key: 'Violation', severity: 'error', lifecycle: 'condition', isReviewable: true, action: 'review it, then press d to record the review', appears: 'the default branch moved during a turn that ran Bash', clears: 'its review is recorded' },
  'unchecked': { key: 'Unchecked', severity: 'warn', lifecycle: 'condition', isReviewable: true, action: 'review it, then press d to record the review', appears: 'the default branch could not be read at the start or end of a turn', clears: 'its review is recorded' },
} as const satisfies Record<string, RowKind>

/**
 * Publishes a producer's row: the only place a row gets its key, its severity and its action, all from its kind's catalog entry.
 * @param row - The row.
 * @returns The published row.
 */
export function toFlowRow(row: Row): FlowRow {
  const kind: RowKind = rowKinds[row.kind]
  return { ...row, key: kind.key, severity: kind.severity, ...'action' in kind ? { action: kind.action } : {} }
}

/**
 * Tells whether `d` may record a review of a published row: only kinds the catalog flags.
 * @param kind - The row's kind.
 * @returns Whether it is reviewable.
 */
export function isReviewable(kind: string): boolean {
  const entry: RowKind | undefined = (rowKinds as Record<string, RowKind>)[kind]
  return entry?.isReviewable === true
}
