import type { RenderElement } from 'claude-code'

import type { ProgressSnapshot } from '../../types'
import type { PaneElements } from './pane-sections'
import { layoutProgress } from './progress-layout'
import { keyWidth, panePadding, sectionGap } from './theme'

/**
 * Draws the Progress view: its keyed header rows, then the graph, read only from the snapshot.
 * @param elements - The element table.
 * @param snapshot - The pane's slot, null before any observation.
 * @param columns - The body's width.
 * @param rows - The body's height.
 * @returns The view.
 */
export function renderProgress(elements: PaneElements, snapshot: ProgressSnapshot | null, columns: number, rows: number): RenderElement {
  const { Box, Text } = elements
  const layout = layoutProgress(snapshot, columns)
  return (
    <Box flexDirection="column" gap={sectionGap} width={columns} minHeight={rows} paddingX={panePadding.x} paddingTop={panePadding.top}>
      <Box flexDirection="column">
        {layout.headers.map(header => (
          <Box>
            <Box width={keyWidth} flexShrink={0}><Text color={header.isWarning ? 'warning' : 'text'}>{header.key}</Text></Box>
            <Text wrap={header.key === 'Branch' ? 'truncate-middle' : 'wrap'} color="text">{header.value}</Text>
          </Box>
        ))}
      </Box>
      {layout.rows.length > 0 && <Box flexDirection="column">
        {layout.rows.map(row => (
          <Box>
            <Box flexShrink={0}><Text color="subtle">{row.prefix}</Text><Text color={row.color}>{row.mark}</Text><Text>{row.padding}</Text><Text color="text">{row.number}</Text></Box>
            <Text wrap="truncate-end" color={row.color}>{row.state}</Text>
          </Box>
        ))}
      </Box>}
    </Box>
  )
}
