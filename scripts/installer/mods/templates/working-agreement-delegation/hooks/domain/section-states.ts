import type { rowKinds } from './rows'

// why: only type imports, so the Bats convention test imports this catalog with Node, which strips them, with no module graph to resolve.

/** A row kind the section shows. */
export type SectionKind = keyof typeof sectionStates
/** A short state the section may show for a row kind. */
export type SectionState<K extends SectionKind> = typeof sectionStates[K][number]
/** A word of a unit's row. */
export type UnitState = typeof unitStates[number]
/** A word of this session's own row. */
export type DisplayWord = typeof displayWords[number]

/**
 * The short states each row kind may show in the layer's section.
 * @public
 */
export const sectionStates = {
  'delegating': ['none', 'issues it creates'], 'scope-fault': ['unreadable'], 'delegation': ['on'],
  'delegation-unsure': ['coordinator session gone', 'unreadable'], 'role-unknown': ['role unknown'], 'view-stale': ['unreadable'],
  'wake-off': ['off'], 'wake-unknown': ['unknown'], 'mail-fault': ['unreadable', 'not sent'], 'record-write': ['write failed'],
  'resume-fault': ['resume report failed', 'unreadable'], 'tools-failed': ['did not register'], 'tools-late': ['no answer'],
} as const satisfies Partial<Record<keyof typeof rowKinds, readonly string[]>>

/**
 * The words a unit's row shows beside its step or in its place.
 * @public
 */
export const unitStates = ['dead', 'held', 'no progress', 'unknown', 'working'] as const

/** The marks a unit's step may open with, by their names in the legend; a done unit has no row. */
export const unitMarks = ['current', 'waitingApproval', 'failed', 'rewritten'] as const

/**
 * The words this session's own row in the unit host shows.
 * @public
 */
export const displayWords = ['delegated', 'fault', 'Coordinator', 'Coordinator · fault', 'Role unknown'] as const
