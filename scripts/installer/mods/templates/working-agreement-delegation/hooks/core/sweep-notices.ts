import type { Sweep, SweepKind, SweepNotice } from './unit-close'
import { delegationMemory } from './delegation-memory'
import type { KeptNotice } from './delegation-memory'

// why: a close or a close put off for a turn says nothing went wrong, and an unconfirmed close reaches the coordinator through its own budget report, so only these kinds name something the coordinator must learn of here.
const keptKinds: ReadonlySet<SweepKind> = new Set(['failed', 'unknown', 'unreadable', 'unmarked'])

/**
 * Derives a sweep notice's stable id from its unit and its text, so the same notice reported by two sweeps is one notice.
 * @param notice - The notice.
 * @returns The id.
 */
const deriveId = (notice: SweepNotice): string => `${notice.issue ?? 'sweep'}:${notice.text}`

/**
 * Lists a sweep's notices of the kinds kept for the coordinator, by id.
 * @param sweep - The sweep.
 * @returns Each kept-kind notice, by its id.
 */
const listKeptKinds = (sweep: Sweep): Map<string, KeptNotice> =>
  new Map(sweep.notices.filter(notice => keptKinds.has(notice.kind)).map(notice => [deriveId(notice), { id: deriveId(notice), issue: notice.issue, text: notice.text }]))

/**
 * Drops each kept notice and shown mark a sweep proved no longer holds: the sweep reported its unit, or swept at all for the sweep's own
 * notice, without it. An incomplete sweep saw no unit, so it drops only marks and notices of the sweep itself.
 * @param sweep - The sweep.
 * @param fresh - Its kept-kind notices, by id.
 */
function dropSettled(sweep: Sweep, fresh: Map<string, KeptNotice>): void {
  const isSettled = (id: string, issue: number | null): boolean => !fresh.has(id) && (issue === null || sweep.isComplete)
  for (const [slot, kept] of delegationMemory.keptSweepNotices) if (isSettled(kept.id, kept.issue)) delegationMemory.keptSweepNotices.delete(slot)
  for (const [id, issue] of delegationMemory.shownSweepNotices) if (isSettled(id, issue)) delegationMemory.shownSweepNotices.delete(id)
}

/**
 * Keeps a tick's sweep notices for the coordinator's next prompt or mail injection, never mailing them: each kept-kind notice not yet shown
 * replaces its unit's kept notice, and a notice the sweep proved gone is dropped.
 * @param sweep - The tick's sweep.
 */
export function keepSweep(sweep: Sweep): void {
  const fresh = listKeptKinds(sweep)
  dropSettled(sweep, fresh)
  for (const notice of fresh.values()) if (!delegationMemory.shownSweepNotices.has(notice.id)) delegationMemory.keptSweepNotices.set(notice.issue, notice)
}

/**
 * Takes the kept sweep notices to show, marking each shown so no tick keeps it again while it holds.
 * @param shown - The ids a surface already shows beside them, which are marked shown and not repeated.
 * @returns The kept notices' texts not among those ids.
 */
export function takeKeptNotices(shown: ReadonlySet<string> = new Set()): string[] {
  const kept = [...delegationMemory.keptSweepNotices.values()]
  delegationMemory.keptSweepNotices.clear()
  for (const notice of kept) delegationMemory.shownSweepNotices.set(notice.id, notice.issue)
  return kept.filter(notice => !shown.has(notice.id)).map(notice => notice.text)
}

/**
 * Shows a prompt's own sweep beside the notices ticks kept: the sweep's notices as it reports them, every one but a close put off or unconfirmed, then each
 * kept notice it does not repeat; each kept-kind notice shown is marked shown, and each the sweep proved gone is dropped first.
 * @param sweep - The prompt's sweep, or null when it failed.
 * @returns The texts to show.
 */
export function showSweep(sweep: Sweep | null): string[] {
  const fresh = sweep ? listKeptKinds(sweep) : new Map<string, KeptNotice>()
  if (sweep) dropSettled(sweep, fresh)
  for (const notice of fresh.values()) delegationMemory.shownSweepNotices.set(notice.id, notice.issue)
  const own = sweep?.notices.filter(notice => notice.kind !== 'deferred' && notice.kind !== 'unconfirmed').map(notice => notice.text) ?? []
  return [...own, ...takeKeptNotices(new Set(fresh.keys()))]
}
