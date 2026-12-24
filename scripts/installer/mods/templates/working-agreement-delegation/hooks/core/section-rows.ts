import type { Stall } from '../domain/liveness'
import { rowKinds } from '../domain/rows'
import { unitMarks } from '../domain/section-states'
import type { SectionKind, SectionState, UnitState } from '../domain/section-states'
import { symbol } from '../ui/symbols'
import type { FaultEntry } from './faults'
import type { SectionRow } from './layer-port'
import type { UnitSight } from './unit-host'

/** What the last stall sweep made of a unit: its stall, or that it could not judge it. */
export type UnitVerdict = Stall | 'unknown'

/** A fault kind the section shows. */
type ShownKind = FaultEntry['kind'] & SectionKind

/**
 * A fault the layer holds: one with the short state its kind may show, so one raised without it does not compile, or the informative one,
 * which the section leaves out.
 */
export type LayerFault = { [K in ShownKind]: FaultEntry & { kind: K; state: SectionState<K> } }[ShownKind] | FaultEntry & { kind: 'resume-unread'; state?: never }

/** A stall's word on the unit's row. */
const stallWords: Record<Stall, UnitState> = { dead: 'dead', held: 'held', progress: 'no progress' }

/**
 * Builds a section row of a kind, its key and severity from the row catalog.
 * @param kind - The row's kind.
 * @param state - Its short state, empty for a scope that only names issues.
 * @param issues - The issues it names before the state.
 * @returns The row.
 */
export function toSectionRow<K extends SectionKind>(kind: K, state: SectionState<K> | '', issues: number[] = []): SectionRow {
  const { key, severity } = rowKinds[kind]
  return { key, severity, mark: null, state, issues }
}

/**
 * Words a unit's row from what the unit host shows of its session now and what the last sweep judged of it.
 * @param issue - The unit's issue.
 * @param seen - The step its session shows and whether it is idle or at work, undefined when the host shows no session of it.
 * @param verdict - The last sweep's verdict, undefined when it found nothing wrong or has not run.
 * @returns The row, or null for a unit whose flow is done.
 */
export function describeUnitRow(issue: number, seen: UnitSight | undefined, verdict: UnitVerdict | undefined): SectionRow | null {
  const show = (mark: SectionRow['mark'], state: string): SectionRow => ({ key: `#${issue}`, severity: 'info', mark, state, issues: [] })
  // why: the core puts a place in a queue after the step, behind a dot, and a coordinator acts on the step alone.
  const [text = ''] = (seen?.step ?? '').split(' · ')
  if (text.startsWith(symbol.done)) return null
  if (verdict === 'dead') return show('failed', stallWords.dead)
  if (verdict === 'unknown' || !seen) return show('rewritten', 'unknown' satisfies UnitState)
  const shown = unitMarks.find(kind => text.startsWith(`${symbol[kind]} `))
  // why: the host shows a session it has yet to restore as idle, and may not know a session's status, so only one at work is said to work.
  const mark = shown ?? (seen.isAtWork ? 'current' : 'rewritten')
  const step = shown ? text.slice(2) : (seen.isAtWork ? 'working' : 'unknown') satisfies UnitState
  // why: a finished unit waits idle for the merge its coordinator runs, so its Integrate is the coordinator's turn.
  const isToMerge = mark === 'current' && step === 'Integrate' && seen.isIdle
  return show(isToMerge ? 'waitingApproval' : mark, verdict ? `${step} · ${stallWords[verdict]}` : step)
}
