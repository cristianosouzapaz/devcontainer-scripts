import './world'
import type { On, SiteScroll } from 'claude-code'
import type { Engine, Mounted } from 'claude-code/testing'
import { handlePaneRender } from '../../.claude-plugin/types/working-agreement/hooks/handlers/pane-render'
import { createTestPort as createCorePort } from '../../.claude-plugin/types/working-agreement/tests/support/world'
import { keyWidth } from '../../hooks/ui/theme'
import { mountPane, textOf } from './helpers'
import type { DrawnNode } from './helpers'
import type { World } from './world'

/** What the core's pane was asked to draw beneath the layer: the window of each draw, oldest first. */
export interface CorePane { windows: SiteScroll[] }

/** Where a pane is mounted: its body's columns and rows, and how far it is scrolled. */
type PanePlace = Pick<NonNullable<Parameters<typeof mountPane>[1]>, 'columns' | 'rows' | 'offset'>

/**
 * Puts the core's own Flow pane beneath the layer's, since the kit loads the layer alone.
 * @param on - The test's hook registrar.
 * @param world - The world, which holds the core's views.
 * @returns What the core was asked to draw.
 */
export function installCorePane(on: On, world: World): CorePane {
  const core: CorePane = { windows: [] }
  on('ui.render', { component: 'Pane', requestId: 'working-agreement', plugin: '*' }, ($, e, next) => {
    core.windows.push(e.props.scroll)
    return handlePaneRender(createCorePort(world), $.ui.resolve(e), e.props, next.signal)
  })
  return core
}

/**
 * Lists the words the session's own sidebar row received from the layer.
 * @param world - The world.
 * @returns The words, oldest first, empty for a cleared one.
 */
export const listWords = (world: Pick<World, 'herdrCalls'>): string[] =>
  world.herdrCalls.flatMap(call => call.argv).filter(arg => arg.startsWith('flow_delegation=')).map(arg => arg.slice('flow_delegation='.length))

/**
 * Tells whether an element is a line's key column.
 * @param node - The element.
 * @returns Whether it is a box as wide as the key column, which never shrinks.
 */
function isKeyColumn(node: unknown): boolean {
  if (typeof node !== 'object' || node === null) return false
  const { type, props } = node as DrawnNode
  return type === 'Box' && props?.['width'] === keyWidth && props['flexShrink'] === 0
}

/**
 * Reads the keyed lines a mounted pane draws, the layer's section first; the core draws none while no view was published.
 * @param pane - The mounted pane.
 * @returns Each line as the pane shows it, its key padded to the key column.
 */
export async function readKeyedLines(pane: Mounted<'terminal', 'Pane'>): Promise<string[]> {
  return (await pane.findAll({ type: 'Box' })).filter(box => isKeyColumn(box.children[0]))
    .map(({ children: [key, ...rest] }) => `${textOf(key).padEnd(keyWidth)}${rest.map(textOf).join('')}`)
}

/**
 * Mounts the Flow pane, reads its keyed lines and closes it.
 * @param $ - The test's engine.
 * @param place - The pane's size and scroll.
 * @returns The lines, as readKeyedLines gives them.
 */
export async function readSection($: Engine, place: PanePlace = {}): Promise<string[]> {
  const pane = await mountPane($, place)
  const lines = await readKeyedLines(pane)
  await pane.unmount()
  return lines
}
