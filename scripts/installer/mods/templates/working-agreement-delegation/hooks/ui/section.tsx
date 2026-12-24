import type { ElementTable, RenderElement, RenderPropsOf, SiteScroll, ThemeKey } from 'claude-code'
import type { SectionRow } from '../core/layer-port'
import { listIssueRanges } from '../domain/delegation'
import { measureLabelWidth, wrapWords } from './pane-layout'
import { symbol } from './symbols'
import { colorOf, keyWidth, panePadding } from './theme'

/** A drawn line of the section: its row, whether it is the row's first, which carries the key and the mark, and its text. */
interface SectionLine { row: SectionRow; isFirst: boolean; text: string }

/** The columns a mark and its space take. */
const markWidth = 2
/** Each mark's color, as the Progress view gives it. */
const markColor: Record<NonNullable<SectionRow['mark']>, ThemeKey> = { current: 'suggestion', waitingApproval: 'warning', failed: 'error', rewritten: 'inactive' }

/**
 * Fits issue numbers to a width: all of them, or the first ones and how many more there are.
 * @param issues - The issue numbers.
 * @param width - The columns they may take.
 * @returns The text, empty for no issue.
 */
function fitIssues(issues: readonly number[], width: number): string {
  const ranges = listIssueRanges(issues)
  const texts = ranges.map((_range, dropped) => {
    const kept = ranges.slice(0, ranges.length - dropped)
    const left = issues.length - kept.reduce((sum, range) => sum + range.count, 0)
    return [...kept.map(range => range.text), ...left ? [`+${left}`] : []].join(' ')
  })
  return texts.find(text => text.length <= width) ?? (issues.length ? `+${issues.length}` : '')
}

/**
 * Lays the rows out as lines: one per row, and one more for each wrap of a state wider than its column.
 * @param rows - The rows.
 * @param columns - The body's width.
 * @returns The lines, so their count is the rows the section takes.
 */
function layoutSection(rows: readonly SectionRow[], columns: number): SectionLine[] {
  return rows.flatMap(row => {
    const width = Math.max(measureLabelWidth(columns) - (row.mark ? markWidth : 0), 1)
    const text = [fitIssues(row.issues, row.state ? width - row.state.length - ' · '.length : width), row.state].filter(Boolean).join(' · ')
    return wrapWords(text, width).map((line, index) => ({ row, isFirst: index === 0, text: line }))
  })
}

/**
 * Draws the section on top of the core's pane, which draws in the rows that remain, its window starting where the section ends.
 * @param elements - The element table.
 * @param elements.Box - The box element.
 * @param elements.Text - The text element.
 * @param rows - The section's rows.
 * @param props - The pane's props: its body's width and window.
 * @param drawCore - Draws the core's pane for a window.
 * @returns The pane.
 */
export async function drawSection({ Box, Text }: Pick<ElementTable, 'Box' | 'Text'>, rows: readonly SectionRow[], props: Pick<RenderPropsOf['Pane'], 'bodyColumns' | 'scroll'>,
  drawCore: (scroll: SiteScroll) => Promise<RenderElement>): Promise<RenderElement> {
  const lines = layoutSection(rows, props.bodyColumns)
  const taken = panePadding.top + lines.length
  const core = await drawCore({ offset: Math.max(props.scroll.offset - taken, 0), bodyRows: Math.max(props.scroll.bodyRows - taken, 0) })
  return <Box flexDirection="column">
    <Box flexDirection="column" paddingX={panePadding.x} paddingTop={panePadding.top}>
      {lines.map(({ row, isFirst, text }) => <Box>
        <Box width={keyWidth} flexShrink={0}><Text color={colorOf(row)}>{isFirst ? row.key : ''}</Text></Box>
        {row.mark && <Box width={markWidth} flexShrink={0}><Text color={markColor[row.mark]}>{isFirst ? `${symbol[row.mark]} ` : ''}</Text></Box>}
        <Text color="text" wrap="truncate-end">{text}</Text>
      </Box>)}
    </Box>
    {core}
  </Box>
}
