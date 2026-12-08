import type { ThemeKey } from 'claude-code'

import type { ProgressModel, ProgressNode, ProgressReadError, ProgressSnapshot, ProgressState } from '../../types'
import { describeNodeState } from '../domain/progress-model'
import { formatLocalTime } from '../lib/time'
import { symbol } from './symbols'
import { panePadding } from './theme'

/** A keyed header row of the Progress view, warned in `warning` when it reports a failure. */
interface ProgressHeader { key: 'Milestone' | 'Branch' | 'Progress' | 'Width' | 'Model' | 'Hint'; value: string; isWarning: boolean }

/** One drawn graph row: its graph prefix, symbol and the padding to the graph's width, its number and state at fixed widths, and the state's colour. */
interface ProgressRow { prefix: string; mark: string; padding: string; number: string; state: string; color: ThemeKey }

/** What the Progress view draws at a width: its header rows, and its graph rows, none when the pane is narrower than the graph needs. */
export interface ProgressLayout { headers: ProgressHeader[]; rows: ProgressRow[] }

/** The columns between the graph and the number, and between the number and the state. */
const columnGap = 2

/** How a failed read's source reads in the header. */
const sourceLabels: Record<ProgressReadError['source'], string> = { gh: 'GitHub unreadable', git: 'git unreadable', records: 'records unreadable' }

/** How old a model may be before the header calls it stale: two missed ticks of the coordinator's one-minute tick. */
const staleMs = 120000

/** Each drawn state's mark, in the shared legend. */
const marks: Record<ProgressState, string> = {
  merged: symbol.done, closed: symbol.done, delivered: symbol.done, in: symbol.done, 'container-done': symbol.done, ready: symbol.waitingApproval, working: symbol.current,
  held: symbol.pending, blocked: symbol.pending, todo: symbol.pending, 'container-open': symbol.pending, unknown: symbol.rewritten,
}

/** Each drawn state's colour, from the pane's theme keys. */
const colors: Record<ProgressState, ThemeKey> = {
  merged: 'merged', closed: 'merged', delivered: 'merged', in: 'merged', 'container-done': 'merged', ready: 'warning', working: 'suggestion',
  held: 'inactive', blocked: 'inactive', todo: 'inactive', 'container-open': 'inactive', unknown: 'inactive',
}

/**
 * Lays out the Progress view from its snapshot at a body width: the header rows always, the graph only when the body is wide enough for
 * the graph, symbol and number, each state shortened to fit by dropping its suffix, then shortening its blocker list, then cutting its end.
 * @param snapshot - The pane's slot, null before any observation.
 * @param columns - The body's width.
 * @returns The header rows and the graph rows.
 */
export function layoutProgress(snapshot: ProgressSnapshot | null, columns: number): ProgressLayout {
  const model = snapshot?.model ?? null
  const updating = snapshot?.updating ?? null
  const error = snapshot?.readError ?? null
  const extra: ProgressHeader[] = snapshot?.publishError ? [{ key: 'Model', value: `not saved: ${snapshot.publishError}`, isWarning: true }] : []
  if (!model) {
    const count = updating ? ` ${updating.done}/${updating.total || '?'}` : ''
    return { headers: [{ key: 'Progress', value: `first observation in progress${count}${error ? ` · ${sourceLabels[error.source]}: ${error.reason}` : ''}`, isWarning: error !== null }, ...extra], rows: [] }
  }
  // why: a running observation is about to replace the failure it would name, so only a settled one shows it.
  const unreadable = error && !updating ? ` · ${sourceLabels[error.source]}` : ''
  if (model.roadmap.kind === 'none') {
    return { headers: [{ key: 'Milestone', value: 'none open', isWarning: false }, { key: 'Hint', value: 'label one open integration issue roadmap', isWarning: false }], rows: [] }
  }
  if (model.roadmap.kind === 'several') {
    return { headers: [{ key: 'Milestone', value: `${model.roadmap.candidates.map(issue => `#${issue}`).join(', ')} open; at most one is allowed`, isWarning: true }], rows: [] }
  }
  const progress = `${model.done} of ${model.total} done · ${formatAge(model, snapshot?.checkedAt ?? model.completed_at)}${model.decisionsOpen ? ' · decisions open' : ''}`
    + (updating ? ` · updating ${updating.done}/${updating.total || '?'}` : '')
  const headers: ProgressHeader[] = [{ key: 'Milestone', value: model.milestone ?? `#${model.root ?? '?'}`, isWarning: false }, { key: 'Branch', value: model.trunk ?? 'none', isWarning: false },
    { key: 'Progress', value: `${progress}${unreadable}`, isWarning: unreadable !== '' }, ...extra]
  const depth = Math.max(0, ...model.nodes.map(node => node.depth))
  const graphWidth = 2 * depth + 1
  const numberWidth = Math.max(0, ...model.nodes.map(node => `#${node.number}`.length))
  const needed = measureNeeded(graphWidth, numberWidth)
  if (model.nodes.length && columns < needed) return { headers: [...headers, { key: 'Width', value: `needs ${needed} columns: widen the pane`, isWarning: true }], rows: [] }
  const room = columns - needed - columnGap
  const prefixes = drawPrefixes(model.nodes)
  return { headers, rows: model.nodes.map((node, index) => {
    const prefix = prefixes[index] ?? ''
    return { prefix, mark: marks[node.state], padding: ' '.repeat(graphWidth - prefix.length - 1 + columnGap), number: `#${node.number}`.padEnd(numberWidth + columnGap),
      state: fitState(node, room), color: colors[node.state] }
  }) }
}

/**
 * Measures the columns the graph needs: the pane's padding, the graph, its gap and the number column.
 * @param graphWidth - The graph column's width.
 * @param numberWidth - The number column's width.
 * @returns The columns.
 */
function measureNeeded(graphWidth: number, numberWidth: number): number {
  return 2 * panePadding.x + graphWidth + columnGap + numberWidth
}

/**
 * Draws each row's graph prefix, before its mark: nothing on the trunk; on a branch, the bars of the levels above it and its own corner.
 * @param nodes - The rows in drawn order.
 * @returns Each row's prefix.
 */
function drawPrefixes(nodes: ProgressNode[]): string[] {
  const isLast = (index: number): boolean => {
    const depth = nodes[index]?.depth ?? 0
    const next = nodes.slice(index + 1).find(node => node.depth <= depth)
    return next === undefined || next.depth < depth
  }
  return nodes.map((node, index) => {
    if (node.depth === 0) return ''
    const bars = Array.from({ length: node.depth - 1 }, (_, level) => {
      const ancestor = nodes.slice(0, index).map((each, at) => ({ each, at })).reverse().find(({ each }) => each.depth === level + 1)
      return ancestor && !isLast(ancestor.at) ? '│ ' : '  '
    })
    return `${bars.join('')}${isLast(index) ? '└─' : '├─'}`
  })
}

/**
 * Fits a row's state into its room: whole; without its suffix; with its blocker list cut to the first and `+N`; then cut at its end.
 * @param node - The row.
 * @param room - The columns left for the state.
 * @returns The state's text.
 */
function fitState(node: ProgressNode, room: number): string {
  const whole = describeNodeState(node)
  if (whole.length <= room) return whole
  const bare = describeNodeState({ ...node, suffix: null })
  if (bare.length <= room) return bare
  const [first, ...rest] = node.blockers
  const short = first !== undefined && rest.length ? describeNodeState({ ...node, suffix: null, blockers: [`${first} +${rest.length}`] }) : bare
  if (short.length <= room) return short
  return room <= 1 ? '…'.slice(0, Math.max(room, 0)) : `${short.slice(0, room - 1)}…`
}

/**
 * Words a model's time against the reference the slot was last written at: the clock time on the same day, the dated time when the model
 * is from an earlier day or from after the reference (the clock moved back), and stale once its completion is older than two ticks, so a
 * slow observation is not stale the moment it is published.
 * @param model - The model's observation start, which it shows, and completion, which its staleness is judged from.
 * @param reference - When the slot was last written, in epoch ms.
 * @returns The time, marked stale when it is.
 */
function formatAge(model: Pick<ProgressModel, 'observed_at' | 'completed_at'>, reference: number): string {
  const at = model.observed_at
  const isDated = at > reference || new Date(at).toDateString() !== new Date(reference).toDateString()
  return `${formatLocalTime(at, isDated)}${reference - model.completed_at > staleMs ? ' (stale)' : ''}`
}
